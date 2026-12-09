/** Conservative GPU canvas submission cadence. This is an upper bound on newly rendered frames presented. */
export function crowdCanvasCadence(frames, windowMs = 5000) {
  const times = [];
  let missing = 0, duplicate = 0, invalid = false;
  for (const frame of frames) {
    const count = frame.canvasGpuSubmissions ?? 0;
    if (count === 0) { missing++; continue; }
    if (count !== 1) { duplicate++; continue; }
    const t = frame.canvasSubmittedAt;
    if (!Number.isFinite(t) || t < (times.at(-1) ?? -Infinity)) { invalid = true; continue; }
    times.push(t);
  }
  const spanMs = times.length > 1 ? times.at(-1) - times[0] : 0;
  let slowestWindowFps = null;
  if (spanMs >= windowMs && windowMs > 0) {
    const lastStart = times.at(-1) - windowMs;
    let lo = 0, hi = 0, fewest = times.length;
    for (let i = 0; ; i++) {
      const at = i < times.length && times[i] < lastStart ? times[i] : lastStart;
      while (lo < times.length && times[lo] <= at) lo++;
      while (hi < times.length && times[hi] <= at + windowMs) hi++;
      fewest = Math.min(fewest, hi - lo);
      if (at === lastStart) break;
    }
    slowestWindowFps = fewest * 1000 / windowMs;
  }
  return {callbacks: frames.length, submissions: times.length, missing, duplicate, invalid, spanMs,
    fps: spanMs > 0 ? (times.length - 1) * 1000 / spanMs : null, slowestWindowFps};
}
