import { solveWorldMap, type WorldMapSolveOptions } from '@aether/runtime';
import type { WorldMapGrid } from '@aether/scene';

self.onmessage = ({ data }: MessageEvent<{ grid: WorldMapGrid; options: WorldMapSolveOptions }>) => {
  self.postMessage(solveWorldMap(data.grid, data.options));
};
