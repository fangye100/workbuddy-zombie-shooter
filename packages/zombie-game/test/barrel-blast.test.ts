import { expect, it } from 'vitest';
import { validDestructible, type SceneDocument, type SceneNode } from '@aether/scene';
import { loadLevelRuntime, RuntimeSession } from '../src';

const floor = Object.values(import.meta.glob('../../../assets/scenes/act1/floor-2.scene.json', { eager:true, import:'default' }))[0] as SceneDocument;
const barrel = 'nd_f2_oil_barrel_entry';

it('shoots the authored oil barrel, damages nearby exposed NPCs once, and credits the player', () => {
  const doc=structuredClone(floor);
  // Preserve the real fixture, player start, collider and arsenal; suppress the authored wave so each damage oracle is isolated.
  for(const n of doc.nodes) for(const c of n.components) if(c.kind==='SpawnPoint'&&n.parent==='nd_f2r0') c.enabled=false;
  const cover:SceneNode={id:'nd_blast_test_cover',name:'Blast cover',parent:null,transform:{position:[7,0.75,-1.3],rotation:[0,0,0,1],scale:[1,1,1]},visible:true,pickable:false,prefab:null,components:[{kind:'Collider',enabled:true,layer:0,isTrigger:false,shape:{type:'box',halfExtents:[.6,.75,.15]}}]};
  doc.nodes.push(cover);
  const loaded=loadLevelRuntime(doc);
  expect(loaded.diagnostics.filter(d=>d.severity==='error')).toEqual([]);
  const r=new RuntimeSession({desc:loaded.desc!,seed:19});
  const add=(x:number,z:number,hp:number)=>{expect(r.debugSpawn('E-01',x,z,1)).toBe(1);const a=r.view().filter(x=>x.kind==='npc').at(-1)!;r.table.health[a.id]=hp;r.table.maxSpeed[a.id]=0;return a.id;};
  const exposed=add(7,2.4,150), lethal=add(8.2,2.4,60), blocked=add(7,-2.6,150), far=add(7,5.7,150);
  r.setAim(7,0);r.setFire(true);
  const events=[];for(let i=0;i<52;i++){r.step();events.push(...r.takeDestructibleEvents());}
  expect(events).toHaveLength(1);expect(events[0]).toMatchObject({target:{nodeId:barrel},source:{weaponId:'pistol'}});
  expect(r.view().find(x=>x.id===exposed)?.hp).toBe(50);
  expect(r.view().find(x=>x.id===lethal)).toBeUndefined();
  expect(r.view().find(x=>x.id===blocked)?.hp).toBe(150);
  expect(r.view().find(x=>x.id===far)?.hp).toBe(150);
  expect(r.progress?.kills).toBe(1);
  expect(r.collisionSnapshot().solids).not.toContain(barrel);
});

it('accepts existing props without a blast and rejects partial, negative or unbounded blasts',()=>{
  const prop=floor.nodes.find(n=>n.id===barrel)!.components.find(c=>c.kind==='Destructible')!;
  expect(validDestructible(prop)).toBe(true);
  expect(validDestructible({...prop,blast:undefined})).toBe(true);
  for(const blast of [null,{radiusM:4},{radiusM:-1,damage:50},{radiusM:31,damage:50},{radiusM:4,damage:NaN}])expect(validDestructible({...prop,blast})).toBe(false);
});
