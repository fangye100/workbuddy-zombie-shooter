/** Original hand-shaped profiles baked to one strip. No runtime geometry or image dependencies. */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { pngRgba } from '../level/authored-glb.mjs';

const warm = [255, 104, 36], ice = [58, 185, 255], aqua = [42, 242, 219], violet = [137, 102, 255];
const white = [255, 249, 220], transparent = [0, 0, 0, 0];
const clamp = (v) => Math.min(1, Math.max(0, v));
const mix = (a,b,t) => a + (b-a)*t;
const ramp = (a,b,x) => clamp((x-a)/(b-a));
const TAU = 2*Math.PI;

function light(distance, width, hue, power = 1) {
  const q = distance / width;
  if (q >= 3.3 || power <= 0) return transparent;
  const hot = Math.exp(-q*q*2.8);
  const halo = (1 - q / 3.3)**2 * .48;
  const energy = clamp((hot*.93+halo)*power);
  return [...hue.map((c,i)=>mix(c,white[i],hot*.91)),energy];
}

function brightest(...layers) {
  return layers.reduce((a,b)=>b[3]>a[3] ? b : a, transparent);
}

function segments(points) {
  return points.slice(1).map(([bx,by],i)=>{
    const [ax,ay] = points[i], dx = bx-ax, dy = by-ay;
    return (x,y)=>{
      const t = clamp(((x-ax)*dx+(y-ay)*dy)/(dx*dx+dy*dy));
      return Math.hypot(x-ax-t*dx,y-ay-t*dy);
    };
  });
}

function stroke(paths) {
  const lines = paths.flatMap(segments);
  return (x,y)=>Math.min(...lines.map(at=>at(x,y)));
}

function sweep(hue, second = false) {
  return (frame)=>{
    const swing = second ? -.39+frame*.33 : .47-frame*.30;
    return (x,y)=>{
      const arcX = x+.27, arcY = y*1.17;
      const theta = Math.atan2(arcY,arcX)-swing;
      const r = Math.hypot(arcX,arcY);
      const heel = ramp(-1.62,-.91,theta)*(1-ramp(.70,1.37,theta));
      const main = light(Math.abs(r - (.60 - .096*theta + .02*Math.sin(theta*5))),
        second ? .017+.019*heel : .034+.026*heel,hue,heel);
      const wake = light(Math.abs(r - (.49 - .10*theta)),second ? .013 : .022,hue,
        .60*ramp(-1.49,-.81,theta)*(1-ramp(.43,1.05,theta)));
      const hook = second ? light(Math.abs(r - (.81-.103*theta)),.020,ice,
        .71*ramp(-.32,.065,theta)*(1-ramp(.70,1.39,theta))) : transparent;
      return brightest(main,wake,hook);
    };
  };
}

function reverseCut(frame) {
  return (x,y)=>{
    const sweep = Math.atan2(y * 1.03,-x-.06) + .36-frame*.39;
    const distance = Math.hypot(x+.06,y*1.03);
    const reach = ramp(-2.40,-1.30,sweep)*(1-ramp(.76,1.55,sweep));
    const returnSpine = .62 - .14*sweep + Math.sin(sweep*2.4)*.046;
    const upper = light(Math.abs(distance-returnSpine),.047+.016*reach,violet,reach);
    const lower = light(Math.abs(distance-returnSpine+.19),.039,ice,
      .89*ramp(-1.58,-.83,sweep)*(1-ramp(.69,1.38,sweep)));
    const tooth = light(Math.abs(distance-returnSpine-.11),.022,ice,
      .77*ramp(-.66,-.18,sweep)*(1-ramp(.29,.68,sweep)));
    return brightest(upper,lower,tooth);
  };
}

function forkedCrown(frame) {
  const forks = [];
  for (let i=0;i<5;i++){
    const a = i*TAU/5+.38, point = (r,offset)=>[Math.cos(a+offset)*r,Math.sin(a+offset)*r];
    const elbow = point(.44,.07-frame*.034);
    forks.push({
      main: stroke([[point(.27,-.04),point(.36,-.09),elbow,point(.57,-.079),point(.70+i%3*.064,.055)]]),
      twig: stroke([[elbow,point(.57,.17),point(.68,.23)]]),
    });
  }
  return (x,y)=>{
    const a = Math.atan2(y,x), r = Math.hypot(x,y);
    const corona = light(Math.abs(r-(.286 + Math.sin(a*4+frame*.5)*.029)),.029,ice,.82);
    return brightest(corona,...forks.flatMap(({main,twig},i)=>[
      light(main(x,y),.027,i%2 ? aqua : ice,.94-frame*.14),
      light(twig(x,y),.014,ice,.71-frame*.1),
    ]));
  };
}

function thunderBeam(frame) {
  const lean = (frame-1)*.10;
  const spine = stroke([[[-.13+lean,-.92],[.045,-.54],[-.105,-.20],[.11,.08],[-.02,.31],[.14,.58],[.026,.89]]]);
  const branches = stroke([[[.045,-.54],[.34,-.29],[.52,-.23],[.72,.03]],
    [[-.105,-.20],[-.35,-.04],[-.51,.17],[-.73,.22]],[[.14,.58],[.39,.72],[.47,.89]]]);
  return (x,y)=>{
    const energy = ramp(-.97,-.74,y)*(1-ramp(.62,.96,y));
    return brightest(light(spine(x,y),.086,ice,energy),light(branches(x,y),.043,violet,energy*.93));
  };
}

function pressureWave(hue, fraction, broken) {
  return (frame)=>(x,y)=>{
    const a = Math.atan2(y*1.055,x), r = Math.hypot(x,y*1.055);
    const ripple = Math.sin(a*5+frame*.31)*.017 + Math.sin(a*11-frame*.12)*.009;
    const breakage = mix(.26,1,ramp(-.48,.62,Math.sin(a*3.0+.52))) * (broken ? ramp(-.99,-.36,Math.sin(a*4.0)) : 1);
    return brightest(
      light(Math.abs(r-fraction-ripple),.020,hue,breakage),
      light(Math.abs(r-fraction+.11-ripple*.8),.010,hue,.56*breakage*ramp(.1,.54,Math.cos(a*5+.3))),
    );
  };
}

function finisher(frame) {
  const fault = stroke([[[-.72,.11],[-.36,.18],[-.17,-.07],[.095,-.02],[.26,-.21],[.61,-.15],[.89,-.31]],
    [[-.17,-.07],[-.08,-.29],[-.17,-.50]],[[.26,-.21],[.42,-.42],[.70,-.56]]]);
  const shock = pressureWave(warm,.63,true)(frame);
  return (x,y)=>brightest(shock(x,y),light(fault(x,y),.031,warm,.88-frame*.16));
}

function emberFlame(frame) {
  return (x,y)=>{
    const h = (1-y)/2, meander = Math.sin(h*6.5+frame*.91)*h*.19;
    const body = Math.sin(Math.PI * clamp(h))**.77 * .28 * (1 - h*.52);
    const trail = light(Math.abs(x-meander),Math.max(.009,body),warm,
      ramp(.055,.23,h)*(1-ramp(.69,.95,h)));
    const fork = light(Math.abs(x-meander+.17+h*.09),Math.max(.005,body*.44),warm,
      ramp(.04,.19,h)*(1-ramp(.46,.74,h))*.72);
    return brightest(trail,fork);
  };
}

function glowingChip(frame) {
  const paths = stroke([[[.13,-.70],[-.065,-.29],[.13,-.30],[.01,.11]],[[.53,-.24],[.41,.09]], [[-.35,.06],[-.47,.42]]]);
  return (x,y)=>light(paths(x,y),.09-frame*.012,warm,.90);
}

const effect = (draw, duration, size, orientation='surface', extra={})=>({ draw,duration,size,orientation,...extra });
const recipe = {
  'tide-edge': effect(sweep(aqua),.37,[1.14,.98]),
  'undertow': effect(sweep(violet,true),.35,[1.19,1.0]),
  'sluice-fracture': effect(finisher,.39,[1.18,.93]),
  'ion-crown': effect(forkedCrown,.26,[1.24,1.18]),
  'lightning': effect(thunderBeam,.245,[.93,2.62],'camera',{
    flow:{strength:0,speed:1}, softParticle:{fadeDistance:.19,bias:.005},
  }),
  'pressure-wave': effect(pressureWave(warm,.81,false),.56,[1,1]),
  'flame-tongue': effect(emberFlame,2.65,[2.12,3.32],'camera',{
    color:'#ffb45f',flow:{strength:.10,speed:1.4},softParticle:{fadeDistance:.38,bias:.015},
    sizeCurve:[{t:0,value:.53},{t:.21,value:1},{t:.65,value:.82},{t:1,value:.21}],
  }),
  'hot-fragments': effect(glowingChip,.52,[1.0,1.07],'camera',{flow:{strength:0,speed:1}}),
  'embers': effect(glowingChip,1.1,[.62,.75],'camera',{
    flow:{strength:0,speed:1}, sizeCurve:[{t:0,value:1},{t:1,value:.18}],
  }),
  'pounce-contact': effect(pressureWave([194,137,79],.72,true),.3,[1,1]),
  'return-sweep': effect(reverseCut,.40,[1.18,1.05],'surface',{frames:2}),
};
const columns = Object.values(recipe).reduce((n,e)=>n+(e.frames??3),0), cell = 128;
const texture = {path:'assets/art/textures/stormgate-combat.png',guid:'as_vfx_stormgate_combat_strip'};
const id = 'as_vfx_stormgate_combat';
const effects = {};
const paint = [];
for(const [key,{draw,frames=3,...definition}] of Object.entries(recipe)){
  effects[key] = {
    kind:'sprite', texture, frames, frameWindow:[paint.length,columns], blend:'additive', color:'#ffffff',
    alphaCurve:[{t:0,value:.98},{t:.54,value:.88},{t:1,value:0}],
    ...definition,
  };
  for(let frame=0;frame<frames;frame++) paint.push(draw(frame));
}
const atlas=pngRgba(cell*columns,cell,(x,y)=>{
  const u=(x%cell+.5)*2/cell-1, v=(y+.5)*2/cell-1;
  const [r,g,b,a]=paint[Math.floor(x/cell)](u,v);
  return [r,g,b,255*a*(1-ramp(.92,.99,Math.max(Math.abs(u),Math.abs(v))))];
});
const json = (data) => Buffer.from(JSON.stringify(data,null,2)+'\n');

function putAsset(path, guid, kind, bytes) {
  const file = fileURLToPath(new URL('../../'+path,import.meta.url));
  const side = file + '.meta.json';
  const meta = existsSync(side) ? JSON.parse(readFileSync(side,'utf8')) : {
    schemaVersion:1,guid,kind,
    importer:{normalizeHeightM:null,weldTolerance:.0001,upAxisFlip:false,aoBakeFloor:null,splitSubMeshes:true,maxSubMeshes:8},
    bindings:[],rig:null,animations:null,
    userData:{status:'accepted',provenance:'tools/art/stormgate-vfx.mjs',variant:kind==='vfx'?'vfx':'textures',file:path.split('/').at(-1)},
    updatedAt:'2026-12-27T00:00:00.000Z',
  };
  if (meta.guid!==guid || meta.kind!==kind) throw new Error('潮闸资源身份不一致 · '+path);
  meta.userData.variant ??= kind==='vfx'?'vfx':'textures';
  meta.userData.file ??= path.split('/').at(-1);
  meta.sourceHash='sha256:'+createHash('sha256').update(bytes).digest('hex');
  for(const [out,data] of [[file,bytes],[side,json(meta)]]){
    if(existsSync(out) && readFileSync(out).equals(data)) continue;
    if(process.argv.includes('--check')) throw new Error('生成结果不一致 · '+out);
    writeFileSync(out,data);
  }
}
putAsset(texture.path,texture.guid,'texture',atlas);
putAsset('assets/vfx/stormgate-combat.vfx.json',id,'vfx',json({
  version:10,id,name:'零号潮闸 · 电刃、压力波与热碎屑',status:'accepted',effects,
}));
