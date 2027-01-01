import type {RuntimeSession} from './session';
export interface WeaponMarkerRoot { x: number; y: number; z: number; yaw: number }
/** Shared with the existing visible weapon: same mount, marker and procedural recoil. */
export function weaponMarkerWorld(runtime: RuntimeSession, marker: 'primaryGrip'|'muzzle'|'supportGrip'|'magazine'|'chamber',
  recoil = true, display?: Readonly<WeaponMarkerRoot>, out: [number, number, number] = [0, 0, 0]): [number, number, number] {
  const player=display??runtime.player(),pose=runtime.weapons.poseIntent,p=pose.markers[marker].position;
  const x=p[0]+(recoil?pose.recoil.translation[0]:0),y=p[1]+(recoil?Math.sin(pose.recoil.pitchDeg*Math.PI/180)*p[0]:0),z=p[2];
  const yaw=player?.yaw??0,dx=Math.cos(yaw),dz=Math.sin(yaw);
  const yOffset = display ? display.y - runtime.table.posY[runtime.playerEntityId]! : 0;
  out[0] = (player?.x??0)+dx*x-dz*z; out[1] = runtime.weaponMount.position[1]+y+yOffset; out[2] = (player?.z??0)+dz*x+dx*z;
  return out;
}
