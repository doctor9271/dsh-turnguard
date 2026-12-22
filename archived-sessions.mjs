/**
 * Archived-session inventory and deletion for the DSH Desktop shell.
 *
 * Archiving in DSH is a marker, not a move: `workspaceRegistry.archiveSession`
 * appends the id to `archivedSessionIds` and leaves every byte on disk. So a
 * conversation the user "put away" keeps costing the same space forever, and
 * there is no surface that says so. This module is that surface.
 *
 * What one archived session actually costs, measured rather than guessed:
 *
 *   ~/.dsh/sessions/<escaped-cwd>/<sessionId>/session.v4.jsonl.zstd
 *   ~/.dsh/storages/session_projcache/sessions/<sessionId>.json
 *   ~/.dsh/storages/vision_router_session_policy/policies/session-<id>.json
 *
 * Four rules govern the destructive half:
 *
 *   1. Nothing runs at `apply()` time. Same reason as `cleanup.mjs`: a
 *      synchronous scan inside a plugin's apply hook is what already cost this
 *      panel 1.45 seconds per launch.
 *   2. Only ids the caller names, and only ids still archived when the delete
 *      runs. An id that was unarchived between the scan and the delete is
 *      refused, so the panel can never delete a live conversation.
 *   3. A session id must be a single path segment, and the resolved directory
 *      must sit directly under a workspace directory inside the session root.
 *   4. An entry that is already gone is a skip with a reason, not a failure:
 *      "跳过" without a reason reads as a bug.
 */

import { readdir, readFile, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

/** The exact word a delete request must carry, so no stray POST can wipe history. */
export const CONFIRM_DELETE = '确认删除';

/** The one directory every session artifact lives under. */
const DSH_ROOT = join(homedir(), '.dsh');
/** One directory per workspace, one directory per session inside it. */
const SESSION_ROOT = join(DSH_ROOT, 'sessions');
/** The workspace store; read only, never written from here. */
const WORKSPACE_STORE = join(DSH_ROOT, 'storages', 'workspace.json');
/** One projection cache file per session, named by session id. */
const PROJCACHE_ROOT = join(DSH_ROOT, 'storages', 'session_projcache', 'sessions');
/** Vision-router policy files are named `session-<id>.json`. */
const POLICY_ROOT = join(DSH_ROOT, 'storages', 'vision_router_session_policy', 'policies');

/**
 * Reproduce the directory name DSH derives from a workspace path.
 *
 * A workspace's sessions live under a directory named after its cwd, escaped so
 * the name is portable: a drive colon is dropped, a backslash becomes `-`, any
 * character outside `[A-Za-z0-9._-]` becomes `~` plus its four-digit hex UTF-16
 * code unit, and the whole thing is wrapped in `--`. `C:\AgentWork\小鲸鱼`
 * becomes `--C-AgentWork-~5C0F~9CB8~9C7C--`, which is exactly what is on disk.
 *
 * Only used in the forward direction, to label a directory with its workspace
 * title. A name this cannot reproduce is shown raw rather than mislabelled.
 * @param cwd - absolute workspace path.
 * @returns the escaped directory name, without the `--` wrapper.
 */
function escapeCwd(cwd) {
  let out = '';
  for (let index = 0; index < cwd.length; index += 1) {
    const char = cwd[index];
    if (char === '\\') {
      out += '-';
      continue;
    }
    // The colon in `C:` is dropped, which is why `C:\` collapses to one `-`.
    if (char === ':') continue;
    if (/[A-Za-z0-9._-]/u.test(char)) {
      out += char;
      continue;
    }
    out += `~${cwd.charCodeAt(index).toString(16).toUpperCase().padStart(4, '0')}`;
  }
  return out;
}

/**
 * Map each workspace directory name on disk to the title a user recognises.
 *
 * The store's `path` field is occasionally mojibake (a GBK-written path read as
 * UTF-8), which makes the derived name useless — but its `title` is intact, and
 * the title is what the panel prints. A failed read yields an empty map, so the
 * inventory still renders with raw directory names.
 * @returns escaped directory name → workspace title.
 */
async function readWorkspaceTitles() {
  const titles = new Map();
  let data;
  try {
    data = JSON.parse(await readFile(WORKSPACE_STORE, 'utf8'));
  } catch {
    return titles;
  }
  const table = data?.tables?.workspaces;
  if (table === null || typeof table !== 'object') return titles;
  for (const record of Object.values(table)) {
    if (record === null || typeof record !== 'object') continue;
    if (typeof record.path !== 'string' || record.path === '') continue;
    const title = typeof record.title === 'string' && record.title !== '' ? record.title : basename(record.path);
    titles.set(`--${escapeCwd(record.path)}--`, title);
  }
  return titles;
}

/**
 * Total bytes and file count of one path, without following links.
 *
 * A directory is walked with an explicit stack rather than recursion: session
 * trees are shallow, but a single unreadable entry must not abort the whole
 * measurement, and a `stat` that fails is simply not counted.
 * @param path - file or directory to measure.
 * @returns bytes and files; both zero when nothing is readable.
 */
async function measure(path) {
  let bytes = 0;
  let files = 0;
  const stack = [path];
  while (stack.length > 0) {
    const current = stack.pop();
    let info;
    try {
      info = await stat(current);
    } catch {
      continue;
    }
    if (info.isDirectory()) {
      let entries;
      try {
        entries = await readdir(current, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        stack.push(join(current, entry.name));
      }
      continue;
    }
    if (!info.isFile()) continue;
    bytes += info.size;
    files += 1;
  }
  return { bytes, files };
}

/**
 * Size of one regular file, or zero when it is absent or unreadable.
 * @param path - file to stat.
 */
async function sizeOf(path) {
  try {
    const info = await stat(path);
    return info.isFile() ? info.size : 0;
  } catch {
    return 0;
  }
}

/**
 * Find the directory one session's log lives in, and the workspace it belongs
 * to. A session id is unique across workspaces, so the first match wins.
 * @param sessionId - the session to locate.
 * @returns the directory, its workspace directory name, and its mtime; all
 *   undefined when the session has no directory on disk.
 */
async function locate(sessionId) {
  let workspaces;
  try {
    workspaces = await readdir(SESSION_ROOT, { withFileTypes: true });
  } catch {
    return {};
  }
  for (const workspace of workspaces) {
    if (!workspace.isDirectory()) continue;
    const dir = join(SESSION_ROOT, workspace.name, sessionId);
    let info;
    try {
      info = await stat(dir);
    } catch {
      continue;
    }
    if (!info.isDirectory()) continue;
    return { dir, workspaceDir: workspace.name, mtimeMs: info.mtimeMs };
  }
  return {};
}

/**
 * Build the inventory of archived sessions.
 *
 * One row per archived id, including ids whose data is already gone: those are
 * the leftovers worth knowing about, because they keep the archived list
 * populated with conversations that can no longer be opened.
 * @param archivedIds - the registry's archive set, in its recorded order.
 * @param options - `readTitle(sessionId, logPath)` supplies a display title.
 * @returns rows plus totals, in a shape the panel renders directly.
 */
export async function scan(archivedIds, options = {}) {
  const readTitle = typeof options.readTitle === 'function' ? options.readTitle : () => undefined;
  const ids = Array.isArray(archivedIds) ? archivedIds.filter((id) => typeof id === 'string' && id !== '') : [];
  const workspaceTitles = await readWorkspaceTitles();
  const now = Date.now();

  const items = [];
  let totalBytes = 0;

  for (const sessionId of ids) {
    const found = await locate(sessionId);
    const cacheBytes = await sizeOf(join(PROJCACHE_ROOT, `${sessionId}.json`));
    const policyBytes = await sizeOf(join(POLICY_ROOT, `session-${sessionId}.json`));

    let logBytes = 0;
    let files = 0;
    if (found.dir !== undefined) {
      const measured = await measure(found.dir);
      logBytes = measured.bytes;
      files = measured.files;
    }

    const bytes = logBytes + cacheBytes + policyBytes;
    totalBytes += bytes;

    const workspaceTitle =
      found.workspaceDir === undefined
        ? ''
        : (workspaceTitles.get(found.workspaceDir) ?? found.workspaceDir);
    const title = found.dir === undefined ? undefined : readTitle(sessionId, found.dir);

    items.push({
      sessionId,
      title: typeof title === 'string' && title !== '' ? title : null,
      workspace: workspaceTitle,
      bytes,
      logBytes,
      cacheBytes,
      files,
      mtime: found.mtimeMs === undefined ? null : new Date(found.mtimeMs).toISOString(),
      idleMinutes: found.mtimeMs === undefined ? null : Math.floor((now - found.mtimeMs) / 60_000),
      // A leftover row is deletable on purpose: clearing it is the only way to
      // get an unopenable conversation out of the archived list.
      orphan: found.dir === undefined,
      deletable: true,
      reason: '',
    });
  }

  items.sort((a, b) => b.bytes - a.bytes);

  return {
    ok: true,
    root: SESSION_ROOT,
    scannedAt: new Date(now).toISOString(),
    items,
    totals: {
      bytes: totalBytes,
      count: items.length,
      orphans: items.filter((item) => item.orphan).length,
    },
  };
}

/**
 * Delete the on-disk artifacts of the named sessions.
 *
 * Refusals are per row and carry a reason, because the panel reports the
 * outcome row by row. An id is refused when it is not a single path segment, or
 * when it is no longer archived — the second check is what keeps this from
 * deleting a conversation that came back to life between scan and delete.
 * @param ids - session ids exactly as the scan reported them.
 * @param options - `isArchived(sessionId)` re-checks the archive set.
 * @returns what was removed, what was skipped, and how much that freed.
 */
export async function remove(ids, options = {}) {
  const isArchived = typeof options.isArchived === 'function' ? options.isArchived : () => true;
  const deleted = [];
  const skipped = [];
  let bytes = 0;

  for (const sessionId of Array.isArray(ids) ? ids : []) {
    if (typeof sessionId !== 'string' || sessionId === '') {
      skipped.push({ sessionId: String(sessionId), reason: '会话 id 为空' });
      continue;
    }
    // The id arrives from a browser, so it is untrusted: one path segment only.
    if (sessionId.includes('/') || sessionId.includes('\\') || sessionId === '.' || sessionId === '..') {
      skipped.push({ sessionId, reason: '会话 id 里带路径分隔符' });
      continue;
    }
    if (!isArchived(sessionId)) {
      skipped.push({ sessionId, reason: '已经不在归档里了，拒绝删除' });
      continue;
    }

    const found = await locate(sessionId);
    const cachePath = join(PROJCACHE_ROOT, `${sessionId}.json`);
    const policyPath = join(POLICY_ROOT, `session-${sessionId}.json`);
    const hadCache = existsSync(cachePath);
    const hadPolicy = existsSync(policyPath);

    if (found.dir === undefined && !hadCache && !hadPolicy) {
      skipped.push({ sessionId, reason: '磁盘上已经不存在' });
      continue;
    }

    let removedBytes = 0;
    try {
      if (found.dir !== undefined) {
        // The directory must still be a direct child of a workspace directory
        // under the session root; anything else is not ours to remove.
        const workspaceDir = dirname(found.dir);
        if (dirname(workspaceDir) !== resolve(SESSION_ROOT) || basename(found.dir) !== sessionId) {
          skipped.push({ sessionId, reason: '路径不在会话目录内' });
          continue;
        }
        const measured = await measure(found.dir);
        removedBytes += measured.bytes;
        await rm(found.dir, { recursive: true, force: true });
      }
      if (hadCache) {
        removedBytes += await sizeOf(cachePath);
        await rm(cachePath, { force: true });
      }
      if (hadPolicy) {
        removedBytes += await sizeOf(policyPath);
        await rm(policyPath, { force: true });
      }
    } catch (error) {
      skipped.push({ sessionId, reason: `删除失败：${String(error?.message ?? error)}` });
      continue;
    }

    deleted.push({ sessionId, bytes: removedBytes });
    bytes += removedBytes;
  }

  return { ok: true, deleted, skipped, freed: { bytes, count: deleted.length } };
}
