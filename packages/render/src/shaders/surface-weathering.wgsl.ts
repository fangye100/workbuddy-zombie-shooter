/** Only opted-in static material slots call these layers. All distances are in world metres. */
export const SURFACE_WEATHERING_WGSL = /* wgsl */ `
// Value and analytic slope from the same four corners. No neighbour evaluations for bumps.
fn surfaceNoise(p: vec2f) -> vec3f {
  let i = floor(p);
  let t = fract(p);
  let u = t * t * (3.0 - 2.0*t);
  let du = 6.0 * t * (1.0-t);
  let a = pavingHash(i);
  let b = pavingHash(i+vec2f(1,0));
  let c = pavingHash(i+vec2f(0,1));
  let d = pavingHash(i+vec2f(1,1));
  let lo = mix(a, b, u.x);
  let hi = mix(c, d, u.x);
  return vec3f(mix(lo, hi, u.y), mix(b-a, d-c, u.y)*du.x, (hi-lo)*du.y);
}

struct WeatheredSurface { albedo: vec3f, normal: vec3f, roughness: f32 };

fn surfaceWeathering(position: vec3f, height: f32, normal: vec3f, source: vec4f,
    linear: vec3f, sourceRough: f32, scaleM: f32, strength: f32, wet: f32) -> WeatheredSurface {
  let chroma = max(max(source.r, source.g), source.b) - min(min(source.r, source.g), source.b);
  let paint = max(smoothstep(.061, .18, chroma), smoothstep(.48, .71, max(source.r,max(source.g,source.b))));
  let coating = abs(strength) * (1.0 - paint*.88);
  let inverse = 1.0/max(.35, scaleM);
  if (strength > 0.0) {
    // Blue basin/drain pigment and its high wetness alpha already belong to the authored deck.
    let water = smoothstep(.13,.235,source.b-source.r) * smoothstep(.72,.9,source.a)
      * (1.0-smoothstep(.18,.29,source.r));
    let amount = coating * (1.0-water);
    let p = position.xz * inverse;
    let coarse = surfaceNoise(p*.51 + vec2f(7.1, -2.7));
    let chips = surfaceNoise(p*1.55 + vec2f(.65, 1.77));
    let grit = surfaceNoise(p*5.4);
    let fissure = chips.x - .52 + (coarse.x-.5)*.72;
    let broken = smoothstep(.26, .55, coarse.x) * smoothstep(.36, .67, grit.x+.25);
    let split = (1.0-smoothstep(.024, .068, abs(fissure))) * broken;
    let lip = smoothstep(.01,.08,fissure) * (1.0-smoothstep(.085,.19,fissure)) * broken;
    let relief = coarse.x*.26 + chips.x*.48 + grit.x*.26 - split*.32 + lip*.12;
    let siltLine = .40 + wet*.11 + (.50-coarse.x)*.15;
    let bog = (1.0-smoothstep(siltLine-.10,siltLine+.09,relief))
      * (1.0-smoothstep(.48,.81,coarse.x)) * (.74+wet*.26);
    let gravel = smoothstep(siltLine-.03,siltLine+.15,relief)
      * smoothstep(.38,.73,coarse.x*.71+chips.x*.29);
    let algae = bog * smoothstep(.39,.71,chips.x*.61+grit.x*.39);
    let cement = mix(linear*1.1, vec3f(.215,.23,.222), .67) * (.82 + coarse.x*.34);
    let stone = mix(vec3f(.12,.102,.082), vec3f(.34,.282,.199), grit.x) * (.80+chips.x*.32);
    let mud = mix(vec3f(.082,.059,.037), vec3f(.099,.128,.047), algae) * (1.08-wet*.25);
    var albedo = mix(mix(cement, stone, gravel), mud, bog*.91);
    albedo = albedo * (1.0 - split*.69 + lip*.29);
    let slope = (chips.yz * (.047 + gravel*.13) + grit.yz*(.020 + gravel*.08)
      + chips.yz * (lip-split) * .22) * amount * (1.0-bog*.63);
    let n = normalize(normal-vec3f(slope.x,0,slope.y));
    let rough = clamp(.71 + gravel*.23 - bog*(.13+wet*.30), .22, .96);
    return WeatheredSurface(mix(linear, albedo, amount), n, mix(sourceRough,rough,amount));
  }
  let up = abs(normal.y);
  let tangent = select(vec2f(0,1),vec2f(1,0),abs(normal.z)>abs(normal.x));
  let p = mix(vec2f(dot(position.xz,tangent),position.y), position.xz, smoothstep(.54,.94,up))*inverse;
  let fields = surfaceNoise(p*vec2f(.89,.72));
  let runs = surfaceNoise(p*vec2f(5.2,1.1) + vec2f(12,3));
  let exposure = .53 + .47*dot(normal,vec3f(.64,0,-.77));
  let foot = 1.0-smoothstep(.12,1.28 + fields.x*1.31+wet*.58,max(0.0,height));
  let damp = foot * (.36+.64*fields.x) * (.48+wet*.52);
  let moss = foot * smoothstep(.31,.67,fields.x*.72+runs.x*.28) * (1.0-exposure*.53);
  let rust = smoothstep(.49,.77,fields.x*.58+runs.x*.42) * (.38+exposure*.62);
  let split = (1.0-smoothstep(.018,.053,abs(runs.x-.44+(fields.x-.5)*.32))) * (1.0-damp*.78);
  var aged = linear * (1.0 - damp*.51 - split*.30);
  aged = mix(aged, vec3f(.097,.12,.048), moss*.86);
  aged = mix(aged, mix(vec3f(.103,.043,.021),vec3f(.337,.116,.038),runs.x), rust*.86);
  let slope = runs.yz*(.03+rust*.1+split*.07)*coating;
  let bump = vec3f(tangent.x*slope.x, slope.y*(1.0-up), tangent.y*slope.x);
  let n = normalize(normal - (bump-normal*dot(bump,normal)));
  let rough = clamp(sourceRough + rust*.21 + moss*.10 - damp*(.12+wet*.34),.23,.98);
  return WeatheredSurface(mix(linear, aged, coating), n, mix(sourceRough,rough,coating));
}
`;
