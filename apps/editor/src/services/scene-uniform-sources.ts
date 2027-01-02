import { MATERIAL_STATE_FIELDS, type SurfaceWeathering } from '@aether/scene';
import type { LabParams, MaterialState } from '../params';
import type { SceneObject } from '../renderer';

const materialKeys = MATERIAL_STATE_FIELDS as readonly (keyof MaterialState)[];
const nonUniform = new Set<keyof LabParams>(['materials', 'cameraElevation', 'autoOrbit', 'editTarget', 'outlineEnabled', 'pointPosition']);

interface PoseSource { x: number; y: number; z: number; scale: number; q: readonly number[]; revision: number }

/** Detect changes in authored inputs before performing GPU uniform packing. */
export class SceneUniformSources {
  private frame: LabParams | undefined;
  private frameKeys: (keyof LabParams)[] = [];
  private width = 0;
  private height = 0;
  private readonly material = new Map<number, { value: MaterialState; texture: boolean; pavingSize: number; focus: boolean;
    weathering?: SurfaceWeathering }>();
  private readonly poses = new WeakMap<SceneObject, PoseSource>();
  private readonly transformSlots = new Map<number, number>();
  private poseRevision = 0;

  frameChanged(p: LabParams, width: number, height: number): boolean {
    const before = this.frame;
    if (before && width === this.width && height === this.height &&
        this.frameKeys.every(key => Object.is(before[key], p[key])) &&
        p.pointPosition.every((value, i) => Object.is(before.pointPosition[i], value))) return false;
    if (!before) this.frameKeys = (Object.keys(p) as (keyof LabParams)[]).filter(key => !nonUniform.has(key));
    this.frame = { ...p, pointPosition: [...p.pointPosition], materials: [] };
    this.width = width;
    this.height = height;
    return true;
  }

  materialChanged(slot: number, value: MaterialState, texture: boolean, pavingSize = 0, focus = false,
    weathering?: SurfaceWeathering): boolean {
    const before = this.material.get(slot);
    if (before && before.texture === texture && before.pavingSize === pavingSize && before.focus === focus
      && before.weathering?.profile === weathering?.profile && before.weathering?.scaleM === weathering?.scaleM
      && before.weathering?.strength === weathering?.strength
      && materialKeys.every(key => Object.is(before.value[key], value[key]))) return false;
    this.material.set(slot, { value: { ...value }, texture, pavingSize, focus, ...(weathering && { weathering: { ...weathering } }) });
    return true;
  }

  poseChanged(object: SceneObject, y: number): boolean {
    const old = this.poses.get(object), [x,,z] = object.pos, q = object.quat, scale = object.scale;
    if (old && old.x === x && old.y === y && old.z === z && old.scale === scale && q.every((value, i) => old.q[i] === value)) return false;
    this.poses.set(object, { x, y, z, scale, q: [...q], revision: ++this.poseRevision });
    return true;
  }

  poseVersion(object: SceneObject): number { return this.poses.get(object)?.revision ?? 0; }

  slotChanged(slot: number, object: SceneObject): boolean {
    const revision = this.poseVersion(object);
    if (this.transformSlots.get(slot) === revision) return false;
    this.transformSlots.set(slot, revision);
    return true;
  }
}
