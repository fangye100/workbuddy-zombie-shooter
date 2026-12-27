/** 零号潮闸地坪。所有笔触以场景米为单位，烘入一张覆盖全场的纹理。 */
import { pngRgba } from '../level/authored-glb.mjs';

const clamp = (x) => Math.max(0, Math.min(1, x));
const lerp = (a, b, t) => a + (b - a) * t;
const ease = (t) => t * t * (3 - 2 * t);
const smooth = (lo, hi, x) => ease(clamp((x - lo) / (hi - lo)));

// Spend the existing texture's texels on the wide Play frustum, retaining coarser banks outside it.
const deckX = [[-64,0],[-39,.048],[39,.952],[64,1]];
const deckZ = [[-64,0],[-26,.062],[25,.938],[64,1]];

function coordinate(axis,t) {
  const end=axis.findIndex(([,uv])=>uv>=t);
  const [lo,loUV]=axis[end-1], [hi,hiUV]=axis[end];
  return lerp(lo,hi,(t-loUV)/(hiUV-loUV));
}

export function stormgateDeckMesh() {
  const p=[],n=[],uv=[],ix=[];
  for(const [x,u] of deckX)for(const [z,v] of deckZ){
    p.push(x,0,z);n.push(0,1,0);uv.push(u,v);
  }
  for(let i=0;i<deckX.length-1;i++)for(let j=0;j<deckZ.length-1;j++){
    const a=i*deckZ.length+j, b=a+deckZ.length;
    ix.push(a,a+1,b+1,a,b+1,b);
  }
  return {p,n,uv,ix};
}

function hash(x, z, salt) {
  let h = Math.imul(x + 1619, 0x1b873593) ^ Math.imul(z + 31337, 0x85ebca6b) ^ salt;
  h = Math.imul(h ^ (h >>> 15), 0xc2b2ae35);
  return ((h ^ (h >>> 13)) >>> 0) / 4294967296;
}

function noise(x, z, salt) {
  const qx = x * .8 + z * .6, qz = z * .8 - x * .6;
  const ix = Math.floor(qx), iz = Math.floor(qz);
  const tx = ease(qx - ix), tz = ease(qz - iz);
  return lerp(lerp(hash(ix, iz, salt), hash(ix + 1, iz, salt), tx),
    lerp(hash(ix, iz + 1, salt), hash(ix + 1, iz + 1, salt), tx), tz);
}

// 点为 [x, z, 半宽]。不同次施工沿磨损方向铺回，折点和收口都不对齐。
function trace(points, feather) {
  const segments = points.slice(1).map(([bx, bz, bw], i) => {
    const [ax, az, aw] = points[i];
    const dx = bx - ax, dz = bz - az;
    return [ax, az, aw, dx, dz, bw - aw, 1 / (dx * dx + dz * dz)];
  });
  const xs = points.map(([x]) => x), zs = points.map((p) => p[1]);
  const pad = Math.max(...points.map((p) => p[2])) + feather + 1.5;
  const minX = Math.min(...xs) - pad, maxX = Math.max(...xs) + pad;
  const minZ = Math.min(...zs) - pad, maxZ = Math.max(...zs) + pad;
  return (x, z, chip = 0) => {
    if (x < minX || x > maxX || z < minZ || z > maxZ) return 0;
    let edge = Infinity;
    for (const [ax, az, aw, dx, dz, dw, inverse] of segments) {
      const px = x - ax, pz = z - az;
      const t = clamp((px * dx + pz * dz) * inverse);
      edge = Math.min(edge, Math.hypot(px - dx * t, pz - dz * t) - aw - dw * t);
    }
    return 1 - smooth(-feather, feather, edge + chip);
  };
}

const repairs = [
  // 西侧抢修带沿车辆转向展开。冷青侧有两次不同年代的回铺和一块较浅的骨料面。
  [trace([[-36.2, 12.6, .22], [-32.8, 10.7, 1.2], [-27.3, 7.3, 2.4], [-24.6, 3.5, 1.1],
    [-18.9, 2.1, .62], [-15.1, 2.8, .10]], .21), -13],
  [trace([[-26.7, 18.5, .22], [-23.1, 16.5, 1.2], [-19.8, 13.6, 1.52], [-15.7, 12.5, .91],
    [-12.6, 13.6, .37]], .18), 14],
  [trace([[-21.9, -16.1, .16], [-20.1, -13, 1.8], [-19.1, -8.9, 1.12], [-16.1, -6.7, .42]], .14), -15],
  [trace([[14.1, -7.8, .25], [16.1, -4.4, 1.95], [20.3, -5.5, 2.35],
    [24.7, -3.1, 1.05], [28.1, -.9, .45]], .21), -17],
  [trace([[19.8, -.2, .25], [21.6, 2.5, .78], [20.5, 5.7, 1.2], [24.7, 8.4, .13]], .17), 10],
  [trace([[29.8, 21.8, .13], [27.2, 18.4, 1.14], [24.7, 16.8, 2.2], [22.3, 13.7, 1.63],
    [18, 12.9, .68], [14.8, 10.6, .14]], .26), -16],
  [trace([[9.4, 18.5, .22], [7, 19.8, 1.15], [2.9, 21.3, 1.67], [.1, 24.7, .5],
    [-2.1, 26, .19]], .16), 9],
  [trace([[26.3, 2.1, .38], [28.0, 3.1, 1.38], [29.5, 6.1, 1.95], [32.5, 7.2, 1.23],
    [34.0, 9.5, .15]], .43), 8],
  [trace([[30.3, 8.5, .11], [27.6, 10.8, .72], [27.1, 13.7, 1.19], [28.4, 15.4, .31]], .32), -8],
];

// 只有东侧排水冲刷到回铺边缘处出现一处较大的崩边。其余旧缝是浅短的接茬。
const washout = trace([[18.9, -9.5, .04], [19.36, -8.8, .15], [19.12, -8.12, .23],
  [19.58, -7.42, .21], [19.52, -6.88, .09], [20.35, -6.24, .04]], .105);
const joins = [
  trace([[-30.7, 10.45, .035], [-28.5, 10.1, .09], [-27.18, 8.96, .047]], .11),
  trace([[-25.8, 8.6, .035], [-24.67, 8.3, .095], [-23.5, 8.04, .065], [-23.0, 7.61, .026]], .095),
  trace([[-17.1, -16.8, .028], [-17.75, -15.1, .065], [-18.3, -14.63, .036]], .085),
  trace([[22.0, -6.0, .037], [22.35, -5.1, .082], [23.3, -4.62, .053], [24.25, -3.83, .02]], .09),
  trace([[21.9, -1.14, .045], [21.7, -.18, .085], [20.75, .41, .034]], .107),
  trace([[24.9, 17.95, .03], [24.52, 17.23, .068], [23.92, 17.05, .093], [23.39, 16.39, .036]], .11),
  trace([[21.35, 14.91, .041], [19.93, 14.12, .069], [19.7, 13.53, .045], [19.21, 13.18, .028]], .11),
];

// 旧黄线沿两侧检修通道。修补切开车道线，遗留短段、双线转角及闸渠水口警告。
const markings = [
  trace([[-24.05, -14.1, .08], [-23.8, -10.6, .19], [-23.5, -6.5, .16]], .072),
  trace([[-23.42, -3.4, .17], [-23.16, 1.4, .155], [-22.81, 6.85, .13]], .074),
  trace([[-22.53, 12.2, .13], [-22.42, 14.6, .13], [-20.1, 17.7, .16], [-17.2, 18.55, .09]], .074),
  trace([[23.75, -13.4, .16], [23.2, -11.9, .145], [22.5, -7.35, .16]], .075),
  trace([[22.08, -4.55, .15], [21.77, -.95, .155], [21.73, 5.6, .135]], .073),
  trace([[21.54, 8.35, .16], [21.68, 11.6, .15], [24.9, 15.6, .11]], .074),
  trace([[23.05, 8.9, .075], [23.12, 11.05, .13], [26.15, 14.47, .12], [28.3, 15.9, .07]], .076),
  trace([[24.9, 17.4, .09], [26.7, 19.9, .15], [28.4, 20.8, .10]], .074),
  trace([[-14.8, -17.1, .145], [-13.6, -17.1, .15], [-11.2, -17.05, .11]], .068),
  trace([[10.55, -17.05, .09], [11.85, -17.06, .15], [14.8, -17.04, .145]], .068),
];

const westRunoff = trace([[-14.7, -19.05, .81], [-15.05, -16.7, 1.10], [-16.2, -13.5, .88],
  [-17.8, -11.6, 1.15], [-20.0, -11.4, .53], [-21.1, -10.2, .12]], .70);
const eastRunoff = trace([[14.55, -19.0, .80], [15, -16.65, 1.1], [16.15, -14.7, .84],
  [17.36, -10.9, 1.35], [19.4, -9.6, .83], [20.3, -7.25, .13]], .72);
const runoffSpread = trace([[16.4, -14.4, 2.1], [19.7, -12.5, 3.15], [23.9, -10.6, 1.9],
  [26.4, -8.1, 1.25], [30.5, -7.15, .25]], 1.05);
const siltLobes = [
  trace([[-13.5, -17.8, .24], [-12.5, -16.66, .70], [-10.15, -16.34, .39],
    [-9.12, -15.65, .12]], .55),
  trace([[2.3, -17.43, .15], [3.13, -16.53, .37], [5.5, -16.19, .87],
    [7.44, -16.7, .36], [8.28, -16.45, .16]], .52),
  trace([[13.8, -17.26, .36], [13.17, -15.69, .91], [14.43, -14.25, .45],
    [15.22, -13.61, .15]], .49),
];
// 工具车从东侧闸口进出。反复擦过的窄路肩露出旧骨料，磨损沿转向散开。
const scuffedTurn = trace([[17.9, -1.7, .17], [16.74, 1.13, .95], [17.5, 4.67, 1.89],
  [16.33, 7.47, 1.02], [13.3, 8.81, .24]], .87);
const rightRuts = trace([[19.3, 24.5, .19], [20.1, 20.6, 1.22], [17.4, 16.9, 1.65],
  [14.75, 14.4, .77], [13.1, 11.1, .14]], .95);
const leftRuts = trace([[-27.2, 16.7, .34], [-26.6, 13.5, 1.35], [-24.1, 9.9, .96],
  [-21.7, 8.4, .36]], .76);
const gateCenters = [-9.05, 0, 9.05];
const ironRun = trace([[17.55,-15.6,.14],[19.8,-12.4,.75],[23.6,-9.5,.82],
  [26.1,-6.0,.67],[30.55,-3.7,.20]], .32);
const rustRun = trace([[18.25,-15.1,.18],[22.1,-11.35,1.12],[25.45,-9.1,1.5],
  [27.6,-5.75,1.4],[31.7,-4.1,.87],[34.25,-1.1,.08]], .79);
const stockyardRun = trace([[34.4,16.8,1.2],[30.7,15.0,1.8],[27.8,12.9,1.76],[25.15,10.7,1.1],[24.0,7.4,.17]], 1.05);
const eastOil = trace([[36.73,-12.25,.58],[36.01,-10.5,1.02],[33.65,-9.28,.87],
  [31.53,-8.4,.63],[29.22,-6.6,.25],[27.54,-5.23,.09]],.53);
const dockLeak = trace([[23.1,-18.91,.38],[22.6,-17.46,.77],[23.85,-15.40,1.58],[25,-14.6,.63],
  [25.8,-12.4,.2],[26.84,-11.22,.07]],.61);
const bayPad = trace([[-36,-11.7,1.6],[-34.8,-8.3,2.98],[-33.8,-5.1,2.8],[-32.0,-3.9,1.75],
  [-30.35,-3.15,.21]],.57);
const bayLoss = trace([[-32.6,-5.5,.24],[-33.9,-6.1,.37],[-35.0,-5.57,.1]],.19);

// Each wash has its own broken silhouette; concave cuts leave intact peninsulas of slab.
const delaminations = [
  [[-27,-10.7],[-23.1,-10.2],[-22,-8.8],[-19.1,-9.3],[-18.9,-7.3],[-16.4,-6.5],
    [-17.2,-5.1],[-13.7,-2.7],[-18.1,-2.8],[-20.1,-4.9],[-22.1,-4.05],[-21.7,-6.0],[-25.6,-6.0]],
  [[-21,3.6],[-17.1,2.8],[-15.9,4.65],[-13.1,3.7],[-12.5,6.0],[-9.45,5.5],[-7.3,7.3],[-5.6,10],
    [-9.3,9.3],[-11.8,8.0],[-14.0,9.25],[-15.8,11.3],[-17.35,9.0],[-19.3,7.9],[-17.8,6.25],[-21.4,5.45]],
  [[-14.0,-15.6],[-12.4,-17.7],[-10.8,-16.4],[-8.7,-16.9],[-7.8,-14.55],[-4.7,-13.5],
    [-6.14,-11.2],[-9.0,-10.8],[-9.5,-13.2],[-11.7,-12.8],[-12,-14.75]],
  [[-3.4,-15.9],[-1.4,-17.25],[.8,-15.48],[2.75,-16.61],[6.5,-14.74],[5.1,-13.5],
    [6.35,-11.5],[3.1,-10.9],[.9,-12.3],[-1.25,-11.8],[-2.1,-13.7]],
  [[-.8,.5],[2.4,.95],[3.2,-.6],[5.2,1.0],[5.05,3.25],[7.65,3.9],[6.1,6.1],[3.9,5.43],
    [3.8,7.77],[1.57,6.9],[1.12,4.7],[-1.0,3.8],[-2.75,1.9]],
  [[1.9,17.7],[3.5,14.8],[8.0,13.5],[9.2,15.2],[11.5,14.75],[12.0,12.5],[16.5,11.9],
    [17.3,14.0],[14.6,16.2],[11.4,17.1],[11.9,19.0],[8.55,19.5],[7.0,17.5],[3.2,19.5]],
  [[12.0,-11.5],[13.3,-13.9],[16.35,-13.5],[17.7,-11.55],[20.15,-12.35],[21.3,-9.75],
    [19.6,-7.3],[22.88,-5.64],[21.2,-3.9],[17.7,-4.7],[16.9,-7.1],[14.4,-6.65],[14.6,-9.9]],
  [[22.2,1.9],[25.1,.9],[26.25,3.35],[31.1,3.8],[30.9,6.72],[33.65,8.15],[32.4,11.2],[35.2,14.3],
    [32.3,15.8],[29.35,13.7],[26.7,12.6],[28.22,10.05],[25.9,9.3],[24.25,6.3],[21.9,5.2]],
].map((outline,i)=>jaggedCut(outline,431+i*173));
const apronMud = [
  trace([[-28.1,11.4,1.11],[-23.3,10.7,2.88],[-18.8,9.73,3.20],[-15.6,8.2,1.61],[-12.1,9.0,.42]],1.37),
  trace([[3.3,20.1,.8],[5.8,15.4,2.72],[9.27,14.4,3.31],[12.5,12.7,2.22],[17.1,15.2,.43]],1.42),
  trace([[17.5,-14.6,.34],[18.3,-9.4,2.31],[20.4,-5.9,1.91],[22.9,-2.4,2.39],[26.2,.2,1.34],[25.7,3.8,.41]],1.07),
];

function jaggedCut(points,seed) {
  const xs=points.map(p=>p[0]),zs=points.map(p=>p[1]);
  const minX=Math.min(...xs)-1.65,maxX=Math.max(...xs)+1.65;
  const minZ=Math.min(...zs)-1.65,maxZ=Math.max(...zs)+1.65;
  const segments=points.map(([ax,az],i)=>{
    const [bx,bz]=points[(i+1)%points.length],dx=bx-ax,dz=bz-az;
    return {ax,az,bx,bz,dx,dz,inv:1/(dx*dx+dz*dz),lip:.13+hash(i,seed,19)*.36};
  });
  return (x,z,wear)=>{
    if(x<minX||x>maxX||z<minZ||z>maxZ)return null;
    let inside=false,distance=Infinity, lipWidth=0, light=0;
    for(const e of segments){
      const u=x-e.ax,v=z-e.az;
      if((e.az>z)!==(e.bz>z)&&u<e.dx*v/e.dz)inside=!inside;
      const t=clamp((u*e.dx+v*e.dz)*e.inv);
      const px=u-t*e.dx,pz=v-t*e.dz,d2=px*px+pz*pz;
      if(d2>=distance)continue;
      distance=d2;lipWidth=e.lip;
      light=(-e.dz*.37+e.dx*.93)*Math.sqrt(e.inv);
    }
    const depth=(inside?1:-1)*Math.sqrt(distance)+wear;
    return {depth, lipWidth, light, seed};
  };
}

function exposedLayers(x,z,chip,warp) {
  let best=null;
  for(const cut of delaminations){
    const sample=cut(x,z,chip*.53);
    if(sample&&(!best||sample.depth>best.depth))best=sample;
  }
  if(!best)return {field:0,soil:0,base:0,rubble:0,lip:0,undercut:0,seed:0};
  const {depth,lipWidth,light,seed}=best;
  const bevel=lipWidth*(1+warp*.45);
  const edgeGrain=smooth(.13,.72,noise(x*2.1,z*2.5,seed+389)+warp*.33);
  const field=smooth(-.06,.105,depth);
  const lip=smooth(-.05,.02,depth)*(1-smooth(.035,bevel,depth))
    * (.20+.80*smooth(-.60,.62,light))*(.30+.70*edgeGrain);
  const undercut=smooth(bevel*.53,bevel+.06,depth)*(1-smooth(bevel+.12,bevel+.48,depth))
    * (.58+.42*(1-edgeGrain));
  const soil=smooth(bevel+.02,bevel+.24,depth);
  const base=soil*smooth(.34,.75,noise(x*.54,z*.63,seed)+warp*.32);
  return {field,soil,base,rubble:smooth(-1.48,.1,depth),lip,undercut,seed};
}

/** Irregular neighboring plates share fissures. Each plate's own slope controls its baked brightness. */
function bedrock(x,z,seed) {
  const angle=(seed%23)*.12,c=Math.cos(angle),s=Math.sin(angle);
  const u=(x*c+z*s)*.63,v=(z*c-x*s)*.84;
  const a=Math.floor(u),b=Math.floor(v);
  let first=Infinity,second=Infinity,faceU=0,faceV=0,ix=0,iz=0;
  for(let j=-1;j<=1;j++)for(let i=-1;i<=1;i++){
    const gx=a+i,gz=b+j;
    const dx=u-gx-.13-hash(gx,gz,seed+83)*.74;
    const dz=v-gz-.13-hash(gx,gz,seed+161)*.74;
    const d=dx*dx+dz*dz;
    if(d<first){second=first;first=d;ix=gx;iz=gz;faceU=dx;faceV=dz;}
    else if(d<second)second=d;
  }
  const gap=Math.sqrt(second)-Math.sqrt(first);
  const fissure=.065+.145*hash(ix,iz,seed+133);
  const plate=smooth(fissure*.62,fissure,gap);
  const yaw=hash(ix,iz,seed+251)*Math.PI*2;
  const tilt=faceU*Math.cos(yaw)+faceV*Math.sin(yaw);
  const chipped=smooth(-.23,-.02,tilt);
  const crown=hash(ix,iz,seed+27);
  const hardFace=plate*(12+crown*27+chipped*17);
  const edge=(1-smooth(fissure,fissure+.105,gap))*plate;
  return hardFace + edge*14*chipped - (1-plate)*(13+crown*9);
}

/** Uneven stones, with a contact foot and separately lit facets. The carrier field controls density. */
function pebbles(x,z,cell,salt,density) {
  if (density <= .01) return 0;
  const ix=Math.floor(x/cell),iz=Math.floor(z/cell);
  let top=0, shadow=0;
  for(let j=-1;j<=1;j++)for(let i=-1;i<=1;i++){
    const gx=ix+i,gz=iz+j;
    const presence=hash(gx,gz,salt);
    if(presence>density)continue;
    const rx=(gx+.16+hash(gx,gz,salt+13)*.68)*cell,rz=(gz+.14+hash(gx,gz,salt+31)*.72)*cell;
    const dx=x-rx,dz=z-rz;
    const a=(hash(gx,gz,salt+93)-.5)*3.1,c=Math.cos(a),s=Math.sin(a);
    const u=(dx*c+dz*s)/cell,v=(-dx*s+dz*c)/cell;
    const long=.18+hash(gx,gz,salt+53)*.26,short=.12+hash(gx,gz,salt+67)*.17;
    const facet=Math.max(Math.abs(u)/long,Math.abs(v)/short,(.92*Math.abs(u)+.65*Math.abs(v))/long);
    const rock=1-smooth(.72,1.03,facet);
    const shade=(1-smooth(.78,1.20,facet))*(.63+.37*smooth(-.16,.22,dx*.59+dz*.81));
    const faceTone=7+smooth(-.21,.12,-u-v*.92)*27+hash(gx,gz,salt+117)*14;
    top=Math.max(top,rock*faceTone);
    shadow=Math.max(shadow,shade*(1-rock*.75)*19);
  }
  return top-shadow;
}

function longGrate(x, z, cx, cz, dx, dz, length, width) {
  const s = (x-cx)*dx+(z-cz)*dz, t = (x-cx)*dz-(z-cz)*dx;
  const cross = Math.abs(t), along = Math.abs(s);
  const rim = (1-smooth(width*.88,width,cross)) * (1-smooth(length-.18,length,along));
  const space = Math.abs(s - Math.round(s/.46)*.46);
  const slot = smooth(.092,.145,space) * (1-smooth(width*.65,width*.79,cross)) * rim;
  return [rim,slot];
}

function poolLight(x, z, cx, cz, dx, dz, width, length) {
  const across = ((x - cx) * dz - (z - cz) * dx) / width;
  const along = ((x - cx) * dx + (z - cz) * dz) / length;
  return Math.exp(-across * across - along * along);
}

function localContacts(placements) {
  return placements.map(({x,z,w,d,yaw,power,vehicle})=>{
    const sn=Math.sin(yaw),cs=Math.cos(yaw),reach=Math.hypot(w,d)+1.52;
    return (u,v)=>{
      if (Math.abs(u-x)>reach || Math.abs(v-z)>reach) return 0;
      const dx=u-x,dz=v-z;
      const across = Math.abs(dx*cs-dz*sn);
      const along = Math.abs(dx*sn+dz*cs);
      const edge = Math.max(across/w,along/d);
      const bed = (1-smooth(.52,1.42,edge))*power;
      if (!vehicle) return bed;
      const wheel = Math.hypot((across-.90)/.45,(along-1.28)/.72);
      return bed + (1-smooth(.30,1.05,wheel))*power*.39;
    };
  });
}

export function stormgateDeckTexture(placements) {
  const dimension = 1024;
  const contacts = localContacts(placements);
  return pngRgba(dimension, dimension, (i, j) => {
    const x=coordinate(deckX,(i+.5)/dimension),z=coordinate(deckZ,(j+.5)/dimension);
    const broad = noise(x * .075, z * .075, 42);
    const warp = noise(x * .29, z * .34, 119) - .5;
    const aggregate = noise(x * 2.4 + warp, z * 2.8 - warp, 740) - .5;
    const chip = warp * .84 + aggregate * .29;
    const grains = (hash(i, j, 57) - .5) * 3.2;
    const quiet = (1 - smooth(6.5, 14.5, Math.abs(x - z * .1)))
      * smooth(-16, -5, z) * (1 - smooth(12, 23, z));

    // 三个闸口流入一片北渠。渠尾按各处冲刷深度起伏，泡沫沿水口扩散。
    const mouth = -17.72 + (noise(x * .32, .2, 72) - .5) * .55 + warp * .24;
    const inlet = (1 - smooth(15.05, 15.36, Math.abs(x))) * smooth(-24.8, -24.45, z);
    const basin = inlet * (1 - smooth(-.16, .11, z - mouth));
    const drains = Math.max(westRunoff(x, z, chip), eastRunoff(x, z, chip));
    const water = Math.max(basin, smooth(.57, .96, drains) * .83);
    const fall = clamp((z + 21) / 3.8);
    let spill = 0;
    if (basin > 0) {
      const width = .62 + fall * 1.64;
      for (const gap of gateCenters) {
        spill = Math.max(spill, 1 - smooth(.3, width, Math.abs(x - gap - warp * .65)));
      }
      spill *= 1 - fall * .7;
    }
    const foam = Math.max(inlet * (1 - smooth(.13, .46, Math.abs(z - mouth + .12)))
      * smooth(.22, .81, broad + warp), spill * smooth(-21.2, -20.4, z) * smooth(.25, .85, broad + warp));
    let silt = 0;
    for (const lobe of siltLobes) silt = Math.max(silt, lobe(x, z, chip));
    const shallowTide = silt * smooth(.11, .60, broad + warp);
    const minerals = clamp(inlet * smooth(-.15, .16, z - mouth) * (1 - smooth(.22, .83, z - mouth + chip))
      + runoffSpread(x, z, chip) * smooth(.16, .75, broad + warp) * .61
      + drains * (1 - water) * .37 + shallowTide * .42);
    const tires = Math.max(leftRuts(x, z, chip) * .8, rightRuts(x, z, chip));

    let repair = 0;
    let repairCover = 0;
    for (const [coverage, tone] of repairs) {
      const fill = coverage(x, z, chip);
      repair = lerp(repair, tone * (.74 + broad * .53) + aggregate * 5, fill);
      repairCover = Math.max(repairCover, fill);
    }
    let seam = 0;
    for (const join of joins) seam = Math.max(seam, join(x, z, chip * .30));
    const brokenEdge = washout(x, z, chip * .42);
    const brokenLip = washout(x, z, chip * .42 - .18) - brokenEdge;
    const scuff = scuffedTurn(x, z, chip * 1.32) * (.69 + warp * .60);
    const exposed = Math.max(repairCover * .58, scuff, tires * .61) * (1 - quiet * .74);
    const grit = exposed * (aggregate * 16 + grains * .6 + smooth(.04, .35, aggregate) * 4);
    const layers = exposedLayers(x,z,chip,warp);
    const clusters = smooth(.08,.80,noise(x*.41,z*.48,567)+warp*.56);
    let driftedSilt=0;
    for(const bank of apronMud) driftedSilt=Math.max(driftedSilt,bank(x,z,chip*1.44));
    const drift = driftedSilt*smooth(.07,.74,broad+warp*.93+clusters*.35)*(1-layers.field*.75);
    const outside = (layers.rubble-layers.soil) * (.16 + .33*clusters) + drift*.16;
    const gravelBed = clamp(layers.soil*(.38+.44*clusters)+outside);
    const stones = pebbles(x,z,.41,541,gravelBed*.59)*.77
      + pebbles(x,z,.88,677,gravelBed*.51+outside*.39)*1.09
      + pebbles(x,z,1.72,883,layers.soil*(.14+clusters*.25)+outside*.14)*1.47;
    const planes=layers.base>.015?bedrock(x,z,layers.seed)*layers.base:0;
    const tornLip = layers.lip*(29+clusters*24) - layers.undercut*(33+clusters*14);
    const skin = (noise(x*.32,z*.40,221)-.47)*13
      + (clusters-.46)*(6+drift*10) - (1-smooth(.18,.49,aggregate+.40))*drift*6;
    let paint = 0;
    for (const mark of markings) paint = Math.max(paint, mark(x, z, chip * .22));
    paint *= smooth(.18, .62, broad * .6 + warp * .52 + .23) * (1 - repairCover * .83)
      * (1 - seam * .21) * (1 - drains * .76) * (1 - smooth(.29, .48, aggregate) * .83)
      * (1 - layers.field*.97);

    // Ambient occlusion and reflected fixtures are tied to the shed, demolition piles and outfalls.
    let footprint = 0;
    for(const shade of contacts) footprint = Math.max(footprint,shade(x,z));
    const bay = bayPad(x,z,chip*.64);
    const oil = eastOil(x,z,chip) * (.63 + .37*broad);
    const dockSpill = dockLeak(x,z,chip*.84) * (.52 + .48*broad);
    const dockShade = poolLight(x,z,-35.6,-7.6,0,1,3.25,5.25) * 16
      + poolLight(x,z,34.0,15.2,.62,.78,3.2,6.05) * 16
      + poolLight(x,z,-24.15,21.4,.98,.20,1.47,3.20) * 16
      + poolLight(x,z,0,-21.9,1,0,1.72,14.9) * 18 + footprint;
    const copper = (poolLight(x, z, -28.2, -9.75, .95, .31, 2.8, 7.1) * 1.16
      + poolLight(x, z, -27.9, -4.2, .90, -.43, 2.4, 6.8) * .85
      + poolLight(x, z, -21.2, 17.7, .54, -.84, 3.1, 5.4) * .57
      + poolLight(x, z, 31.4, -10.1, .89, -.46, 2.71, 5.72)*.53
      + poolLight(x, z, 18, 16.2, .87, .49, 2.65, 8.58)*.33)
      * (.89 + broad * .20) * (1 - quiet * .12) * (1 - exposed * .18 - shallowTide * .14);
    const cobalt = poolLight(x,z,28.7,8.9,.82,.573,3.2,8.2) * .91
      + poolLight(x,z,10.9,-16.2,.19,.982,2.2,3.6) * .82
      + poolLight(x,z,-7.2,-16,.18,.984,1.5,3.9) * .44
      + poolLight(x,z,24.6,-15.2,.81,.586,2.9,4.85)*.53;
    const grating = longGrate(x,z,21.3,-11.25,.77,.638,5.8,.59);
    const mouthGrate = longGrate(x,z,26.1,-6.1,.8,.6,1.35,.66);
    const grate = Math.max(grating[0],mouthGrate[0]), slots = Math.max(grating[1],mouthGrate[1]);
    const iron = ironRun(x,z,chip) * (1-grate) * 10;
    const rust = Math.max(rustRun(x,z,chip), stockyardRun(x,z,chip)*.64, dockSpill*.82) * (.61 + .39 * broad);
    const gravel = stockyardRun(x,z,chip) * (smooth(.13,.3,aggregate)*15-9);
    const tideLoss = smooth(23, 29, -z) + smooth(34, 43, Math.abs(x)) * .7;
    const tone = ((broad - .5) * 15 + warp * 4.8 + aggregate * 3.2 + grains) * (1 - quiet * .69)
      + (repair - seam * 8 - brokenEdge * 17 + brokenLip * 6 - tires * 8
        + grit - scuff * 7 - shallowTide * 5) * (1 - quiet * .32) - 9 * tideLoss + 4 * quiet
      - dockShade - iron - slots * 24 + (grate-slots)*15 + gravel
      + bay*(8.2+aggregate*11.2) - bayLoss(x,z,chip*.21)*18 - oil*26 - dockSpill*9
      + (tornLip + stones + planes + skin - drift*(4+clusters*6)) * (1 - quiet*.25) * (1-grate*.95);
    const depth = smooth(-24.1, -17.7, z);
    const wetness = clamp(.29 + broad * .29 + warp * .105 + tires * .22 + drains * .23 + minerals * .10
      + shallowTide * .14 - scuff * .05 - paint * .09 - quiet * .065 + rust * .13 + cobalt*.07
      + oil*.32 + dockSpill*.19 - footprint*.002
      - layers.soil*(.19+clusters*.085) - layers.base*.13 + layers.undercut*.24
      + drift*(.06 + smooth(.34,.75,aggregate+.33)*.16));

    // The dark saturated subsoil and pale split shale follow the same cut, with no color or relief on the water.
    const sediment = (layers.soil-layers.base*.92+drift*.48) * (1-grate);
    const shale = layers.base*(1-grate);
    return [
      lerp(60 + tone + copper * 82 + paint * 63 + minerals * 16 + rust * 36 + cobalt * 5 + sediment*7 + shale*21, 19 + depth * 8 + foam * 25, water),
      lerp(71 + tone + copper * 43 + paint * 47 + minerals * 24 + rust * 9 + cobalt * 24 - sediment*13 + shale*15, 57 + depth * 18 + foam * 43, water),
      lerp(80 + tone + copper * 12 + paint * 16 + minerals * 19 - rust * 9 + cobalt * 41 - sediment*30 + shale*9, 83 + depth * 28 + foam * 46, water),
      lerp(lerp(62, 242, wetness), 236, water),
    ];
  });
}
