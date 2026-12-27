/** One uniform layout for the static and instanced forward passes. */
export const LIGHTS_WGSL = /* wgsl */ `
struct Lights {
  keyDir : vec4f,
  keyColor : vec4f,
  fillSky : vec4f,
  fillGround : vec4f,
  rim : vec4f,
  ambient : vec4f,
  rimParams : vec4f,
  fog : vec4f,
  pointLight : vec4f,
  pointColor : vec4f,
  focusLight : vec4f,
  focusColor : vec4f,
  washAxis : vec4f,
  washShade : vec4f,
  washLight : vec4f,
  portraitLit : vec4f,
  portraitShade : vec4f,
  portraitCoat : vec4f,
};

fn lightWashZone(light : Lights, position : vec3f) -> f32 {
  let width = max(.01, light.washAxis.w);
  return smoothstep(-width, width, dot(position.xz, light.washAxis.xy) - light.washAxis.z);
}

fn applyLightWash(light : Lights, position : vec3f, normal : vec3f, albedo : vec3f, color : vec3f) -> vec3f {
  if (light.washShade.a <= .001 && light.washLight.a <= .001) { return color; }
  let zone = lightWashZone(light, position);
  let shade = mix(vec3f(1.0), vec3f(.44) + light.washShade.rgb * .56, (1.0-zone) * light.washShade.a);
  let fromLight = vec3f(light.washAxis.x * .88, .48, light.washAxis.y * .88);
  let facing = .42 + .58 * max(0.0, dot(normal, fromLight));
  return color * shade + albedo * light.washLight.rgb * (zone * light.washLight.a * facing);
}

fn focusContribution(light : Lights, position : vec3f, normal : vec3f, albedo : vec3f, gain : f32) -> vec3f {
  if (light.focusColor.a <= .001) { return vec3f(0.0); }
  let delta = light.focusLight.xyz - position;
  let d2 = dot(delta, delta);
  if (d2 >= light.focusLight.w * light.focusLight.w) { return vec3f(0.0); }
  let distance = sqrt(max(d2, .01));
  let fade = 1.0 - distance / light.focusLight.w;
  let diffuse = .16 + .84 * max(0.0, dot(normal, delta) / distance);
  let pigment = mix(albedo, sqrt(max(albedo, vec3f(0.0))), .28);
  return pigment * light.focusColor.rgb * (light.focusColor.a * fade * fade * diffuse * gain);
}

// Key a real shaded plane on the hero's upper silhouette; the opposite side stays blue-ink.
fn portraitPlanes(light : Lights, position : vec3f, normal : vec3f, view : vec3f, rest : vec3f,
    attachment : bool, albedo : vec3f, color : vec3f) -> vec3f {
  let dir = normalize(light.focusLight.xyz - position + vec3f(.001));
  let key = smoothstep(-.23, .69, dot(normal, dir));
  let pigment = clamp(luma(albedo)*3.1, 0.0, 1.0);
  let hem = (1.0 - clamp(dot(normal, view), 0.0, 1.0));
  if (!attachment && light.portraitCoat.a > .5) {
    // Rest-space masks follow the actual skin through twisting, recoil and locomotion.
    // Upper back and shoulder caps remain visible even from a near-overhead camera.
    let height = rest.y - light.portraitShade.a;
    let side = abs(rest.x);
    let chest = smoothstep(-.46, -.31, height) * (1.0-smoothstep(.25, .32, side));
    let sleeves = smoothstep(-.15, -.045, height) * (1.0-smoothstep(.37, .48, side));
    let shoulders = smoothstep(-.035, .09, height) * smoothstep(.145, .23, side)
      * (1.0-smoothstep(.39, .47, side));
    let hood = smoothstep(.175, .245, height) * (1.0-smoothstep(.12, .17, side));
    // Copper is the broad surface. A broken cream stripe marks one shoulder and the leading crest.
    let visor = smoothstep(.018, .069, rest.z) * (1.0-smoothstep(.31, .36, height));
    let crest = hood * (1.0-visor*.97) * (1.0-smoothstep(.030,.066,abs(rest.x+.016)));
    let stripe = shoulders * smoothstep(.255,.283,rest.x) * (1.0-smoothstep(.32,.347,rest.x));
    let underarm = 1.0-smoothstep(.035, .073, abs(side - .168));
    let collar = smoothstep(.108,.165,height) * (1.0-smoothstep(.180,.234,height))
      * (1.0-smoothstep(.15,.20,side));
    let plate = max(max(chest, sleeves), max(hood*(1.0-visor*.97),shoulders)) * (1.0-underarm*.73) * (1.0-collar*.73);
    let ivory = max(crest*.66, stripe*.78);
    let enamel = mix(mix(light.portraitShade.rgb, light.portraitCoat.rgb, plate), light.portraitLit.rgb, ivory);
    let topFace = smoothstep(-.10, .80, normal.y);
    let value = (.67 + .29*key + topFace*.20) * (.90 + .10*pigment);
    let edge = mix(light.portraitCoat.rgb,light.portraitLit.rgb,.38)
      * (.24 * (.38 + .62*key) * hem * hem * max(plate, ivory));
    return mix(color, enamel * value + edge, light.portraitLit.a);
  }
  let headShoulder = smoothstep(light.portraitShade.a - .16, light.portraitShade.a + .18, rest.y);
  let crest = select(headShoulder, .85, attachment);
  let facing = color * mix(.66, 1.0, key) + light.portraitShade.rgb * (.18 * (1.0-key));
  let warm = light.portraitLit.rgb * ((.16 + .39*key) * (.28 + .72*crest) * (.73 + .27*pigment) + hem*hem*key*.12);
  return mix(color, facing + warm, light.portraitLit.a);
}
`;
