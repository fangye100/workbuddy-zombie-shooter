/** 可复现的道路道具与潮闸布景。复用既有 GLB 写入和普通场景资源装载。 */
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {authoredGlb,pngRgb} from '../level/authored-glb.mjs';
import {stormgateDeckMesh,stormgateDeckTexture} from './stormgate-deck.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url)),dir='assets/art/models/roadside/game_ready';
const read=p=>JSON.parse(fs.readFileSync(path.join(root,p),'utf8'));
const check=process.argv.includes('--check');
function put(p,bytes){
  const file=path.join(root,p);
  if(fs.existsSync(file)&&fs.readFileSync(file).equals(Buffer.from(bytes)))return;
  if(check)throw new Error('生成结果不一致 · '+p);
  fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,bytes);
}
const digest=bytes=>'sha256:'+createHash('sha256').update(bytes).digest('hex');
const hash=(x,y)=>{let h=Math.imul(x+1619,0x1b873593)^Math.imul(y+31337,0x85ebca6b);h=Math.imul(h^(h>>>15),0xc2b2ae35);return ((h^(h>>>13))>>>0)/4294967296;};
const colors=[
  [178,66,42],[45,137,126],[230,166,47],[48,56,69],[103,160,176],[25,29,38],[116,134,142],[222,232,182],
  [37,74,67],[117,121,101],[68,73,80],[100,111,120],[155,165,155],[119,76,48],[174,69,52],[36,37,43],
];
const atlas=pngRgb(256,256,(x,y)=>{
  const i=(x>>6)+4*(y>>6),u=x%64,v=y%64,grit=(hash(x,y)-.5)*(i===10||i===11?29:19);
  const scrapes=hash(x>>3,y>>1)>.88&&(u+v*3)%27<2;
  const crack=Math.abs(v-(23+5*Math.sin(u*.19)+3*Math.sin(u*.55)))<1+hash(x>>3,y>>2)*.8;
  const branch=u>27&&Math.abs(v-23+(u-27)*.43+2*Math.sin(u*.56))<.8;
  const chip=hash(x>>2,y>>2)>.76&&(u<4+hash(x,y)*8||v>52||scrapes);
  const stain=Math.hypot((u-42)/21,(v-42)/15)+hash(x>>2,y>>2)*.35<.93;
  const contrast=grit+(scrapes?12:0)-(stain?16:0)-([10,11,15].includes(i)&&(crack||branch)?30:0);
  const base=chip&&[0,1,2,8,14].includes(i)?[119,89,64]:colors[i];
  return base.map(c=>c+contrast);
});
const M={rust:0,green:1,yellow:2,steel:3,glass:4,tire:5,metal:6,lamp:7,darkGreen:8,concrete:9,road:10,slab:11,white:12,char:13,red:14,ash:15};
const stormgateColors = [
  [118,72,48], [60,97,94], [182,139,79], [52,66,78], [115,187,191], [26,32,39], [112,133,143], [252,196,110],
  [32,63,68], [125,120,106], [49,58,62], [92,107,105], [178,188,177], [115,78,61], [131,68,53], [44,46,50],
];
const stormgateAtlas = pngRgb(256,256,(x,y)=>{
  const tile=(x>>6)+4*(y>>6), u=x%64, v=y%64;
  const patches=hash(x>>4,y>>4)*.62+hash(x>>2,y>>2)*.38;
  const rough=(hash(x,y)-.5)*13+(patches-.5)*22;
  const oxidized=[0,1,2,3,6,8,14].includes(tile);
  const worn=oxidized && (patches>.73 || ((u+v*3)%37<2 && patches>.59));
  const edge=Math.min(u-4,v-4,59-u,59-v);
  const base=worn?[100,73,56]:stormgateColors[tile];
  return base.map((value,i)=>value+rough+(edge<1 ? -9 : 0)-(v/64)*[9,11,12][i]);
});
const mesh=()=>({p:[],n:[],uv:[],ix:[]});
function face(g,points,tile,span){
  const [a,b,c]=points,u=b.map((v,i)=>v-a[i]),v=c.map((w,i)=>w-a[i]);
  const n=[u[1]*v[2]-u[2]*v[1],u[2]*v[0]-u[0]*v[2],u[0]*v[1]-u[1]*v[0]],l=Math.hypot(...n);
  if(l<1e-8)return;
  const axes=[0,1,2].filter(i=>i!==n.reduce((m,w,i)=>Math.abs(w)>Math.abs(n[m])?i:m,0));
  const lo=axes.map(i=>span?.[0][i]??Math.min(...points.map(p=>p[i]))),hi=axes.map(i=>span?.[1][i]??Math.max(...points.map(p=>p[i]))),start=g.p.length/3;
  for(const p of points){g.p.push(...p);g.n.push(...n.map(x=>x/l));
    g.uv.push(...axes.map((i,k)=>((k===0?tile%4:tile>>2)+(4+56*(p[i]-lo[k])/Math.max(.000001,hi[k]-lo[k]))/64)/4));}
  for(let i=1;i+1<points.length;i++)g.ix.push(start,start+i,start+i+1);
}
function form(g,lo,hi,tile){
  const at=j=>typeof tile==='number'?tile:tile[j]??tile[0];
  face(g,lo,at(0));face(g,[...hi].reverse(),at(1));
  for(let i=0;i<lo.length;i++){const j=(i+1)%lo.length;face(g,[lo[i],hi[i],hi[j],lo[j]],at(i+2));}
}
const footprint=(x,y,z,w,d)=>[[x-w/2,y,z-d/2],[x+w/2,y,z-d/2],[x+w/2,y,z+d/2],[x-w/2,y,z+d/2]];
function box(g,x,y,z,w,h,d,m){form(g,footprint(x,y,z,w,d),footprint(x,y+h,z,w,d),m);}
function rings(g,profile,origin,segments,tile,axis='y'){
  const ring=([h,r])=>Array.from({length:segments},(_,i)=>{
    const angle=2*Math.PI*i/segments,a=r*Math.cos(angle),b=r*Math.sin(angle);
    return (axis==='x'?[h,-a,b]:[a,h,b]).map((v,i)=>v+origin[i]);
  });
  const rows=profile.map(ring);
  face(g,rows[0],tile[0]);face(g,[...rows.at(-1)].reverse(),tile.at(-1));
  for(let r=0;r+1<rows.length;r++)for(let i=0;i<segments;i++){
    const j=(i+1)%segments;face(g,[rows[r][i],rows[r+1][i],rows[r+1][j],rows[r][j]],tile[r%tile.length]);
  }
}
function merge(g,source,x,y,z,yaw){
  const start=g.p.length/3,c=Math.cos(yaw),s=Math.sin(yaw);
  for(let i=0;i<source.p.length;i+=3){const [a,b,d]=source.p.slice(i,i+3),[nx,ny,nz]=source.n.slice(i,i+3);
    g.p.push(x+a*c+d*s,y+b,z+d*c-a*s);g.n.push(nx*c+nz*s,ny,nz*c-nx*s);}
  g.uv.push(...source.uv);g.ix.push(...source.ix.map(i=>i+start));
}
function barrel(g,m){
  rings(g,[[0,.32],[.05,.40],[.13,.39],[.29,.405],[.33,.43],[.39,.43],[.43,.392],[.65,.39],[.68,.42],[.75,.42],[.79,.38],[.91,.38],[.98,.4],[1.03,.38]], [0,0,0],14,[m,M.steel,m,m,M.metal,m,m,m,M.steel,m,m,M.metal,m]);
  rings(g,[[0,.086],[.05,.086]],[.12,1.03,.11],8,[M.steel,M.metal]);
  face(g,[[-.04,.62,.391],[.1,.74,.38],[.25,.61,.33],[.11,.47,.377]],M.lamp);
}
function bin(g){
  form(g,footprint(0,.15,0,.78,.61),footprint(0,1.02,0,1.03,.78),[M.darkGreen,M.steel,M.green,M.green,M.darkGreen,M.green]);
  form(g,footprint(0,1.02,0,1.08,.82),footprint(0,1.12,-.035,1.1,.83),M.steel);
  for(const x of [-.23,0,.23])box(g,x,1.12,-.03,.055,.045,.66,M.metal);
  for(const x of [-.35,.35]){rings(g,[[-.09,.13],[.09,.13]],[x,.13,.27],10,[M.tire],'x');box(g,x,.25,-.17,.08,.71,.058,M.metal);}
  box(g,0,.72,-.405,.32,.18,.025,M.white);box(g,0,1.11,-.47,.33,.07,.14,M.tire);
}
function light(g){
  rings(g,[[0,.23],[.11,.23],[.14,.17],[.52,.13],[.59,.095],[3.15,.062]],[0,0,0],10,[M.concrete,M.metal,M.steel,M.steel,M.metal]);
  box(g,0,2.99,.29,.105,.11,.64,M.steel);
  form(g,footprint(0,2.97,.74,.46,.80),footprint(0,3.12,.72,.36,.72),[M.lamp,M.steel,M.metal,M.steel,M.steel,M.steel]);
  box(g,0,.31,-.16,.21,.22,.04,M.yellow);
}
function barrier(g){
  form(g,footprint(0,0,0,1.83,.71),footprint(0,.78,0,1.74,.3),[M.concrete,M.slab,M.concrete,M.concrete,M.concrete,M.concrete]);
  for(let i=0;i<4;i++){
    const x=-.79+i*.42;
    face(g,[[x,.12,.326],[x+.20,.12,.326],[x+.35,.70,.173],[x+.16,.70,.173]],i%2?M.steel:M.yellow);
    face(g,[[x,.12,-.326],[x+.20,.12,-.326],[x+.35,.70,-.173],[x+.16,.70,-.173]].reverse(),i%2?M.steel:M.yellow);
  }
  box(g,-.63,.78,0,.16,.14,.11,M.rust);box(g,.62,.78,0,.16,.14,.11,M.rust);
}
function auto(g,wreck){
  const deck=footprint(0,.35,0,1.83,4.22),belt=footprint(0,.87,0,1.91,3.85);
  if(wreck){belt[0]=[-.68,1.2,-1.82];belt[1]=[.78,.56,-1.47];deck[1]=[.67,.21,-1.6];}
  form(g,deck,belt,[M.steel,wreck?M.ash:M.red,wreck?M.ash:M.red,M.red,M.red,M.rust]);
  const sill=[[-.83,.88,-.84],[.83,.88,-.84],[.86,.85,1.12],[-.86,.85,1.12]];
  const roof=wreck?[[-.63,1.02,-.27],[.64,1.56,-.44],[.69,1.53,.75],[-.68,1.25,.69]]:footprint(0,1.53,.19,1.42,1.28);
  if(!wreck)form(g,sill,roof,[M.darkGreen,M.red,M.glass,M.glass,M.glass,M.glass]);
  else {
    face(g,[...roof].reverse(),M.ash);face(g,[sill[2],roof[2],roof[3],sill[3]],M.glass);
    face(g,[sill[1],roof[1],roof[2],sill[2]],M.ash);face(g,[sill[0],roof[0],[-.34,1.02,-.34]],M.glass);
    face(g,[[.55,.96,-.72],roof[1],[.17,1.18,-.6]],M.glass);
    box(g,-.39,.87,-.39,.35,.36,.45,M.char);box(g,.39,.87,-.39,.35,.37,.45,M.char);
    face(g,[[.78,.56,-1.48],[-.67,1.2,-1.81],[-.39,.89,-.87],[.58,1.21,-.91]],M.char);
    box(g,.25,.11,-1.9,.75,.14,.18,M.ash);
  }
  for(const z of [-1.29,1.24])for(const x of [-.9,.9]){
    if(wreck&&x>0&&z<0){rings(g,[[-.06,.18],[.09,.18]],[x*.78,.25,z],10,[M.char,M.steel],'x');continue;}
    rings(g,[[-.14,.31],[-.11,.36],[.10,.36],[.14,.31]],[x,.36,z],12,[M.tire],'x');
    rings(g,[[x>0?.141:-.17,.19],[x>0?.17:-.141,.19]],[x,.36,z],10,[wreck?M.char:M.metal],'x');
  }
  for(const x of [-.62,.62]){
    if(!wreck||x<0)box(g,x,wreck?.66:.68,wreck?-1.94:-2.115,.32,.16,.08,wreck?M.char:M.lamp);
    box(g,x,.59,2.095,.34,.18,.055,M.rust);
  }
  if(!wreck)box(g,0,.38,-2.15,1.56,.15,.16,M.metal);
  box(g,0,.36,2.11,1.64,.12,.08,wreck?M.ash:M.steel);
}
function patina(g,seed){
  const loop=Array.from({length:11},(_,i)=>{const t=i*Math.PI*2/11,r=.67+.33*hash(i,seed);return [1.87*r*Math.cos(t),.003,1.03*r*Math.sin(t)];});
  for(let i=0;i<loop.length;i++)face(g,[[0,.003,0],loop[(i+1)%loop.length],loop[i]],seed%2?M.road:M.ash,[[-1.87,0,-1.03],[1.87,0,1.03]]);
  for(let i=0;i<9;i++){
    const x=(hash(i,seed+57)-.5)*3.4,z=(hash(i,seed+98)-.5)*1.8;
    form(g,[[x-.14,.004,z-.06],[x+.13,.004,z-.09],[x+.09,.004,z+.14]],[[x-.13,.016,z-.06],[x+.10,.012,z-.07],[x+.06,.012,z+.09]],M.slab);
  }
}

const kit={};
function prefab(id,label,radius,collider,build){const g=mesh();build(g);kit[id]={g,label,radius,collider};}
prefab('barrel-rust','锈红油桶',.47,[.33,.5,.32],g=>barrel(g,M.rust));
prefab('barrel-blue','褪色蓝油桶',.47,[.33,.5,.32],g=>barrel(g,M.green));
prefab('bin','铰盖垃圾桶',.76,[.53,.53,.47],bin);
prefab('lamp','倾雨路灯',1.17,[.18,1.56,.18],light);
prefab('barrier','掉漆混凝土路障',1.05,[.92,.39,.36],barrier);
prefab('car','完好旧车',2.42,[1.06,.78,2.13],g=>auto(g,false));
prefab('wreck','撞毁旧车',2.42,[1.06,.78,2.13],g=>auto(g,true));
prefab('pavement-a','松脱修补沥青',2,undefined,g=>patina(g,7));
prefab('pavement-b','龟裂焦化沥青',2,undefined,g=>patina(g,12));

function asset(id,label,g,texture=atlas){
  const ref={path:dir+'/'+id+'.glb',guid:'as_roadside_'+id.replaceAll('-','_')};
  const bytes=authoredGlb(label,g.p,g.n,g.uv,g.ix,texture),side=ref.path+'.meta.json';
  const meta=fs.existsSync(path.join(root,side))?read(side):{schemaVersion:1,guid:ref.guid,kind:'gltf',
    importer:{normalizeHeightM:null,weldTolerance:.0001,upAxisFlip:false,aoBakeFloor:null,splitSubMeshes:false,maxSubMeshes:1},
    bindings:[],rig:null,animations:null,userData:{status:'authored',provenance:'tools/art/generate-roadside.mjs'},updatedAt:'2026-12-26T00:00:00.000Z'};
  if(meta.guid!==ref.guid)throw new Error('已有 GUID 与程序化道具身份不符 · '+ref.path);
  meta.userData={variant:'game_ready',file:id+'.glb',...meta.userData};
  meta.sourceHash=digest(bytes);
  put(ref.path,bytes);put(side,JSON.stringify(meta,null,2)+'\n');
  return ref;
}

const models=Object.fromEntries(Object.entries(kit).map(([id,{g,label,radius,collider}])=>[id,{asset:asset(id,label,g),radius,...(collider?{collider}:{})}]));
const prop=(x,y,z,yaw,jitter,chance,...variants)=>({position:[x,y,z],yaw,jitter,chance,variants});
const asphalt=['pavement-a','pavement-b'];
export const harbourRoadside={models,slots:{
  straight:[prop(-1.82,.025,1.8,0,.06,.9,'car','wreck'),prop(2.23,.025,-3,165,.23,.86,'lamp','lamp','barrier'),
    prop(2.23,.025,2.9,15,.17,.88,'bin','barrel-blue','barrel-rust'),prop(.4,.018,-2,17,.55,.94,...asphalt)],
  corner:[prop(4.6,.025,2.22,0,.18,.91,'barrier','bin','barrel-rust','lamp'),prop(1,.018,-1.85,30,.58,.94,...asphalt)],
}};

const groups=[
  ['west','西岸 · 吊机检修棚与事故车',[[-24.2,21.6,76,'wreck'],[-36.5,-8,-10,'barrel-blue'],[-37.05,-9.1,31,'barrel-rust'],[-36,-12,12,'lamp'],[-36.4,-5.9,40,'bin'],[-22.8,20.7,12,'pavement-b'],[-27,-13,-35,'pavement-a'],[-26.5,21,23,'barrier']]],
  ['east','东岸 · 闸叶拆解坪与残损材料',[[36.7,-12,-20,'car'],[35.7,-8,29,'lamp'],[35.7,-12,-36,'pavement-a'],[28,21.3,15,'barrier'],[29.7,21.9,13,'bin'],[25.7,-22.5,-70,'barrel-rust'],[27.5,-23,38,'barrel-blue'],[27.2,20.1,22,'pavement-b']]],
  ['quay','北侧闸沿 · 断续路缘和泥污',[[6,-20.7,-31,'pavement-a'],[-4.5,-21.8,9,'pavement-b'],[-11,-22.4,58,'barrier'],[11,-22.5,66,'barrier'],[-7.2,-21.3,11,'barrel-blue'],[7.8,-21.8,-45,'bin'],[-10,-23,-5,'lamp'],[10,-23,195,'lamp']]],
];
const westBay = [-35.6,-7.6];
const eastYard = [33.7,14.8];
const yardStock = [
  [.8,2.4,4.7,2,1.23,-.25],[-.5,.9,2.7,1.6,.57,.30],[2.5,-1.65,3.8,1.7,1.13,.13],
  [1.2,-3.8,2.9,1.6,.66,-.28],[-2.5,2.12,2.8,1.6,.41,.54],
];

function meshRanges(positions,start=0){
  const ranges=[[Infinity,-Infinity],[Infinity,-Infinity],[Infinity,-Infinity]];
  for(let i=start;i<positions.length;i++){
    const axis=ranges[i%3],value=positions[i];
    axis[0]=Math.min(axis[0],value);
    axis[1]=Math.max(axis[1],value);
  }
  return ranges;
}

function roadsideCollider(id,label,position,halfExtents,yaw){
  return {id,name:label+' · 碰撞',parent:null,
    transform:{position,rotation:[0,Math.sin(yaw/2),0,Math.cos(yaw/2)],scale:[1,1,1]},visible:true,pickable:false,prefab:null,
    components:[{kind:'Collider',enabled:true,isTrigger:false,layer:4,shape:{type:'box',halfExtents}}]};
}

function dressingCollider(id,label,positions,start=0,x=0,z=0,yaw=0){
  const ranges=meshRanges(positions,start);
  const [cx,cy,cz]=ranges.map(([lo,hi])=>(lo+hi)/2);
  const c=Math.cos(yaw),s=Math.sin(yaw);
  return roadsideCollider(id,label,[x+cx*c+cz*s,cy,z+cz*c-cx*s],ranges.map(([lo,hi])=>(hi-lo)/2),yaw);
}

function maintenanceShed(g,nodes,group){
  // West crane service bay: short roof, bench and two work lights over a shared paved pad.
  const [x,z]=westBay;
  for(const [i,dx] of [-2.3,2.3].entries())for(const [j,dz] of [-3.4,3.4].entries()) {
    const start=g.p.length;
    box(g,x+dx,.10,z+dz,.38,.20,.35,M.concrete);
    box(g,x+dx,.30,z+dz,.24,2.36,.23,M.steel);
    nodes.push(dressingCollider(group+'_shed_post_'+i+'_'+j+'_box','检修棚柱',g.p,start));
  }
  const height=dx=>2.51+dx*.082;
  const spans=[[-3.82,-2.29,2.60],[-2.26,-.79,2.89],[-.75,1.21,2.74],
    [1.28,2.03,1.29],[2.08,3.77,2.37]];
  for(const [a,b,edge] of spans) {
    face(g,[[x-2.7,height(-2.7),z+b],[x+edge,height(edge),z+b+.07],
      [x+edge-.18,height(edge-.18),z+a+.16],[x-2.58,height(-2.58),z+a]],a>.90?M.steel:M.darkGreen);
    box(g,x+edge-.14,height(edge)+.014,z+(a+b)*.5,.19,.059,(b-a)*.88,a<-2?M.yellow:M.metal);
  }
  for(let i=0;i<7;i++){
    const rz=z-3.55+i*1.15;
    form(g,footprint(x,2.72,rz,5.42,.095).map(p=>[p[0],p[1]+(p[0]-x)*.09-.23,p[2]]),
      footprint(x,2.79,rz,5.42,.095).map(p=>[p[0],p[1]+(p[0]-x)*.09-.23,p[2]]),M.steel);
  }
  for(const dz of [-2.21,2.59]) {
    box(g,x+2.68,2.46,z+dz,.44,.24,.69,M.steel);
    box(g,x+2.92,2.48,z+dz,.022,.14,.51,M.lamp);
  }
  const workbench=g.p.length;
  box(g,x+2.04,.10,z+.8,.74,.83,2.27,M.char);
  box(g,x+2.02,.93,z+.8,.89,.14,2.53,M.metal);
  box(g,x+2.02,1.07,z+.78,.45,.42,.64,M.yellow);
  nodes.push(dressingCollider(group+'_bench_box','检修工作台',g.p,workbench));
}

function debrisYard(g,nodes,group){
  // East demolition yard: interrupted stacks turn into spill tracks away from the old loading pad.
  const [x,z]=eastYard;
  for(const [i,[dx,dz,w,d,h,yaw]] of yardStock.entries()) {
    const stack=mesh();
    const crack=[[-.52,-.29],[-.28,-.48],[.43,-.46],[.55,.20],[.30,.47],[-.40,.40]];
    form(stack,crack.map(([u,v])=>[u*w*.86,0,v*d*.83]),
      crack.map(([u,v],j)=>[u*w+.13,h+(j%3)*.075,v*d]),[M.ash,dx<0?M.road:M.slab,M.concrete,M.steel,M.concrete,M.char]);
    for(const rail of [-.23,.28]) box(stack,rail*w,h+.13,.06,.18,.068,d*.77,rail<0?M.char:M.metal);
    merge(g,stack,x+dx,0,z+dz,yaw);
    nodes.push(dressingCollider(group+'_scrap_'+i+'_box','拆解料堆',stack.p,0,x+dx,z+dz,yaw));
  }
  for(const [i,[at,depth,w,d,yaw]] of yardDebris().entries()){
    const fragment=mesh();
    form(fragment,footprint(0,0,0,w,d).slice(0,3),footprint(-.08,.08+d*.26,.02,w*.72,d*.75).slice(0,3),i%3?M.slab:M.char);
    merge(g,fragment,at,0,depth,yaw);
  }
  const post=g.p.length;
  box(g,x+1.6,0,z-4.4,.45,2.9,.43,M.steel);
  box(g,x+1.49,2.64,z-4.4,.27,.30,.76,M.glass);
  nodes.push(dressingCollider(group+'_light_post_box','拆解坪立柱',g.p,post));
}

function yardDebris(){
  const [x,z]=eastYard;
  return Array.from({length:20},(_,i)=>{
    const u=hash(i,171),v=hash(i,91);
    return [x-1.04-u*6.7,z+v*6.1-1.7,.28+u*.75,.24+v*.62,u*4];
  });
}

const edgeSections = {
  west: [[-13.4,5.2,.03],[-7.9,3.8,-.04],[-2.2,5.7,.04],[3.1,2.5,.06],[9.25,4.1,-.11],[13.05,1.45,.14]],
  east: [[-12.9,7.0,-.038],[-5.0,3.35,.02],[.25,4.65,-.06],[7.3,5.4,.035],[12.6,2.48,.16]],
};

function brokenEdge(g,key){
  const x=key==='west'?-27:27;
  for(const [i,[z,length,yaw]] of edgeSections[key].entries()){
    const rail=mesh();
    box(rail,0,0,0,.38,.12,length,M.char);
    form(rail,footprint(0,.095,0,.30,length-.14),footprint(-.04,.26,-.06,.18,length-.30),
      [M.road,i%3?M.steel:M.darkGreen,M.char,M.steel,M.char,M.char]);
    box(rail,-.05,.259,-length*.17,.11,.027,length*(i%2?.39:.66),i%3?M.metal:M.rust);
    box(rail,0,.10,length*.50-.13,.42,.05,.19,M.concrete);
    merge(g,rail,x+(i%3-1)*.16,0,z,yaw);
  }
}

function stormgateGroundContacts(){
  const placements=[];
  for(const [, ,items] of groups)for(const [x,z,yaw,id] of items){
    if(id==='car'||id==='wreck')placements.push({x,z,yaw:yaw*Math.PI/180,w:1.34,d:2.41,vehicle:true,power:52});
    if(id==='barrier'||id==='bin')placements.push({x,z,yaw:yaw*Math.PI/180,w:1.02,d:.53,power:32});
  }
  const scene=read('assets/scenes/act1/stormgate-horde.scene.json');
  for(const node of scene.nodes.filter(n=>n.id.startsWith('nd_storm_')&&n.id.includes('_cargo'))){
    const [x,,z]=node.transform.position,[,sy,,cy]=node.transform.rotation;
    placements.push({x,z,yaw:2*Math.atan2(sy,cy),w:2.42,d:1.02,power:58});
  }
  const [wx,wz]=westBay,[ex,ez]=eastYard;
  for(const dx of [-2.3,2.3])for(const dz of [-3.4,3.4])placements.push({x:wx+dx,z:wz+dz,w:.45,d:.47,yaw:0,power:46});
  for(const [dx,dz,w,d,,yaw] of yardStock)placements.push({x:ex+dx,z:ez+dz,w:w*.60,d:d*.62,yaw,power:42});
  for(const [x,z,w,d,yaw] of yardDebris())placements.push({x,z,w:w*.72,d:d*.70,yaw,power:28});
  return placements;
}

function stormgateStage(){
  const g=mesh();
  // One low bevelled iron assembly. The original three collision nodes remain authoritative.
  for(const x of [-16,16]){
    form(g,footprint(x,0,-22,3.4,3.4),footprint(x,3.6,-22,2.7,2.6),[M.darkGreen,M.steel,M.darkGreen,M.darkGreen,M.steel,M.darkGreen]);
    form(g,footprint(x,3.57,-22,2.9,2.8),footprint(x,4.05,-22,1.9,2),M.steel);
    box(g,x,.65,-20.62,1.6,1.85,.25,M.concrete);
    for(const dx of [-.36,.36]) rings(g,[[0,.17],[.32,.19],[.39,.11],[1.56,.11]],[x+dx,.95,-20.43],8,[M.rust,M.steel,M.metal,M.darkGreen]);
    for(const s of [-1,1]) box(g,x+s*.91,3.73,-21.2,.18,.075,.23,M.yellow);
  }
  form(g,footprint(0,1.66,-22,28.9,2.9),footprint(0,3.23,-22,28.4,2.35),[M.steel,M.darkGreen,M.ash,M.concrete,M.ash,M.concrete]);
  box(g,0,3.17,-21.32,27.7,.21,.88,M.steel);
  for(const x of [-9.05,0,9.05]){
    form(g,footprint(x,.27,-21.03,8.78,.48),footprint(x,2.36,-21.31,8.78,.35),[M.steel,M.green,M.steel,M.darkGreen,M.darkGreen]);
    box(g,x,.46,-20.66,8.28,.12,.26,M.metal);
    for(const z of [-21.05,-20.53])box(g,x,2.56,z,8.04,.095,.135,M.concrete);
    for(let i=-4;i<=4;i++) {
      // Thin yellow bronze teeth form one warning rhythm and point down to three outfalls.
      const a=x+i*.77;
      face(g,[[a-.15,3.391,-20.98],[a+.19,3.391,-21.74],[a+.5,3.391,-21.74],[a+.15,3.391,-20.98]],M.yellow);
    }
  }
  for(const x of [-13.77,-4.51,4.51,13.77]){
    box(g,x,.06,-20.89,.23,2.45,.76,M.steel);
    box(g,x,2.64,-20.37,.31,.14,.24,M.green);
  }
  box(g,0,3.39,-21.5,6.65,.065,1.83,M.ash);
  for(const x of [-1.05,1.05]){
    for(const s of [-1,1]) {
      box(g,x,3.46,-21.5+s*.53,1.16,.025,.11,M.white);
      box(g,x+s*.53,3.46,-21.5,.11,.025,1.03,M.white);
    }
  }
  const centerZ=-22,shifted=mesh();merge(shifted,g,0,0,-centerZ,0);
  asset('stormgate-lock','零号潮闸 · 压铸闸体',shifted,stormgateAtlas);

  const plane=stormgateDeckMesh();
  asset('stormgate-deck','潮浸检修道 · 防滑沥青与排水',plane,stormgateDeckTexture(stormgateGroundContacts()));
}
function stormgate(){
  const scene='assets/scenes/act1/stormgate-horde.scene.json',doc=read(scene),nodes=[];
  const prior=new Map(doc.nodes.map(node=>[node.id,node]));
  for(const [key,label,placements] of groups){
    const g=mesh(),group='nd_storm_roadside_'+key;
    for(const [i,[x,z,deg,id]] of placements.entries()){
      const model=kit[id];
      merge(g,model.g,x,id.startsWith('pavement')?.012:0,z,deg*Math.PI/180);
      if(!model.collider)continue;
      nodes.push(roadsideCollider(group+'_'+i+'_box',model.label,[x,model.collider[1],z],model.collider,deg*Math.PI/180));
    }
    if(key==='west')maintenanceShed(g,nodes,group);
    if(key==='east')debrisYard(g,nodes,group);
    if(key!=='quay')brokenEdge(g,key);
    // 导入器以 X/Z 包围盒中心和 Y 底面为原点，把烘焙空间平移回场景作者坐标。
    const ranges=meshRanges(g.p);
    const position=ranges.map(([lo,hi],i)=>i===1?lo:(lo+hi)/2),ref=asset('stormgate-'+key,label,g,stormgateAtlas);
    const surfaceWeathering=prior.get(group)?.components.find(c=>c.kind==='MeshRenderer')?.surfaceWeathering;
    nodes.push({id:group,name:label,parent:null,transform:{position,rotation:[0,0,0,1],scale:[1,1,1]},visible:true,pickable:true,prefab:null,
      components:[{kind:'MeshRenderer',enabled:true,source:{type:'asset',ref},materials:[],visible:true,layer:0,importScale:1,
        ...(surfaceWeathering&&{surfaceWeathering})}]});
    if(!doc.dependencies.includes(ref.path))doc.dependencies.push(ref.path);
  }
  const raw=fs.readFileSync(path.join(root,scene),'utf8');
  const start=raw.indexOf('  "dependencies": ['),end=raw.indexOf('\n  ],',start)+5;
  if(start<0||end<5)throw new Error('未找到潮闸依赖和节点段');
  const deps='  "dependencies": '+JSON.stringify(doc.dependencies,null,2).replaceAll('\n','\n  ');
  const lines=(raw.slice(0,start)+deps+','+raw.slice(end)).trimEnd().split('\n');
  const last=lines.filter(s=>!s.startsWith('    {"id":"nd_storm_roadside_'));
  if(last.pop()!=='}'||last.pop()!=='  ]')throw new Error('潮闸节点格式异常');
  if(!last.at(-1).endsWith(','))last[last.length-1]+=',';
  put(scene,[...last,nodes.map(n=>'    '+JSON.stringify(n)).join(',\n'),'  ]','}',''].join('\n'));
}

async function harbour(){
  const file='assets/scenes/act1/harbour-district.scene.json',doc=read(file);
  const {outputFiles}=await build({entryPoints:['packages/scene/src/world-map-projection.ts'],absWorkingDir:root,bundle:true,platform:'node',format:'esm',write:false,logLevel:'silent'});
  const {projectWorldMap}=await import('data:text/javascript;base64,'+Buffer.from(outputFiles[0].text).toString('base64'));
  const owners=doc.nodes.flatMap(n=>n.components.filter(c=>c.kind==='WorldMap').map(map=>[n.id,map]));
  for(const [id,map] of owners){
    // Never replace existing cell meshes/colliders, manual nodes or locked landmarks in this authoring pass.
    const previous=new Set(map.generated.filter(n=>/_dress_[0-9]+(?:_box)?$/.test(n)));
    if(!map.dressing||process.argv.includes('--apply-recipe'))map.dressing=harbourRoadside;
    const generated=projectWorldMap(id,map);
    doc.nodes=doc.nodes.filter(n=>!previous.has(n.id));
    doc.nodes.push(...generated.filter(n=>/_dress_[0-9]+(?:_box)?$/.test(n.id)));
    map.generated=generated.map(n=>n.id);
  }
  for(const [,map] of owners)for(const {asset} of Object.values(map.dressing.models))if(!doc.dependencies.includes(asset.path))doc.dependencies.push(asset.path);
  put(file,JSON.stringify(doc,null,2)+'\n');
}

if(process.argv.includes('--stormgate-only')){
  stormgateStage();
  stormgate();
}else if(process.argv.includes('--stormgate-stage-only')){
  stormgateStage();
}else if(!process.argv.includes('--assets-only')){
  stormgateStage();
  stormgate();
  await harbour();
}
