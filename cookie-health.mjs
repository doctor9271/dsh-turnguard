/**
 * Cookie-jar health for the DSH Desktop shell.
 *
 * The shell adds one `dsh-auth-*` cookie per launch and never prunes them; at
 * around seventy the launch handshake starts failing (`desktop welcome: Web
 * authentication failed`) and the app crashes in a loop. The cleanup threshold
 * is deliberately half of that observed ceiling: 35, not 70 — a margin, so a
 * forgotten jar is cleared before it ever reaches the crash point. This module
 * keeps the running tally that the panel shows.
 *
 * A separate `dsh-purge` patch strips the port from the cookie name, so the
 * shell reuses one row instead of appending one per launch. On such an install
 * the count stays at 1 forever: that is healthy, not a bug. The panel still
 * shows it, and tells the operator that `launches` is the real restart counter.
 *
 * The live Chromium cookie database cannot be read: Chromium holds an exclusive
 * handle on `Network\Cookies` for the whole session, and every share mode comes
 * back `ERROR_SHARING_VIOLATION`. So the count is measured twice:
 *
 *   - during the restart helper's shutdown window (authoritative, `snapshot`),
 *   - at module load, best effort, which normally fails and is ignored.
 *
 * A snapshot carries the measured total plus the sequence number of the launch
 * it belongs to, so the panel can say "上次启动时 12 条" instead of pretending
 * the number is live.
 */
import { readFileSync, renameSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/** Observed crash point: the handshake failed at 71 cookies. */
export const COOKIE_CRASH_AT = 70;
/** Cleanup threshold: half the observed ceiling, so a forgotten jar is cleared in time. */
export const COOKIE_LIMIT = 35;

/** Where the tally lives, beside the panel's other Desktop state. */
export const COOKIE_STATE_PATH = join(homedir(), '.dsh', 'dsh-turnguard-cookies.json');

/** Where the shell keeps its Chromium profile. */
export const COOKIE_DB_PATH = join(
  process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'),
  '@deepseek-ai',
  'dsh-desktop',
  'Network',
  'Cookies',
);

const AUTH_PREFIX = 'dsh-auth-';

/** @returns an empty-but-well-formed state, used when the file is missing or stale. */
function emptyState() {
  return { version: 1, launches: 0, cookies: null, measuredAt: null, measuredLaunch: null, clearedAt: null };
}

/**
 * Read the tally, tolerating a missing or unreadable file.
 * @returns the stored state, or a fresh one.
 */
export function readState() {
  try {
    const parsed = JSON.parse(readFileSync(COOKIE_STATE_PATH, 'utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return emptyState();
    return { ...emptyState(), ...parsed };
  } catch {
    return emptyState();
  }
}

/**
 * Replace the tally atomically, so a crash mid-write cannot leave a torn file.
 * @param state - the complete new state.
 */
export function writeState(state) {
  const staging = `${COOKIE_STATE_PATH}.tmp`;
  mkdirSync(dirname(COOKIE_STATE_PATH), { recursive: true });
  writeFileSync(staging, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(staging, COOKIE_STATE_PATH);
}

/**
 * Count the shell's authentication cookies right now.
 *
 * Only meaningful while the shell is down; while it runs, the open fails and
 * the caller gets `{ ok: false }`. `node:sqlite` is built into Node 24, which is
 * what both the Host and the Electron helper run on.
 * @param dbPath - the Chromium cookie database to open.
 * @returns the counts, or the reason they could not be read.
 */
export function countCookies(dbPath = COOKIE_DB_PATH) {
  let db;
  try {
    // Required lazily: a Node without the built-in must not break module load.
    const { DatabaseSync } = process.getBuiltinModule?.('node:sqlite') ?? require('node:sqlite');
    db = new DatabaseSync(dbPath, { readOnly: true });
    const total = db.prepare('SELECT COUNT(*) AS n FROM cookies').get().n;
    const auth = db.prepare('SELECT COUNT(*) AS n FROM cookies WHERE name LIKE ?').get(`${AUTH_PREFIX}%`).n;
    return { ok: true, total: Number(total), auth: Number(auth) };
  } catch (error) {
    return { ok: false, message: String(error?.message ?? error) };
  } finally {
    try {
      db?.close();
    } catch {
      // A failed close must not mask the read result.
    }
  }
}

/**
 * Delete every cookie row and reclaim the file, in one transaction.
 *
 * Signing out is the intended effect: the shell re-issues a fresh
 * authentication cookie on the next launch, which is exactly the reset that
 * ends the crash loop. The caller is responsible for backing the file up and
 * for calling this only while the shell is down.
 * @param dbPath - the Chromium cookie database to rewrite.
 * @returns how many rows were removed.
 */
export function clearCookies(dbPath = COOKIE_DB_PATH) {
  const { DatabaseSync } = process.getBuiltinModule?.('node:sqlite') ?? require('node:sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    const before = Number(db.prepare('SELECT COUNT(*) AS n FROM cookies').get().n);
    db.exec('DELETE FROM cookies');
    db.exec('VACUUM');
    return { ok: true, removed: before };
  } catch (error) {
    return { ok: false, message: String(error?.message ?? error) };
  } finally {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
}

/**
 * Record one launch and, when a measurement is available, the cookie level.
 * @param measured - a fresh `countCookies` result, or undefined to keep the old one.
 * @returns the state after the update.
 */
export function recordLaunch(measured) {
  const state = readState();
  const launches = Number(state.launches ?? 0) + 1;
  const next = { ...state, launches };
  if (measured?.ok === true) {
    next.cookies = measured.total;
    next.measuredAt = new Date().toISOString();
    next.measuredLaunch = launches;
  }
  next.overLimit = Number(next.cookies ?? 0) >= COOKIE_LIMIT;
  writeState(next);
  return next;
}

/**
 * Fold a fresh measurement into the state without counting a launch.
 * @param measured - a `countCookies` result taken during the shutdown window.
 * @returns the state after the update.
 */
export function recordMeasurement(measured) {
  const state = readState();
  const next = { ...state };
  if (measured?.ok === true) {
    next.cookies = measured.total;
    next.measuredAt = new Date().toISOString();
    next.measuredLaunch = Number(state.launches ?? 0);
  }
  next.overLimit = Number(next.cookies ?? 0) >= COOKIE_LIMIT;
  writeState(next);
  return next;
}

/**
 * Render the tally for the panel.
 *
 * `level` drives the colour: `unknown` before the first measurement, `ok`,
 * `warn` once it reaches the threshold. `stale` says the number predates the
 * current launch, which is the normal case because the live database is locked.
 * @returns the model the client renders.
 */
export function describeHealth() {
  const state = readState();
  const cookies = Number.isInteger(state.cookies) ? state.cookies : null;
  const launches = Number(state.launches ?? 0);
  const level = cookies === null ? 'unknown' : cookies >= COOKIE_LIMIT ? 'warn' : 'ok';
  return {
    ok: true,
    cookies,
    launches,
    crashAt: COOKIE_CRASH_AT,
    limit: COOKIE_LIMIT,
    level,
    stale: state.measuredLaunch !== null && state.measuredLaunch !== launches,
    measuredAt: state.measuredAt ?? null,
    clearedAt: state.clearedAt ?? null,
    statePath: COOKIE_STATE_PATH,
    dbPath: COOKIE_DB_PATH,
  };
}
