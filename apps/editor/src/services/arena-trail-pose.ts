import type { SkeletonData } from '@aether/scene';
import type { PoseFrameOutput } from '@aether/render';
import type { ArenaTrailArms } from '@aether/zombie-game/presentation/ribbon-vfx-planner';

export interface PoseObserver {
  frameFor(nodeId: string, skeleton: SkeletonData, stamp: number): PoseFrameOutput | undefined;
  afterPose(actor: Float32Array, frame: PoseFrameOutput): void;
}

const worldPoint = (actor: Float32Array, bone: Float32Array): [number, number, number] => {
  const x=bone[12]!, y=bone[13]!, z=bone[14]!;
  return [actor[0]!*x+actor[4]!*y+actor[8]!*z+actor[12]!,
    actor[1]!*x+actor[5]!*y+actor[9]!*z+actor[13]!, actor[2]!*x+actor[6]!*y+actor[10]!*z+actor[14]!];
};

/** Request only the four joints used by the current player's blade, from the existing final pose. */
export class ArenaTrailPose implements PoseObserver {
  private skeleton: SkeletonData | null = null;
  private readonly output: PoseFrameOutput = { frameStamp: 0, stamp: -1, nodes: [], matrices: new Map() };
  constructor(private readonly node: () => string | undefined, private readonly consume: (arms: ArenaTrailArms) => void) {}

  frameFor(nodeId: string, skeleton: SkeletonData, stamp: number): PoseFrameOutput | undefined {
    if (nodeId !== this.node()) return;
    if (skeleton !== this.skeleton) {
      this.skeleton = skeleton;
      const hand = (name: string) => {
        const index = skeleton.jointNames.findIndex(n => n?.replace(/^mixamorig[:_]?/i,'') === name);
        return index < 0 ? -1 : skeleton.joints[index]!;
      };
      const left = hand('LeftHand'), right = hand('RightHand');
      const l = skeleton.parent[left] ?? -1, r = skeleton.parent[right] ?? -1;
      this.output.nodes = left >= 0 && right >= 0 && l >= 0 && r >= 0 ? [left,l,right,r] : [];
    }
    if (!this.output.nodes.length) return;
    this.output.frameStamp = stamp;
    return this.output;
  }

  afterPose(actor: Float32Array, frame: PoseFrameOutput): void {
    if (frame.stamp !== this.output.frameStamp) return;
    const [left,leftParent,right,rightParent] = this.output.nodes;
    const lh = frame.matrices.get(left!), lf = frame.matrices.get(leftParent!);
    const rh = frame.matrices.get(right!), rf = frame.matrices.get(rightParent!);
    if (!lh || !lf || !rh || !rf) return;
    this.consume({left:[worldPoint(actor,lh),worldPoint(actor,lf)],right:[worldPoint(actor,rh),worldPoint(actor,rf)]});
  }
}
