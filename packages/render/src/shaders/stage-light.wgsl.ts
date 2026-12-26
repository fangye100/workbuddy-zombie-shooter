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
`;
