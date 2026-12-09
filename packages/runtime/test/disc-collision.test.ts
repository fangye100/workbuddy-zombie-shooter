import { describe, expect, it } from 'vitest';
import { DiscCollisionWorld, discContactFraction, type DiscSolid } from '../src/disc-collision';
const bounds={minX:-10,minZ:-10,maxX:10,maxZ:10};
const box:DiscSolid={x:0,z:0,halfX:.05,halfZ:4,radius:0,shape:'box',enabled:true};
describe('连续圆盘静态碰撞',()=>{
  it('高速突扑在另一圆盘前停止，初始接触可以离开但不能继续深入',()=>{
    const f=discContactFraction(-4,0,4,0,.4,0,0,.35);
    expect(-4+8*f).toBeCloseTo(-.75,4);
    expect(discContactFraction(-.75,0,1,0,.4,0,0,.35)).toBe(0);
    expect(discContactFraction(-.75,0,-2,0,.4,0,0,.35)).toBe(1);
    expect(discContactFraction(-4,2,4,2,.4,0,0,.35)).toBe(1);
  });
  it('高速移动不能跨过薄墙，且沿墙滑动',()=>{
    const w=new DiscCollisionWorld(bounds,[box]),out={x:0,z:0};
    expect(w.move(-4,0,4,3,.3,out)).toBe(true);
    expect(out.x).toBeLessThanOrEqual(-.35);expect(out.z).toBeCloseTo(3,3);
    expect(w.canOccupy(out.x,out.z,.3)).toBe(true);
  });
  it('圆柱碰撞不使用大矩形替代，边界和完全重合起点显式修正',()=>{
    const w=new DiscCollisionWorld(bounds,[{...box,shape:'sphere',radius:1}]),out={x:0,z:0};
    expect(w.move(-4,0,4,0,.3,out)).toBe(true);expect(out.x).toBeLessThan(-1.29);
    expect(w.move(0,0,0,0,.3,out)).toBe(true);expect(w.canOccupy(out.x,out.z,.3)).toBe(true);
    expect(w.move(5,5,20,20,.3,out)).toBe(true);expect(out.x).toBeLessThanOrEqual(9.7);expect(out.z).toBeLessThanOrEqual(9.7);
    expect(w.canOccupy(NaN,0,.3)).toBe(false);
  });
  it('挤满的不可行位置返回失败，非法输入拒绝',()=>{
    const w=new DiscCollisionWorld(bounds,[{...box,halfX:10,halfZ:10}]),out={x:0,z:0};
    expect(w.move(0,0,1,1,.3,out)).toBe(false);expect(out).toEqual({x:0,z:0});
    expect(()=>w.move(0,0,NaN,0,.3,out)).toThrow();
    expect(()=>new DiscCollisionWorld({...bounds,maxX:-10},[])).toThrow();
  });
  it('局部候选与逐个障碍检测一致，含边界、长距离扫掠和途中启用的障碍', () => {
    const solids: DiscSolid[] = Array.from({ length: 36 }, (_, i) => ({
      ...box, x: i % 6 * 3 - 8, z: Math.floor(i / 6) * 3 - 8, halfZ: 1,
      shape: i % 2 ? 'box' : 'sphere', radius: .6, enabled: i % 4 !== 0,
    }));
    const indexed = new DiscCollisionWorld(bounds, solids, 1.5);
    const linear = new DiscCollisionWorld(bounds, solids);
    const actual = { x: 0, z: 0 }, expected = { ...actual };
    for (const enabled of [false, true]) {
      solids[0]!.enabled = enabled;
      for (let x = -10; x <= 10; x += .5) for (let z = -10; z <= 10; z += .5) {
        expect(indexed.canOccupy(x, z, .4)).toBe(linear.canOccupy(x, z, .4));
        for (const [dx, dz] of [[.16, .32], [6, -4], [0, 0]] as const) {
          expect(indexed.move(x, z, x+dx, z+dz, .4, actual)).toBe(linear.move(x, z, x+dx, z+dz, .4, expected));
          expect(actual).toEqual(expected);
        }
      }
    }
  });
  it('跨格短移仅检查附近障碍，初始去穿透跨出候选窗口后仍按原顺序处理', () => {
    let distantReads = 0;
    const distant = Array.from({ length: 32 }, () => ({
      ...box, x: -8, z: -8,
      get enabled() { distantReads++; return true; },
    }));
    const wall = { ...box, x: .5, halfX: .1 };
    const solids = [...distant, wall];
    const indexed = new DiscCollisionWorld(bounds, solids, 1);
    const out = { x: 0, z: 0 };
    distantReads = 0;
    expect(indexed.move(-.2, -.1, .4, .1, .2, out)).toBe(true);
    expect(out.x).toBeLessThan(.2);
    expect(distantReads).toBe(0);
    wall.enabled = false;
    expect(indexed.move(-.2, -.1, .4, .1, .2, out)).toBe(true);
    expect(out.x).toBeCloseTo(.4);

    // 第一堵墙会把圆盘推出起始窗口，第二堵墙必须在同一轮继续修正。
    const chain = [...distant, { ...box, halfX: 3 }, { ...box, x: 3.1, halfX: .4 }];
    const expected = { x: 0, z: 0 };
    const linear = new DiscCollisionWorld(bounds, chain);
    const grid = new DiscCollisionWorld(bounds, chain, 1);
    expect(linear.move(.1, 0, .1, 0, .2, expected)).toBe(true);
    expect(grid.move(.1, 0, .1, 0, .2, out)).toBe(true);
    expect(out.x).toBeGreaterThan(3.7);
    expect(out).toEqual(expected);
  });
  it('跨多格扫掠只访问附近障碍，门启闭、沿墙滑动和厘米级终点与完整扫描一致', () => {
    const area = { minX: -120, minZ: -120, maxX: 120, maxZ: 120 };
    const gate = { ...box, enabled: false };
    let distantReads = 0;
    const distant = Array.from({ length: 32 }, () => ({
      ...box, x: 90, z: 90,
      get enabled() { distantReads++; return true; },
    }));
    const indexed = new DiscCollisionWorld(area, [...distant, gate], 1.6);
    const linear = new DiscCollisionWorld(area, [...distant.map(s => ({ ...s })), gate]);
    distantReads = 0;
    for (const enabled of [false, true, false]) {
      gate.enabled = enabled;
      for (const radius of [.34, .55]) {
        const contact = gate.x - gate.halfX - radius;
        for (const targetX of [contact + .0099, contact + .0101, 9]) {
          const actual = { x: 0, z: 0 }, expected = { ...actual };
          expect(indexed.move(-12, -2, targetX, 2, radius, actual)).toBe(linear.move(-12, -2, targetX, 2, radius, expected));
          expect(actual).toEqual(expected);
          expect(Math.hypot(actual.x - targetX, actual.z - 2) < .01).toBe(!enabled || targetX < contact + .01);
        }
      }
    }
    expect(distantReads).toBe(0);
  });
  it('沿远坐标墙面滑动并存回 Float32 时不会积累微穿透',()=>{
    const w=new DiscCollisionWorld({minX:0,minZ:-20,maxX:80,maxZ:20},[{...box,x:40,z:11,halfX:.25,halfZ:9}]),out={x:0,z:0};
    let x=Math.fround(40.59),z=12;
    for(let i=0;i<100;i++) {
      expect(w.move(x,z,x-.000009,z+.01,.34,out)).toBe(true);
      x=Math.fround(out.x);z=Math.fround(out.z);
      expect(w.canOccupy(x,z,.34)).toBe(true);
    }
  });
});
