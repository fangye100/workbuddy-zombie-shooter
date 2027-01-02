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

/** A filled pressure face with a rolling bright crest, copper flank and an uneven torn underside. */
function pressureWall(frame) {
  // Separate pressure fans along the impact direction. None of the geometry bridges these angular tears.
  const faces=[
    [-2.65,.24,.060,.130,.64],[-1.84,.19,.086,.218,.74],[-.86,.58,.184,.327,1.0],
    [.23,.36,.158,.271,1.0],[1.14,.49,.142,.304,.96],[2.24,.36,.105,.180,.72],[3.02,.135,.042,.100,.48],
  ];
  return (x,y)=>{
    const radius=Math.hypot(x,y*1.035);
    if(radius<.34 || radius>.99)return transparent;
    const a=Math.atan2(y*1.035,x);
    for(const [axis,span,thrust,thickness,power] of faces){
      const gap=a-axis+frame*.023;
      const g=Math.atan2(Math.sin(gap),Math.cos(gap))/span;
      if(Math.abs(g)>=1)continue;
      const border=ramp(-1,-.85,g)*(1-ramp(.77,1,g));
      const spike=1-ramp(.035,.64,Math.abs(g-.25+frame*.11));
      const kink=1-ramp(.075,.49,Math.abs(g+.45));
      const front=.714+thrust*spike+kink*.046+frame*.046;
      const d=front-radius;
      const width=thickness*(.49+.51*(1-Math.abs(g+.075))) + spike*.09;
      const crest=ramp(-.015,.013,d)*(1-ramp(.045+spike*.02,.074+spike*.049,d));
      const wall=ramp(.005,.056,d)*(1-ramp(width*.76,width,d));
      const foldAt=width*(.42+.24*Math.sin(g*3.1+frame*.67));
      const curl=(1-ramp(.012,.058,Math.abs(d-foldAt))) * ramp(-.85,-.36,g)*(1-ramp(.30,.71,g));
      const vein=ramp(-.21,.62,Math.sin(g*(12+frame)+d*27+Math.sin(d*13)*1.75));
      const torn = 1 - ramp(.27,.82,g)*ramp(width*.56,width*.75,d);
      const energy=border*power*torn*(crest*.88+wall*(.31+.23*vein)+curl*.23)*(1-frame*.10);
      const hot=ramp(.12,.91,crest*(.34+.71*spike)+curl*.37);
      const copper=[206,86,28],glow=[255,228,174];
      const colour=copper.map((value,k)=>mix(value,glow[k],hot)*(.87+.13*vein));
      return [...colour,clamp(energy)];
    }
    return transparent;
  };
}

function finisher(frame) {
  const fault = stroke([[[-.72,.11],[-.36,.18],[-.17,-.07],[.095,-.02],[.26,-.21],[.61,-.15],[.89,-.31]],
    [[-.17,-.07],[-.08,-.29],[-.17,-.50]],[[.26,-.21],[.42,-.42],[.70,-.56]]]);
  return (x,y)=>{
    const a=Math.atan2(y,x+.51),r=Math.hypot(x+.51,y*.95);
    const shift=a+frame*.16;
    const reach=ramp(-1.61,-.91,shift)*(1-ramp(.88,1.48,shift));
    const upper=light(Math.abs(r-(.98+.21*Math.cos(shift*2)-.085*shift)),.042+.054*reach,warm,reach*.93);
    const split=light(Math.abs(r-(.72+.20*Math.cos((shift-.48)*2.7))),.049,[235,131,83],
      .75*ramp(-.22,.09,shift)*(1-ramp(.75,1.31,shift)));
    const faultEdge=light(fault(x,y),.031,warm,.76-frame*.13);
    return brightest(upper,split,faultEdge);
  };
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

function brokenChunk(frame){
  return (x,y)=>{
    const u=x+(frame-.5)*y*.16,v=y-(frame-.5)*x*.12;
    const edge=Math.min(.66-Math.abs(u),.58-Math.abs(v+.05),.68-Math.abs(.84*u+.49*v),.57-Math.abs(.74*v-.31*u));
    const body=ramp(-.036,.067,edge);
    if(body<=0)return transparent;
    const face=ramp(-.28,.05,-v-u*.52);
    const gleam=(1-ramp(.025,.15,edge))*ramp(-.45,.06,-v-u*.3);
    const fault=(1-ramp(.02,.09,Math.abs(v-.34*u-.025)))*ramp(-.13,.45,u);
    const root=[94,67,57], chest=[225,150,84];
    return [...root.map((c,i)=>mix(mix(c,chest[i],face),white[i],gleam*.78)*(1-fault*.40)),body];
  };
}

function ejectaFan(frame) {
  const chunk=brokenChunk(frame);
  const chips=[
    [-.26,-.50,.48,.23],[.27,-.64,.32,-.46],[-.48,-.07,.18,.8],[.44,-.17,.24,.56],[.04,.09,.32,-.27],
  ];
  const trails=stroke([[[-.24,-.53],[-.075,-.18],[.02,.69]],[[.28,-.67],[.11,-.28],[.015,.49]],
    [[.46,-.17],[.29,.08],[.22,.78]],[[-.50,-.07],[-.24,.21],[-.10,.48]]]);
  return (x,y)=>{
    const sparks=light(trails(x,y),.066-frame*.018,warm,(1-ramp(.12,.77,y))*.87);
    let fragment=transparent;
    for(const [cx,cy,scale,angle] of chips){
      const u=(x-cx)/scale,v=(y-cy)/scale;
      const sn=Math.sin(angle+frame*.34),cs=Math.cos(angle+frame*.34);
      const part=chunk(u*cs+v*sn,v*cs-u*sn);
      if(part[3]>fragment[3])fragment=part;
    }
    return brightest(fragment,sparks);
  };
}

function rollingDust(){
  return (x,y)=>{
    const crown=(u,v,rx,ry)=>1-ramp(.2,1.0,Math.hypot((x-u)/rx,(y-v)/ry));
    const bend=.14*Math.sin(x*6.5)-.13*x;
    const head=crown(-.35,bend-.20,.56,.53)*.97;
    const middle=crown(.15,bend-.04,.72,.51)*.83;
    const tail=crown(.48,bend+.21,.49,.29)*.61;
    const torn=crown(-.06,bend+.35,.25,.20)*.34;
    const body=clamp(head+middle*.79+tail*.77-torn);
    const tear=ramp(-.69,.52,Math.sin(x*13+y*8+Math.sin(x*7-y*9)*1.47)
      + .32*Math.sin(x*26-y*12+Math.sin(x*11+y*15)));
    const face=clamp(.55-y*.56 + head*.33);
    const soil=[92,81,77], glow=[185,152,122];
    return [...soil.map((c,k)=>mix(c,glow[k],face)),body*(.52+.28*tear)];
  };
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
  'pressure-wave': effect(pressureWall,.56,[1,1]),
  'flame-tongue': effect(emberFlame,2.65,[2.12,3.32],'camera',{
    color:'#ffb45f',flow:{strength:.10,speed:1.4},softParticle:{fadeDistance:.38,bias:.015},
    sizeCurve:[{t:0,value:.53},{t:.21,value:1},{t:.65,value:.82},{t:1,value:.21}],
  }),
  'hot-fragments': effect(ejectaFan,.45,[1.29,1.58],'camera',{frames:2,flow:{strength:0,speed:1}}),
  'embers': effect(glowingChip,1.1,[.62,.75],'camera',{
    flow:{strength:0,speed:1}, sizeCurve:[{t:0,value:1},{t:1,value:.18}],
  }),
  'pounce-contact': effect(pressureWave([194,137,79],.72,true),.3,[1,1]),
  'return-sweep': effect(reverseCut,.40,[1.18,1.05],'surface',{frames:2}),
  'rolling-dust': effect(rollingDust,.61,[2.37,1.18],'camera',{
    frames:1,blend:'alpha',softParticle:{fadeDistance:.54,bias:.012},flow:{strength:.19,speed:1.63},
    sizeCurve:[{t:0,value:.58},{t:.31,value:1.0},{t:1,value:1.28}],
    alphaCurve:[{t:0,value:.66},{t:.20,value:1},{t:.60,value:.78},{t:1,value:0}],
  }),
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
effects['airborne-rubble']={
  ...effects['hot-fragments'],duration:.67,size:[1.15,1.43],blend:'alpha',color:'#aeb8c4',
  alphaCurve:[{t:0,value:.96},{t:.63,value:.87},{t:1,value:0}],
};
// Analytic core/skirts use the ribbon's across-strip coordinate. The existing texture identity
// shares the original resource load; the luminous fragment never samples the atlas.
for(const [key,color,width,duration,glow] of [
  ['tide-ribbon','#52eeed',1.46,.36,4.6],
  ['backwash-ribbon','#9c87ff',1.63,.40,4.9],
  ['sluice-ribbon','#ffb05c',1.83,.44,5.1],
]){
  effects[key]={kind:'ribbon',texture,frames:1,duration,size:[width,1],color,blend:'additive',
    ribbon:{maxPoints:12,minDistance:.035,breakDistance:3.4,uvMetersPerTile:1,glow},
    sizeCurve:[{t:0,value:1},{t:.45,value:.81},{t:1,value:.26}],
    alphaCurve:[{t:0,value:1},{t:.50,value:.79},{t:1,value:0}]};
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
