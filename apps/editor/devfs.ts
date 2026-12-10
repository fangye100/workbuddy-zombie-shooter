/**
 * 资产库文件系统 API（dev server 中间件 + 可单测的纯逻辑）。
 *
 * 浏览器读不到本地磁盘，资产浏览器 / 编辑器存盘全靠这几个端点：
 *   GET  /__fs/list?dir=<相对路径>   → 目录条目 JSON（懒加载，只列一层）
 *   GET  /__fs/file?path=<相对路径>  → 原始文件流（GLB fetch、图片缩略图）
 *   POST /__fs/write                 → 写回项目内文件（编辑器存盘的底座）
 *   GET  /__fs/info?path=<相对路径>  → 绝对路径 / 类型（右键「复制绝对路径」用）
 *   POST /__fs/rename                → 改名文件或目录（右键 Rename；连带 sidecar 与场景登记）
 *   POST /__fs/reveal                → 在系统文件管理器里定位（右键 Reveal in Explorer）
 *
 * 根 = 工作区根目录（整个游戏项目）。读端点只读；写端点做了三重护栏：
 *   ① 路径必须落在项目根内（resolveInside 防 `../../` 穿越）；
 *   ② 只允许写 `.json`（杜绝浏览器写二进制 / 源码进项目）；
 *   ③ 原子写（temp + rename），中途崩溃不会留半截文件。
 *
 * ## 写入协议（复审 P1，如实声明保护边界）
 *
 * devfs 写入、离线 MCP sidecar 保存及 rename 共用 tools/fs/project-write.mjs 的项目锁。
 * 锁内完成读取、baseHash 比较、合并及原子替换；相同基准的参与写者只能一方成功。
 * GUI/MCP 的 baseline 来自 load/hydrate，不能在保存前读最新版本冒充旧基准。
 * 正常失败 finally 释放锁；异常退出留下 owner 信息，显式报告 busy，确认进程已停止后
 * 才能人工恢复。直接文件写者不受此协议约束，其漂移只能在后续比较中检出。
 * 进程内逐文件身份队列仍保留，按 realpath 和卷的实际大小写语义串行。
 *
 * ⚠️ 该中间件仅 dev 存在（`vite dev` 的 `zh-fs-api` 插件）；生产构建产物里没有。
 *    生产部署时需在托管产物的 Node server 复刻同一套写路由。
 */

import { createReadStream, existsSync, promises as fsp, statSync, type BigIntStats } from 'node:fs';
import { realpathSync, writeFileSync as writeFileSyncCase, existsSync as existsSyncCase, rmSync as rmSyncCase } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
// 与浏览器侧保存共用同一个指纹实现 —— 版本校验必须逐位一致，各算一份必然漂移。
// verify:fs 与 Vite 一样通过 esbuild 解析共享场景契约及其内部 TS 引用。
import { sceneFingerprint } from '../../packages/runtime/src/doc-diff.ts';
import { withProjectWriteLock } from '../../tools/fs/project-write.mjs';
import { writeVfxWithMeta } from '../../tools/fs/write-vfx.mjs';
import { writeFractureWithMeta } from '../../tools/fs/write-fracture.mjs';
import { validateVfxAsset } from '../../packages/scene/src/vfx.ts';
import { validateFractureAsset } from '../../packages/scene/src/fracture.ts';
import { renameProject } from '../../tools/fs/rename-project.mjs';
import { SCHEMA_VERSION, validateSceneDocument } from '../../packages/scene/src/document.ts';
import { validateProject } from '../../packages/scene/src/project.ts';
import { createProjectScene } from '../../tools/fs/create-scene.mjs';
import { assetStatus, checkedWorldMapUnit, validateWorldMapUnitIdentities, projectSceneChoices,
  selectNextPlayableScene, checkedScene, type SceneChoice } from './src/services/devfs-projections.ts';
import { migrateToLatest } from '../../packages/scene/src/migrate.ts';
import { validateAssetMeta } from '../../packages/scene/src/asset-meta.ts';
import type { WorldMapUnit } from '../../packages/scene/src/world-map.ts';

const MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

/** 把客户端给的相对路径解析成绝对路径；越出项目根返回 null（防 ../../ 穿越） */
export function resolveInside(root: string, rel: string): string | null {
  const rootLower = root.toLowerCase();
  // 客户端约定用 POSIX 分隔符；先把所有分隔符统一交给 path.resolve 处理
  const abs = path.resolve(root, rel);
  const lower = abs.toLowerCase();
  if (lower !== rootLower && !lower.startsWith(rootLower + path.sep)) return null;
  return abs;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

// ------------------------------------------------------------ 文件身份（队列键）

/**
 * 本机根是否大小写不敏感：**按实际文件系统能力探测**（写路径上一次性，结果缓存）。
 * 不按平台硬编码 —— win32/darwin 上也可能存在大小写敏感的卷/目录，
 * Linux 上也可能挂载不敏感的共享盘。探测 = 在项目根写一个探针文件，
 * 用**大写变体**能否读到它来判断；探测失败保守按「敏感」处理（宁可多串行，
 * 不要把同一文件拆进两条队列）。不能跨平台一律转小写：大小写敏感的盘上
 * `A.json` 与 `a.json` 是两个文件，转小写会把不该串行的写串行化。
 */
let caseInsensitiveCache: boolean | null = null;
function isCaseInsensitiveFs(root: string): boolean {
  if (caseInsensitiveCache !== null) return caseInsensitiveCache;
  try {
    const probe = path.join(root, `.caseprobe-${process.pid}`);
    writeFileSyncCase(probe, 'x');
    // 大写变体能读到 → 盘不敏感（case.json 与 CASE.JSON 是同一文件）
    const insensitive = existsSyncCase(probe.toUpperCase());
    rmSyncCase(probe, { force: true });
    caseInsensitiveCache = insensitive;
    return insensitive;
  } catch {
    caseInsensitiveCache = false; // 探测失败按敏感处理：宁可多串行，不拆同一文件
    return false;
  }
}

/**
 * 文件身份键：让指向**同一个文件**的不同写法（大小写不同、含 `./`、`a/../a`）
 * 落入同一个队列。`realpathSync` 解析出真实路径后，按**探测到的**文件系统能力
 * 决定是否统一小写；文件不存在时（新建保存）退化为规范化后的路径走同一规则。
 */
function fileIdentityKey(root: string, abs: string): string {
  let resolved = abs;
  try {
    resolved = realpathSync(abs);
  } catch {
    // 文件尚不存在（新建）：realpath 会抛，退化为规范化路径
    resolved = path.normalize(abs);
  }
  return isCaseInsensitiveFs(root) ? resolved.toLowerCase() : resolved;
}

/** 收集 POST 请求体并 JSON.parse（空体返回 {}） */
function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer | string) => chunks.push(Buffer.from(c)));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (raw.length === 0) { resolve({}); return; }
      try { resolve(JSON.parse(raw)); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

export interface WriteBody {
  /** 项目内相对路径（POSIX 分隔符） */
  path: string;
  /** 替换模式：整文件写入此字符串内容（.json 会校验合法 JSON） */
  content?: string;
  /** 合并模式：浅合并进现有 JSON 的顶层键（不破坏其它键，如 importer / userData） */
  patch?: Record<string, unknown>;
  /**
   * 乐观并发控制（复审 P1）：客户端认为磁盘当前的版本指纹
   * （`sceneFingerprint`，与浏览器侧保存同一个实现）。
   *
   * 🔴 版本校验与写入必须落在**同一个服务端操作**里：浏览器「先读盘比对、再发
   * 覆盖请求」是两步，Agent 恰好在这两步之间改文件就仍会被覆盖 —— 那是
   * TOCTOU 竞态。浏览器的预检只能给**提前提示**，真正的判定只能在这里做。
   */
  baseHash?: string;
}

export interface WriteResult {
  ok: boolean;
  status: number;
  bytes?: number;
  error: string | null;
}

/** 逐文件的写入串行队列：同一路径的写请求严格排队，校验+写入在队列体内原子完成 */
const writeQueues = new Map<string, Promise<unknown>>();

async function handleWrite(
  req: IncomingMessage,
  res: ServerResponse,
  root: string,
): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: '写端点仅支持 POST' });
    return;
  }
  let body: Partial<WriteBody>;
  try {
    body = (await readJsonBody(req)) as Partial<WriteBody>;
  } catch {
    sendJson(res, 400, { error: '请求体不是合法 JSON' });
    return;
  }
  const rel = (body.path ?? '').replace(/^\/+/, '');
  if (!rel) {
    sendJson(res, 400, { error: '缺少 path' });
    return;
  }
  const abs = resolveInside(root, rel);
  if (abs === null) {
    sendJson(res, 400, { error: '路径越出项目根（拒绝 ../../ 穿越）' });
    return;
  }
  // 护栏②：只允许写 .json（scene / meta / 任意未来 JSON 数据）
  if (path.extname(abs).toLowerCase() !== '.json') {
    sendJson(res, 403, { error: '仅允许写 .json 文件' });
    return;
  }

  // 🔴 校验 + 写入必须串行完成（复审 P1）。把这次写排进**同一文件**的队列尾部：
  // 前一个写完（或失败）才轮到它，从此没有「两个写请求交错执行」的窗口。
  // 队列键必须是**文件身份**，不是路径字符串：Windows/macOS 上 `case.json` 与
  // `CASE.JSON` 是同一个文件，按大小写敏感分桶会让它们跑进两条队列（复审 P1）。
  const qKey = fileIdentityKey(root, abs);
  const prev = writeQueues.get(qKey) ?? Promise.resolve();
  const task = prev.catch(() => undefined).then(() => withProjectWriteLock(root, () => performWrite(abs, rel, body, res)));
  // 🔴 队列里存的是**尾巴本身**，且这里 await 的也是它（复审 P1）：
  // 曾经存 `task.finally()` 派生的新 Promise、却只 await 原始 task ——
  // 写入失败后派生 Promise 的拒绝无人消费，进程会以 unhandled rejection 崩掉；
  // 清理时拿原始 task 跟派生 Promise 比，条件永不成立，队列记录永远清不掉。
  const tail = task.finally(() => {
    if (writeQueues.get(qKey) === tail) writeQueues.delete(qKey);
  });
  writeQueues.set(qKey, tail);
  await tail; // 拒绝向上冒到中间件的 try/catch → HTTP 500，进程与队列都活着
}

/** 临时文件唯一命名计数器（同一进程内单调递增，配合随机数保证不碰撞） */
let tmpCounter = 0;

/**
 * 生成一个独占的临时文件路径：进程号 + 时间 + 随机 + 计数器，
 * 用 `wx`（独占创建）落盘时若撞上已存在的名字，由调用方换下一个。
 * 不能只靠「文件名 + pid + 毫秒」：同一毫秒的并发请求会互相覆盖。
 */
async function uniqueTempPath(abs: string): Promise<string> {
  const dir = path.dirname(abs);
  const base = path.basename(abs);
  for (let i = 0; i < 32; i++) {
    tmpCounter = (tmpCounter + 1) & 0xffff;
    const rand = Math.random().toString(36).slice(2, 8);
    const name = `.${base}.${process.pid}.${Date.now().toString(36)}.${rand}.${tmpCounter.toString(36)}.tmp`;
    const p = path.join(dir, name);
    // 预检查：路径尚不存在才用（`wx` 落盘仍会兜底，这里是尽量避免重试）
    if (!existsSync(p)) return p;
  }
  // 32 次都撞上是极小概率，退回纯随机长名
  return path.join(dir, `.${base}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
}

/** 队列体内执行的一次写入（校验 → 组装 → 原子落盘） */
async function performWrite(
  abs: string,
  rel: string,
  body: Partial<WriteBody>,
  res: ServerResponse,
): Promise<void> {
  // ① 乐观并发控制：客户端带了基准指纹就先核再写，绝不静默覆盖对方。
  // 这一刻起，到本文件落盘完成，同一路径没有其它写请求在跑（队列保证）。
  let source: { value: unknown } | undefined;
  if (body.baseHash !== undefined) {
    let currentHash = 'missing';
    if (existsSync(abs)) {
      const txt = await fsp.readFile(abs, 'utf8');
      try {
        source = { value: JSON.parse(txt) };
        currentHash = sceneFingerprint(source.value);
      } catch {
        sendJson(res, 409, { ok: false, code: 'conflict', error: '现有文件不是合法 JSON，无法做版本校验' });
        return;
      }
    }
    if (currentHash !== body.baseHash) {
      sendJson(res, 409, {
        ok: false,
        code: 'conflict',
        currentHash,
        error: `磁盘版本与客户端基准不一致（基准 ${body.baseHash} → 磁盘 ${currentHash}），拒绝覆盖`,
      });
      return;
    }
  }

  // 确保父目录存在（首次保存 .scene.json / 新建 sidecar 也成立）
  await fsp.mkdir(path.dirname(abs), { recursive: true });

  let out: string;
  if (body.patch !== undefined) {
    if (typeof body.patch !== 'object' || body.patch === null || Array.isArray(body.patch)) {
      sendJson(res, 400, { error: 'patch 必须是对象' });
      return;
    }
    // 合并模式：读现有 JSON（不存在则当 {}），顶层浅合并，保留其它键
    let existing: Record<string, unknown> = {};
    if (source || (body.baseHash === undefined && existsSync(abs))) {
      const txt = source ? undefined : await fsp.readFile(abs, 'utf8');
      try {
        const parsed = source ? source.value : JSON.parse(txt!) as unknown;
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          sendJson(res, 409, { error: '现有文件顶层不是对象，拒绝合并避免破坏' });
          return;
        }
        existing = parsed as Record<string, unknown>;
      } catch {
        sendJson(res, 409, { error: '现有文件不是合法 JSON，拒绝合并避免破坏' });
        return;
      }
    }
    // Match the sidecar generator and offline MCP writer, including the final LF.
    out = `${JSON.stringify({ ...existing, ...body.patch }, null, 2)}\n`;
  } else if (body.content !== undefined) {
    out = String(body.content);
    try { JSON.parse(out); } catch {
      sendJson(res, 400, { error: 'content 不是合法 JSON' });
      return;
    }
  } else {
    sendJson(res, 400, { error: '需要 content（替换）或 patch（合并）之一' });
    return;
  }

  // 护栏③：原子写 = 写 temp 再 rename（同卷内 rename 原子，崩溃不留半截文件）。
  if(abs.endsWith('.vfx.json')){
    const errors=validateVfxAsset(JSON.parse(out));
    if(body.baseHash===undefined || errors.length){sendJson(res,400,{error:errors.join('；') || 'VFX 保存必须提供加载时的 baseHash'});return;}
    await writeVfxWithMeta(abs,out);
    sendJson(res,200,{ok:true,path:rel,bytes:Buffer.byteLength(out),hash:sceneFingerprint(JSON.parse(out))});return;
  }
  if(abs.endsWith('.fracture.json')){
    const errors=validateFractureAsset(JSON.parse(out));
    if(body.baseHash===undefined || errors.length){sendJson(res,400,{error:errors.join('；') || 'Fracture 保存必须提供加载时的 baseHash'});return;}
    await writeFractureWithMeta(abs,out);
    sendJson(res,200,{ok:true,path:rel,bytes:Buffer.byteLength(out),hash:sceneFingerprint(JSON.parse(out))});return;
  }
  // 临时名必须**独占创建**：加随机数 + 计数器 + `wx`（不存在才创建），
  // 否则两个请求同毫秒同文件名会互相覆盖（复审 P1：大小写并发场景实测碰撞）。
  const tmp = await uniqueTempPath(abs);
  await fsp.writeFile(tmp, out, { encoding: 'utf8', flag: 'wx' });
  try {
    await fsp.rename(tmp, abs);
  } catch (e) {
    // rename 失败要把临时文件收走，否则下次同路径写入会撞上残留
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    throw e;
  }
  const st = statSync(abs);
  sendJson(res, 200, { ok: true, path: rel, bytes: st.size, hash: sceneFingerprint(JSON.parse(out)) });
}

export type FsApiHandler = (req: IncomingMessage, res: ServerResponse, next: () => void) => void;

// ------------------------------------------------------------ info / rename / reveal（右键菜单底座）

/** 相对路径 → 平台原生分隔符的绝对路径（客户端「复制绝对路径」直接抄它） */
function handleInfo(res: ServerResponse, root: string, rel: string): void {
  const abs = resolveInside(root, rel);
  if (abs === null) {
    sendJson(res, 400, { error: '路径越出项目根（拒绝 ../../ 穿越）' });
    return;
  }
  let kind: 'file' | 'dir' | 'missing' = 'missing';
  try {
    kind = statSync(abs).isDirectory() ? 'dir' : 'file';
  } catch {
    kind = 'missing';
  }
  sendJson(res, 200, { ok: true, path: rel, abs, kind });
}

/**
 * 单段文件/目录名合法性：拒绝路径分隔符、`.`/`..`、控制字符、
 * Windows 保留字符 `<>:"|?*` 与结尾的点/空格（NTFS 会静默剥掉，造成「改名成功但名字不对」）。
 * 跨平台统一按最严标准拒 —— 反正这些名字在任何平台上都不是好名字。
 */
export function isValidEntryName(name: string): boolean {
  if (name.length === 0 || name.length > 200) return false;
  if (name === '.' || name === '..') return false;
  if (/[\\/\0]/.test(name)) return false;
  // 控制字符与 Windows 保留字符
  if (/[\x00-\x1f<>:"|?*]/.test(name)) return false;
  if (/[. ]$/.test(name)) return false;
  // Windows 保留设备名（CON / PRN / AUX / NUL / COM1… / LPT1…）做目录/文件名都会出鬼
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name)) return false;
  return true;
}

/** 把 POSIX 相对路径转回平台分隔符相对路径（registry 里存的是 POSIX 风格） */
function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

async function handleRename(
  req: IncomingMessage,
  res: ServerResponse,
  root: string,
): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'rename 端点仅支持 POST' });
    return;
  }
  let body: { path?: unknown; newName?: unknown };
  try {
    body = (await readJsonBody(req)) as { path?: unknown; newName?: unknown };
  } catch {
    sendJson(res, 400, { error: '请求体不是合法 JSON' });
    return;
  }
  const rel = String(body.path ?? '').replace(/^\/+/, '');
  const newName = String(body.newName ?? '');
  if (!rel || !newName) {
    sendJson(res, 400, { error: '缺少 path 或 newName' });
    return;
  }
  const abs = resolveInside(root, rel);
  if (abs === null) {
    sendJson(res, 400, { error: '路径越出项目根（拒绝 ../../ 穿越）' });
    return;
  }
  // 项目根本身不能是被改名对象：`path: "."` 会 resolve 成根目录，rename 会把
  // 整个 checkout 挪到锁外（Copilot 评审）。根 = relative 为空串。
  if (path.relative(root, abs) === '') {
    sendJson(res, 400, { error: '不能对项目根本身改名' });
    return;
  }
  // 项目锚点改名会让整个编辑器失联（场景清单/层表全在里面），直接拒绝。
  // 大小写不敏感盘上 `AETHER.PROJECT.JSON` 与锚点是同一个文件，比较必须跟着盘语义走
  // （Copilot 评审）——复用写队列的探测结论，不另写一套。
  const anchorRel = isCaseInsensitiveFs(root)
    ? toPosix(path.relative(root, abs)).toLowerCase()
    : toPosix(path.relative(root, abs));
  if (anchorRel === 'aether.project.json') {
    sendJson(res, 400, { error: 'aether.project.json 是项目锚点，不允许改名' });
    return;
  }
  try {
    statSync(abs);
  } catch {
    sendJson(res, 404, { error: '要改名的条目不存在' });
    return;
  }
  const oldName = path.basename(abs);
  if (newName === oldName) {
    sendJson(res, 400, { error: '新名字与当前名字相同' });
    return;
  }
  if (!isValidEntryName(newName)) {
    sendJson(res, 400, { error: '新名字不合法（不能含路径分隔符 / : * ? " < > |，不能以点或空格结尾）' });
    return;
  }
  const target = path.join(path.dirname(abs), newName);
  try {
    const result = await renameProject(root, abs, target, isCaseInsensitiveFs(root), SCHEMA_VERSION);
    sendJson(res, result.status, result);
  } catch (error) {
    sendJson(res, 400, { ok: false, error: `改名前预检失败：${String(error)}` });
  }
}

/**
 * 在系统文件管理器里定位到该条目（选中它，而不是只打开所在目录）。
 * spawn 参数数组、不经 shell —— 路径里再有引号/分号也只是路径本身，没有注入面。
 * 🔴 子进程的 error（如 Linux 上没装 xdg-open 的 ENOENT）是**异步事件**不是同步异常
 * （codex/Copilot 评审）：不挂监听就是 unhandled 'error' event，能把 dev server 打挂。
 * fire-and-forget 语义下吞掉并记日志即可 —— 响应早已返回，这里只做诊断。
 */
function revealInFileManager(abs: string): void {
  const launch = (cmd: string, args: string[]): void => {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    child.once('error', (e) => console.error(`[reveal] 拉起 ${cmd} 失败：${String(e)}`));
    child.unref();
  };
  if (process.platform === 'win32') {
    // explorer /select, 后跟完整路径；detached + ignore 让它独立于 dev server 生命周期
    launch('explorer.exe', [`/select,${abs}`]);
  } else if (process.platform === 'darwin') {
    launch('open', ['-R', abs]);
  } else {
    // Linux 无统一「选中」协议，退而求其次打开所在目录
    launch('xdg-open', [path.dirname(abs)]);
  }
}

async function handleReveal(
  req: IncomingMessage,
  res: ServerResponse,
  root: string,
): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'reveal 端点仅支持 POST' });
    return;
  }
  let body: { path?: unknown };
  try {
    body = (await readJsonBody(req)) as { path?: unknown };
  } catch {
    sendJson(res, 400, { error: '请求体不是合法 JSON' });
    return;
  }
  const rel = String(body.path ?? '').replace(/^\/+/, '');
  const abs = resolveInside(root, rel);
  if (abs === null) {
    sendJson(res, 400, { error: '路径越出项目根（拒绝 ../../ 穿越）' });
    return;
  }
  try {
    statSync(abs);
  } catch {
    sendJson(res, 404, { error: '条目不存在（可能刚被外部移动/删除）' });
    return;
  }
  try {
    revealInFileManager(abs);
  } catch (e) {
    sendJson(res, 500, { error: `拉起文件管理器失败：${String(e)}` });
    return;
  }
  sendJson(res, 200, { ok: true, path: rel });
}

interface FileProjection<T> { version: string; value: T }
function fileVersion(st: BigIntStats): string {
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
}
/** The devfs owner derives only navigation fields; a live file version invalidates external writes too. */
function createSceneCatalog(root: string) {
  const registrations = new Map<string, FileProjection<SceneChoice[]>>();
  const acts = new Map<string, FileProjection<string | null>>();
  async function project<T>(rel: string, entries: Map<string, FileProjection<T>>, derive: (raw: unknown) => T): Promise<T> {
    const abs = resolveInside(root, rel);
    if (!abs) throw new Error('场景路径越出项目根');
    const real = await fsp.realpath(abs);
    if (!resolveInside(root, real)) throw new Error('场景路径越出项目根');
    const handle = await fsp.open(real, 'r');
    try {
      const stat = await handle.stat({ bigint: true });
      if (!stat.isFile()) throw new Error('不是文件');
      const version = fileVersion(stat);
      const cached = entries.get(real);
      if (cached?.version === version) return cached.value;
      const source = await handle.readFile('utf8');
      if (fileVersion(await fsp.stat(abs, { bigint: true })) !== version) throw new Error('场景目录读取期间文件已变更，请重试');
      const value = derive(JSON.parse(source));
      entries.set(real, { version, value });
      return value;
    } finally { await handle.close(); }
  }
  return async (current: string | null, act: string): Promise<SceneChoice | null> => {
    const choices = await project('aether.project.json', registrations, raw => {
      const next = projectSceneChoices(raw, validateProject);
      acts.clear();
      return next;
    });
    return selectNextPlayableScene(choices, current, act, rel => project(rel, acts, raw => checkedScene(raw, migrateToLatest).act));
  };
}

/** 生成一个项目根绑定的 FS API 中间件（handler）。 */
export function createFsApiHandler(root: string): FsApiHandler {
  const nextScene = createSceneCatalog(root);
  return (req, res, next): void => {
    const url = req.url ?? '';
    if (!url.startsWith('/__fs/')) {
      next();
      return;
    }
    void (async (): Promise<void> => {
      try {
        const u = new URL(url, 'http://localhost');
        if (u.pathname === '/__fs/create-scene') {
          if (req.method !== 'POST') { sendJson(res, 405, { error: '仅支持 POST' }); return; }
          const body = await readJsonBody(req) as { path?: unknown; document?: unknown };
          const errors = validateSceneDocument(body.document).filter(d => d.severity === 'error');
          if (errors.length) { sendJson(res, 400, { error: `场景校验失败：${errors[0]!.code}` }); return; }
          const result = await createProjectScene(root, String(body.path ?? ''), body.document, validateProject);
          sendJson(res, 200, result); return;
        }
        if (u.pathname === '/__fs/scene-next') {
          if (req.method !== 'GET') { sendJson(res, 405, { error: '仅支持 GET' }); return; }
          const act = u.searchParams.get('act');
          if (act === null) { sendJson(res, 400, { error: '缺少章节参数 act' }); return; }
          const scene = await nextScene(u.searchParams.get('current'), act);
          sendJson(res, 200, { scene }); return;
        }
        if (u.pathname === '/__fs/map-units') {
          if (req.method !== 'GET') { sendJson(res, 405, { error: '仅支持 GET' }); return; }
          const project = JSON.parse(await fsp.readFile(path.join(root, 'aether.project.json'), 'utf8'));
          const units = new Map<string, WorldMapUnit>();
          async function scan(dir: string): Promise<void> {
            for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
              const abs = path.join(dir, entry.name);
              if (entry.isDirectory()) await scan(abs);
              else if (entry.isFile() && entry.name.endsWith('.glb.meta.json')) {
                const rel = path.relative(root, abs).split(path.sep).join('/');
                const model = rel.slice(0, -'.meta.json'.length);
                if (units.has(model)) continue;
                const source = await fsp.readFile(abs, 'utf8');
                if (!source.includes('"mapUnit"')) continue;
                let raw: unknown;
                try {
                  raw = JSON.parse(source);
                } catch { throw new Error(`地图单元元数据损坏 ${rel}`); }
                if (raw && typeof raw === 'object' && 'mapUnit' in raw) units.set(model, checkedWorldMapUnit(model, raw, validateAssetMeta).unit);
              }
            }
          }
          for (const rel of project.assetRoots) {
            const dir = resolveInside(root, rel);
            if (!dir || !resolveInside(root, await fsp.realpath(dir))) throw new Error('项目资产根越界');
            await scan(dir);
          }
          const sorted = [...units.keys()].sort().map(key => units.get(key)!);
          validateWorldMapUnitIdentities(sorted);
          sendJson(res, 200, { units: sorted });
          return;
        }
        if (u.pathname === '/__fs/vfx-catalog') {
          if (req.method !== 'GET') { sendJson(res, 405, { error: '仅支持 GET' }); return; }
          const dir = await fsp.realpath(path.join(root, 'assets', 'vfx'));
          if (!resolveInside(root, dir)) throw new Error('VFX 目录越出项目根');
          const names = (await fsp.readdir(dir, { withFileTypes: true }))
            .filter(entry => entry.isFile() && entry.name.endsWith('.vfx.json')).map(entry => entry.name).sort((a,b) => a.localeCompare(b,'zh'));
          const entries = await Promise.all(names.map(async name => {
            const entry = { name, path: 'assets/vfx/' + name, hasGraph: false };
            try {
              const raw: unknown = JSON.parse(await fsp.readFile(path.join(dir, name), 'utf8'));
              entry.hasGraph = raw !== null && typeof raw === 'object' && Object.hasOwn(raw, 'graph');
              return entry;
            } catch { return { ...entry, unreadable: true }; }
          }));
          sendJson(res, 200, { entries }); return;
        }
        if (u.pathname === '/__fs/list') {
          const dir = u.searchParams.get('dir') ?? '';
          const abs = resolveInside(root, dir);
          if (abs === null || !fsExistsDir(abs)) {
            sendJson(res, 404, { error: '目录不存在或越界' });
            return;
          }
          const dirents = await fsp.readdir(abs, { withFileTypes: true });
          const withModelStatus = u.searchParams.get('modelStatus') === '1';
          const entries = await Promise.all(
            dirents.map(async (d) => {
              const file = path.join(abs, d.name);
              const st = await fsp.lstat(file).catch(() => null);
              const isDir = d.isDirectory();
              const ext = isDir ? '' : path.extname(d.name).toLowerCase();
              let status: { modelStatus?: string | null; modelStatusError?: string } = {};
              if (withModelStatus && ext === '.glb') {
                try { status = { modelStatus: assetStatus(JSON.parse(await fsp.readFile(file + '.meta.json', 'utf8'))) }; }
                catch (e) { status = { modelStatusError: e instanceof SyntaxError ? 'JSON 格式无效' : (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'HTTP 404' : '读取失败' }; }
              }
              return {
                name: d.name,
                kind: isDir ? ('dir' as const) : ('file' as const),
                size: isDir || st === null ? 0 : st.size,
                mtime: st === null ? 0 : Math.round(st.mtimeMs),
                ext, ...status,
              };
            }),
          );
          entries.sort((a, b) =>
            a.kind !== b.kind ? (a.kind === 'dir' ? -1 : 1) : a.name.localeCompare(b.name, 'zh'),
          );
          sendJson(res, 200, { dir, entries });
          return;
        }
        if (u.pathname === '/__fs/file') {
          const rel = u.searchParams.get('path') ?? '';
          const abs = resolveInside(root, rel);
          if (abs === null || !fsExistsFile(abs)) {
            sendJson(res, 404, { error: '文件不存在或越界' });
            return;
          }
          const st = statSync(abs);
          res.statusCode = 200;
          res.setHeader('Content-Type', MIME[path.extname(abs).toLowerCase()] ?? 'application/octet-stream');
          res.setHeader('Content-Length', st.size);
          res.setHeader('Cache-Control', 'no-cache');
          // 刷新或取消下载后也要关闭文件。Windows 上悬挂的读取句柄会阻止后续原子替换。
          const stream = createReadStream(abs);
          res.once('close', () => stream.destroy());
          stream.once('error', error => res.destroy(error));
          stream.pipe(res);
          return;
        }
        if (u.pathname === '/__fs/write') {
          await handleWrite(req, res, root);
          return;
        }
        if (u.pathname === '/__fs/info') {
          handleInfo(res, root, u.searchParams.get('path') ?? '');
          return;
        }
        if (u.pathname === '/__fs/rename') {
          await handleRename(req, res, root);
          return;
        }
        if (u.pathname === '/__fs/reveal') {
          await handleReveal(req, res, root);
          return;
        }
        sendJson(res, 404, { error: '未知端点' });
      } catch (err) {
        sendJson(res, 500, { error: String(err) });
      }
    })();
  };
}

// 用 existsSync 的封装，避免与上面 import 的 fsp 混淆语义（list/file 只需存在性判断）
function fsExistsDir(abs: string): boolean {
  try { return existsSync(abs) && statSync(abs).isDirectory(); } catch { return false; }
}
function fsExistsFile(abs: string): boolean {
  try { return existsSync(abs) && statSync(abs).isFile(); } catch { return false; }
}
