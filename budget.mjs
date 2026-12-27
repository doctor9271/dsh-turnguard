/**
 * Per-session turn record: authorisation for installs + the timer's start point.
 *
 * The old budget mechanism (presets, step caps, first-draft line, read-only cap,
 * output goal, consult first-response line) is gone. What remains is one rule:
 * each mode gets a wall-clock limit for a turn — read 5 minutes, exec 15 minutes,
 * full unlimited — and the numbers are editable in the panel. The "继续" message
 * starts a fresh window under the same number.
 *
 * This file is DATA ONLY: shapes, pure helpers, read/write of `budget.json`
 * (the file name is kept so existing records survive; its content is now just
 * the timer and authorisation). It does not decide whether a call is allowed.
 *
 * Every helper is fail-closed: a missing or malformed field resolves to the
 * strictest reading (consult authorisation, timer started now, default limits).
 */
import {
  BUDGET_PATH,
  DEFAULT_EXEC_LIMIT_SEC,
  DEFAULT_READ_LIMIT_SEC,
  defaultTimeLimitConfig,
} from './defaults.mjs';
import { readJson, writeJsonAtomic } from './store.mjs';

/** Authorisation states. `exec` is only needed for install-shaped calls now. */
export const AUTH_CONSULT = 'consult';
export const AUTH_EXEC = 'exec';

/** Words that grant a scoped execution authorisation. */
const EXEC_WORDS = ['动手', '执行'];
/** Words that explicitly put the message back into read/consult. */
const READONLY_WORDS = ['不动手', '先讨论', '只回答', '先给方案', '只看'];
/** A question wins over an authorisation word in the same message. */
const QUESTION_PATTERN = /[?？]|吗[。!！\s]*$|呢[。!！\s]*$/u;

/**
 * Read the authorisation state a user message grants. Bound to that one message;
 * it is never promoted by a model claiming "the user agreed".
 *
 * The read-only words are tested FIRST on purpose: `不动手` contains `动手`, so
 * checking the exec words first would turn a refusal into an authorisation.
 */
export function authorizationOf(text) {
  if (typeof text !== 'string') return AUTH_CONSULT;
  if (QUESTION_PATTERN.test(text.trim())) return AUTH_CONSULT;
  if (READONLY_WORDS.some((word) => text.includes(word))) return AUTH_CONSULT;
  if (EXEC_WORDS.some((word) => text.includes(word))) return AUTH_EXEC;
  return AUTH_CONSULT;
}

/**
 * The objects named by an authorising message, quoted with 「」『』""'' or backticks.
 * No quotes means an empty scope — which the gate reads as "no named object", so
 * it cannot widen itself to the whole workspace.
 */
export function execScopeOf(text) {
  if (typeof text !== 'string') return [];
  const spans = text.match(/[「『“‘`]([^」』”’`]+)[」』”’`]/gu) ?? [];
  const out = [];
  for (const span of spans) {
    const name = span.slice(1, -1).trim();
    if (name !== '' && !out.includes(name)) out.push(name);
  }
  return out;
}

/** A blank budget file. */
export function defaultBudgetState() {
  return { version: 1, sessions: {} };
}

/** A fresh session record: consult, no scope, timer starts at `now`. */
export function freshSessionBudget(now = Date.now()) {
  return {
    auth: AUTH_CONSULT,
    execScope: [],
    startedAt: now,
    updatedAt: now,
    used: { renewals: 0, violations: 0 },
  };
}

/**
 * Normalise a session record read from disk. Old budget records carry
 * preset/limits/used counters; those are dropped, while the authorisation,
 * timer start and violation count survive.
 */
export function normalizeSessionBudget(raw, now = Date.now()) {
  const base = freshSessionBudget(now);
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const used = raw.used ?? {};
  return {
    auth: raw.auth === AUTH_EXEC ? AUTH_EXEC : AUTH_CONSULT,
    execScope: Array.isArray(raw.execScope)
      ? raw.execScope.filter((v) => typeof v === 'string' && v !== '')
      : [],
    startedAt: positiveInt(raw.startedAt, now),
    updatedAt: positiveInt(raw.updatedAt, now),
    used: {
      renewals: nonNegativeInt(used.renewals),
      violations: nonNegativeInt(used.violations),
    },
  };
}

/**
 * A restored record can carry a `startedAt` from days ago (the file keeps 200
 * sessions for 30 days). With a wall-clock limit that would deny the very first
 * call of a resumed session as "time is up". A turn whose start is older than any
 * configured limit (twice the largest limit, with a 6h floor) is not live — open
 * a fresh window, keeping authorisation and scope.
 */
export function reviveStaleBudget(raw, config, now = Date.now()) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const startedAt = Number(raw.startedAt);
  if (!Number.isFinite(startedAt) || startedAt <= 0) return raw;
  const tl = config?.timeLimit ?? defaultTimeLimitConfig();
  const maxLimitSec = Math.max(
    0,
    positiveInt(tl.readSec, DEFAULT_READ_LIMIT_SEC),
    positiveInt(tl.execSec, DEFAULT_EXEC_LIMIT_SEC),
  );
  const spanMs = Math.max(6 * 60 * 60 * 1000, maxLimitSec * 1000 * 2);
  if (now - startedAt <= spanMs) return raw;
  const fresh = freshSessionBudget(now);
  return {
    ...fresh,
    auth: raw.auth === AUTH_EXEC ? AUTH_EXEC : AUTH_CONSULT,
    execScope: Array.isArray(raw.execScope)
      ? raw.execScope.filter((v) => typeof v === 'string' && v !== '')
      : [],
  };
}

/** Seed a budget file from the session ids already present in `state.json`. */
export function migrateFromState(state, now = Date.now()) {
  const next = defaultBudgetState();
  const sessions = state?.sessions;
  if (sessions === null || typeof sessions !== 'object') return next;
  for (const id of Object.keys(sessions)) {
    if (typeof id !== 'string' || id === '') continue;
    next.sessions[id] = freshSessionBudget(now);
  }
  return next;
}

/** Copy-on-write: attach/replace one session record, leaving the input untouched. */
export function withBudgetSession(state, sessionId, record, now = Date.now()) {
  const next = { ...(state ?? {}) };
  const sessions = { ...(state?.sessions ?? {}) };
  if (typeof sessionId !== 'string' || sessionId === '') return next;
  sessions[sessionId] = { ...record, updatedAt: now };
  next.version = 1;
  next.sessions = sessions;
  return next;
}

/**
 * "继续" opens a fresh time window under the same authorisation. The global time
 * limit is read from config at decision time, so nothing about the limit is
 * stored on the record.
 */
export function renewBudget(record, now = Date.now()) {
  const latest = record ?? freshSessionBudget(now);
  return {
    ...latest,
    startedAt: now,
    updatedAt: now,
    used: {
      renewals: nonNegativeInt(latest?.used?.renewals) + 1,
      violations: nonNegativeInt(latest?.used?.violations),
    },
  };
}

/**
 * The wall-clock limit for a mode, in seconds. 0 means unlimited (full only).
 * Bad config numbers fall back to the documented defaults, never to unlimited.
 */
export function limitForMode(mode, config) {
  if (mode === 'full') return 0;
  const tl = config?.timeLimit ?? defaultTimeLimitConfig();
  if (mode === 'exec') return positiveInt(tl.execSec, DEFAULT_EXEC_LIMIT_SEC);
  return positiveInt(tl.readSec, DEFAULT_READ_LIMIT_SEC);
}

/**
 * The timer picture for one record under one mode.
 * `exceeded` is true once elapsed >= limit; full mode is never exceeded.
 */
export function timeLimitOf(record, mode, config, now = Date.now()) {
  const normalizedMode = mode === 'exec' || mode === 'full' ? mode : 'read';
  const limitSec = limitForMode(normalizedMode, config);
  const rawStart = Number(record?.startedAt);
  const startedAt = Number.isFinite(rawStart) && rawStart > 0 ? rawStart : now;
  const elapsedSec = Math.max(0, Math.floor((now - startedAt) / 1000));
  if (limitSec <= 0) {
    return {
      mode: normalizedMode,
      unlimited: true,
      limitSec: null,
      elapsedSec,
      remainingSec: null,
      exceeded: false,
    };
  }
  return {
    mode: normalizedMode,
    unlimited: false,
    limitSec,
    elapsedSec,
    remainingSec: Math.max(0, limitSec - elapsedSec),
    exceeded: elapsedSec >= limitSec,
  };
}

/** One boundary violation; the second one in a turn revokes exec authorisation. */
export function countViolation(record, now = Date.now()) {
  const used = { ...(record?.used ?? {}) };
  used.violations = nonNegativeInt(used.violations) + 1;
  return { ...(record ?? {}), used, updatedAt: now };
}

/** Budget-file session records keep the same bounds as `state.json`. */
export const BUDGET_SESSION_CAP = 200;
export const BUDGET_SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Drop old budget sessions from a copied state object. A record with no
 * `updatedAt` is kept: guessing "old" would reset a live turn's timer.
 * @returns `{ state, dropped }`; the input is untouched.
 */
export function pruneBudgetSessions(state, now = Date.now(), options = {}) {
  const cap = Number.isFinite(options.cap) ? Math.max(1, Math.floor(options.cap)) : BUDGET_SESSION_CAP;
  const maxAge = Number.isFinite(options.maxAgeMs) ? Math.max(0, options.maxAgeMs) : BUDGET_SESSION_MAX_AGE_MS;
  const sessions = state?.sessions ?? {};
  const rows = Object.entries(sessions);
  if (rows.length === 0) return { state, dropped: 0 };
  const survivors = rows.filter(([, record]) => {
    const stamp = Number(record?.updatedAt);
    return !(Number.isFinite(stamp) && stamp > 0 && now - stamp > maxAge);
  });
  let kept = survivors;
  if (survivors.length > cap) {
    kept = [...survivors]
      .sort((a, b) => Number(b[1]?.updatedAt ?? 0) - Number(a[1]?.updatedAt ?? 0))
      .slice(0, cap);
  }
  const dropped = rows.length - kept.length;
  if (dropped === 0) return { state, dropped: 0 };
  const nextSessions = {};
  for (const [id, record] of kept) nextSessions[id] = record;
  return { state: { ...(state ?? {}), version: 1, sessions: nextSessions }, dropped };
}

/** Read `budget.json` without throwing; a missing file starts from a blank file. */
export function readBudgetState() {
  return readJson(BUDGET_PATH, defaultBudgetState());
}

/** Write `budget.json` atomically. */
export function writeBudgetState(state) {
  return writeJsonAtomic(BUDGET_PATH, state);
}

/** A finite positive integer, or the fallback (which may itself be null). */
function positiveInt(value, fallback) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

/** A finite non-negative integer, or zero. */
function nonNegativeInt(value) {
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}
