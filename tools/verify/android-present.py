"""TB321FU 全屏游戏 Surface 的实际呈现；窗口来自同台设备的浏览器时间。"""
import bisect
import json
import math
import sys
from decimal import Decimal

WINDOW = 5_000_000_000


def cadence(presents, start, end):
    if end - start < WINDOW:
        raise ValueError('系统呈现采样不足 5 秒')
    times = sorted({t for t in presents if start < t <= end})
    if len(times) < 2:
        raise ValueError('缺少实际呈现的独立显示时刻')
    # (t, t+5s] 在左边界跨过一帧时减少。显式纳入样本首尾的空白时间。
    last = end - WINDOW
    edges = [start, last, *times[:bisect.bisect_right(times, last)]]
    count, at = min((bisect.bisect_right(times, t + WINDOW) - bisect.bisect_right(times, t), t) for t in edges)
    ds = sorted((b-a)/1e6 for a, b in zip(times, times[1:]))
    return dict(frames=len(times), durationMs=(end-start)/1e6, fps=len(times)*1e9/(end-start),
                slowestWindowFps=count/5, slowestWindowStartMs=(at-start)/1e6,
                p95IntervalMs=ds[math.ceil(.95*len(ds))-1], intervalsAtLeast50ms=sum(v >= 49.95 for v in ds))


def analyze(path, start_unix_ns, end_unix_ns):
    from perfetto.trace_processor import TraceProcessor
    with TraceProcessor(trace=path) as trace:
        snapshots = list(trace.query("SELECT ts, clock_value FROM clock_snapshot WHERE clock_name='REALTIME' ORDER BY clock_value"))
        offsets = [s.ts - s.clock_value for s in snapshots]
        if not offsets or max(offsets)-min(offsets) > 2_000_000:
            raise ValueError('设备实时时钟不可用或与 trace 时钟的偏移不稳定')
        def translate(ns):
            point = min(snapshots, key=lambda s: abs(ns-s.clock_value))
            return ns + point.ts - point.clock_value
        start, end = translate(start_unix_ns), translate(end_unix_ns)
        bounds = next(iter(trace.query('SELECT start_ts,end_ts FROM trace_bounds')))
        if start < bounds.start_ts or end > bounds.end_ts:
            raise ValueError('同轮 trace 未覆盖完整画布采样窗口')
        # 依据同一追踪内的显示 token 关联到 SurfaceFlinger；不计菜单层、丢弃帧或重复呈现。
        rows = list(trace.query(f"""SELECT a.upid, a.layer_name, d.ts+d.dur AS presented
            FROM actual_frame_timeline_slice a JOIN actual_frame_timeline_slice d
              ON d.display_frame_token=a.display_frame_token AND d.surface_frame_token IS NULL AND d.dur>0
            WHERE a.layer_name GLOB 'TX - com.android.chrome/ChromeChildSurface#*'
              AND a.present_type IN ('On-time Present','Late Present','Early Present')
              AND d.ts+d.dur>{start} AND d.ts+d.dur<={end}"""))
        layers = {(row.upid, row.layer_name) for row in rows}
        if len(layers) != 1:
            raise ValueError(f'无法唯一识别同轮游戏 Surface：{len(layers)} 个候选')
        upid, layer = layers.pop()
        return dict(layer=layer, upid=upid, startTraceNs=start, endTraceNs=end,
                    clockSpreadNs=max(offsets)-min(offsets), **cadence((r.presented for r in rows), start, end))


if __name__ == '__main__':
    path, start_ms, end_ms = sys.argv[1:]
    print(json.dumps(analyze(path, int(Decimal(start_ms)*10**6), int(Decimal(end_ms)*10**6))))
