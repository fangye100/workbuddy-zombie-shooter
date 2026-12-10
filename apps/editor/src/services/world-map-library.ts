import { canonicalJson, validateAssetMeta, type AssetMeta, type WorldMapUnit } from '@aether/scene';
import { fileUrl, readProjectFile } from '../asset-util';
import { checkedWorldMapUnit } from './devfs-projections';

export function projectWorldMapUnit(path: string, raw: unknown) {
  return checkedWorldMapUnit(path, raw, validateAssetMeta);
}

async function readUnit(path: string) {
  const result = await readProjectFile(path + '.meta.json');
  if (!result.ok) throw new Error(`${path} 无法读取单元元数据 · ${result.error}`);
  return projectWorldMapUnit(path, result.json);
}

/** 按项目资产根发现，不依赖游戏名册。只在作者明确选库时读取最新规格。 */
export async function loadWorldMapUnits(): Promise<WorldMapUnit[]> {
  const response = await fetch('/__fs/map-units', { cache: 'no-store' });
  const result = await response.json() as { units?: WorldMapUnit[]; error?: string };
  if (!response.ok || !result.units) throw new Error(result.error ?? `读取项目地图单元失败 HTTP ${response.status}`);
  return result.units;
}

/** 保存的是作者选定的规格快照。资源漂移须显式重读，避免无声地改变已有地图。 */
export async function verifyWorldMapUnits(units: WorldMapUnit[]): Promise<Map<string, { bytes: ArrayBuffer; importer: AssetMeta['importer'] }>> {
  const byPath = new Map<string, WorldMapUnit[]>();
  for (const unit of units) {
    const path = unit.model.path;
    const list = byPath.get(path);
    if (list) list.push(unit);
    else byPath.set(path, [unit]);
  }
  const checked = await Promise.all([...byPath].map(async ([path, snapshots]) => {
    const current = await readUnit(path);
    const spec = canonicalJson(current.unit);
    if (snapshots.some(unit => canonicalJson({ ...unit, weight: 1 }) !== spec)) {
      throw new Error(`${path} 的 GUID 或接口规格已变，请核对后重读单元库`);
    }
    const response = await fetch(fileUrl(path), { cache: 'no-cache' });
    if (!response.ok) throw new Error(`${path} 读取失败 HTTP ${response.status}`);
    const bytes = await response.arrayBuffer();
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const hash = Array.from(digest, n => n.toString(16).padStart(2, '0')).join('');
    if ('sha256:' + hash !== current.hash) throw new Error(`${path} 与元数据哈希不符，请检查模型及 LFS 检出`);
    return [path, { bytes, importer: current.importer }] as const;
  }));
  return new Map(checked);
}
