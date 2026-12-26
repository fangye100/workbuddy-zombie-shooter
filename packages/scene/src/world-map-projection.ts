import { staticBudgetError } from './static-budget';
import type { NodeId, SceneNode, TransformData } from './document';
import type { WorldMapComponent, WorldMapPlacement, WorldMapUnit } from './world-map';
import { rotateWorldMapUnit } from './world-map-geometry';
import { canonicalJson } from './retarget-meta';

/** 同一外观的派生网格共享只读几何和材质。稳定节点仍各自参与拾取、变换和碰撞。 */
export function worldMapInstanceKeys(nodes: readonly SceneNode[]): Map<NodeId, string> {
  const generated = new Set(nodes.flatMap(n => n.components.flatMap(c => c.kind === 'WorldMap' ? c.generated : [])));
  const keys = new Map<NodeId, string>();
  for (const node of nodes) {
    if (!generated.has(node.id)) continue;
    const mesh = node.components.find(c => c.kind === 'MeshRenderer');
    if (mesh) keys.set(node.id, canonicalJson(mesh));
  }
  return keys;
}

/** 与现有独立变换槽和材质槽分别核算。实际子网格数在模型解码后复核。 */
export function sceneMeshBudgetError(nodes: readonly SceneNode[]): string | null {
  const instances = worldMapInstanceKeys(nodes);
  return staticBudgetError(nodes.filter(n => n.components.some(c => c.kind === 'MeshRenderer')).map(n => instances.get(n.id)));
}

/** Recomputed at author projection only. Identical placements keep identical dressing on local reflow. */
function roadDressing(id: NodeId, map: WorldMapComponent, unit: WorldMapUnit, p: WorldMapPlacement): SceneNode[] {
  const recipe = map.dressing, slots = recipe?.slots[unit.id];
  if (!recipe || !slots?.length) return [];
  const result: SceneNode[] = [], occupied: { x: number; z: number; hx: number; hz: number }[] = [];
  let state = 2166136261;
  for (const char of id + ':' + p.unitId + ':' + p.rotation) state = Math.imul(state ^ char.charCodeAt(0), 16777619);
  const random = () => {
    let n = state = (state + 0x6d2b79f5) | 0;
    n = Math.imul(n ^ n >>> 15, n | 1); n ^= n + Math.imul(n ^ n >>> 7, n | 61);
    return ((n ^ n >>> 14) >>> 0) / 4294967296;
  };
  slots.forEach((s, i) => {
    const roll = random(), pick = s.variants[Math.floor(random() * s.variants.length)]!, model = recipe.models[pick]!;
    const [sx,y,sz] = s.position, x = sx + (random() * 2 - 1) * s.jitter, z = sz + (random() * 2 - 1) * s.jitter;
    const rad = (s.yaw + (random() * 2 - 1) * s.jitter * 35) * Math.PI / 360;
    if (roll >= s.chance) return;
    if (model.collider) {
      const [a,b,c] = model.collider, sin = Math.abs(Math.sin(rad*2)), cos = Math.abs(Math.cos(rad*2));
      const hx = Number((a*cos+c*sin).toFixed(9)), hz = Number((a*sin+c*cos).toFixed(9));
      const intersects = (px: number, pz: number, rx: number, rz: number) => Math.abs(px-x) < hx+rx && Math.abs(pz-z) < hz+rz;
      if (occupied.some(o => intersects(o.x,o.z,o.hx,o.hz)) || unit.colliders.some(o =>
        o.center[1]+o.halfExtents[1] > y+.08 && o.center[1]-o.halfExtents[1] < y+2*b
        && intersects(o.center[0],o.center[2],o.halfExtents[0],o.halfExtents[2]))) return;
      occupied.push({x,z,hx,hz});
    }
    const nodeId = id + '_dress_' + i;
    result.push({ id:nodeId,parent:id,name:pick,visible:map.enabled,pickable:true,category:'地图路肩',prefab:null,
      transform:{position:[x,y,z],rotation:[0,Number(Math.sin(rad).toFixed(12)),0,Number(Math.cos(rad).toFixed(12))],scale:[1,1,1]},
      components:[{kind:'MeshRenderer',enabled:map.enabled,visible:true,layer:0,importScale:1,materials:[],source:{type:'asset',ref:{...model.asset}}}] });
    if (model.collider) result.push({ id:nodeId+'_box',parent:nodeId,name:pick+' · 碰撞',visible:true,pickable:false,category:'地图碰撞',prefab:null,
      transform:{position:[0,model.collider[1],0],rotation:[0,0,0,1],scale:[1,1,1]},
      components:[{kind:'Collider',enabled:map.enabled,isTrigger:false,layer:0,shape:{type:'box',halfExtents:[...model.collider]}}] });
  });
  return result;
}

/** 单元几何以占地底面中心为原点，城区原点为西北首格中心。 */
export function projectWorldMap(owner: NodeId, map: WorldMapComponent): SceneNode[] {
  const units = new Map(map.grid.units.map(unit => [unit.id, unit]));
  const result: SceneNode[] = [];
  for (const p of map.grid.placements) {
    const unit = units.get(p.unitId)!;
    const shape = rotateWorldMapUnit(unit, p.rotation);
    const scale = map.cellSize / unit.cellSize;
    // 固定四元数，避免跨 JS 引擎的三角函数舍入差异导致重载误判。
    const sin = [0, -Math.SQRT1_2, -1, -Math.SQRT1_2][p.rotation]!;
    const cos = [1, Math.SQRT1_2, 0, -Math.SQRT1_2][p.rotation]!;
    const transform: TransformData = {
      position: [(p.x + (shape.width - 1) / 2) * map.cellSize, 0, (p.z + (shape.height - 1) / 2) * map.cellSize],
      rotation: [0, sin, 0, cos],
      scale: [scale, scale, scale],
    };
    // 长度前缀使不同城区、落位及碰撞子节点的身份互不混淆。
    const id = `nd_map_${owner.length}_${owner}_${p.id.length}_${p.id}`;
    result.push({
      id, parent: owner, name: `${unit.name} (${p.x}, ${p.z})`, transform, visible: map.enabled,
      pickable: true, category: '地图单元', prefab: null,
      components: [{
        kind: 'MeshRenderer', enabled: map.enabled, visible: true, layer: 0, importScale: 1,
        source: { type: 'asset', ref: { ...unit.model } }, materials: structuredClone(unit.materials ?? []),
      }],
    });
    for (const [index, box] of unit.colliders.entries()) {
      result.push({
        id: id + '_box_' + index, parent: id, name: `${unit.name} · 碰撞 ${index + 1}`,
        transform: { position: [...box.center], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
        visible: true, pickable: false, category: '地图碰撞', prefab: null,
        components: [{ kind: 'Collider', enabled: map.enabled, isTrigger: false, layer: 0,
          shape: { type: 'box', halfExtents: [...box.halfExtents] } }],
      });
    }
    result.push(...roadDressing(id, map, unit, p));
  }
  return result;
}

/** 重排只能替换与作者配方逐一吻合的派生节点。手工附加的独立子节点仍由场景持有。 */
export function worldMapProjectionError(owner: NodeId, map: WorldMapComponent, nodes: ReadonlyMap<NodeId, SceneNode>): string | null {
  const expected = projectWorldMap(owner, map);
  const claimed = new Set(map.generated);
  if (claimed.size !== expected.length || expected.some(n => !claimed.has(n.id))) return '生成节点清单与布局不一致';
  for (const node of expected) {
    const actual = nodes.get(node.id);
    if (!actual || canonicalJson(actual) !== canonicalJson(node)) {
      return `地图派生节点 ${node.id} 缺失或已被独立修改，请核对场景并通过地图工作区编辑`;
    }
  }
  return null;
}
