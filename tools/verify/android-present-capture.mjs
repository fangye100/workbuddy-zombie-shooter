import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 仅围绕正式战斗采样开启 SurfaceFlinger。探针异常时，设备端仍有固定的自动结束时间。 */
export function recordAndroidPresentation(adb, transport, directory, id, duration) {
  const remote = '/data/misc/perfetto-traces/aether-crowd-' + randomUUID() + '.pftrace';
  const local = resolve(directory, id + '-android.pftrace');
  if(existsSync(local))throw Error('输出目录已有同名 Android trace，请使用新的目录');
  // 两侧留白供数据源启动/收尾；分析只取浏览器真机时钟标出的首尾画布提交之间。
  const traceDuration = Math.ceil(duration + 5000);
  const config = 'buffers { size_kb: 16384 fill_policy: RING_BUFFER }\n' +
    'duration_ms: ' + traceDuration + '\ndata_sources { config { name: "android.surfaceflinger.frametimeline" } }\n';
  const proc = spawn(adb, ['-t',transport,'shell','-T','perfetto','--txt','-c','-','-o',remote],
    {stdio:['pipe','ignore','pipe'], windowsHide:true});
  let stderr = '';
  proc.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4096); });
  proc.stdin.on('error', () => {}); // 启动错误由 error/close 统一传给调用方。
  const done = new Promise(done => {
    proc.once('error', error => done({error}));
    proc.once('close', code => done({code}));
  });
  const timer = setTimeout(() => proc.kill(), traceDuration + 15000);
  proc.stdin.end(config);
  return async function finishCapture() {
    try {
      const {code,error} = await done;
      if(error || code !== 0) throw Error('Android 帧时间线采集失败：' + (error?.message ?? stderr));
      // 帧时间线采样已结束；无线 ADB 回传大文件时不应沿用短控制命令的超时。
      execFileSync(adb, ['-t',transport,'pull','-z','any',remote,local], {timeout:180000,windowsHide:true,stdio:'pipe'});
      if((await stat(local)).size < 1024) throw Error('Android 帧时间线为空');
      return local;
    } finally {
      clearTimeout(timer);
      execFileSync(adb,['-t',transport,'shell','rm','-f',remote],{timeout:5000,windowsHide:true,stdio:'pipe'});
    }
  };
}

export function readAndroidPresentation(trace, window, python) {
  const script = fileURLToPath(new URL('./android-present.py',import.meta.url));
  const args = [script,trace,String(window.startUnixMs),String(window.endUnixMs)];
  const output = execFileSync(python || 'uv', python ? args : ['run','--no-project','--offline','--with','perfetto','python',...args],
    {encoding:'utf8',timeout:45000,windowsHide:true,stdio:['ignore','pipe','pipe']});
  return JSON.parse(output);
}
