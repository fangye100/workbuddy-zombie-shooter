/** 两条流各自紧密排列，索引对应原 20 个 f32。映射同时供 CPU 写入与 WGSL 重建。 */
export const ACTOR_STREAM_WORDS = [[0, 2, 3, 11, 13, 16, 17, 18], [1, 4, 5, 6, 7, 8, 9, 10, 12, 14, 15, 19]] as const;
export const ACTOR_STREAM_LAYOUTS: GPUVertexBufferLayout[] = ACTOR_STREAM_WORDS.map((words, stream) => ({
  arrayStride: words.length * 4, stepMode: 'instance',
  attributes: Array.from({length: words.length / 4}, (_, i) => ({ shaderLocation: (stream ? 10 : 8) + i, offset: i * 16, format: 'float32x4' as const })),
}));
const lanes = ACTOR_STREAM_WORDS.flat();
export const ACTOR_STREAM_INPUTS = Array.from({length:5}, (_, i) => '@location('+(8+i)+') stream'+i+' : vec4f,').join('\n');
export const ACTOR_STREAM_ROW = 'DInst('+Array.from({length:5}, (_, g) => 'vec4f('+Array.from({length:4}, (_, c) => {
  const word = lanes.indexOf((g*4+c) as typeof lanes[number]);
  return 'stream'+(word>>2)+'.'+'xyzw'[word%4];
}).join(',')+')').join(',')+')';

export class ActorStreams {
  private hot: Uint32Array<ArrayBuffer>;
  private cold: Uint32Array<ArrayBuffer>;
  private validCount = 0;
  private hotBuffer: GPUBuffer;
  private coldBuffer: GPUBuffer;
  constructor(device: GPUDevice, capacity: number) {
    this.hot = new Uint32Array(capacity * 8);
    this.cold = new Uint32Array(capacity * 12);
    const make = (name: string, size: number) => device.createBuffer({label:'actor-stream-'+name, size, usage:GPUBufferUsage.COPY_DST | GPUBufferUsage.VERTEX});
    this.hotBuffer = make('hot', this.hot.byteLength);
    try { this.coldBuffer = make('cold', this.cold.byteLength); } catch (e) { this.hotBuffer.destroy(); throw e; }
  }
  upload(queue: GPUQueue, instances: Float32Array<ArrayBuffer>, count: number): void {
    const src = new Uint32Array(instances.buffer, instances.byteOffset, count*20);
    let dirty = count > this.validCount;
    const hot = this.hot, cold = this.cold;
    for (let i=0; i<count; i++) {
      const o=i*20, h=i*8, c=i*12;
      for (let j=0;j<8;j++) hot[h+j]=src[o+ACTOR_STREAM_WORDS[0][j]!]!;
      for (let j=0;j<12;j++) {
        const v=src[o+ACTOR_STREAM_WORDS[1][j]!]!;
        if (cold[c+j]!==v) { cold[c+j]=v; dirty=true; }
      }
    }
    this.validCount=0; // 任何写入失败，下次都重发两条流。
    queue.writeBuffer(this.hotBuffer,0,hot,0,count*8);
    if (dirty) queue.writeBuffer(this.coldBuffer,0,cold,0,count*12);
    this.validCount=count;
  }
  bind(pass: GPURenderPassEncoder | GPURenderBundleEncoder): void {
    pass.setVertexBuffer(2,this.hotBuffer); pass.setVertexBuffer(3,this.coldBuffer);
  }
  destroy(): void { this.hotBuffer.destroy(); this.coldBuffer.destroy(); }
}
