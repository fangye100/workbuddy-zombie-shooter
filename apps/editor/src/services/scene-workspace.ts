/** Project scene discovery and navigation. Author data remains in SpawnEditStore. */
import { validateProject, migrateToLatest, type SceneDocument } from '@aether/scene';
import { sceneFingerprint } from '@aether/runtime';
import { readProjectFile } from '../asset-util';
import { checkedScene, projectSceneChoices, type SceneChoice } from './devfs-projections';
export { selectNextPlayableScene, type SceneChoice } from './devfs-projections';

export function sceneChoices(raw: unknown): SceneChoice[] {
  return projectSceneChoices(raw, validateProject);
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
  return checkedScene(raw, migrateToLatest);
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
