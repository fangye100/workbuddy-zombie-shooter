import { DYNAMIC_INSTANCE_FLOATS, DYNAMIC_PART_DETACHED, type CoreDynamicBatch } from '@aether/render';
import { dynamicMeshBounds } from './view-clearance';

interface ContactObject {
  visible:boolean; background:boolean; localMin:readonly number[]; localMax:readonly number[];
  modelMatrix:ArrayLike<number>;
  removed?: boolean;
}

interface StaticSource { pose: number; visible: boolean; background: boolean; removed: boolean | undefined;
  min: readonly number[]; max: readonly number[] }
interface DynamicSource { instances: CoreDynamicBatch['instances']; revision: number | undefined; count: number;
  vertices: CoreDynamicBatch['vertices']; detached: CoreDynamicBatch['detachedBounds']; prepared: CoreDynamicBatch['prepared']; valid: boolean }
const none: readonly CoreDynamicBatch[] = [];

/** Pure derived rendering data. Authored transforms and runtime instances remain the owners. */
export class SceneContacts {
  private data=new Float32Array(0);
  private projection: Float32Array<ArrayBuffer> | undefined;
  private staticSources: StaticSource[] = [];
  private dynamicSources: DynamicSource[] = [];

  /** For unversioned or late-mutated batches the existing fresh projection remains authoritative. */
  read<T extends ContactObject>(objects: readonly T[], batches: readonly CoreDynamicBatch[] | null, pose: (object: T) => number): Float32Array<ArrayBuffer> {
    const dynamic = batches ?? none;
    if (this.projection && objects.length === this.staticSources.length && dynamic.length === this.dynamicSources.length &&
        objects.every((o,i) => { const before=this.staticSources[i]!;return before.pose===pose(o) &&
          before.visible===o.visible && before.background===o.background && before.removed===o.removed && before.min===o.localMin && before.max===o.localMax; }) &&
        dynamic.every((b,i) => { const before=this.dynamicSources[i]!;return b.instanceRevision!==undefined && !b.contactBoxes &&
          before.instances===b.instances && before.revision===b.instanceRevision && before.count===b.count && before.vertices===b.vertices &&
          before.detached===b.detachedBounds && before.prepared===b.prepared && before.valid===(b.prepared?.valid()??true); })) return this.projection;
    this.staticSources=objects.map(o=>({pose:pose(o),visible:o.visible,background:o.background,removed:o.removed,min:o.localMin,max:o.localMax}));
    this.dynamicSources=dynamic.map(b=>({instances:b.instances,revision:b.instanceRevision,count:b.count,vertices:b.vertices,
      detached:b.detachedBounds,prepared:b.prepared,valid:b.prepared?.valid()??true}));
    return this.projection=this.build(objects,batches);
  }

  clear(): void { this.projection=undefined;this.staticSources=[];this.dynamicSources=[]; }

  build(objects:readonly ContactObject[],batches:readonly CoreDynamicBatch[]|null):Float32Array<ArrayBuffer> {
    const max=objects.length+(batches??[]).reduce((n,b)=>n+b.count,0);
    if(this.data.length<max*8)this.data=new Float32Array(Math.max(512,max*8));
    const data=this.data;
    let at=0;
    const put=(x:number,y:number,z:number,yaw:number,rx:number,rz:number)=>{
      if(!Number.isFinite(x)||!Number.isFinite(y)||!Number.isFinite(z)||!Number.isFinite(yaw)||!Number.isFinite(rx)||!Number.isFinite(rz))return;
      data[at]=x;data[at+1]=y+0.016;data[at+2]=z;data[at+3]=yaw;
      data[at+4]=Math.max(0.12,rx);data[at+5]=Math.max(0.12,rz);data[at+6]=0;data[at+7]=0;at+=8;
    };
    for(const o of objects){
      if(!o.visible||o.background||o.removed)continue;
      const lo=o.localMin,hi=o.localMax,m=o.modelMatrix;
      const sx=Math.hypot(m[0]!,m[1]!,m[2]!),sy=Math.hypot(m[4]!,m[5]!,m[6]!),sz=Math.hypot(m[8]!,m[9]!,m[10]!);
      const h=(hi[1]!-lo[1]!)*sy,rx=(hi[0]!-lo[0]!)*sx*0.5,rz=(hi[2]!-lo[2]!)*sz*0.5;
      if(h<0.5||rx>7||rz>7)continue; // surfaces and large buildings need authored/map shadows, not blobs
      const x=(lo[0]!+hi[0]!)*0.5,z=(lo[2]!+hi[2]!)*0.5,y=lo[1]!;
      put(m[0]!*x+m[4]!*y+m[8]!*z+m[12]!,m[1]!*x+m[5]!*y+m[9]!*z+m[13]!,m[2]!*x+m[6]!*y+m[10]!*z+m[14]!,Math.atan2(m[8]!,m[10]!),rx,rz);
    }
    for(const b of batches??[]){
      if (b.prepared && !b.prepared.valid()) continue;
      if (b.contactBoxes) {
        for (let i = 0; i < b.count; i++) {
          const p = i * 6, c = b.contactBoxes;
          put(c[p]!, c[p+1]!, c[p+2]!, c[p+3]!, c[p+4]!, c[p+5]!);
        }
        continue;
      }
      const bounds=dynamicMeshBounds(b.vertices);
      const v=b.instances, end=Math.min(b.count,Math.floor(v.length/DYNAMIC_INSTANCE_FLOATS))*DYNAMIC_INSTANCE_FLOATS;
      for(let a=0;a<end;a+=DYNAMIC_INSTANCE_FLOATS){
        if (b.detachedBounds && ((v[a+14]! & DYNAMIC_PART_DETACHED) !== 0)) {
          const { min, max } = b.detachedBounds, yaw = v[a+3]!;
          const x = (min[0]! + max[0]!) * v[a+4]! / 2, z = (min[2]! + max[2]!) * v[a+6]! / 2;
          const c = Math.cos(yaw), s = Math.sin(yaw);
          put(v[a]! + c*x + s*z, v[a+1]! + min[1]!*v[a+5]!, v[a+2]! - s*x + c*z, yaw,
            (max[0]!-min[0]!)*v[a+4]!/2, (max[2]!-min[2]!)*v[a+6]!/2);
          continue;
        }
        put(v[a]!,v[a+1]!+bounds.minY*v[a+5]!,v[a+2]!,v[a+3]!,bounds.rx*v[a+4]!,bounds.rz*v[a+6]!);
      }
    }
    return data.subarray(0,at);
  }
}
