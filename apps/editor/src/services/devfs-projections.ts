import type { AetherProject, AssetMeta, SceneDocument, WorldMapUnit } from '@aether/scene';

export interface SceneChoice { path: string; id: string; name: string; enabled: boolean; start: boolean }

/** Server config loads before Vite aliases exist; consumers inject the official validators. */
export function projectSceneChoices(raw: unknown, validate: (raw: unknown) => {severity: string; code: string}[]): SceneChoice[] {
  const error = validate(raw).find(d => d.severity === 'error');
  if (error) throw new Error(`项目校验失败：${error.code}`);
  const p = raw as AetherProject;
  return p.scenes.map((s, i) => ({ path: s.path.replace(/^\/+/, ''), id: s.id,
    name: (s as typeof s & { name?: string }).name || s.path.split('/').pop()!, enabled: s.enabled, start: i === (p.startIndex ?? 0) }));
}

export function checkedScene(raw: unknown, migrate: (raw: unknown) => { doc: SceneDocument; diagnostics: {severity:string;path:string;code:string}[] }): SceneDocument {
  const m = migrate(raw);
  const error = m.diagnostics.find(d => d.severity === 'error');
  if (error) throw new Error(`场景校验失败：${error.path} ${error.code}`);
  return m.doc;
}

/** Derive the next registered and enabled entry in the same act. */
export async function selectNextPlayableScene(
  choices: SceneChoice[], currentPath: string | null, act: string, readAct: (path: string) => Promise<string | null>,
): Promise<SceneChoice | null> {
  const index = currentPath === null ? -1 : choices.findIndex(c => c.path === currentPath.replace(/^\/+/, ''));
  if (currentPath !== null && index < 0) return null;
  for (const c of choices.slice(index + 1)) {
    if (!c.enabled || c.path.startsWith('assets/scenes/sim/')) continue;
    try {
      if (await readAct(c.path) === act) return c;
    } catch (error) { throw new Error(`${c.path}：${error instanceof Error ? error.message : String(error)}`); }
  }
  return null;
}

export function checkedWorldMapUnit(path: string, raw: unknown, validate: (raw:unknown)=>{severity:string;message:string}[]) {
  const error = validate(raw).find(d => d.severity === 'error');
  if (error) throw new Error(`${path} ${error.message}`);
  const meta = raw as AssetMeta;
  if (!meta.mapUnit) throw new Error(`${path} 缺少 mapUnit 规格`);
  const unit: WorldMapUnit = { ...meta.mapUnit, model: { path, guid: meta.guid }, weight: 1 };
  return { unit, hash: meta.sourceHash, importer: meta.importer };
}

export function validateWorldMapUnitIdentities(units: WorldMapUnit[]): void {
  const ids = new Set<string>(), guids = new Set<string>();
  for (const unit of units) {
    if (ids.has(unit.id) || guids.has(unit.model.guid!)) throw new Error(`地图单元标识重复 · ${unit.model.path}`);
    ids.add(unit.id);
    guids.add(unit.model.guid!);
  }
}

/** Only project authored status; a filename cannot confer approval. */
export function assetStatus(meta: unknown): string | null {
  if (!meta || typeof meta !== 'object') return null;
  const data = (meta as { userData?: unknown }).userData;
  if (!data || typeof data !== 'object') return null;
  const { status, variant } = data as { status?: unknown; variant?: unknown };
  return [variant, status].filter((v): v is string => typeof v === 'string' && !!v).join(' · ') || null;
}
