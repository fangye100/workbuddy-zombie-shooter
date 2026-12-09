import { expect, it } from 'vitest';
import {
  DECAL_INSTANCE_FLOATS, DYNAMIC_INSTANCE_FLOATS, type CoreDynamicBatch,
} from '@aether/render';
import { frameClearance } from '../src/services/view-clearance';

const eye = [0, 0, 0];
const noMarks = new Float32Array();

it('近镜头动态实例按本帧位置、缩放和刚体基向量保护，忽略池中未提交的行', () => {
  const vertices = new Float32Array(15);
  vertices[1] = 1;
  const instances = new Float32Array(2 * DYNAMIC_INSTANCE_FLOATS);
  instances.set([0, 0, 3, 0, 1, 2, 1]);
  const batch: CoreDynamicBatch = {
    meshId: 'near', vertices, indices: new Uint32Array(), skin: null, instances, count: 1, outline: false,
  };
  expect(frameClearance(eye, 25, [batch], noMarks)).toBe(1);
  instances[2] = 40;
  expect(frameClearance(eye, 25, [batch], noMarks)).toBe(25);
  instances[2] = 3;
  instances[14] = 2;
  batch.rigid = Float32Array.of(1, 0, 0, 0, 0, 4, 0, 0, 0, 0, 1, 0);
  expect(frameClearance(eye, 25, [batch], noMarks)).toBe(0);
});

it('倾斜贴花按两根世界半轴保护，镜头进入覆盖范围时退回近景深度', () => {
  const marks = new Float32Array(DECAL_INSTANCE_FLOATS);
  marks.set([0, 0, 5, 0, 1, 0, 0, 0, 0, 1.2, 1.6]);
  expect(frameClearance(eye, 25, null, marks)).toBeCloseTo(2);
  expect(frameClearance([0, 0, 4], 25, null, marks)).toBe(0);
});
