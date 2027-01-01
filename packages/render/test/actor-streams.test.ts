import {afterEach, expect, it, vi} from 'vitest';
import {ActorStreams} from '../src/actor-streams';

afterEach(() => vi.unstubAllGlobals());

it('逐位保留角色数据；增长、低频变动或写入失败才需要重发低频流', () => {
  vi.stubGlobal('GPUBufferUsage', {VERTEX:1, COPY_DST:2});
  const make = ({label,size}: GPUBufferDescriptor) => ({label, data:new Uint32Array(size/4), destroy:vi.fn()});
  const createBuffer = vi.fn(make);
  const streams = new ActorStreams({createBuffer} as unknown as GPUDevice, 3);
  const [hot,cold] = createBuffer.mock.results.map(r => r.value as ReturnType<typeof make>);
  const upload = vi.fn((buf: ReturnType<typeof make>, _:number, data:Uint32Array, start:number, count:number) => {
    buf.data.set(data.subarray(start,start+count));
  });
  const rows = new Float32Array(new ArrayBuffer(244),4,60);
  const bits = new Uint32Array(rows.buffer,4,60);
  bits.set(Array.from({length:60}, (_,i)=>i+1));
  const send = (n:number) => { upload.mockClear(); streams.upload({writeBuffer:upload} as unknown as GPUQueue,rows,n);return upload.mock.calls.map(c=>c[0].label); };
  expect(send(2)).toEqual(['actor-stream-hot','actor-stream-cold']);
  // 按 shader 的原始实例字段顺序从实际写入的两个缓冲读回第二行。
  const h = hot!.data.subarray(8), c = cold!.data.subarray(12);
  expect([h[0],h[1],h[2],h[3],c[0],c[1],c[2],c[3],c[4],c[5],c[6],h[4],h[5],h[6],c[7],c[8],h[7],c[9],c[10],c[11]]).toEqual([...bits.subarray(20,40)]);
  bits[0]=0x80000000;
  expect(send(2)).toEqual(['actor-stream-hot']);expect(hot!.data[0]).toBe(0x80000000);
  bits[1]=0x7fc00001; bits[12]=10; bits[13]=0x3f000000;
  expect(send(2)).toEqual(['actor-stream-hot']);
  expect([hot!.data[1], hot!.data[5], hot!.data[6]]).toEqual([0x7fc00001, 10, 0x3f000000]);
  bits[4]=0x7fc00001;
  expect(send(2)).toHaveLength(2);expect(cold!.data[0]).toBe(0x7fc00001);
  expect(send(1)).toHaveLength(1);expect(send(3)).toHaveLength(2);
  bits[4]=0x7fc00002;
  upload.mockImplementationOnce(()=>{}).mockImplementationOnce(()=>{throw Error('queue write');});
  expect(()=>send(3)).toThrow('queue write');expect(send(3)).toHaveLength(2);
  expect(cold!.data[0]).toBe(0x7fc00002);
  streams.destroy();expect(hot!.destroy).toHaveBeenCalledOnce();expect(cold!.destroy).toHaveBeenCalledOnce();
});
