/**
 * Which mode governs one session, and where that answer came from.
 *
 * The order is fixed and never negotiates: an explicit per-session choice wins,
 * then the workspace's default, then the global default, and a gateway with no
 * answer at all is read-only. The last rule is the whole point — a new workspace,
 * a new session, a renamed directory, a file wiped mid-upgrade, all land on the
 * refusing side instead of the permissive one.
 */
import { expandVars, normalizePath, pathKey } from './paths.mjs';

/** @typedef {'read' | 'exec' | 'full'} Mode */

/** Every legal mode, weakest first. */
export const MODES = /** @type {const} */ (['read', 'exec', 'full']);

/** The mode used when nothing is configured. */
export const FAILSAFE_MODE = 'read';

/** Which of the three stored modes allows more. */
const RANK = { read: 0, exec: 1, full: 2 };

/**
 * @param value - anything that might be a mode.
 * @returns the value when it is one of {@link MODES}, else undefined.
 */
export function asMode(value) {
  return typeof value === 'string' && Object.hasOwn(RANK, value) ? value : undefined;
}

/**
 * The weaker of two modes. Used so a cached session choice can never exceed the
 * global ceiling more than it already did.
 * @param left - a mode.
 * @param right - another mode.
 */
export function weakest(left, right) {
  return RANK[left] <= RANK[right] ? left : right;
}

/**
 * The workspace key a cwd is stored under.
 * @param cwd - an absolute working directory.
 */
export function workspaceKey(cwd) {
  const normal = normalizePath(expandVars(cwd));
  return pathKey(normal);
}

/**
 * The *spelling* a workspace is already stored under, or null when it is not there.
 *
 * `workspaceKey` is a comparison key (lower-case, no trailing slash); it is not what a
 * config file shows. The panel needs the spelling in use, because `"C:\\w"` and
 * `"c:\\w"` are one directory but two different object keys, and editing the wrong one
 * looks like the click did nothing.
 *
 * @param config - config.json contents.
 * @param cwd - an absolute working directory.
 * @returns the configured spelling, or null.
 */
export function workspaceEntry(config, cwd) {
  const key = workspaceKey(cwd);
  if (key === '') return null;
  const workspaces = config?.mode?.workspaces;
  if (workspaces === null || typeof workspaces !== 'object') return null;
  for (const configured of Object.keys(workspaces)) {
    if (workspaceKey(expandVars(configured)) === key) return configured;
  }
  return null;
}

/**
 * Resolve the mode for one session.
 *
 * @param state - `{ sessions?: Record<string, {mode?: string}> }` from state.json.
 * @param config - `{ mode?: { global?: string; workspaces?: Record<string, string> } }`.
 * @param sessionId - the session asking.
 * @param cwd - that session's working directory.
 * @returns `{ mode, source, key }`; source is `session`, `workspace`, `global` or `default`.
 */
export function resolveMode(state, config, sessionId, cwd) {
  const session = recordOf(state, sessionId);
  const fromSession = asMode(session?.mode);
  if (fromSession !== undefined) return { mode: fromSession, source: 'session', key: sessionId };

  const key = workspaceKey(cwd);
  const workspaces = config?.mode?.workspaces;
  if (key !== '' && workspaces !== null && typeof workspaces === 'object') {
    for (const [configured, value] of Object.entries(workspaces)) {
      const mode = asMode(value);
      if (mode === undefined) continue;
      if (workspaceKey(expandVars(configured)) === key) return { mode, source: 'workspace', key: configured };
    }
  }

  const fromGlobal = asMode(config?.mode?.global);
  if (fromGlobal !== undefined) return { mode: fromGlobal, source: 'global', key: 'global' };

  return { mode: FAILSAFE_MODE, source: 'default', key: '' };
}

/**
 * Every session record in the state file.
 * @param state - state.json contents.
 */
export function sessionsOf(state) {
  const sessions = state?.sessions;
  return sessions !== null && typeof sessions === 'object' ? sessions : {};
}

/**
 * One session record, or undefined.
 * @param state - state.json contents.
 * @param sessionId - the session.
 */
export function recordOf(state, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined;
  const sessions = sessionsOf(state);
  return Object.hasOwn(sessions, sessionId) ? sessions[sessionId] : undefined;
}

/**
 * Write a session mode into a copied state object, leaving the input untouched.
 * @param state - state.json contents.
 * @param sessionId - the session to write.
 * @param mode - the new mode, or null to drop the record.
 * @param now - timestamp for `updatedAt`.
 */
export function withSessionMode(state, sessionId, mode, now = Date.now()) {
  const next = { ...(state ?? {}) };
  const sessions = { ...sessionsOf(state) };
  if (mode === null) {
    delete sessions[sessionId];
  } else {
    sessions[sessionId] = { ...(sessions[sessionId] ?? {}), mode, pending: null, updatedAt: now };
  }
  next.version = 1;
  next.sessions = sessions;
  return next;
}

/**
 * Write a pending (deferred) mode into a copied state object.
 * @param state - state.json contents.
 * @param sessionId - the session to write.
 * @param pending - the mode that takes effect at the next turn, or null to clear.
 * @param now - timestamp for `updatedAt`.
 */
export function withPendingMode(state, sessionId, pending, now = Date.now()) {
  const next = { ...(state ?? {}) };
  const sessions = { ...sessionsOf(state) };
  sessions[sessionId] = { ...(sessions[sessionId] ?? {}), pending, updatedAt: now };
  next.version = 1;
  next.sessions = sessions;
  return next;
}

/**
 * Write a workspace default into a copied config object.
 * @param config - config.json contents.
 * @param cwd - the workspace directory.
 * @param mode - the new default, or null to remove the entry.
 */
export function withWorkspaceMode(config, cwd, mode) {
  const display = normalizePath(expandVars(cwd));
  const workspaces = { ...(config?.mode?.workspaces ?? {}) };
  if (mode === null) {
    for (const configured of Object.keys(workspaces)) {
      if (workspaceKey(expandVars(configured)) === pathKey(display)) delete workspaces[configured];
    }
  } else {
    for (const configured of Object.keys(workspaces)) {
      if (workspaceKey(expandVars(configured)) === pathKey(display)) delete workspaces[configured];
    }
    workspaces[display] = mode;
  }
  return { ...(config ?? {}), version: 1, mode: { ...(config?.mode ?? {}), workspaces } };
}

/**
 * Write the global default into a copied config object.
 * @param config - config.json contents.
 * @param mode - the new default.
 */
export function withGlobalMode(config, mode) {
  return { ...(config ?? {}), version: 1, mode: { ...(config?.mode ?? {}), global: mode } };
}

/** How many session records the state file keeps. */
export const SESSION_CAP = 200;

/** How long a session record survives without being touched. */
export const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * How long a queued switch stays queued.
 *
 * A pending mode means "the next turn runs under this". If no turn started within a
 * day, that sentence has stopped being true — the person walked away, and resuming
 * a conversation should re-decide rather than silently open under a mode chosen
 * yesterday. Dropping it is the fail-closed direction: the session falls back to its
 * own level, and from there to the global one, which is what a fresh look deserves.
 */
export const PENDING_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Drop old session records from a copied state object.
 *
 * Every session that ever picked a mode leaves a record behind, and nothing removed
 * them: the file would grow for the life of the install, one line per conversation,
 * forever. Two rules keep it bounded — age, because a mode chosen last month is not
 * evidence about today; and count, because a busy week can outrun the age rule.
 *
 * A record with no `updatedAt` is treated as recent. Dropping it would silently reset
 * a conversation to the global default, and guessing "old" is the one mistake here
 * that changes behaviour instead of just file size.
 *
 * A stale `pending` is cleared without dropping the record: see
 * {@link PENDING_MAX_AGE_MS}.
 *
 * @param state - state.json contents.
 * @param now - timestamp in milliseconds.
 * @param options - `{ cap, maxAgeMs, pendingMaxAgeMs }`, all optional.
 * @returns `{ state, dropped, expired }`; the input is untouched.
 */
export function pruneSessions(state, now = Date.now(), options = {}) {
  const cap = Number.isFinite(options.cap) ? Math.max(1, Math.floor(options.cap)) : SESSION_CAP;
  const maxAge = Number.isFinite(options.maxAgeMs) ? Math.max(0, options.maxAgeMs) : SESSION_MAX_AGE_MS;
  const pendingMaxAge = Number.isFinite(options.pendingMaxAgeMs)
    ? Math.max(0, options.pendingMaxAgeMs)
    : PENDING_MAX_AGE_MS;
  const sessions = sessionsOf(state);
  const rows = Object.entries(sessions);
  if (rows.length === 0) return { state, dropped: 0, expired: 0 };

  const survivors = [];
  for (const [id, record] of rows) {
    const stamp = Number(record?.updatedAt);
    if (Number.isFinite(stamp) && stamp > 0 && now - stamp > maxAge) continue;
    survivors.push([id, record, Number.isFinite(stamp) ? stamp : now]);
  }

  let kept = survivors;
  if (survivors.length > cap) {
    // Newest first; the ones above the cap are the oldest, which is the least
    // interesting evidence about what the person wants right now.
    kept = [...survivors].sort((left, right) => right[2] - left[2]).slice(0, cap);
  }

  let expired = 0;
  const settled = kept.map(([id, record, stamp]) => {
    if (asMode(record?.pending) === undefined) return [id, record];
    if (now - stamp <= pendingMaxAge) return [id, record];
    expired += 1;
    return [id, { ...record, pending: null }];
  });

  const dropped = rows.length - kept.length;
  if (dropped === 0 && expired === 0) return { state, dropped: 0, expired: 0 };
  const next = {};
  for (const [id, record] of settled) next[id] = record;
  return { state: { ...(state ?? {}), version: 1, sessions: next }, dropped, expired };
}
