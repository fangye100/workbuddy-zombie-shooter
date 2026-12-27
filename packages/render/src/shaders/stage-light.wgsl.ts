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
    let cap = smoothstep(.01, .105, height) * smoothstep(.135, .21, side)
      * (1.0-smoothstep(.39, .47, side));
    let hood = smoothstep(.175, .245, height) * (1.0-smoothstep(.12, .17, side));
    // Dark helmet visor and split shoulder plates leave gaps even in the top-down silhouette.
    let visor = smoothstep(.032, .091, rest.z) * (1.0-smoothstep(.30, .345, height));
    let helmet = hood * (1.0-visor*.91);
    let underarm = 1.0-smoothstep(.035, .065, abs(side - .165));
    let plate = max(chest, sleeves) * (1.0-underarm*.52);
    let ivory = max(helmet, cap);
    let enamel = mix(mix(light.portraitShade.rgb, light.portraitCoat.rgb, plate), light.portraitLit.rgb, ivory);
    let topFace = smoothstep(-.10, .80, normal.y);
    let value = (.59 + .60*key + topFace*.32) * (.88 + .12*pigment);
    let edge = light.portraitLit.rgb * (.30 * (.32 + .68*key) * hem * hem * max(plate, ivory));
    return mix(color, enamel * value + color * .065 + edge, light.portraitLit.a);
  }
  let headShoulder = smoothstep(light.portraitShade.a - .16, light.portraitShade.a + .18, rest.y);
  let crest = select(headShoulder, .85, attachment);
  let facing = color * mix(.66, 1.0, key) + light.portraitShade.rgb * (.18 * (1.0-key));
  let warm = light.portraitLit.rgb * ((.20 + .57*key) * (.28 + .72*crest) * (.73 + .27*pigment) + hem*hem*key*.18);
  return mix(color, facing + warm, light.portraitLit.a);
}
`;
