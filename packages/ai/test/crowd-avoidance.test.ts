import { describe, expect, it, vi } from 'vitest';
import { createAvoidanceBuffers, PredictiveCrowdSolver, type AvoidanceOptions } from '../src/crowd-avoidance';
import { CrowdContactCandidates } from '../src/crowd-contact-candidates';
import { FlowField, FlowFieldIntegrator, SpatialHash, UNREACHABLE } from '../src/navigation';
const options:AvoidanceOptions={maxNeighbors:12,timeHorizonSec:1,skinM:.02,acceleration:100,collisionIterations:6,stuckWindowSec:.2,stuckProgressRatio:.2};
function setup(count=2, stableContactGeometry=false, bufferLength=count) {
  const b=createAvoidanceBuffers(bufferLength),s=new PredictiveCrowdSolver(-20,-20,20,20,1,count,{stableContactGeometry});b.count=count;
  for(let i=0;i<count;i++){b.ids[i]=i;b.generation[i]=1;b.radius[i]=.3;b.maxSpeed[i]=2;b.movable[i]=1;b.maxY[i]=2;}
  return {b,s};
}
describe('预测避让与群体接触',()=>{
  it('相距大于旧九宫格范围时提前让步，而非碰撞后推开',()=>{
    const {b,s}=setup();b.x[0]=-2;b.x[1]=2;b.vx[0]=2;b.vx[1]=-2;b.preferredX[0]=2;b.preferredX[1]=-2;
    s.solve(b,options,1/30);
    expect(s.snapshot().velocityConstraints).toBe(2);
    expect(Math.hypot(b.outX[0]!-2,b.outZ[0]!)).toBeGreaterThan(.01);
    expect(Math.hypot(b.nextX[0]!-b.nextX[1]!,b.nextZ[0]!-b.nextZ[1]!)).toBeGreaterThan(.62);
  });
  it('不移动的角色仍占位，避让承担全部责任',()=>{
    const {b,s}=setup();b.x[0]=-.5;b.movable[1]=0;b.preferredX[0]=2;b.vx[0]=2;
    s.solve(b,options,1/30);
    expect(b.nextX[1]).toBe(0);expect(b.nextZ[1]).toBe(0);
    expect(Math.hypot(b.nextX[0]!,b.nextZ[0]!)).toBeGreaterThanOrEqual(.619);
    expect(s.snapshot().moving).toBe(1);
  });
  it('完全重合确定性分开，速度有限，按高度/层过滤',()=>{
    const a=setup(),c=setup();
    a.s.solve(a.b,options,1/30);c.s.solve(c.b,options,1/30);
    expect(Array.from(a.b.nextX)).toEqual(Array.from(c.b.nextX));
    expect(Math.hypot(a.b.nextX[0]!-a.b.nextX[1]!,a.b.nextZ[0]!-a.b.nextZ[1]!)).toBeGreaterThan(.619);
    expect(Math.hypot(a.b.outX[0]!,a.b.outZ[0]!)).toBeLessThanOrEqual(2.00001);
    const d=setup();d.b.minY[1]=3;d.b.maxY[1]=5;d.s.solve(d.b,options,1/30);
    expect(d.s.snapshot().velocityConstraints).toBe(0);expect(d.s.snapshot().residualOverlapPairs).toBe(0);
  });
  it('邻居按最近距离排序，不依赖桶内首批枚举',()=>{
    const {b,s}=setup(4);b.x[0]=0;b.x[1]=2.5;b.x[2]=.5;b.x[3]=3;b.movable.fill(0);b.movable[0]=1;b.preferredX[0]=2;
    s.solve(b,{...options,maxNeighbors:1},1/30);
    expect(b.outX[0]).toBeLessThanOrEqual(0);
  });
  it('导航边界外的重叠仍参与避让和接触',()=>{
    const {b,s}=setup();b.x[0]=-25;b.x[1]=-24.75;
    s.solve(b,options,1/30);
    expect(s.snapshot().velocityConstraints).toBe(2);
    expect(Math.hypot(b.nextX[0]!-b.nextX[1]!,b.nextZ[0]!-b.nextZ[1]!)).toBeGreaterThan(.619);
    const blocked={move:()=>false};s.solve(b,options,1/30,blocked);
    expect(s.snapshot().residualOverlapPairs).toBe(1);
  });
  it('稳定身份的停滞历史不随打包下标变化，槽位复用清空历史',()=>{
    const {b,s}=setup();b.x[0]=-2;b.x[1]=2;b.preferredX.fill(1);
    const blocked={move:()=>false};s.solve(b,options,.1,blocked);
    // 同一实体改为只装在 packed[0]；另一个实体死亡。
    b.count=1;b.ids[0]=1;b.x[0]=2;s.solve(b,options,.1,blocked);s.solve(b,options,.1,blocked);
    expect(b.stuck[0]).toBe(1);
    b.generation[0]=2;s.solve(b,options,.1,blocked);expect(b.stuck[0]).toBe(0);
    s.reset();s.solve(b,options,.1,blocked);expect(b.stuck[0]).toBe(0);
  });
  it('容量和非法数据不静默截断',()=>{
    const {b,s}=setup();b.count=3;expect(()=>s.solve(b,options,.1)).toThrow();
    b.count=2;b.x[0]=NaN;expect(()=>s.solve(b,options,.1)).toThrow();
    b.x[0]=0;b.ids[1]=0;expect(()=>s.solve(b,options,.1)).toThrow('Duplicate crowd identity');
    const h=new SpatialHash(-5,-5,5,5,1,2);h.build(new Float32Array(2),new Float32Array(2),2);
    expect(()=>h.queryRange(0,0,1,new Int32Array(1))).toThrow();
  });
  it('环形桶剪枝与穷举最近邻一致，包括边界和等距稳定排序',()=>{
    const n=64,h=new SpatialHash(-8,-8,8,8,1,n),x=new Float32Array(n),z=new Float32Array(n),ids=new Int32Array(n);
    for(let i=0;i<n;i++){x[i]=((i*37)%237)/10-11.8;z[i]=((i*53)%237)/10-11.8;ids[i]=n-i;}
    h.build(x,z,n);
    const out=new Int32Array(12),distances=new Float64Array(12);
    for(let i=0;i<n;i++) {
      const count=h.queryNearest(x[i]!,z[i]!,5,12,out,distances,x,z,ids,j=>j!==i);
      const expected=Array.from({length:n},(_,j)=>j).filter(j=>j!==i&&(x[j]!-x[i]!)**2+(z[j]!-z[i]!)**2<=25)
        .sort((a,b)=>((x[a]!-x[i]!)**2+(z[a]!-z[i]!)**2)-((x[b]!-x[i]!)**2+(z[b]!-z[i]!)**2)||ids[a]!-ids[b]!).slice(0,12);
      expect(Array.from(out.slice(0,count))).toEqual(expected);
    }
  });
  it('最近邻跨整行和两端取点，过滤后满额等距按 ID 替换，边缘桶不重复', () => {
    const hash = new SpatialHash(0, 0, 5, 5, 1, 7);
    const x = Float32Array.of(1, 0, 2, 1, 1, -1, 4);
    const z = Float32Array.of(2, 2, 2, 1, 3, 2, 4);
    const ids = Int32Array.of(0, 5, 4, 3, 2, 1, 6);
    const out = new Int32Array(3), distances = new Float64Array(3);
    hash.build(x, z, x.length);
    const visited = new Set<number>();
    const count = hash.queryNearest(1, 2, 2, 3, out, distances, x, z, ids, j => {
      expect(visited.has(j)).toBe(false);
      visited.add(j);
      return j !== 0;
    });
    expect(count).toBe(3);
    expect([...out]).toEqual([4, 3, 2]);
    expect([...distances]).toEqual([1, 1, 1]);
    expect(hash.queryNearest(-1, 2, 1, 1, out, distances, x, z, ids, j => j !== 5)).toBe(1);
    expect(out[0]).toBe(1);
    expect(distances[0]).toBe(1);

    // 已按当前距离排好的旧邻居参与平局，即使随后被挤出也不重新枚举。
    out.set([3,2,1]); distances.fill(1);
    const seeded = Uint8Array.of(0,1,1,1,0,0,0);
    expect(hash.queryNearest(1,2,2,3,out,distances,x,z,ids,j=>j!==0,3,seeded)).toBe(3);
    expect([...out]).toEqual([4,3,2]);
    expect([...distances]).toEqual([1,1,1]);
  });
  it('连续求解遇到换位、换层、等距和缩容时，与逐步重新查找逐位一致', () => {
    const { b, s } = setup(12);
    for (let round = 0; round < 8; round++) {
      b.count = round === 4 ? 6 : 12;
      const settings = { ...options, maxNeighbors: round === 6 ? 2 : 4, stuckWindowSec: 10 };
      for (let i = 0; i < b.count; i++) {
        b.ids[i] = (i + round) % 12;
        b.generation[i] = round + 1;
        b.x[i] = i % 3 + (round === 3 && i < 4 ? 30 : 0);
        b.z[i] = Math.floor(i / 3);
        b.layer[i] = (i + round) % 7 === 0 ? 1 : 0;
        b.minY[i] = (i + round) % 5 === 0 ? 3 : 0;
        b.maxY[i] = b.minY[i]! + 2;
        b.preferredX[i] = i % 2 ? 1 : -1;
      }
      const fresh = setup(12).s;
      const reference = structuredClone(b);
      fresh.solve(reference, settings, 1 / 30);
      s.solve(b, settings, 1 / 30);
      for (const key of ['nextX', 'nextZ', 'outX', 'outZ', 'stuck'] as const)
        expect(new Uint8Array(b[key].buffer)).toEqual(new Uint8Array(reference[key].buffer));
      expect(s.snapshot()).toEqual(fresh.snapshot());
    }
  });
  it('重排后只复用同一代实体的邻居提示，精确求解结果与冷查一致', () => {
    const { b, s } = setup(6);
    const settings = { ...options, maxNeighbors: 2 };
    b.count = 5;
    b.ids.set([1, 2, 3, 4, 5]);
    b.x.set([0, 1, 2, 3, 4]);
    b.preferredX.fill(1.5);
    s.solve(b, settings, 1 / 30);

    b.ids.set([5, 0, 4, 3, 1]);
    b.generation[3] = 2;
    b.x.set([4, 12, 3, 2, 0]);
    const reference = structuredClone(b);
    setup(6).s.solve(reference, settings, 1 / 30);

    const seeds = new Map<number, number[]>();
    const queryNearest = SpatialHash.prototype.queryNearest;
    let scanned = 0;
    const spy = vi.spyOn(SpatialHash.prototype, 'queryNearest').mockImplementation(function (this: SpatialHash, ...args) {
      seeds.set(args[0], Array.from(args[4].subarray(0, args[10] ?? 0)));
      const result = queryNearest.apply(this, args);
      scanned += this.nearestCandidateChecks;
      return result;
    });
    try {
      s.solve(b, settings, 1 / 30);
      // 5 的上一轮邻居 4 仍存活并换位，3 已换代，2 已失踪。
      expect(seeds.get(4)).toEqual([2]);
      expect(seeds.get(2)).toEqual([]);
      expect(seeds.get(12)).toEqual([]);
      expect(s.snapshot().candidateChecks).toBe(scanned);
      for (const key of ['nextX', 'nextZ', 'outX', 'outZ', 'stuck'] as const) {
        expect(new Uint8Array(b[key].buffer)).toEqual(new Uint8Array(reference[key].buffer));
      }
      s.solve(b, settings, 1 / 30);
      expect(seeds.get(4)).toEqual([2, 3]);
    } finally { spy.mockRestore(); }
  });
  it('中途失败或 reset 后下一次冷查，成功后可继续复用邻居提示', () => {
    const { b, s } = setup(4);
    const settings = { ...options, maxNeighbors: 2 };
    b.x.set([0, 1, 2, 3]);
    s.solve(b, settings, 1 / 30);
    const spy = vi.spyOn(SpatialHash.prototype, 'queryNearest');
    try {
      expect(() => s.solve(b, settings, 1 / 30, { move() { throw Error('move failed'); } })).toThrow('move failed');
      expect(spy.mock.calls[0]?.[10]).toBeGreaterThan(0);
      spy.mockClear();
      s.solve(b, settings, 1 / 30);
      expect(spy.mock.calls.map(args => args[10])).toEqual([0, 0, 0, 0]);
      spy.mockClear();
      s.solve(b, settings, 1 / 30);
      expect(spy.mock.calls.every(args => (args[10] ?? 0) > 0)).toBe(true);
      s.reset();
      spy.mockClear();
      s.solve(b, settings, 1 / 30);
      expect(spy.mock.calls.map(args => args[10])).toEqual([0, 0, 0, 0]);
    } finally { spy.mockRestore(); }
  });
  it('接触候选按行列和桶内下标返回，包含严格大于阈值的下标',()=>{
    const hash=new SpatialHash(0,0,4,3,1,8),out=new Int32Array(8);
    const x=Float32Array.of(.25,1.25,.25,3.25,.25,3.25,-5,2.25);
    const z=Float32Array.of(0,0,0,0,0,0,1.25,5);
    hash.build(x,z,8);
    for(const [after,expected] of [[-1,[0,2,4,1,3,5,6,7]],[2,[4,3,5,6,7]],[4,[5,6,7]],[7,[]]] as const){
      const n=hash.queryRange(1.5,1,2,out,after);
      expect(Array.from(out.subarray(0,n))).toEqual(expected);
    }
    expect(hash.queryRange(1.5,1,-1,out)).toBe(0);
    expect(hash.queryRange(1.5,1,NaN,out)).toBe(0);
    const small=new Int32Array(2);
    expect(()=>hash.queryRange(1.5,1,Infinity,small,2)).toThrow('SpatialHash query output is too small');
    expect(Array.from(small)).toEqual([4,3]);

    hash.build(x,z,3);
    expect(hash.queryRange(1.5,1,Infinity,out)).toBe(3);
    expect(Array.from(out.subarray(0,3))).toEqual([0,2,1]);
  });
  it('候选复用与逐轮查询完全一致：跨桶、超出余量、候选容量不足',()=>{
    const count=256;
    for(const scenario of ['cross-cells','over-margin','overflow','larger-buffers'] as const){
      const length=scenario==='larger-buffers'?count*2:count;
      const a=setup(count,true,length), b=setup(count,false,length);
      for(const {b: data} of [a,b]) for(let i=0;i<count;i++){
        const row=Math.floor(i/16), col=i%16;
        data.x[i]=scenario==='overflow'?0:(col-8)*.51+.475;
        data.z[i]=scenario==='overflow'?0:(row-8)*.49+.5;
        data.radius[i]=.3+(i%3)*.02; data.preferredX[i]=((i%5)-2)*.7;
        data.preferredZ[i]=((i%7)-3)*.3; data.movable[i]=i%9?1:0;
        if(scenario==='cross-cells'&&i%8===0){data.minY[i]=3;data.maxY[i]=5;}
      }
      let moves=0;
      const move={move(_x:number,_z:number,toX:number,toZ:number,_radius:number,out:{x:number;z:number}){
        out.x=toX+(scenario==='over-margin'&&++moves>count? .25:0);out.z=toZ;return true;
      }};
      const rebuild=vi.spyOn(CrowdContactCandidates.prototype,'rebuild');
      try {
        a.s.solve(a.b,options,1/30,move);
        if(scenario==='overflow')expect(rebuild.mock.results[0]?.value).toBe(false);
        if(scenario==='over-margin')expect(rebuild.mock.calls.length).toBeGreaterThan(1);
      } finally { rebuild.mockRestore(); }
      moves=0;
      b.s.solve(b.b,options,1/30,move);
      for(const field of ['nextX','nextZ','outX','outZ','stuck'] as const)
        expect(new Uint8Array(a.b[field].buffer)).toEqual(new Uint8Array(b.b[field].buffer));
      expect(a.s.snapshot()).toEqual(b.s.snapshot());
    }
  });
});
describe('分帧流场',()=>{
  it('积分和流向构建共用预算，完成前旧场保持原子可读',()=>{
    const f=new FlowField({width:16,height:16,cellSize:1,originX:0,originZ:0}),s=new FlowFieldIntegrator(f);
    expect(s.step(7)).toBe(false);expect(s.setGoal(.5,.5)).toBe(true);
    while(s.isPending){s.step(7);expect(s.workLastStep).toBeLessThanOrEqual(7);}
    expect(f.version).toBe(1);const old=Array.from(f.integration),x=Array.from(f.flowX);
    s.setGoal(15.5,15.5);s.step(7);expect(Array.from(f.integration)).toEqual(old);expect(Array.from(f.flowX)).toEqual(x);
    while(s.isPending)s.step(7);expect(f.version).toBe(2);expect(f.integration[255]).toBe(0);
  });
  it('持续变化的目标不取消当前工作，不允许穿越对角墙角',()=>{
    const f=new FlowField({width:4,height:4,cellSize:1,originX:0,originZ:0}),s=new FlowFieldIntegrator(f);
    f.setBlocked(1,0,true);f.setBlocked(0,1,true);s.setGoal(.5,.5);
    for(let i=0;i<40;i++){s.step(2);s.setGoal(i%2?3.5:2.5,3.5);}
    expect(f.version).toBeGreaterThan(0);
    while(s.isPending)s.step(2);
    expect(f.integration[0]).toBe(UNREACHABLE);
    expect(s.setGoal(NaN,0)).toBe(false);expect(()=>s.step(0)).toThrow();
  });
});
