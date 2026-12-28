/**
 * Per-session turn record: authorisation for installs + the timer's start point.
 *
 * The old budget mechanism (presets, step caps, first-draft line, read-only cap,
 * output goal, consult first-response line) is gone. What remains is one rule:
 * each mode gets a wall-clock limit for a turn — read 5 minutes, exec 15 minutes,
 * full unlimited — and a turn that contains a question (or explicit read-only
 * wording) drops into consult mode, whose default limit is 3 minutes. The numbers
 * are editable in the panel. The "继续" message starts a fresh window and restores
 * an execution grant.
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
  DEFAULT_CONSULT_LIMIT_SEC,
  DEFAULT_EXEC_LIMIT_SEC,
  DEFAULT_READ_LIMIT_SEC,
  defaultTimeLimitConfig,
} from './defaults.mjs';
import { readJson, writeJsonAtomic } from './store.mjs';

/** Authorisation states. `exec` is what a normal user instruction grants. */
export const AUTH_CONSULT = 'consult';
export const AUTH_EXEC = 'exec';

/** Words that explicitly put the message back into read/consult. */
const READONLY_WORDS = [
  '不动手', '不要动手', '别动手',
  '不执行', '不要执行', '别执行',
  '先讨论', '只回答', '先给方案', '只看',
];
/**
 * The two words that make a message an execution instruction even when it is
 * phrased as a question. "能执行吗？" is permission to run, not a consultancy
 * question; every other interrogative still opens consult mode.
 */
const EXEC_WORDS = ['执行', '动手'];
/**
 * Question detection. A trailing question mark, a Chinese question particle at the
 * end, an interrogative word opening a clause, or an interrogative ending all put
 * the turn into consult. A `?` in the middle of a URL or command does not.
 */
const QUESTION_PATTERN =
  /[?？]\s*$|(?:^|[\s\u4e00-\u9fff])[?？]|(?:吗|呢|么)[。!！\s]*$|(?:^|[，,。；;！!\n]\s*)(?:请问|为什么|为啥|怎么|如何|能不能|可不可以|是否|是不是|什么|哪|谁|几|多少)|(?:为什么|为啥|如何|能不能|可不可以|是否|是不是|怎么办|怎么样|怎么(?:做|办|改|写|弄|处理|解决|用|看|回事)?|什么(?:意思|情况|时候|东西)|哪(?:个|里|儿)?(?:好|对|行|合适)?)[。!！\s]*$/u;

/** Whether one piece of user text reads as a question. */
export function isQuestionMessage(text) {
  return typeof text === 'string' && QUESTION_PATTERN.test(text.trim());
}

const INSTALL_INTENT_PATTERN = /(?:安装|装一下|装一个|装个|装吧|装下)/u;

/**
 * Whether this message expresses an intent to install something: a positive
 * sentence with 安装 / 装 / 装一下. A question ("这个怎么安装？") is not an
 * authorisation — it is still asking for a plan; a negated phrase is not one
 * either.
 */
export function installIntentOf(text) {
  if (typeof text !== 'string') return false;
  const body = text.trim();
  if (body === '') return false;
  if (isQuestionMessage(body)) return false;
  if (/(?:不要|别|不用|不)\s*(?:安装|装)/u.test(body)) return false;
  return INSTALL_INTENT_PATTERN.test(body) || /(?:^|[\s，,。；;：:])装(?:$|[\s，,。；;：:])/u.test(body);
}

/**
 * Read the authorisation state a user message grants. Bound to that one message;
 * it is never promoted by a model claiming "the user agreed".
 *
 * A normal instruction is execution authorisation; a question, an explicit
 * read-only phrase, or an empty message is consult. 执行 / 动手 override a
 * question mark, while a negated phrase (不动手 / 不要执行) stays consult.
 * In read mode the mode ceiling still blocks every write; in exec mode consult
 * can read and write but only for the short consult limit. Install-shaped calls
 * still need a named object.
 */
export function authorizationOf(text) {
  if (typeof text !== 'string' || text.trim() === '') return AUTH_CONSULT;
  // An explicit "不动手 / 不要动手" is a negation, not an execution keyword.
  if (READONLY_WORDS.some((word) => text.includes(word))) return AUTH_CONSULT;
  // 执行 / 动手 override even a question mark: "能执行吗？" is authorisation.
  if (EXEC_WORDS.some((word) => text.includes(word))) return AUTH_EXEC;
  if (isQuestionMessage(text)) return AUTH_CONSULT;
  return AUTH_EXEC;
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
    resumeAuth: AUTH_CONSULT,
    execScope: [],
    installIntent: false,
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
  const auth = raw.auth === AUTH_EXEC ? AUTH_EXEC : AUTH_CONSULT;
  return {
    auth,
    resumeAuth: raw.resumeAuth === AUTH_CONSULT
      ? AUTH_CONSULT
      : raw.resumeAuth === AUTH_EXEC
        ? AUTH_EXEC
        : auth,
    execScope: Array.isArray(raw.execScope)
      ? raw.execScope.filter((v) => typeof v === 'string' && v !== '')
      : [],
    installIntent: raw.installIntent === true,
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
    positiveInt(tl.consultSec, DEFAULT_CONSULT_LIMIT_SEC),
    positiveInt(tl.readSec, DEFAULT_READ_LIMIT_SEC),
    positiveInt(tl.execSec, DEFAULT_EXEC_LIMIT_SEC),
  );
  const spanMs = Math.max(6 * 60 * 60 * 1000, maxLimitSec * 1000 * 2);
  if (now - startedAt <= spanMs) return raw;
  const fresh = freshSessionBudget(now);
  const auth = raw.auth === AUTH_EXEC ? AUTH_EXEC : AUTH_CONSULT;
  return {
    ...fresh,
    auth,
    resumeAuth: raw.resumeAuth === AUTH_CONSULT
      ? AUTH_CONSULT
      : raw.resumeAuth === AUTH_EXEC
        ? AUTH_EXEC
        : auth,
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
 * "继续" opens a fresh time window. The global time limit is read from config at
 * decision time, so nothing about the limit is stored on the record.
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
export function limitForMode(mode, config, auth = AUTH_EXEC) {
  if (mode === 'full') return 0;
  const tl = config?.timeLimit ?? defaultTimeLimitConfig();
  if (auth === AUTH_CONSULT) return positiveInt(tl.consultSec, DEFAULT_CONSULT_LIMIT_SEC);
  if (mode === 'exec') return positiveInt(tl.execSec, DEFAULT_EXEC_LIMIT_SEC);
  return positiveInt(tl.readSec, DEFAULT_READ_LIMIT_SEC);
}

/**
 * The timer picture for one record under one mode.
 * `exceeded` is true once elapsed >= limit; full mode is never exceeded.
 */
export function timeLimitOf(record, mode, config, now = Date.now()) {
  const normalizedMode = mode === 'exec' || mode === 'full' ? mode : 'read';
  const auth = record?.auth === AUTH_CONSULT ? AUTH_CONSULT : AUTH_EXEC;
  const limitSec = limitForMode(normalizedMode, config, auth);
  const rawStart = Number(record?.startedAt);
  const startedAt = Number.isFinite(rawStart) && rawStart > 0 ? rawStart : now;
  const elapsedSec = Math.max(0, Math.floor((now - startedAt) / 1000));
  if (limitSec <= 0) {
    return {
      mode: normalizedMode,
      consult: false,
      unlimited: true,
      limitSec: null,
      elapsedSec,
      remainingSec: null,
      exceeded: false,
    };
  }
  return {
    mode: normalizedMode,
    consult: auth === AUTH_CONSULT,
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
