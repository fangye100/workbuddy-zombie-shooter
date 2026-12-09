/**
 * 绑定面板的数学核心：姿态拟合 → T-pose 反解 → LBS 权重。
 *
 * ── 这套数学要解决的那件事 ────────────────────────────────────────────────
 * 模型可能是 T-pose、A-pose、乃至攻击姿态。用户把 22 个 joint 拖到模型**实际解剖位置**
 * 上时，得到的是「当前姿态下」的关节坐标。这里必须把它拆成两类性质完全不同的数据：
 *
 *   ① 骨长  L_i = ‖p_i − p_parent(i)‖        → 模型真实肢体长度，**采纳**进 T-pose 骨架
 *   ② 姿态旋转 ΔR_i = rot(u_i^T → u_i^P)      → currentPose 与 T-pose 的**差值**
 *                                                 **绝不**进 T-pose 骨架
 *
 * 若把 ② 也写进骨架，bind/rest 就不是 T-pose 了：动画的初始值会被 A-pose 污染，
 * 播放时「当前值」相对「初始值」的增量全错。所以 ② 只能在 re-gen 时被**消耗掉**：
 *
 *   1. 用「当前姿态骨架」（含 ΔR）算 LBS 权重 w —— 此时骨架与模型真实肢体重合，权重才对；
 *   2. 用 ΔR 把网格**反解回 T-pose**：
 *        v_T = (Σ_k w_k · M_P_k · M_T_k⁻¹)⁻¹ · v_P
 *      （M_P = 当前姿态骨世界矩阵，M_T = 同骨长的 T-pose 骨世界矩阵）
 *   3. 产物：网格 = T-pose，骨架 = T-pose（只有采纳的骨长，旋转全清），
 *      inverseBind = M_T⁻¹，权重 = w。
 *
 * 结果 bind pose 是干净 T-pose；ΔR 全部落在网格反解里，不污染骨架初始值与动画当前值。
 *
 * 矩阵一律 **列主序 length-16**（glTF 约定）：m[col * 4 + row]。
 * 骨矩阵形如 T·R（刚体、无缩放），故求逆用转置法，比通用 4x4 求逆更稳。
 */

import {
  ARM_BONES,
  HUMANIK_BONES,
  HUMANIK_ORDER,
  MIRROR_PAIRS,
  isTipBone,
  tposeDirections,
  type Vec3,
} from './humanik-template';

/** 列主序 4x4 矩阵（length 16，glTF 约定） */
export type Mat4 = Float64Array;

// ─────────────────────────── 基础线性代数 ───────────────────────────

export function matIdentity(): Mat4 {
  const m = new Float64Array(16);
  m[0] = m[5] = m[10] = m[15] = 1;
  return m;
}

export function matTranslation(x: number, y: number, z: number): Mat4 {
  const m = matIdentity();
  m[12] = x;
  m[13] = y;
  m[14] = z;
  return m;
}

/** 列主序乘法：result = a · b */
export function matMul(a: Mat4, b: Mat4): Mat4 {
  const r = new Float64Array(16);
  for (let c = 0; c < 4; c++) {
    for (let row = 0; row < 4; row++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += a[k * 4 + row]! * b[c * 4 + k]!;
      r[c * 4 + row] = s;
    }
  }
  return r;
}

/**
 * 刚体矩阵求逆（T·R 形式，R 正交）。
 * M⁻¹ = Rᵀ·T(−t) —— 比通用伴随矩阵求逆数值更稳，也快得多。
 */
export function matInvertRigid(m: Mat4): Mat4 {
  const r = new Float64Array(16);
  // Rᵀ[r][c] = R[c][r] = m[r*4 + c]
  for (let c = 0; c < 3; c++) {
    for (let row = 0; row < 3; row++) {
      r[c * 4 + row] = m[row * 4 + c]!;
    }
  }
  const t = [m[12]!, m[13]!, m[14]!];
  for (let row = 0; row < 3; row++) {
    r[12 + row] = -(m[row * 4 + 0]! * t[0]! + m[row * 4 + 1]! * t[1]! + m[row * 4 + 2]! * t[2]!);
  }
  r[15] = 1;
  return r;
}

/** 点变换：p' = M · p（w=1） */
export function matPoint(m: Mat4, p: Vec3): [number, number, number] {
  const x = m[0]! * p[0] + m[4]! * p[1] + m[8]! * p[2] + m[12]!;
  const y = m[1]! * p[0] + m[5]! * p[1] + m[9]! * p[2] + m[13]!;
  const z = m[2]! * p[0] + m[6]! * p[1] + m[10]! * p[2] + m[14]!;
  return [x, y, z];
}

/** 四元数 xyzw（与 glTF / BVH 烘焙输出同序） */
export type Quat = [number, number, number, number];

/** 把单位向量 a 旋到单位向量 b 的最小旋转（四元数） */
export function quatFromUnitVectors(a: Vec3, b: Vec3): Quat {
  const ax = a[0], ay = a[1], az = a[2];
  const bx = b[0], by = b[1], bz = b[2];
  const dot = ax * bx + ay * by + az * bz;
  if (dot > 1 - 1e-8) return [0, 0, 0, 1];
  if (dot < -1 + 1e-8) {
    // 反向：任取一条垂直于 a 的轴，转 180°
    let px = 1, py = 0, pz = 0;
    if (Math.abs(ax) > 0.9) { px = 0; py = 1; pz = 0; }
    const cx = ay * pz - az * py;
    const cy = az * px - ax * pz;
    const cz = ax * py - ay * px;
    const n = Math.hypot(cx, cy, cz) || 1;
    return [cx / n, cy / n, cz / n, 0];
  }
  const cx = ay * bz - az * by;
  const cy = az * bx - ax * bz;
  const cz = ax * by - ay * bx;
  const w = 1 + dot;
  const n = Math.hypot(cx, cy, cz, w) || 1;
  return [cx / n, cy / n, cz / n, w / n];
}

export function quatMul(a: Quat, b: Quat): Quat {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

/** 四元数 → 列主序旋转矩阵 */
export function quatToMat(q: Quat): Mat4 {
  const [x, y, z, w] = q;
  const m = matIdentity();
  m[0] = 1 - 2 * (y * y + z * z);
  m[1] = 2 * (x * y + z * w);
  m[2] = 2 * (x * z - y * w);
  m[4] = 2 * (x * y - z * w);
  m[5] = 1 - 2 * (x * x + z * z);
  m[6] = 2 * (y * z + x * w);
  m[8] = 2 * (x * z + y * w);
  m[9] = 2 * (y * z - x * w);
  m[10] = 1 - 2 * (x * x + y * y);
  return m;
}

export function normalize3(v: Vec3): [number, number, number] {
  const n = Math.hypot(v[0], v[1], v[2]);
  return n > 1e-12 ? [v[0] / n, v[1] / n, v[2] / n] : [0, 0, 0];
}

// ─────────────────────────── 骨架几何 ───────────────────────────

export type JointPositions = Record<string, [number, number, number]>;

/**
 * 每根骨的「影响胶囊」= 骨 head → 其**第一个子骨**的 head；叶子骨退化为点。
 * 「第一个子骨」按 HUMANIK_ORDER 里出现的顺序取，与 Python 侧
 * `rig_humanik.bone_segments` 的 `child_of.setdefault` 规则一致 —— 两边必须同规则，
 * 否则离线 rig 与编辑器面板会算出两套权重。
 *
 * ⚠️ **tip 骨仍在输出里**（保持 `结果下标 == HUMANIK_ORDER 下标`，因为下游
 * `computeLbsWeights` 把这个下标直接当 glTF joint index 写进 `joints[]`）。
 * 是否参与 skin 由 `computeLbsWeights` 里的置零决定，不是靠这里过滤。
 * tip 作为「第一个子骨」出现在 Hand / ToeBase 之下，正是它们存在的意义：
 * 让原本退化成点的末端胶囊拿到长度。
 */
export function boneSegments(
  positions: JointPositions,
): Array<{ bone: string; a: [number, number, number]; b: [number, number, number] }> {
  const childOf: Record<string, string> = {};
  for (const name of HUMANIK_ORDER) {
    const p = HUMANIK_BONES[name]!.parent;
    if (p !== null && childOf[p] === undefined) childOf[p] = name;
  }
  return HUMANIK_ORDER.map((bone) => {
    const a = positions[bone]!;
    const c = childOf[bone];
    return { bone, a, b: c !== undefined ? positions[c]! : a };
  });
}

/** 顶点到线段 AB 的最短距离（t 夹在 [0,1]，即到线段而非直线） */
export function distToSegment(
  p: Vec3,
  a: Vec3,
  b: Vec3,
): number {
  const abx = b[0] - a[0], aby = b[1] - a[1], abz = b[2] - a[2];
  const len2 = abx * abx + aby * aby + abz * abz;
  let t = 0;
  if (len2 > 1e-12) {
    t = ((p[0] - a[0]) * abx + (p[1] - a[1]) * aby + (p[2] - a[2]) * abz) / len2;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
  }
  const dx = p[0] - (a[0] + t * abx);
  const dy = p[1] - (a[1] + t * aby);
  const dz = p[2] - (a[2] + t * abz);
  return Math.hypot(dx, dy, dz);
}

/**
 * A-pose 的**世界矩阵**（真含 45° 旋转），供 `reposeMesh` 把网格重姿态成 A-pose。
 *
 * 与 `humanik-template.aposeWorldPositions` 严格同源：整条手臂链绕肩做**同一个**
 * 世界 Z 轴 ±45° 刚性摆动（Left -45° / Right +45°）——
 *   - 位置：每根骨的偏移从**基准姿态的父骨**量取、旋转后累加（链式望远镜 =
 *     绕肩整体刚体摆 45°，不剪切）；
 *   - 旋转：手臂骨的 R_world = 那一次摆动（**不**沿链累乘——刚性摆动下链内
 *     相对旋转不变，累乘会变成 -90°/-135° 的过摆）；非手臂骨继承父骨旋转。
 *
 * 于是 Δ_k = M_A_k · M_P_k⁻¹ 在手臂链内是**精确刚体摆动**：落在关节上的顶点
 * 重姿态后精确落在 A-pose 关节上（2026-09-22 复审 N2 修复；旧实现返回的是纯
 * 平移矩阵，顶点只做逐骨平移剪切，指尖与骨架差 17.3cm）。
 */
export function aposeWorld(placed: JointPositions): Record<string, Mat4> {
  const out: Record<string, Mat4> = {};
  const aPos: JointPositions = {};
  for (const name of HUMANIK_ORDER) {
    const parent = HUMANIK_BONES[name]!.parent;
    if (parent === null) {
      const p = placed[name]!;
      aPos[name] = [p[0], p[1], p[2]];
      out[name] = matTranslation(p[0], p[1], p[2]);
      continue;
    }
    const isArm = ARM_BONES.has(name);
    const a = (name.startsWith('Left') ? -45 : 45) * Math.PI / 180;
    const c = Math.cos(a);
    const s = Math.sin(a);
    // 偏移从**基准父骨**量取（刚性摆动的定义；从 A-pose 父骨量取会逐节剪切）
    const bp = placed[parent]!;
    const p = placed[name]!;
    let ox = p[0] - bp[0];
    let oy = p[1] - bp[1];
    const oz = p[2] - bp[2];
    if (isArm) {
      const nx = c * ox - s * oy;
      const ny = s * ox + c * oy;
      ox = nx;
      oy = ny;
    }
    const pp = aPos[parent]!;
    const wp: [number, number, number] = [pp[0] + ox, pp[1] + oy, pp[2] + oz];
    aPos[name] = wp;
    // 旋转部分：手臂骨 = 那一次性摆动；非手臂骨 = 继承父骨（本模板里非手臂链恒单位）
    const rot: Mat4 = isArm
      ? (() => {
          const m = matIdentity();
          m[0] = c; m[1] = s; m[4] = -s; m[5] = c;
          return m;
        })()
      : (() => {
          // 取父矩阵的旋转部分（本模板非手臂链全为单位，但保持通用）
          const pm = out[parent]!;
          const m = matIdentity();
          for (let col = 0; col < 3; col++) {
            for (let row = 0; row < 3; row++) m[col * 4 + row] = pm[col * 4 + row]!;
          }
          return m;
        })();
    out[name] = matMul(matTranslation(wp[0], wp[1], wp[2]), rot);
  }
  return out;
}

export interface SkinWeights {
  /** 每顶点 4 个关节索引（Uint16Array，长度 4N） */
  joints: Uint16Array;
  /** 每顶点 4 个权重（Float32Array，长度 4N，已归一化 Σ=1） */
  weights: Float32Array;
}

/**
 * LBS 权重：**顶点到骨段最近距离 + 反距离衰减**，取 top-4 再归一化。
 * 这是 Python `rig_humanik.compute_lbs_weights` 的 TS 移植，参数默认值保持一致
 * （falloff=3.0 / eps=0.02 / maxInfluences=4）。
 *
 * 注意调用时机：应在**当前姿态**的骨架 + **当前姿态**的网格上调用 ——
 * 此时骨架与模型真实肢体重合，权重才分配到正确的骨上。
 *
 * ⚠️ **tip 骨恒 0 权重**（不参与 skin）：`segs[b].bone` 命中 `isTipBone()` 时
 * 权重直接置 0，它永远进不了 top-4。
 * 这里**不能**改用「过滤掉 tip 项再算」—— `joints[]` 里写的是 segs 下标，
 * 而它必须等于 `HUMANIK_ORDER` 的下标（glTF joint index），过滤会让整体错位。
 * 保留槽位、置零权重，是唯一既对齐索引又满足「tip 不参与 skin」的做法。
 *
 * ⚠️ **跨侧抢权重排除**（旧评审 §2.3）：`1/(d+eps)³` 在 d 小时爆炸，但对侧镜像骨
 * 仍能抢到千分之几的权重（左大腿中点的 RightUpLeg ≈ 0.8%）—— 大跨步时裆部/腋下
 * 穿插（糖纸效应）的成因之一。规则：每对镜像骨里，较远一侧若「既更远、又远得离谱」
 * （`d_far > max(2·d_near, d_near + 5cm)`）则权重置零。裆部正中这类**两侧都近**的
 * 顶点不满足条件、双侧照常保留 —— 排除的是纯跨侧偷权重，不是解剖上的双侧影响。
 */
export function computeLbsWeights(
  positions: Float32Array,
  vertexFloats: number,
  vertexCount: number,
  segs: Array<{ bone: string; a: Vec3; b: Vec3 }>,
  falloff = 3.0,
  eps = 0.02,
  maxInfluences = 4,
): SkinWeights {
  const joints = new Uint16Array(vertexCount * 4);
  const weights = new Float32Array(vertexCount * 4);
  const nBones = segs.length;
  const w = new Float64Array(nBones);
  const d = new Float64Array(nBones);
  const idx = new Int32Array(nBones);
  // 预先标记 tip：内层循环每顶点 × 每骨都会查，别在热路径里做 Set 查找
  const isTip = new Uint8Array(nBones);
  for (let b = 0; b < nBones; b++) isTip[b] = isTipBone(segs[b]!.bone) ? 1 : 0;
  // 镜像对的 seg 下标预算一次（MIRROR_PAIRS 是骨名对，顶点循环里不能每回 findIndex）
  const pairIdx: Array<readonly [number, number]> = [];
  for (const [l, r] of MIRROR_PAIRS) {
    const li = segs.findIndex((s) => s.bone === l);
    const ri = segs.findIndex((s) => s.bone === r);
    if (li >= 0 && ri >= 0) pairIdx.push([li, ri]);
  }
  // 跨侧排除阈值：远侧距离 > 近侧的 2 倍、且至少多出 5cm，才认定是「跨侧偷权重」
  const CROSS_SIDE_RATIO = 2;
  const CROSS_SIDE_GAP = 0.05;

  for (let i = 0; i < vertexCount; i++) {
    const o = i * vertexFloats;
    const p: Vec3 = [positions[o]!, positions[o + 1]!, positions[o + 2]!];
    for (let b = 0; b < nBones; b++) {
      idx[b] = b;
      if (isTip[b] === 1) { w[b] = 0; d[b] = Infinity; continue; }
      d[b] = distToSegment(p, segs[b]!.a, segs[b]!.b);
      w[b] = 1 / Math.pow(d[b]! + eps, falloff);
    }
    // 跨侧镜像骨排除：较远一侧「远得离谱」时置零（两侧都近的裆部/腋下不受影响）
    for (const [li, ri] of pairIdx) {
      const dl = d[li]!;
      const dr = d[ri]!;
      if (dl > dr && dl > Math.max(CROSS_SIDE_RATIO * dr, dr + CROSS_SIDE_GAP)) w[li] = 0;
      else if (dr > dl && dr > Math.max(CROSS_SIDE_RATIO * dl, dl + CROSS_SIDE_GAP)) w[ri] = 0;
    }
    // 取权重最大的 maxInfluences 个（nBones 很小，直接插入排序足够）
    for (let k = 0; k < maxInfluences; k++) {
      let best = k;
      for (let j = k + 1; j < nBones; j++) if (w[idx[j]!]! > w[idx[best]!]!) best = j;
      const t = idx[k]!; idx[k] = idx[best]!; idx[best] = t;
    }
    let sum = 0;
    for (let k = 0; k < maxInfluences; k++) sum += w[idx[k]!]!;
    const base = i * 4;
    if (sum <= 1e-12) {
      // 兜底：全近零 → 最近骨权重 1.0，杜绝零权重顶点（tip 同样排除，不给它兜底）
      let bd = Infinity, bj = 0;
      for (let b = 0; b < nBones; b++) {
        if (isTip[b] === 1) continue;
        if (d[b]! < bd) { bd = d[b]!; bj = b; }
      }
      joints[base] = bj;
      weights[base] = 1;
    } else {
      for (let k = 0; k < maxInfluences; k++) {
        joints[base + k] = idx[k]!;
        weights[base + k] = w[idx[k]!]! / sum;
      }
    }
  }
  return { joints, weights };
}

/**
 * 权重平滑的每顶点累加器容量：4 个自身骨 + 邻居贡献。
 * 平均度数 ~6 的流形网格，第一轮最多也就 ~28 个不同骨；64 足够，超出部分丢弃
 * （丢弃的是权重最小的骨，与 maxInfluences=4 的截断语义一致）。
 */
const SMOOTH_ACC_CAP = 64;

/**
 * 可选：按**坐标重合**焊接邻接（split-normal / 硬边拆点专用）。
 *
 * 描边风格模型的硬边处，同一位置会被拆成多个顶点（法线不同、索引不同），
 * 三角面邻接图在此断开 → 扩散过不去 → 裂缝两侧各跟各的骨，蒙皮撕裂。
 * 传了这个选项后，位置重合的顶点互为邻居，扩散得以跨过硬边。
 */
export interface SmoothWeldOptions {
  /** 顶点数组（引擎 stride 布局，位置在 offset 0..2） */
  positions: Float32Array;
  /** 每个顶点的 float 数（stride） */
  vertexFloats: number;
  /** 焊接量化精度（米，默认 0.1mm） */
  tolerance?: number;
}

/**
 * 皮肤权重平滑（**空间热力 / Laplacian 松弛**）。
 *
 * 胶囊算法（`computeLbsWeights`）按「顶点到骨段最近距离」分配影响，骨交界处的权重是
 * 硬切换的，蒙皮会出现棱角状撕裂。这里在网格邻接图上做几次 Jacobi 松弛：
 *
 *   w_i ← (1−λ)·w_i + λ·mean(w_邻居)
 *
 * 等价于对权重场做一次**热扩散**，把硬边"晕"开成平滑过渡。迭代 2 次、λ=0.5
 * 已是肉眼可见的改善。
 *
 * ⚠️ **必须按骨 id（joint index）聚合，绝不能按槽位 k 平均**（2026-09-08 修复，P0-1）。
 * 各顶点的 4 个槽位是**按它自己的权重降序**排的，所以顶点 i 的第 k 个槽位与邻居 j 的
 * 第 k 个槽位**不保证是同一根骨**。旧实现只对 `weights[k]` 做邻域平均、不碰 `joints`，
 * 于是在骨骼交界处：邻居槽位 1 的真实第二骨权重（如 40%）被灌进本顶点槽位 1 那个
 * w=0 的无关骨（稳定排序后恒为索引最小的 Hips/Spine/Spine1）→ 实测无关骨凭空拿到
 * **18.8%** 权重，画面上就是「关节周围一圈顶点把权重交给脊柱」。
 * 现在改成：把自身与所有邻居的 (boneId, weight) 展开成一个稀疏累加器，按 **boneId**
 * 汇总，再取 top-4 重新打包 —— 骨集合允许随扩散增长，但永远不会串到无关骨上。
 *
 * 邻接由三角面索引构建（每个顶点连它的三角面邻居），复杂度 O(迭代·顶点·平均度数)，
 * 对 ≤ 几万顶点的角色网格是毫秒级，只在 apply 时跑一次，不影响拖拽帧率。
 *
 * @param iterations 松弛迭代次数（默认 2）
 * @param lambda     扩散强度 0..1（默认 0.5；越大越糊）
 * @param weld       可选：按坐标重合焊接邻接（描边硬边模型请务必传）
 */
export function smoothSkinWeights(
  skin: SkinWeights,
  indices: Uint32Array,
  vertexCount: number,
  iterations = 2,
  lambda = 0.5,
  weld?: SmoothWeldOptions,
): SkinWeights {
  // ① 邻接：三角面索引
  const adj: number[][] = Array.from({ length: vertexCount }, () => []);
  for (let t = 0; t < indices.length; t += 3) {
    const a = indices[t]!;
    const b = indices[t + 1]!;
    const c = indices[t + 2]!;
    adj[a]!.push(b, c);
    adj[b]!.push(a, c);
    adj[c]!.push(a, b);
  }
  for (let i = 0; i < vertexCount; i++) {
    adj[i] = [...new Set(adj[i]!)];
  }

  // ② 焊接：位置重合但索引不同的顶点互为邻居（split-normal 硬边）
  if (weld !== undefined) {
    const { positions, vertexFloats } = weld;
    const q = 1 / (weld.tolerance ?? 1e-4);
    const groups = new Map<string, number[]>();
    for (let i = 0; i < vertexCount; i++) {
      const o = i * vertexFloats;
      const key =
        `${Math.round(positions[o]! * q)}_` +
        `${Math.round(positions[o + 1]! * q)}_` +
        `${Math.round(positions[o + 2]! * q)}`;
      const g = groups.get(key);
      if (g === undefined) groups.set(key, [i]);
      else g.push(i);
    }
    for (const g of groups.values()) {
      if (g.length < 2) continue; // 没被拆点，保持原邻接
      const merged = new Set<number>();
      for (const i of g) {
        for (const j of adj[i]!) merged.add(j);
      }
      for (const i of g) {
        const out: number[] = [];
        for (const j of merged) if (j !== i) out.push(j);
        for (const j of g) if (j !== i) out.push(j);
        adj[i] = out;
      }
    }
  }

  // ③ 逐顶点稀疏累加器（定长数组 + 线性探测，避免每顶点分配 Map）
  const key = new Int32Array(SMOOTH_ACC_CAP);
  const val = new Float64Array(SMOOTH_ACC_CAP);
  let n = 0;
  const put = (bone: number, w: number): void => {
    if (w <= 0) return; // 0 权重不占位：tip 骨恒 0，绝不会被扩散带进来
    for (let s = 0; s < n; s++) {
      if (key[s] === bone) {
        val[s] = val[s]! + w;
        return;
      }
    }
    if (n < SMOOTH_ACC_CAP) {
      key[n] = bone;
      val[n] = w;
      n++;
    }
  };

  let curJ = Uint16Array.from(skin.joints);
  let curW = Float32Array.from(skin.weights);
  let nextJ = new Uint16Array(vertexCount * 4);
  let nextW = new Float32Array(vertexCount * 4);

  for (let it = 0; it < iterations; it++) {
    for (let i = 0; i < vertexCount; i++) {
      const base = i * 4;
      const nb = adj[i]!;
      if (nb.length === 0) {
        for (let k = 0; k < 4; k++) {
          nextJ[base + k] = curJ[base + k]!;
          nextW[base + k] = curW[base + k]!;
        }
        continue;
      }
      n = 0;
      for (let k = 0; k < 4; k++) put(curJ[base + k]!, (1 - lambda) * curW[base + k]!);
      const share = lambda / nb.length;
      for (const j of nb) {
        const ob = j * 4;
        for (let k = 0; k < 4; k++) put(curJ[ob + k]!, share * curW[ob + k]!);
      }
      if (n === 0) {
        for (let k = 0; k < 4; k++) {
          nextJ[base + k] = curJ[base + k]!;
          nextW[base + k] = curW[base + k]!;
        }
        continue;
      }
      // top-4（n 很小，选择排序足够）
      const take = n < 4 ? n : 4;
      for (let k = 0; k < take; k++) {
        let best = k;
        for (let s = k + 1; s < n; s++) if (val[s]! > val[best]!) best = s;
        const tk = key[k]!;
        const tv = val[k]!;
        key[k] = key[best]!;
        val[k] = val[best]!;
        key[best] = tk;
        val[best] = tv;
      }
      // 归一化（Σ=1），保持 LBS 正确
      let sum = 0;
      for (let k = 0; k < take; k++) sum += val[k]!;
      for (let k = 0; k < 4; k++) {
        if (k < take && sum > 1e-12) {
          nextJ[base + k] = key[k]!;
          nextW[base + k] = val[k]! / sum;
        } else {
          // 空槽位：沿用主骨 + 权重 0，不引入任何无关骨的真实权重
          nextJ[base + k] = key[0]!;
          nextW[base + k] = 0;
        }
      }
    }
    const tj = curJ;
    curJ = nextJ;
    nextJ = tj;
    const tw = curW;
    curW = nextW;
    nextW = tw;
  }

  return { joints: curJ, weights: curW };
}

// ─────────────────────────── 权重诊断 ───────────────────────────

/**
 * 权重质量数字（旧评审 §2.7：技美用数字工作，不是用眼睛猜）。
 * 由 `computeSkinDiagnostics` 从任意一份 SkinWeights 算出，面板诊断条常驻显示；
 * 纯函数、不碰 DOM，单测可直接锁。
 */
export interface SkinDiagnostics {
  /** 至少影响一个顶点（w>0）的骨数 */
  usedBones: number;
  /** 四槽权重全 0 的顶点数（应为 0：两套权重算法都有兜底，非 0 就是回归） */
  zeroWeightVerts: number;
  /** 用满 4 个影响槽的顶点数（top-4 截断压力指示；多 = 关节区影响挤占严重） */
  fullInfluenceVerts: number;
  /** 每骨统计（只列 w>0 的骨，按 HUMANIK_ORDER 序）：影响顶点数 / 平均 / 最大权重 */
  perBone: Array<{ bone: string; verts: number; mean: number; max: number }>;
}

export function computeSkinDiagnostics(
  skin: SkinWeights,
  vertexCount: number,
): SkinDiagnostics {
  const nBones = HUMANIK_ORDER.length;
  const cnt = new Float64Array(nBones);
  const sum = new Float64Array(nBones);
  const mx = new Float64Array(nBones);
  let zeroWeightVerts = 0;
  let fullInfluenceVerts = 0;
  for (let i = 0; i < vertexCount; i++) {
    const base = i * 4;
    let rowSum = 0;
    for (let k = 0; k < 4; k++) rowSum += skin.weights[base + k]!;
    if (rowSum <= 1e-12) zeroWeightVerts++;
    // 按骨 id 去重：同一根骨占两个槽位（手工拼的 skin 可能出现）时，
    // 「影响顶点数」只算一次、权重合并 —— 否则顶点数会被槽位数撑大
    const ub = [-1, -1, -1, -1];
    const uw = [0, 0, 0, 0];
    let un = 0;
    for (let k = 0; k < 4; k++) {
      const w = skin.weights[base + k]!;
      if (w <= 0) continue;
      const b = skin.joints[base + k]!;
      let found = -1;
      for (let u = 0; u < un; u++) if (ub[u] === b) { found = u; break; }
      if (found >= 0) {
        uw[found] = uw[found]! + w;
      } else {
        ub[un] = b;
        uw[un] = w;
        un++;
      }
    }
    if (un >= 4) fullInfluenceVerts++;
    for (let u = 0; u < un; u++) {
      const b = ub[u]!;
      const w = uw[u]!;
      cnt[b] = cnt[b]! + 1;
      sum[b] = sum[b]! + w;
      if (w > mx[b]!) mx[b] = w;
    }
  }
  const perBone: SkinDiagnostics['perBone'] = [];
  let usedBones = 0;
  for (let b = 0; b < nBones; b++) {
    if (cnt[b]! <= 0) continue;
    usedBones++;
    perBone.push({
      bone: HUMANIK_ORDER[b]!,
      verts: cnt[b]!,
      mean: sum[b]! / cnt[b]!,
      max: mx[b]!,
    });
  }
  return { usedBones, zeroWeightVerts, fullInfluenceVerts, perBone };
}

// ─────────────────────────── 姿态拟合与反解 ───────────────────────────

export interface FitResult {
  /** 采纳的骨长（米），键 = 骨名 */
  lengths: Record<string, number>;
  /** 每骨的姿态旋转 ΔR（四元数 xyzw）= currentPose 与 T-pose 的差值，**不进 T-pose 骨架 */
  poseRotations: Record<string, Quat>;
  /** 当前姿态的骨世界矩阵 M_P（朝向本骨的蒙皮骨段，不累乘世界空间测量值） */
  posedWorld: Record<string, Mat4>;
  /** 重建的 T-pose 骨世界矩阵 M_T（只有采纳骨长，旋转为 identity） */
  tposeWorld: Record<string, Mat4>;
  /** T-pose 关节坐标（重建后） */
  tposePositions: JointPositions;
}

/**
 * 由用户摆放的关节坐标，拆出「骨长」与「姿态旋转」，并同时重建 T-pose。
 *
 * @param placed 用户在正/侧视图拖出来的关节坐标（模型 local 空间，Y-up）
 */
export function fitSkeleton(placed: JointPositions): FitResult {
  const dirs = tposeDirections();
  const lengths: Record<string, number> = {};
  const poseRotations: Record<string, Quat> = {};

  // ① 骨长 = 实际摆放的两点距离；② ΔR = T-pose 朝向 → 实际朝向
  for (const name of HUMANIK_ORDER) {
    const parent = HUMANIK_BONES[name]!.parent;
    if (parent === null) {
      lengths[name] = 0;
      poseRotations[name] = [0, 0, 0, 1];
      continue;
    }
    const a = placed[parent]!, b = placed[name]!;
    const d: [number, number, number] = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    lengths[name] = Math.hypot(d[0], d[1], d[2]);
    const actual = normalize3(d);
    const canonical = dirs[name]!;
    poseRotations[name] = quatFromUnitVectors(canonical, actual);
  }

  // Skin weights belong to joint → first child (boneSegments), not parent → joint.
  // Directions measured from placed positions already live in world space. Multiplying
  // them down the hierarchy applies the same bend again at each descendant (a rigid
  // 45° arm becomes 45°/90°/135°). Fit each skin segment directly instead.
  // Keep the incoming poseRotations above for existing joint-offset diagnostics.
  const childOf: Record<string, string> = {};
  for (const name of HUMANIK_ORDER) {
    const parent = HUMANIK_BONES[name]!.parent;
    if (parent !== null && childOf[parent] === undefined) childOf[parent] = name;
  }
  const rotWorld: Record<string, Quat> = {};
  const posedWorld: Record<string, Mat4> = {};
  for (const name of HUMANIK_ORDER) {
    const parent = HUMANIK_BONES[name]!.parent;
    const child = childOf[name];
    if (child === undefined) {
      // Tips have no skin volume; inherit the terminal segment's frame.
      rotWorld[name] = parent === null ? [0, 0, 0, 1] : rotWorld[parent]!;
    } else {
      const a = placed[name]!, b = placed[child]!;
      const d = normalize3([b[0] - a[0], b[1] - a[1], b[2] - a[2]]);
      rotWorld[name] = Math.hypot(...d) < 1e-12
        ? (parent === null ? [0, 0, 0, 1] : rotWorld[parent]!)
        : quatFromUnitVectors(dirs[child]!, d);
    }
    const p = placed[name]!;
    posedWorld[name] = matMul(matTranslation(p[0], p[1], p[2]), quatToMat(rotWorld[name]!));
  }

  // T-pose 世界矩阵：根沿用用户摆放的 Hips 位置，其余 = 父 + 标准朝向 × 采纳骨长
  // 旋转恒为 identity —— 这就是「ΔR 不进 T-pose 骨架」的落点
  const tposePositions: JointPositions = {};
  const tposeWorld: Record<string, Mat4> = {};
  for (const name of HUMANIK_ORDER) {
    const parent = HUMANIK_BONES[name]!.parent;
    if (parent === null) {
      tposePositions[name] = [placed[name]![0], placed[name]![1], placed[name]![2]];
    } else {
      const pp = tposePositions[parent]!;
      const u = dirs[name]!;
      const L = lengths[name]!;
      tposePositions[name] = [pp[0] + u[0] * L, pp[1] + u[1] * L, pp[2] + u[2] * L];
    }
    const p = tposePositions[name]!;
    tposeWorld[name] = matTranslation(p[0], p[1], p[2]);
  }

  return { lengths, poseRotations, posedWorld, tposeWorld, tposePositions };
}

/**
 * 把网格从一个姿态重姿态到另一个姿态（刚性骨变换按权重混合，业界 pose-space 标准做法）。
 *
 *   v' = Σ_k w_k · M_to_k · M_from_k⁻¹ · v
 *
 * @param fromWorld 源姿态每骨世界矩阵（如当前姿态 posedWorld）
 * @param toWorld   目标姿态每骨世界矩阵（如 T-pose / A-pose 世界矩阵）
 * @param normalOffset 可选：顶点布局里法线的 float 偏移（引擎布局 = 3）。
 *    传入时法线同步按 Δ 的线性部分（纯刚体旋转，逆转置 = 自身）旋转并归一化，
 *    否则法线保持原样。面板的 A-pose 和测试姿态预览用它。
 */
export function reposeMesh(
  positions: Float32Array,
  vertexFloats: number,
  vertexCount: number,
  skin: SkinWeights,
  fromWorld: Record<string, Mat4>,
  toWorld: Record<string, Mat4>,
  normalOffset?: number,
): Float32Array<ArrayBuffer> {
  const order = HUMANIK_ORDER;
  // 预算每骨的 Δ_k = M_to_k · M_from_k⁻¹，避免逐顶点重复求逆
  const delta: Mat4[] = order.map(
    (name) => matMul(toWorld[name]!, matInvertRigid(fromWorld[name]!)),
  );
  const out = new Float32Array(positions.length);
  out.set(positions);

  for (let i = 0; i < vertexCount; i++) {
    const o = i * vertexFloats;
    const px = positions[o]!, py = positions[o + 1]!, pz = positions[o + 2]!;
    let x = 0, y = 0, z = 0;
    for (let k = 0; k < 4; k++) {
      const w = skin.weights[i * 4 + k]!;
      if (w <= 0) continue;
      const m = delta[skin.joints[i * 4 + k]!]!;
      x += w * (m[0]! * px + m[4]! * py + m[8]! * pz + m[12]!);
      y += w * (m[1]! * px + m[5]! * py + m[9]! * pz + m[13]!);
      z += w * (m[2]! * px + m[6]! * py + m[10]! * pz + m[14]!);
    }
    out[o] = x;
    out[o + 1] = y;
    out[o + 2] = z;
    if (normalOffset !== undefined) {
      const nx = positions[o + normalOffset]!;
      const ny = positions[o + normalOffset + 1]!;
      const nz = positions[o + normalOffset + 2]!;
      let rx = 0, ry = 0, rz = 0;
      for (let k = 0; k < 4; k++) {
        const w = skin.weights[i * 4 + k]!;
        if (w <= 0) continue;
        const m = delta[skin.joints[i * 4 + k]!]!;
        rx += w * (m[0]! * nx + m[4]! * ny + m[8]! * nz);
        ry += w * (m[1]! * nx + m[5]! * ny + m[9]! * nz);
        rz += w * (m[2]! * nx + m[6]! * ny + m[10]! * nz);
      }
      const nl = Math.hypot(rx, ry, rz);
      if (nl > 1e-12) {
        out[o + normalOffset] = rx / nl;
        out[o + normalOffset + 1] = ry / nl;
        out[o + normalOffset + 2] = rz / nl;
      }
    }
  }
  return out;
}

const AFFINE_ELEMENTS = [0, 1, 2, 4, 5, 6, 8, 9, 10, 12, 13, 14] as const;

function blendSkinMatrix(out: Mat4, matrices: readonly Mat4[], skin: SkinWeights, slot: number): boolean {
  out.fill(0);
  let weighted = false;
  for (let k = slot; k < slot + 4; k++) {
    const weight = skin.weights[k]!;
    if (weight <= 0) continue;
    const matrix = matrices[skin.joints[k]!]!;
    for (const i of AFFINE_ELEMENTS) out[i] = out[i]! + weight * matrix[i]!;
    weighted = true;
  }
  return weighted;
}

/** 用余子式衡量逆矩阵的放大率，近奇异时由调用方选择有界近似。 */
function invertSkinMatrix(out: Mat4, m: Mat4): boolean {
  const a = m[0]!, b = m[1]!, c = m[2]!;
  const d = m[4]!, e = m[5]!, f = m[6]!;
  const g = m[8]!, h = m[9]!, i = m[10]!;
  const c00 = e * i - f * h, c10 = c * h - b * i, c20 = b * f - c * e;
  const c01 = f * g - d * i, c11 = a * i - c * g, c21 = c * d - a * f;
  const c02 = d * h - e * g, c12 = b * g - a * h, c22 = a * e - b * d;
  const det = a * c00 + b * c01 + c * c02;
  const maxCofactor = Math.max(
    Math.abs(c00), Math.abs(c10), Math.abs(c20),
    Math.abs(c01), Math.abs(c11), Math.abs(c21),
    Math.abs(c02), Math.abs(c12), Math.abs(c22),
  );
  // 限制逆矩阵单个系数的幅度；混合 180° 相反旋转可使一个或多个方向塌缩。
  if (Math.abs(det) <= 1e-2 * maxCofactor) return false;
  out[0] = c00 / det; out[1] = c10 / det; out[2] = c20 / det;
  out[4] = c01 / det; out[5] = c11 / det; out[6] = c21 / det;
  out[8] = c02 / det; out[9] = c12 / det; out[10] = c22 / det;
  const x = m[12]!, y = m[13]!, z = m[14]!;
  out[12] = -(out[0]! * x + out[4]! * y + out[8]! * z);
  out[13] = -(out[1]! * x + out[5]! * y + out[9]! * z);
  out[14] = -(out[2]! * x + out[6]! * y + out[10]! * z);
  return true;
}

/**
 * 反解 T-pose：先混合从 T 到当前姿态的骨矩阵，再按顶点求逆。
 * 渲染蒙皮也用该混合矩阵的线性部分推进法线和描边方向，因此反解方向复用同一个逆矩阵。
 */
export function unposeMesh(
  positions: Float32Array,
  vertexFloats: number,
  vertexCount: number,
  skin: SkinWeights,
  fit: FitResult,
  normalOffsets: readonly number[] = [],
): { vertices: Float32Array<ArrayBuffer>; approximateVertices: number } {
  const forward = HUMANIK_ORDER.map(name => matMul(fit.posedWorld[name]!, matInvertRigid(fit.tposeWorld[name]!)));
  const rigidInverses = forward.map(matInvertRigid);
  const blended = matIdentity();
  const inverse = matIdentity();
  const vertices = new Float32Array(positions);
  let approximateVertices = 0;

  for (let vertex = 0; vertex < vertexCount; vertex++) {
    const slot = vertex * 4;
    if (!blendSkinMatrix(blended, forward, skin, slot)) continue;
    if (!invertSkinMatrix(inverse, blended)) {
      // 仍使用同一组权重。逐骨逆变换的混合避免顶点沿塌缩方向被大幅拉远。
      blendSkinMatrix(inverse, rigidInverses, skin, slot);
      approximateVertices++;
    }
    const offset = vertex * vertexFloats;
    vertices.set(matPoint(inverse, [positions[offset]!, positions[offset + 1]!, positions[offset + 2]!]), offset);
    for (const normalOffset of normalOffsets) {
      const n = offset + normalOffset;
      const x = positions[n]!, y = positions[n + 1]!, z = positions[n + 2]!;
      const nx = inverse[0]! * x + inverse[4]! * y + inverse[8]! * z;
      const ny = inverse[1]! * x + inverse[5]! * y + inverse[9]! * z;
      const nz = inverse[2]! * x + inverse[6]! * y + inverse[10]! * z;
      const length = Math.hypot(nx, ny, nz);
      if (length <= 1e-12) continue;
      vertices[n] = nx / length;
      vertices[n + 1] = ny / length;
      vertices[n + 2] = nz / length;
    }
  }
  return { vertices, approximateVertices };
}
