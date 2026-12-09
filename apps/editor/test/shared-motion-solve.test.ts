import { describe, expect, it } from 'vitest';
import { createSkinState, evalJointMatrices, sampleAnimationPose } from '@aether/render';
import { createDefaultAssetMeta, type RetargetCalibration, type SharedMotionClip } from '@aether/scene';
import { tposeWorldPositions } from '../src/services/binding/humanik-template';
import { RetargetSession, skeletonFromFitPositions } from '../src/services/binding/retarget-session';
import { solveSharedMotion } from '../src/services/shared-motion-solve';
import { buildBvhText } from './motion-retarget/fixture';

const text = buildBvhText({
  unit: 'm', frames: 10,
  rootPos: (frame) => [4 * frame, 100 + 2 * frame, frame],
  rot: (frame, joint) => joint === 'LeftArm' ? [0, 0, 8 * frame] : [0, 0, 0],
});
const sourceMeta = createDefaultAssetMeta('as_motion_test', 'bvh');
const config: SharedMotionClip = {
  source: { path: 'assets/motion/test.bvh', guid: sourceMeta.guid },
  rootPolicy: 'trajectory', loop: false,
};

describe('共享动作的播放轨道', () => {
  it('插入辅助关节的 BVH 保留整套标准骨的动作', async () => {
    const sk = skeletonFromFitPositions(tposeWorldPositions());
    const withTwist = text.replace('JOINT LeftForeArm', 'JOINT LeftArmTwist\n{\nOFFSET 0 0 0\nCHANNELS 0\n}\nJOINT LeftForeArm');
    const { clips } = await solveSharedMotion({ sk, key: 'mapping', meta: null, sources: [
      { state: 'base', config, text, sourceMeta },
      { state: 'twist', config, text: withTwist, sourceMeta },
    ] }, { solves: 0 });
    expect(clips[1]!.tracks).toEqual(clips[0]!.tracks);
  });

  it.each([.2, .215])('固定姿态 %s 秒与正常播放同一时刻一致', async (poseAtS) => {
    const sk = skeletonFromFitPositions(tposeWorldPositions());
    const result = await solveSharedMotion({ sk, key: 'pose', meta: null, sources: [
      { state: 'full', config, text, sourceMeta },
      { state: 'fixed', config: { ...config, poseAtS }, text, sourceMeta },
    ] }, { solves: 0 });
    const playback = createSkinState(sk, result.clips);
    const prior = sampleAnimationPose({ ...playback, time: 5 / 30 });
    const expected = sampleAnimationPose({ ...playback, time: poseAtS });
    const fixed = sampleAnimationPose({ ...playback, clip: 1, time: .5 });
    const arm = sk.joints[sk.jointNames.indexOf('LeftArm')]!;
    expect(Math.abs(expected[arm]!.r[2] - prior[arm]!.r[2])).toBeGreaterThan(.01);
    expect(fixed[arm]!.r[2]).toBeCloseTo(expected[arm]!.r[2], 6);
    for (let node = 0; node < sk.locals.length; node++) {
      for (let i = 0; i < 4; i++) expect(fixed[node]!.r[i]).toBeCloseTo(expected[node]!.r[i]!, 6);
      for (let i = 0; i < 3; i++) expect(fixed[node]!.t[i]).toBeCloseTo(expected[node]!.t[i]!, 6);
    }
  });

  it.each([false, true])('厘米 Z-up 骨架和旋转容器的播放 FK 与规范解一致，原地=%s', async (inPlace) => {
    const sk = skeletonFromFitPositions(tposeWorldPositions());
    const hips = sk.joints[sk.jointNames.indexOf('Hips')]!;
    const container = sk.locals.length;
    const h = sk.locals[hips]!.t[1];
    // 规范米制下容器绕 Z 转 90°，局部 TRS 抵消旋转及 2 倍父缩放，保留模板的世界 rest 姿态。
    sk.locals[hips]!.t = [h, .2, .1];
    sk.locals[hips]!.r = [0, 0, -Math.SQRT1_2, Math.SQRT1_2];
    for (const node of sk.joints) sk.locals[node]!.t = sk.locals[node]!.t.map((v) => v / 2) as [number, number, number];
    sk.locals.push({ t: [.2, 0, -.1], r: [0, 0, Math.SQRT1_2, Math.SQRT1_2], s: [2, 2, 2] });
    sk.parent.push(-1);
    sk.parent[hips] = container;
    sk.roots = [container];
    // 把目标数据改写为 Z-up 厘米制。渲染导入矩阵将实际 FK 恢复为 Y-up 米制。
    const unit = .01;
    for (const local of sk.locals) {
      const [x, y, z] = local.t, [qx, qy, qz, qw] = local.r;
      local.t = [x / unit, -z / unit, y / unit];
      local.r = [qx, -qz, qy, qw];
    }
    sk.normalization = new Float32Array([unit, 0, 0, 0, 0, 0, -unit, 0, 0, unit, 0, 0, 0, 0, 0, 1]);
    const calibration: RetargetCalibration = {
      schemaVersion: 1, side: 'target', rotationBaseline: 'direction', markers: {},
      pelvisHeightM: h, unitScale: unit, upAxis: 'z',
      supportPlane: { origin: [0, 0, 0], normal: [0, 1, 0], source: 'declared', confidence: 1 },
    };
    const session = new RetargetSession({
      read: async () => ({ ok: false, json: null }), patch: async () => ({ ok: false }),
    });
    expect(session.loadSourceBvh(text, 'walk', { unitScale: 1, forceUpAxis: 1 }).ok).toBe(true);
    expect(session.setTarget({ skeleton: sk, name: 'cm Armature' }).ok).toBe(true);
    expect(session.setTargetCalibration(calibration).ok).toBe(true);
    session.updateRecipeSettings({ spaceMode: 'normalize-gait' });
    const solved = session.solve().clip!;
    const meta = { ...createDefaultAssetMeta('as_centimeter_target', 'gltf'), retarget: { calibration, recipe: null } };
    const { clips } = await solveSharedMotion({ sk, key: 'cm', meta, sources: [
      { state: 'walk', config: { ...config, rootPolicy: inPlace ? 'in-place' : 'trajectory' }, text, sourceMeta },
    ] }, { solves: 0 });
    expect(clips[0]!.tracks.every((track) => track.values.every(Number.isFinite))).toBe(true);
    expect(solved.frames.at(-1)!.bonePos.Hips![1] - solved.frames[0]!.bonePos.Hips![1]).toBeGreaterThan(.1);
    expect(solved.frames.at(-1)!.bonePos.Hips![0] - solved.frames[0]!.bonePos.Hips![0]).toBeGreaterThan(.2);
    const frameOutput = { frameStamp: 1, nodes: sk.joints, matrices: new Map<number, Float32Array<ArrayBuffer>>(), stamp: 0 };
    const out = new Float32Array((sk.joints.length + 1) * 16);
    const playback = createSkinState(sk, clips);
    for (const frame of solved.frames) {
      playback.time = frame.t;
      evalJointMatrices(playback, out, frameOutput);
      for (const [index, name] of sk.jointNames.entries()) {
        const solvedPosition = frame.bonePos[name!]!;
        const initialHips = solved.frames[0]!.bonePos.Hips!;
        const frameHips = frame.bonePos.Hips!;
        const matrix = frameOutput.matrices.get(sk.joints[index]!)!;
        expect(matrix.every(Number.isFinite)).toBe(true);
        for (let axis = 0; axis < 3; axis++) {
          const horizontalCorrection = inPlace && axis !== 1 ? initialHips[axis]! - frameHips[axis]! : 0;
          expect(matrix[12 + axis]).toBeCloseTo(solvedPosition[axis]! + horizontalCorrection, 5);
        }
      }
    }
  });
});
