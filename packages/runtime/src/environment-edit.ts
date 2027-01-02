import type { EnvironmentData, SceneNode } from '@aether/scene';
import { validateSceneEnvironment } from '@aether/scene';
export const ENVIRONMENT_EDIT_PATHS = ['ambient.color', 'ambient.intensity', 'hemisphere.sky', 'hemisphere.skyIntensity',
  'hemisphere.ground', 'hemisphere.groundIntensity', 'fog.color', 'fog.density', 'rim.color', 'rim.intensity',
  'rim.power', 'rim.topBias', 'exposure'] as const;
export const ATMOSPHERE_EDIT_PATHS = ['sky', 'comic',
  'sky.texture', 'sky.texture.path', 'sky.texture.guid', 'sky.textureMix', 'sky.textureYaw',
  ...['zenith', 'horizon', 'ground', 'cloud', 'cloudCoverage', 'cloudScale', 'cloudSpeed', 'sunColor', 'sunSize',
    'sunDirection[0]', 'sunDirection[1]', 'sunDirection[2]'].map(key => `sky.${key}`),
  ...['tonemapMode', 'contactShadowOpacity', 'outlineWidth', 'inkColor', 'shadowMult', 'shadowMix', 'shadowTint',
    'litSat', 'halftoneStrength', 'halftoneSize', 'vignette'].map(key => `comic.${key}`),
  'fog.worldEdge',
  ...['centerXZ[0]', 'centerXZ[1]', 'innerHalfSize[0]', 'innerHalfSize[1]', 'outerHalfSize[0]', 'outerHalfSize[1]',
    'baseY', 'heightM', 'color', 'opacity', 'driftMps[0]', 'driftMps[1]'].map(key => `fog.worldEdge.${key}`),
] as const;
export function environmentValue(env: EnvironmentData, path: string): unknown {
  let value: unknown = env;
  for (const key of path.split('.')) value = value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;
  return value;
}
export function validEnvironmentValues(env: EnvironmentData, nodes: readonly SceneNode[]): boolean {
  // The scene schema owns optional atmosphere validation too. Never allow an edit
  // that only fails later at Save after it has already polluted undo history.
  if (validateSceneEnvironment(env, nodes).length) return false;
  return ENVIRONMENT_EDIT_PATHS.every(path => {
    const v = environmentValue(env, path);
    if (path.endsWith('color') || path === 'hemisphere.sky' || path === 'hemisphere.ground') return typeof v === 'string' && /^#[\da-f]{6}$/i.test(v);
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= (path === 'rim.topBias' ? 1 : 20);
  });
}
