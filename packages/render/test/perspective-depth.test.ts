import { describe, expect, it } from 'vitest';
import { mat4, perspective } from '@aether/core';
import { perspectiveNear } from '../src/renderer-core';

describe('透视视口深度范围', () => {
  it('港湾总览可在 24 位深度中分辨相距 2 mm 的铺装与标线', () => {
    const distance = 435, aspect = 1.46, far = 670;
    const projection = mat4();
    perspective(projection, Math.PI / 4, aspect, perspectiveNear(distance, aspect, far, 350), far);
    const depth = (z: number) => Math.round((-projection[10]! + projection[14]! / z) * 0xffffff);
    expect(depth(distance) - depth(distance - .002)).toBeGreaterThan(1);
  });

  it('宽屏近裁面四角仍在净空内，贴近模型和未指定净空时沿用近景范围', () => {
    const aspect = 4, clearance = 3;
    const near = perspectiveNear(435, aspect, 670, clearance);
    const halfHeight = near * Math.tan(Math.PI / 8);
    expect(Math.hypot(near, halfHeight, halfHeight * aspect)).toBeLessThan(clearance);
    expect(perspectiveNear(435, aspect, 670, 0)).toBe(.1);
    expect(perspectiveNear(120, aspect, 200)).toBe(.1);
  });
});
