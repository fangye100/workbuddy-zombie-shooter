/** Generic transient region mask; no game action or playback policy. */
import { validatePoseLayerBinding, type PoseLayerBinding, type PoseLayerPreset, type SkeletonData, type NodeLocal } from '@aether/scene';
export interface PoseLayerState {
  binding: PoseLayerBinding;
  /** Effective mask definition after preset resolution (library profile or inline). */
  mask: { roots: string[]; exclude: string[] };
  preset: string | null;
  /** Nodes with expanded weight > 0. */
  nodes: number[];
  /** Per-node weights: subtree default 1, bone overrides, global multiplier already applied. */
  weights: Float32Array;
  diagnostics: string[];
  clip: number;
  fromClip?: number;
  time: number;
  loop: boolean;
  transition?: { from: NodeLocal[]; elapsed: number; duration: number };
}
/** Strip Mixamo prefixes and case so preset/binding names survive retarget normalization. */
const jointKey = (name: string): string => name.replace(/^mixamorig[:_]?/i, '').toLowerCase();
export function createPoseLayerState(sk: SkeletonData, binding: PoseLayerBinding, presets?: Record<string, PoseLayerPreset>): PoseLayerState {
  const state: PoseLayerState = { binding: structuredClone(binding), mask: { roots: [], exclude: [] }, preset: binding.preset ?? null,
    nodes: [], weights: new Float32Array(sk.locals.length), diagnostics: validatePoseLayerBinding(binding), clip: -1, time: 0, loop: false };
  if (state.diagnostics.length) return state;
  const profile = binding.preset ? presets?.[binding.preset] : undefined;
  if (binding.preset && !profile) { state.diagnostics.push(`LAYER_PRESET: Unknown preset '${binding.preset}'; base retained`); return state; }
  // Binding-level exclude/bones override the preset; roots stay mutually exclusive (validated).
  const roots = profile?.roots ?? binding.roots ?? [], excluded = binding.exclude ?? profile?.exclude ?? [];
  const overrides = { ...(profile?.bones ?? {}), ...(binding.bones ?? {}) };
  state.mask = { roots: [...roots], exclude: [...excluded] };
  const names = new Map<string, number[]>();
  sk.jointNames.forEach((name, i) => { if (name) names.set(jointKey(name), [...(names.get(jointKey(name)) ?? []), sk.joints[i]!]); });
  function resolve(name: string): number {
    const found = names.get(jointKey(name));
    if (found?.length !== 1) { state.diagnostics.push(`LAYER_BONES: Missing or ambiguous ${name}; base retained`); return -1; }
    return found[0]!;
  }
  const rootNodes = roots.map(resolve), excludedNodes = excluded.map(resolve);
  if (state.diagnostics.length) return state;
  const descendants = (node: number, ancestors: number[]): boolean => {
    const seen = new Set<number>();
    for (let i = node; i >= 0; i = sk.parent[i]!) {
      if (seen.has(i) || i >= sk.parent.length) { state.diagnostics.push('LAYER_HIERARCHY: Invalid skeleton hierarchy; base retained'); return false; }
      seen.add(i); if (ancestors.includes(i)) return true;
    }
    return false;
  };
  // Check all parent chains even if a root is encountered before a broken ancestor.
  for (let node = 0; node < sk.locals.length; node++) descendants(node, []);
  if (state.diagnostics.length) return state;
  const weights = state.weights;
  for (let node = 0; node < sk.locals.length; node++)
    if (descendants(node, rootNodes) && !descendants(node, excludedNodes)) weights[node] = 1;
  for (const [bone, weight] of Object.entries(overrides)) {
    const node = resolve(bone);
    if (node < 0) return state;
    if (weights[node] === 0) { state.diagnostics.push(`LAYER_BONES: Override '${bone}' lies outside the mask subtree; base retained`); return state; }
    weights[node] = weight;
  }
  const scale = binding.weight ?? 1;
  if (scale !== 1) for (let i = 0; i < weights.length; i++) weights[i] = (weights[i] ?? 0) * scale;
  for (let node = 0; node < weights.length; node++) if ((weights[node] ?? 0) > 0) state.nodes.push(node);
  // An explicit weight of 0 disables the layer without a diagnostic; an empty mask at full strength is a config error.
  if (!state.nodes.length && scale > 0) state.diagnostics.push('LAYER_EMPTY: Mask contains no nodes; base retained');
  return state;
}
/** Effective hand-bone layer weight for IK handoff. Falls back to the global multiplier on rigs without unique hand joints. */
export function poseLayerHandWeight(layer: PoseLayerState, sk: SkeletonData): number {
  const lookup = new Map<string, number>();
  sk.jointNames.forEach((name, i) => { if (!name) return; const key = jointKey(name); if (!lookup.has(key)) lookup.set(key, sk.joints[i]!); });
  const hand = (name: string): number | null => {
    const key = jointKey(name), node = lookup.get(key);
    return node === undefined ? null : layer.weights[node] ?? 0;
  };
  const left = hand('LeftHand'), right = hand('RightHand');
  if (left === null && right === null) return layer.binding.weight ?? 1;
  return Math.max(left ?? 0, right ?? 0);
}
