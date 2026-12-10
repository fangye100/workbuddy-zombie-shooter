/** Project scene discovery and navigation. Author data remains in SpawnEditStore. */
import { validateProject, migrateToLatest, type AetherProject, type SceneDocument } from '@aether/scene';
import { sceneFingerprint } from '@aether/runtime';
import { readProjectFile } from '../asset-util';

export interface SceneChoice { path: string; id: string; name: string; enabled: boolean; start: boolean }
export function sceneChoices(raw: unknown): SceneChoice[] {
  const errors = validateProject(raw).filter(d => d.severity === 'error');
  if (errors.length) throw new Error(`项目校验失败：${errors[0]!.code}`);
  const p = raw as AetherProject;
  return p.scenes.map((s, i) => ({ path: s.path.replace(/^\/+/, ''), id: s.id,
    name: (s as typeof s & { name?: string }).name || s.path.split('/').pop()!, enabled: s.enabled, start: i === (p.startIndex ?? 0) }));
}
export async function readSceneChoices(): Promise<SceneChoice[]> {
  const p = await readProjectFile('aether.project.json');
  if (!p.ok) throw new Error(p.error ?? '项目读取失败');
  return sceneChoices(p.json);
}
export function sceneUrl(current: string, path: string): string {
  const url = new URL(current);
  url.searchParams.set('scene', path.replace(/^\/+/, ''));
  url.searchParams.delete('play');
  url.searchParams.delete('run');
  return url.href;
}
/** A file's original disk revision and the validated document from that same read. */
export interface LoadedAuthorScene { doc: SceneDocument; baseHash: string }
export function validateAuthorScene(raw: unknown): SceneDocument {
  const m = migrateToLatest(raw);
  const error = m.diagnostics.find(d => d.severity === 'error');
  if (error) throw new Error(`场景校验失败：${error.path} ${error.code}`);
  return m.doc;
}
async function readSceneSource(path: string): Promise<unknown> {
  const r = await readProjectFile(path);
  if (!r.ok) throw new Error(r.error ?? '场景读取失败');
  return r.json;
}
export async function readAuthorScene(path: string): Promise<LoadedAuthorScene> {
  const raw = await readSceneSource(path);
  const baseHash = sceneFingerprint(raw);
  return { doc: validateAuthorScene(raw), baseHash };
}
/** A full-page menu navigation can only preflight; the next page owns its own load. */
export async function checkScene(path: string): Promise<void> {
  validateAuthorScene(await readSceneSource(path));
}
/** Play progression uses enabled scenes in the same act, never derived simulation snapshots. */
export async function nextPlayableScene(currentPath: string | null, act: string | null): Promise<SceneChoice | null> {
  if (act === null) return null;
  const query = new URLSearchParams({ act });
  if (currentPath !== null) query.set('current', currentPath);
  const response = await fetch('/__fs/scene-next?' + query, { cache: 'no-store' });
  const result = await response.json() as { scene?: SceneChoice | null; error?: string };
  if (!response.ok || result.scene === undefined) throw new Error(result.error ?? `下一关查询失败 HTTP ${response.status}`);
  return result.scene;
}

/** Derive the next entry from the project and authoritative scene documents at the filesystem owner. */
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
