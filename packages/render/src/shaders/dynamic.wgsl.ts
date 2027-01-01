import { ACTOR_STREAM_INPUTS, ACTOR_STREAM_ROW } from '../actor-streams';
import { COMMON_WGSL } from './common.wgsl';
import { LIGHTS_WGSL } from './stage-light.wgsl';
import {SURFACE_EFFECTS_WGSL} from './surface-effects.wgsl';

/**
 * 动态实例着色：一次 drawIndexed 画 N 个**运行时实体**（僵尸 / 子弹 / 拾取物），
 * 走 instancing + storage 实例数组，**完全不碰** `transformBuf` 的 64 静态槽位。
 *
 * 存在意义（ADR-010 / docs/17 §8 第 8 条）：场景静态物件的上限 MAX_OBJECTS = 64 来自
 * `transformBuf` 的 buffer 大小，是**静态**世界的上限；运行时热实体（设计目标是 500 只）
 * 一旦挤进同一批槽位就会把关卡本身挤掉。所以动态实体必须走独立路径：
 *
 *   - 变换不来自 `transformBuf`（uniform，单槽），而是来自 `inst[]`（storage，无上限约束）；
 *   - 顶点缓冲是**共享的一份**代理网格（默认胶囊），每帧只上传变化的实例数组；
 *   - 仍然画在 pass 1 的同一 MRT + 同一 depth 上 —— 于是自动参与 toon 分阶、
 *     雾、bloom / tonemap / 半调等全部后处理，与静态关卡视觉一致。
 *
 * 单一 bind group：0 Frame  1 Lights  2 Toon  3 Instances  4 姿态调色板。
 * 顶点布局：slot 0 复用 `@aether/scene` 的 VERTEX_LAYOUT（position/normal/
 * smoothNormal/uv/color），slot 1 复用 SKIN_LAYOUT（location 5 joints(uint16×4)、
 * location 6 weights(f32×4)）—— 与静态通道（scene.wgsl + uploadMesh）同一套
 * 蒙皮顶点约定（docs/20 §3.3）。
 *
 * 蒙皮（docs/20 §2 烘焙姿态调色板）：动画在加载期逐帧烘进 storage 调色板，
 * 运行期按 poseIndex 查表；状态切换时快照当前混合矩阵，shader 混合到新动作。
 * flags bit0 = 0 的实例（未加载到真模型的 characterId）走胶囊代理老路，
 * 顶点缓冲仍是全零的 skin slot —— 管线声明了 slot 1 就必须绑，哪怕不读。
 *
 * 实例数组由 CPU 端按 `DYNAMIC_INSTANCE_FLOATS` 打包（见 renderer-core.ts）。
 */
function dynamicShader(instanceAttributes: boolean, predicatedUnitSkin = false, streams = false): string {
const instanceInputs = streams ? ACTOR_STREAM_INPUTS : instanceAttributes ? `  @location(8) rowPosYaw : vec4f,
  @location(9) rowScale : vec4f,
  @location(10) rowColor : vec4f,
  @location(11) rowAnim : vec4f,
  @location(12) rowBlend : vec4f,
` : '';
const instanceRow = streams ? ACTOR_STREAM_ROW : instanceAttributes ? 'DInst(rowPosYaw, rowScale, rowColor, rowAnim, rowBlend)' : 'inst[ii]';
// Only the validated unit-scale path reads all four joints, including zero-weight lanes.
const directWeights = [...'xyzw'].map(lane => predicatedUnitSkin
  ? '    { let m = palette[base+joints.'+lane+']; a.position += select(vec3f(0.0), w.'+lane+'*(m*point).xyz, w.'+lane+' > 0.0); a.direction += select(vec3f(0.0), w.'+lane+'*(m*vector).xyz, w.'+lane+' > 0.0); }'
  : '    if (w.'+lane+' > 0.0) { let m = palette[base+joints.'+lane+']; a.position += w.'+lane+'*(m*point).xyz; a.direction += w.'+lane+'*(m*vector).xyz; }').join('\n');
const interpolatedWeights = [...'xyzw'].map(lane =>
  '    if (w.'+lane+' > 0.0) { let j = joints.'+lane+'; let m = mixPose(palette[base+j], palette[next+j], i.anim.y); a.position += w.'+lane+'*(m*point).xyz; a.direction += w.'+lane+'*(m*vector).xyz; }').join('\n');
return /* wgsl */ `
${COMMON_WGSL}
${SURFACE_EFFECTS_WGSL}

// Per-instance anim.w carries the palette joint stride (including the identity joint).

struct Frame {
  viewProj : mat4x4f,
  cameraPos : vec4f,
  screen : vec4f,
};

${LIGHTS_WGSL}

struct Toon {
  params0 : vec4f,
  params1 : vec4f,
  shadowTint : vec4f,
  specTint : vec4f,
  outline : vec4f,
  inkColor : vec4f,
  flags : vec4f,
};

/**
 * 一个动态实例：位置 + 朝向 + 缩放 + 颜色 + 蒙皮/过渡状态，共 80 B（20 float）。
 * 布局与 docs/20 §3.1、renderer-core.ts 的 DYNAMIC_INSTANCE_FLOATS 一一对应，
 * 改一边必须改另一边（三处同步：本文件 / renderer-core.ts / runtime-bridge.ts）。
 */
struct DInst {
  posYaw : vec4f,   // posX, posY, posZ, yaw(弧度)
  scale : vec4f,    // scaleX, scaleY, scaleZ, paletteBase (matrix offset)
  color : vec4f,    // albedoR, albedoG, albedoB, poseIndex(相对 paletteBase)
  anim : vec4f,     // clipFrameCount/nextPoseIndex, phase01/frameWeight, flags, jointCount
  blend : vec4f,    // target weight, snapshot matrix base, impact pulse, transient surface clock
};

@group(0) @binding(0) var<uniform> frame : Frame;
@group(0) @binding(1) var<uniform> lights : Lights;
@group(0) @binding(2) var<uniform> toon : Toon;
@group(0) @binding(3) var<storage, read> inst : array<DInst>;
/** 烘焙姿态调色板：[(paletteBase + poseIndex) * PALETTE_JOINT_COUNT + joint] 的 mat4 */
@group(0) @binding(4) var<storage, read> palette : array<mat4x4f>;
@group(0) @binding(5) var<storage, read> snapshots : array<mat4x4f>;
/**
 * 刚体模式（flags bit1）的实例基向量：每实例 3 个 vec4（xyz = 基向量，w 未用）。
 * 碎块走这里做完整三轴旋转 + 世界尺度；旧角色分支（bit1=0）继续用 posYaw/scale.xyz，
 * 20-float 行里的 palette/transition/impactPulse/burnClock 语义不变。
 */
struct RigidInst { m0 : vec4f, m1 : vec4f, m2 : vec4f };
@group(0) @binding(6) var<storage, read> rigid : array<RigidInst>;
@group(1) @binding(0) var albedoTex : texture_2d<f32>;
@group(1) @binding(1) var albedoSampler : sampler;

struct VSOut {
  @builtin(position) clip : vec4f,
  @location(0) worldPos : vec3f,
  @location(1) normal : vec3f,
  @location(2) albedo : vec3f,
  @location(3) uv : vec2f,
  @location(4) local : vec3f,
  @location(5) effects : vec2f,
  /** 实例透明度（刚体模式取自基向量 m0.w；旧角色恒为 1）。 */
  @location(6) alpha : f32,
  @location(7) cap : vec4f,
};

struct FragOut {
  @location(0) hdr : vec4f,
  @location(1) aux : vec4f,
};

const OUTLINE_REF_DIST : f32 = 6.0;
// Selected only for actor batches with skinned instances and no rigid alpha.
override opaqueActor : bool = false;
override directBakedSkin : bool = true;
override skipInactiveImpact : bool = true;
override omitTransientSurface : bool = false;
override noActorParts : bool = false;

fn mixPose(a : mat4x4f, b : mat4x4f, t : f32) -> mat4x4f {
  return mat4x4f(mix(a[0], b[0], t), mix(a[1], b[1], t), mix(a[2], b[2], t), mix(a[3], b[3], t));
}

fn poseMatrix(i : DInst, joint : u32, betweenFrames : bool) -> mat4x4f {
  if (i.blend.x <= 0.0) { return snapshots[u32(i.blend.y) + joint]; }
  let base = u32(i.scale.w) + joint;
  let stride = u32(i.anim.w);
  var poseB = palette[base + u32(i.color.w) * stride];
  if (betweenFrames) { poseB = mixPose(poseB, palette[base + u32(i.anim.x) * stride], i.anim.y); }
  if (i.blend.x >= 1.0) { return poseB; }
  let poseA = snapshots[u32(i.blend.y) + joint];
  let t = clamp(i.blend.x, 0.0, 1.0);
  return mixPose(poseA, poseB, t);
}

fn isRigid(i : DInst) -> bool {
  return !opaqueActor && (u32(i.anim.z) & 2u) != 0u;
}

fn partClip(i : DInst, part : f32, p : vec4f) -> vec4f {
  if(noActorParts) { return p; }
  let flags = u32(i.anim.z);
  if ((flags & 8u) == 0u || isRigid(i)) { return p; }
  let detached = (flags & 4u) != 0u;
  if ((part > 0.5 && detached) || (part < -0.5 && !detached)) { return vec4f(2.0, 2.0, 2.0, 1.0); }
  return p;
}

/** 刚体模式：p 先过 3x3 基（含旋转与尺度），再加实例位置。 */
fn rigidPos(ii : u32, p : vec3f, translation : vec3f) -> vec3f {
  let m = rigid[ii];
  return m.m0.xyz * p.x + m.m1.xyz * p.y + m.m2.xyz * p.z + translation;
}

/** 刚体模式方向：同一 3x3 基变换后归一化（均匀尺度下等价逆转置）。 */
fn rigidDir(ii : u32, n : vec3f) -> vec3f {
  let m = rigid[ii];
  return normalize(m.m0.xyz * n.x + m.m1.xyz * n.y + m.m2.xyz * n.z);
}

/** 绕 Y 轴旋转（yaw），再平移到实例位置。动态实体不俯仰不翻滚 */
fn place(i : DInst, p : vec3f, c : f32, s : f32) -> vec3f {
  let scaled = ${predicatedUnitSkin ? 'p' : 'p * i.scale.xyz'};
  let rotated = vec3f(scaled.x * c + scaled.z * s, scaled.y, -scaled.x * s + scaled.z * c);
  return i.posYaw.xyz + rotated;
}

/**
 * 蒙皮顶点位置（docs/20 §4）：4 权重各自过关节矩阵再累加（与静态通道
 * scene.wgsl 的 skinMatrix 同一数学，只是矩阵来自烘焙调色板而非每帧上传）。
 * flags bit0 = 0（胶囊代理 / 真模型未加载）原样返回 —— 这就是降级路径。
 */
struct SkinFrame { position : vec3f, direction : vec3f }
struct DynamicWorldVertex { position : vec3f, normal : vec3f, alpha : f32 }

fn skinFrame(i : DInst, p : vec3f, d : vec3f, joints : vec4u, w : vec4f) -> SkinFrame {
  if (!opaqueActor && (u32(i.anim.z) & 1u) == 0u) { return SkinFrame(p, d); }
  let betweenFrames = (u32(i.anim.z) & 32u) != 0u && i.anim.y > 0.0;
  if (opaqueActor && directBakedSkin && i.blend.x == 1.0) {
    // Every influence uses the same baked pose. Resolve the row once and
    // preserve the original weight tests and accumulation order.
    let base = u32(i.scale.w) + u32(i.color.w) * u32(i.anim.w);
    let point = vec4f(p, 1.0);
    let vector = vec4f(d, 0.0);
    var a = SkinFrame(vec3f(0.0), vec3f(0.0));
    if (betweenFrames) {
      let next = u32(i.scale.w) + u32(i.anim.x) * u32(i.anim.w);
${interpolatedWeights}
      return a;
    }
${directWeights}
    return a;
  }
  var acc = SkinFrame(vec3f(0.0), vec3f(0.0));
  for (var k = 0u; k < 4u; k = k + 1u) {
    let wi = w[k];
    if (wi <= 0.0) { continue; }
    let m = poseMatrix(i, joints[k], betweenFrames);
    acc.position = acc.position + wi * (m * vec4f(p, 1.0)).xyz;
    acc.direction = acc.direction + wi * (m * vec4f(d, 0.0)).xyz;
  }
  return acc;
}

fn toWorld(ii : u32, i : DInst, skin : SkinFrame) -> DynamicWorldVertex {
  // select() evaluates both operands. A real branch keeps rigid fragments off
  // the actor transform and avoids loading the rigid buffer for every NPC vertex.
  if (isRigid(i)) {
    return DynamicWorldVertex(rigidPos(ii, skin.position, i.posYaw.xyz), rigidDir(ii, skin.direction), rigid[ii].m0.w);
  }
  let c = cos(i.posYaw.w);
  let s = sin(i.posYaw.w);
  let n = normalize(${predicatedUnitSkin ? 'skin.direction' : 'skin.direction / max(vec3f(1e-4), abs(i.scale.xyz))'});
  let yawN = normalize(vec3f(n.x * c + n.z * s, n.y, -n.x * s + n.z * c));
  return DynamicWorldVertex(place(i, skin.position, c, s), yawN, 1.0);
}

@vertex
fn vs_main(
  @location(0) position : vec3f,
  @location(1) normal : vec3f,
  @location(3) uv : vec2f,
  @location(4) vertexColor : vec4f,
  @location(5) joints : vec4u,
  @location(6) weights : vec4f,
${instanceInputs}  @builtin(instance_index) ii : u32,
) -> VSOut {
  let i = ${instanceRow};
  var out : VSOut;
  // 先蒙皮再放置：蒙皮在「实例本地空间」做（调色板矩阵已是模型空间），
  // place() 的 yaw/缩放/平移随后叠加 —— 与静态通道「蒙皮矩阵 → 世界矩阵」同序
  let world = toWorld(ii, i, skinFrame(i, position, normal, joints, weights));
  out.worldPos = world.position;
  out.normal = world.normal;
  out.albedo = i.color.rgb;
  out.uv = uv;
  out.local=position;out.effects=i.blend.zw;
  out.alpha = world.alpha;
  out.cap = vec4f(0.0);
  if(!noActorParts) { out.cap = vec4f(vertexColor.rgb, select(0.0, 1.0, (u32(i.anim.z) & 8u) != 0u && vertexColor.a < -0.5)); }
  if((u32(i.anim.z) & 16u) != 0u) {
    let rest = position + vec3f(0.0, select(i.scale.y*.88, 0.0, (u32(i.anim.z) & 1u) != 0u), 0.0);
    out.cap = vec4f(rest, -1.0);
  }
  out.clip = partClip(i, vertexColor.a, frame.viewProj * vec4f(world.position, 1.0));
  return out;
}

@vertex
fn vs_outline(
  @location(0) position : vec3f,
  @location(1) normal : vec3f,
  @location(2) smoothNormal : vec3f,
  @location(4) vertexColor : vec4f,
  @location(5) joints : vec4u,
  @location(6) weights : vec4f,
${instanceInputs}  @builtin(instance_index) ii : u32,
) -> VSOut {
  let i = ${instanceRow};
  var out : VSOut;
  // 与 scene.wgsl 的 vs_outline 同理由：外扩必须用 smoothNormal，
  // 硬边几何的着色法线在棱角处不连续，拿去外扩会让描边裂开。
  // smoothNormal 与 position 同过蒙皮（docs/20 §4：描边壳跟着姿态走）
  let world = toWorld(ii, i, skinFrame(i, position, smoothNormal, joints, weights));
  let worldPos = world.position;
  let n = world.normal;

  let dist = length(frame.cameraPos.xyz - worldPos);
  let pxHere = 2.0 * dist / max(1.0, frame.screen.y * frame.screen.z);
  let pxRef = 2.0 * OUTLINE_REF_DIST / max(1.0, frame.screen.y * frame.screen.z);
  let unit = select(pxRef, pxHere, toon.outline.y > 0.5);

  let expanded = worldPos + n * (toon.outline.x * unit);
  out.worldPos = expanded;
  out.normal = n;
  out.albedo = i.color.rgb;
  out.uv = vec2f(0);
  out.local=position;out.effects=i.blend.zw;
  out.cap = vec4f(0.0);
  out.clip = partClip(i, vertexColor.a, frame.viewProj * vec4f(expanded, 1.0));
  out.alpha = world.alpha;
  return out;
}

fn applyFog(color : vec3f, worldPos : vec3f) -> vec3f {
  let d = length(frame.cameraPos.xyz - worldPos) * lights.fog.a;
  let f = 1.0 - exp(-d * d);
  return mix(color, lights.fog.rgb, clamp(f, 0.0, 1.0));
}

@fragment
fn fs_main(in : VSOut) -> FragOut {
  var out : FragOut;
  let N = normalize(in.normal);
  let V = normalize(frame.cameraPos.xyz - in.worldPos);
  let L = normalize(lights.keyDir.xyz);

  var albedo = srgbToLinear(textureSample(albedoTex, albedoSampler, in.uv).rgb * in.albedo);
  if(!noActorParts) { albedo=mix(albedo,in.cap.rgb,max(0.0,in.cap.a)); }
  if (lights.portraitCoat.a > .5 && in.cap.a >= -.5) {
    // Suppress fine chroma transitions outside the portrait light. Mesh, depth and silhouettes stay intact.
    let fromFocus = in.worldPos.xz - lights.focusLight.xz;
    let distance2 = dot(fromFocus, fromFocus);
    let far = smoothstep(lights.focusLight.w * lights.focusLight.w * .32,
      lights.focusLight.w * lights.focusLight.w * 3.7, distance2);
    let value = luma(albedo);
    let backdrop = vec3f(.79, .91, 1.0) * value;
    albedo = mix(albedo, backdrop, .40 + far * .43) * (1.0 - far * .19);
  }

  // 与 scene.wgsl 同一套分阶参数，保证动态实体和静态关卡看起来是同一束光打的
  let shadowEnd = toon.params0.x;
  let softness = toon.params0.z;
  let ndotl = clamp(dot(N, L), 0.0, 1.0);

  let litMask = toonStep(shadowEnd, softness, ndotl);
  let shadowCol = adjustSaturation(
    mix(albedo * toon.params0.w, srgbToLinear(toon.shadowTint.rgb), toon.params1.x),
    toon.params1.y
  );
  let litCol = adjustSaturation(albedo, toon.params1.z);
  var c = mix(shadowCol, litCol, litMask);

  let specMask = toonStep(toon.params0.y, softness, ndotl) * step(0.001, toon.params1.w);
  c = mix(c, mix(c, srgbToLinear(toon.specTint.rgb), toon.params1.w), specMask);

  let keyTerm = c * lights.keyColor.rgb * lights.keyDir.w;
  let fillTerm = hemisphereAmbient(
    N,
    lights.fillSky.rgb * lights.fillSky.a,
    lights.fillGround.rgb * lights.fillGround.a
  ) * albedo;
  let rimTermColor = lights.rim.rgb * (rimTerm(N, V, lights.rimParams.x, lights.rimParams.y) * lights.rim.a);
  let ambTerm = lights.ambient.rgb * lights.ambient.a * albedo;

  var pointTerm = vec3f(0.0);
  if (lights.pointColor.a > 0.001) {
    let toLight = lights.pointLight.xyz - in.worldPos;
    let dist = length(toLight);
    let range = max(0.001, lights.pointLight.w);
    let atten = clamp(1.0 - dist / range, 0.0, 1.0);
    let nl = clamp(dot(N, toLight / max(0.001, dist)), 0.0, 1.0);
    pointTerm = lights.pointColor.rgb * lights.pointColor.a * atten * atten * nl * albedo;
  }

  var color = applyLightWash(lights, in.worldPos, N, albedo, keyTerm + fillTerm + ambTerm + rimTermColor)
    + pointTerm + focusContribution(lights, in.worldPos, N, albedo, .55);
  if(lights.portraitLit.a > .001 && in.cap.a < -.5) {
    color = portraitPlanes(lights, in.worldPos, N, V, in.cap.xyz, false, albedo, color);
  }
  if(!omitTransientSurface) {
    color=burnSurface(color,N,V,in.local,in.effects.y);
    if (!skipInactiveImpact || in.effects.x != 0.0) {
      color=impactSurface(color,N,V,in.local,in.effects.x);
    }
  }
  color = applyFog(color, in.worldPos);

  // Share the comic halftone pass with the street, at half strength for silhouette
  // readability. The global post toggle still owns enablement; debug views stay clean.
  out.aux = vec4f(select(0.0, 0.5, toon.flags.x < 0.5), 0.0, 0.0, 0.0);
  out.hdr = vec4f(max(vec3f(0.0), color), in.alpha);
  return out;
}

@fragment
fn fs_outline(in : VSOut) -> FragOut {
  var out : FragOut;
  let ink = srgbToLinear(toon.inkColor.rgb);
  // 描边也要随实例淡出，否则末段只剩一圈黑边
  out.hdr = vec4f(applyFog(ink, in.worldPos), in.alpha);
  // aux.a = 描边 mask：后处理据此跳过 grading / 半调 / 暗角，与静态场景一致
  // aux.a 是后处理的「不透明 ink 豁免」标记。淡出中的实例（alpha<1）必须放弃该豁免，
  // 否则描边会以全强度 ink 盖住已经透明的主表面；alpha=1 的旧角色行为不变。
  out.aux = vec4f(0.0, 0.0, 0.0, select(1.0, 0.0, in.alpha < 0.999));
  return out;
}
`;
}

export function actorStreamShader(unit: boolean): string { return dynamicShader(true, unit, true); }

export const DYNAMIC_WGSL = dynamicShader(false);
export const DYNAMIC_INSTANCE_ATTRIBUTES_WGSL = dynamicShader(true);
export const DYNAMIC_PREDICATED_UNIT_WGSL = dynamicShader(true, true);
