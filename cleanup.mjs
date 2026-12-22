/**
 * Temp-directory cleanup for the DSH Desktop shell.
 *
 * Why this exists: `%TEMP%` silently accumulates one directory per sandboxed
 * command, per subprocess, per spill file and per detached job. Nothing prunes
 * them. On 2026-11-09 the pile reached 862 MB across 176 entries and, together
 * with the antivirus scanning each of the tens of thousands of files the Host
 * loads at boot, stretched DSH startup from 20 seconds to 128. Clearing it put
 * the number back.
 *
 * Three rules govern everything here:
 *
 *   1. Nothing runs at `apply()` time. A synchronous scan in a plugin's apply
 *      hook is exactly the mistake `cookie-health.mjs` already made once (1.45
 *      seconds per launch, always failing); this module is only ever entered
 *      from an explicit HTTP request.
 *   2. Nothing is deleted on a timer or by name alone. A caller must name each
 *      entry it saw, the entry must still be older than its tier's floor, and
 *      the path must still be a direct child of this machine's temp directory.
 *   3. The sandbox runner's own working directories are never touched by
 *      default. `%TEMP%\dsh-<6 chars>` holds the ACL runner's state; deleting a
 *      live one takes `pwsh` down for the rest of the session.
 */

import { readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

/** Minutes an entry must sit untouched before its tier allows deletion. */
export const RECENT_FLOOR_MS = 30 * 60 * 1000;
/** Longer floor for the runner directories, which live through a whole session. */
export const RUNNER_FLOOR_MS = 6 * 60 * 60 * 1000;

/**
 * What each tier means, in the order the panel lists them.
 *
 * `safe` entries are regenerated on demand and hold nothing a later command
 * needs. `caution` entries are rebuildable but cost real time to rebuild (the
 * compile cache) or can be large (detached job output). `danger` entries are
 * the sandbox runner's own directories: deleting one that is still in use
 * breaks `pwsh` until the session restarts.
 */
export const TIERS = ['safe', 'caution', 'danger'];

/** Never deleted, at any tier, under any request. */
const PROTECTED = [
  /^dsh-purge-desktop\.log(\.\d+)?$/i,
  /^dsh-purge-restart-desktop\.log$/i,
  /^dsh-purge-handoff-[0-9a-f-]+\.(ps1|js|cmd|log)$/i,
  /^dsh-purge-official-restart(?:-[0-9a-f-]+)?\.(js|cmd|log)$/i,
  /^dsh-acl-locks$/i,
  /^dsh-[A-Za-z0-9_-]*diagnostic\.js$/i,
  /^dsh-fetch-probe\.mjs$/i,
];

/**
 * The catalogue. Each rule names the entries it owns, says which tier they are,
 * and explains in one line what they are — the panel shows that line, because
 * a user deciding what to delete should not have to trust a pattern.
 */
const RULES = [
  {
    id: 'subprocess',
    tier: 'safe',
    match: /^dsh-subprocess-/i,
    floorMs: RECENT_FLOOR_MS,
    label: '子进程工作目录',
    detail: '每条被沙箱隔离的命令各留一个，命令结束就没人再读它。',
  },
  {
    id: 'spill',
    tier: 'safe',
    match: /^dsh-spill-/i,
    floorMs: RECENT_FLOOR_MS,
    label: '大输出中转文件',
    detail: '工具输出超过上限时临时落在这里，会话结束后无用。',
  },
  {
    id: 'workspace',
    tier: 'safe',
    match: /^dsh-workspace-/i,
    floorMs: RECENT_FLOOR_MS,
    label: '工作区临时快照',
    detail: '每次改动前拍的临时快照，正式的备份在 .dsh 目录里。',
  },
  {
    id: 'acl-skill',
    tier: 'safe',
    match: /^dsh-acl-skill-/i,
    floorMs: RECENT_FLOOR_MS,
    label: '权限检查残留',
    detail: '每次命令前做一次 ACL 探测留下的空目录，几十 KB。',
  },
  {
    id: 'asar-search',
    tier: 'safe',
    match: /^dsh-asar-search$/i,
    floorMs: RECENT_FLOOR_MS,
    label: '解包检索残留',
    detail: '只在排查宿主源码时产生过，不会再被写。',
  },
  {
    id: 'ops-niu-exec',
    tier: 'caution',
    match: /^dsh-ops-niu-exec-/i,
    floorMs: RECENT_FLOOR_MS,
    label: '后台作业的完整输出',
    detail: '单个可以到几百 MB。作业已经结束，输出只留档。',
  },
  {
    id: 'compile-cache',
    tier: 'caution',
    match: /^node-compile-cache$/i,
    floorMs: RECENT_FLOOR_MS,
    label: 'Node 编译缓存',
    detail: '删了不影响功能，只是下次启动重新编译几秒；旧版本的缓存当前 Node 用不上。',
  },
  {
    id: 'pet-thumbs',
    tier: 'caution',
    match: /^dsh-pet-thumbs$/i,
    floorMs: RECENT_FLOOR_MS,
    label: '桌宠截图缩略图',
    detail: '桌宠自己缓存的小图，删了会重新生成。',
  },
  {
    id: 'runner',
    tier: 'danger',
    match: /^dsh-[A-Za-z0-9]{6}$/,
    floorMs: RUNNER_FLOOR_MS,
    label: '沙箱运行器工作目录',
    detail: '当前会话正在用的那个删掉会让 pwsh 立刻失效，只保留给明确勾选时清理。',
  },
];

/** @returns whether a name is on the never-delete list. */
export function isProtected(name) {
  return PROTECTED.some((pattern) => pattern.test(name));
}

/** @returns the rule that owns a directory name, or undefined. */
export function ruleFor(name) {
  if (typeof name !== 'string' || name === '') return undefined;
  if (isProtected(name)) return undefined;
  return RULES.find((rule) => rule.match.test(name));
}

/**
 * Total bytes and file count under one path, without following links.
 * A directory that vanishes mid-walk counts as zero rather than throwing: the
 * caller is describing a directory that other processes are free to clean up.
 * @param path - the directory to measure.
 */
async function measure(path) {
  let bytes = 0;
  let files = 0;
  const stack = [path];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const child = join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(child);
        continue;
      }
      if (!entry.isFile()) continue;
      try {
        const info = await stat(child);
        bytes += info.size;
        files += 1;
      } catch {
        // Gone or locked: it contributes nothing to the total.
      }
    }
  }
  return { bytes, files };
}

/**
 * Walk the temp directory's top level and classify what is there.
 *
 * Only the top level is listed. Recursing would report files this module will
 * never delete on their own, and the counts that matter — how much a directory
 * costs, how long since anything touched it — come from the directory itself.
 * @param options - `tiers` narrows the report; omitted means every tier.
 * @returns groups by tier plus a total, in a shape the panel can render directly.
 */
export async function scan(options = {}) {
  const root = resolve(tmpdir());
  const wanted = Array.isArray(options.tiers) && options.tiers.length > 0 ? new Set(options.tiers) : new Set(TIERS);
  const now = Date.now();

  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    return {
      ok: false,
      stage: 'readdir',
      message: String(error?.message ?? error),
      root,
      groups: [],
      totals: { bytes: 0, files: 0, count: 0 },
    };
  }

  const groups = new Map();
  for (const tier of TIERS) {
    if (!wanted.has(tier)) continue;
    groups.set(tier, { tier, bytes: 0, count: 0, rules: new Map() });
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const rule = ruleFor(entry.name);
    if (rule === undefined || !wanted.has(rule.tier)) continue;
    const path = join(root, entry.name);
    let info;
    try {
      info = await stat(path);
    } catch {
      continue;
    }
    const { bytes, files } = await measure(path);
    const idleMs = now - info.mtimeMs;
    const oldEnough = idleMs >= rule.floorMs;
    const group = groups.get(rule.tier);
    let bucket = group.rules.get(rule.id);
    if (bucket === undefined) {
      bucket = { id: rule.id, label: rule.label, detail: rule.detail, floorMs: rule.floorMs, items: [], bytes: 0 };
      group.rules.set(rule.id, bucket);
    }
    bucket.items.push({
      name: entry.name,
      bytes,
      files,
      mtime: new Date(info.mtimeMs).toISOString(),
      idleMinutes: Math.floor(idleMs / 60_000),
      deletable: oldEnough,
      // Says why a row is greyed out, so "不可删" never looks like a bug.
      reason: oldEnough ? '' : `最近 ${String(rule.floorMs / 60_000)} 分钟内还在用`,
    });
    bucket.bytes += bytes;
    group.bytes += bytes;
    group.count += 1;
  }

  const out = [];
  let totalBytes = 0;
  let totalCount = 0;
  for (const tier of TIERS) {
    const group = groups.get(tier);
    if (group === undefined) continue;
    if (group.rules.size === 0) continue;
    const list = [];
    for (const bucket of group.rules.values()) {
      bucket.items.sort((a, b) => b.bytes - a.bytes);
      list.push(bucket);
    }
    out.push({ tier, bytes: group.bytes, count: group.count, rules: list });
    totalBytes += group.bytes;
    totalCount += group.count;
  }

  return {
    ok: true,
    root,
    scannedAt: new Date(now).toISOString(),
    groups: out,
    totals: { bytes: totalBytes, count: totalCount },
  };
}

/**
 * Delete the named entries, refusing anything that no longer qualifies.
 *
 * Every refusal carries a reason instead of a bare failure, because the panel
 * shows the outcome per row and "跳过" with no explanation reads as a bug.
 * @param names - entry names, exactly as the scan reported them.
 * @param options - `tiers` limits which tiers may be acted on at all.
 * @returns what was removed, what was skipped, and how much that freed.
 */
export async function remove(names, options = {}) {
  const root = resolve(tmpdir());
  const allowedTiers = Array.isArray(options.tiers) && options.tiers.length > 0 ? new Set(options.tiers) : new Set(TIERS);
  const now = Date.now();
  const deleted = [];
  const skipped = [];
  let bytes = 0;

  for (const name of Array.isArray(names) ? names : []) {
    if (typeof name !== 'string' || name === '') {
      skipped.push({ name: String(name), reason: '名字为空' });
      continue;
    }
    // The name arrives from a browser, so it is untrusted: it must be a single
    // path segment, and the resolved path must land directly under temp.
    if (name.includes('/') || name.includes('\\') || name === '.' || name === '..') {
      skipped.push({ name, reason: '名字里带路径分隔符' });
      continue;
    }
    const path = join(root, name);
    if (dirname(path) !== root || basename(path) !== name) {
      skipped.push({ name, reason: '不在临时目录顶层' });
      continue;
    }
    if (isProtected(name)) {
      skipped.push({ name, reason: '在保护名单里' });
      continue;
    }
    const rule = ruleFor(name);
    if (rule === undefined) {
      skipped.push({ name, reason: '没有匹配的清理规则' });
      continue;
    }
    if (!allowedTiers.has(rule.tier)) {
      skipped.push({ name, reason: `这个档位（${rule.tier}）没有勾选` });
      continue;
    }
    let info;
    try {
      info = await stat(path);
    } catch {
      skipped.push({ name, reason: '已经不存在了' });
      continue;
    }
    if (!info.isDirectory()) {
      skipped.push({ name, reason: '不是目录' });
      continue;
    }
    if (now - info.mtimeMs < rule.floorMs) {
      skipped.push({ name, reason: `最近 ${String(rule.floorMs / 60_000)} 分钟内还在用` });
      continue;
    }
    const before = await measure(path);
    try {
      await rm(path, { recursive: true, force: true, maxRetries: 2 });
      deleted.push({ name, bytes: before.bytes, files: before.files });
      bytes += before.bytes;
    } catch (error) {
      skipped.push({ name, reason: String(error?.code ?? error?.message ?? error) });
    }
  }

  return { ok: true, deleted, skipped, freed: { bytes, count: deleted.length } };
}
