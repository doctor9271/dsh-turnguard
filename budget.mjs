/**
 * The vocabulary of the next version's authorisation + budget layer.
 *
 * This file is DATA ONLY: it defines the shapes, the defaults, the pure helpers
 * that move them forward, and the read/write of `budget.json`. It does not hook
 * into any event and does not decide whether a tool call is allowed — that is the
 * hard-gate slice. Keeping the two apart is what makes the rules testable without
 * a running Host.
 *
 * Every helper is fail-closed: a missing or malformed field resolves to the
 * strictest reading (consult authorisation, default preset, zero headroom), never
 * to "unlimited".
 */
import { BUDGET_PATH, BUDGET_PRESETS, BUDGET_DEFAULT_PRESET, defaultBudgetConfig, defaultState } from './defaults.mjs';
import { readJson, writeJsonAtomic } from './store.mjs';

/** Authorisation states from 再开发文档 8.2. */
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
 *
 * @param text - the user's own message, not a model reply.
 * @returns `'exec' | 'consult'`; `readonly` collapses into `consult` here because
 *          the gate only distinguishes "may start work" from "may not".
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
 * @param text - the authorising user message.
 * @returns a de-duplicated list of named objects.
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

/**
 * A blank budget file. Its version is independent of `state.json`'s — a new file
 * needs no migration from the old three-position state.
 */
export function defaultBudgetState() {
  return { version: 1, sessions: {} };
}

/** A fresh, zeroed budget for one session under a named preset. */
export function freshSessionBudget(config, preset, now = Date.now()) {
  const budget = config?.budget ?? defaultBudgetConfig();
  const name = BUDGET_PRESETS.includes(preset) ? preset : (budget.defaultPreset ?? BUDGET_DEFAULT_PRESET);
  const limits = { ...(budget.presets?.[name] ?? budget.presets?.[BUDGET_DEFAULT_PRESET] ?? {}) };
  return {
    auth: AUTH_CONSULT,
    execScope: [],
    preset: name,
    custom: false,
    limits: {
      totalSec: positiveInt(limits.totalSec, 0),
      firstDraftSec: positiveInt(limits.firstDraftSec, 0),
      steps: positiveInt(limits.steps, 0),
      readonlyCap: positiveInt(limits.readonlyCap, 0),
      outputGoal: positiveInt(limits.outputGoal, 0),
      firstResponseSec: positiveInt(budget.firstResponseSec, 0),
    },
    used: { steps: 0, readonlySteps: 0, elapsedSec: 0, outputFiles: 0, renewals: 0, violations: 0 },
    questionAt: null,
    firstResponseAt: null,
    startedAt: now,
    updatedAt: now,
  };
}

/**
 * Normalise a session budget read from disk. Bad numbers fall back to the
 * documented defaults; a bad authorisation falls back to consult.
 * @param raw - whatever was stored.
 * @param config - the config carrying preset defaults.
 */
export function normalizeSessionBudget(raw, config, now = Date.now()) {
  const base = freshSessionBudget(config, raw?.preset, now);
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const lim = raw.limits ?? {};
  const used = raw.used ?? {};
  return {
    auth: raw.auth === AUTH_EXEC ? AUTH_EXEC : AUTH_CONSULT,
    execScope: Array.isArray(raw.execScope) ? raw.execScope.filter((v) => typeof v === 'string' && v !== '') : [],
    preset: base.preset,
    custom: raw.custom === true,
    limits: {
      totalSec: positiveInt(lim.totalSec, base.limits.totalSec),
      firstDraftSec: positiveInt(lim.firstDraftSec, base.limits.firstDraftSec),
      steps: positiveInt(lim.steps, base.limits.steps),
      readonlyCap: positiveInt(lim.readonlyCap, base.limits.readonlyCap),
      outputGoal: positiveInt(lim.outputGoal, base.limits.outputGoal),
      firstResponseSec: positiveInt(lim.firstResponseSec, base.limits.firstResponseSec),
    },
    used: {
      steps: nonNegativeInt(used.steps),
      readonlySteps: nonNegativeInt(used.readonlySteps),
      elapsedSec: nonNegativeInt(used.elapsedSec),
      outputFiles: nonNegativeInt(used.outputFiles),
      renewals: nonNegativeInt(used.renewals),
      violations: nonNegativeInt(used.violations),
    },
    questionAt: positiveInt(raw.questionAt, null),
    firstResponseAt: positiveInt(raw.firstResponseAt, null),
    startedAt: positiveInt(raw.startedAt, now),
    updatedAt: positiveInt(raw.updatedAt, now),
  };
}

/**
 * A restored session record can carry a `startedAt` from days ago: the budget
 * file deliberately keeps 200 sessions for 30 days, and a machine that was
 * asleep or a plugin that was reinstalled leaves old records behind. Reading
 * such a record back makes `elapsedSec = now - startedAt` enormous, so the very
 * first tool call of the new turn is denied as "本轮总时长已到顶" and the person
 * sees "才几步就没预算了". A turn whose start is older than any configured
 * budget (twice the largest totalSec, with a 6h floor) is not a live turn —
 * open a fresh one under the same preset, custom limits and authorisation.
 *
 * @param raw - the record as read from disk.
 * @param config - config carrying budget presets.
 * @param now - current time in ms.
 * @returns the record unchanged if still live, else a fresh-turn record.
 */
export function reviveStaleBudget(raw, config, now = Date.now()) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const startedAt = Number(raw.startedAt);
  if (!Number.isFinite(startedAt) || startedAt <= 0) return raw;
  const presets = config?.budget?.presets ?? {};
  const maxTotalSec = Math.max(0, ...Object.values(presets).map((p) => Number(p?.totalSec) || 0));
  const spanMs = Math.max(6 * 60 * 60 * 1000, maxTotalSec * 1000 * 2);
  if (now - startedAt <= spanMs) return raw;
  const fresh = freshSessionBudget(config, raw.preset, now);
  const custom = raw.custom === true;
  return {
    ...fresh,
    auth: raw.auth === AUTH_EXEC ? AUTH_EXEC : AUTH_CONSULT,
    execScope: Array.isArray(raw.execScope)
      ? raw.execScope.filter((v) => typeof v === 'string' && v !== '')
      : [],
    custom,
    limits: custom ? { ...fresh.limits, ...(raw.limits ?? {}) } : fresh.limits,
  };
}

/** Seed a budget file from the session ids already present in `state.json`. */
export function migrateFromState(state, config, now = Date.now()) {
  const next = defaultBudgetState();
  const sessions = state?.sessions;
  if (sessions === null || typeof sessions !== 'object') return next;
  for (const id of Object.keys(sessions)) {
    if (typeof id !== 'string' || id === '') continue;
    next.sessions[id] = freshSessionBudget(config, config?.budget?.defaultPreset, now);
  }
  return next;
}

/** Copy-on-write: attach/replace one session budget, leaving the input untouched. */
export function withBudgetSession(state, sessionId, record, now = Date.now()) {
  const next = { ...(state ?? {}) };
  const sessions = { ...(state?.sessions ?? {}) };
  if (typeof sessionId !== 'string' || sessionId === '') return next;
  const stored = { ...record, updatedAt: now };
  sessions[sessionId] = stored;
  next.version = 1;
  next.sessions = sessions;
  return next;
}

/**
 * "继续" opens a whole new budget, not the remainder of the old one, and records
 * one renewal. Authorisation is not carried over — the renewing message is
 * checked separately with {@link authorizationOf}.
 */
export function renewBudget(record, config, now = Date.now()) {
  const fresh = freshSessionBudget(config, record?.preset, now);
  const custom = record?.custom === true;
  return {
    ...fresh,
    auth: record?.auth === AUTH_EXEC ? AUTH_EXEC : AUTH_CONSULT,
    execScope: Array.isArray(record?.execScope) ? [...record.execScope] : [],
    // A hand-edited preset must survive a renewal: "继续" opens a whole new budget,
    // but under the same numbers the person chose, not the factory defaults.
    custom,
    limits: custom ? { ...(record?.limits ?? fresh.limits) } : fresh.limits,
    used: { ...fresh.used, renewals: nonNegativeInt(record?.used?.renewals) + 1 },
  };
}

/**
 * The five numbers a person may edit on a preset. Kept here so the HTTP writer and
 * the client agree on which fields are numeric and which ones a custom budget owns.
 */
export const BUDGET_FIELDS = /** @type {const} */ (['totalSec', 'firstDraftSec', 'steps', 'readonlyCap', 'outputGoal']);

/**
 * Apply a preset choice to one session's budget record.
 *
 * The preset is the base; when `custom` is true the supplied numbers replace it.
 * Spend counters, authorisation and the turn's start time are preserved — choosing a
 * preset changes the *limits*, it is not a renewal and must not hand back headroom
 * that was already spent. A preset name outside the three known ones falls back to
 * the configured default (fail-closed), and a bad custom number keeps the preset's
 * default for that field rather than becoming "unlimited".
 *
 * @param record - the existing session budget record.
 * @param config - the config carrying preset defaults.
 * @param preset - the chosen preset name.
 * @param options - `{ custom?, limits? }`.
 * @param now - timestamp.
 */
export function withPreset(record, config, preset, options, now = Date.now()) {
  const budget = config?.budget ?? defaultBudgetConfig();
  const name = BUDGET_PRESETS.includes(preset) ? preset : (budget.defaultPreset ?? BUDGET_DEFAULT_PRESET);
  const base = freshSessionBudget(config, name, now);
  const custom = options?.custom === true;
  const limits = { ...base.limits };
  if (custom) {
    for (const field of BUDGET_FIELDS) {
      const value = Number(options?.limits?.[field]);
      if (Number.isFinite(value) && value > 0) limits[field] = Math.floor(value);
    }
  }
  return {
    ...(record ?? {}),
    preset: name,
    custom,
    limits,
    updatedAt: now,
  };
}

/** One tool call: steps count every call, readonlySteps only read-only calls. */
export function countStep(record, readonly, now = Date.now()) {
  const used = { ...(record?.used ?? {}) };
  used.steps = nonNegativeInt(used.steps) + 1;
  if (readonly) used.readonlySteps = nonNegativeInt(used.readonlySteps) + 1;
  return { ...(record ?? {}), used, updatedAt: now };
}

/** One boundary violation; the second one in a turn is what revokes exec. */
export function countViolation(record, now = Date.now()) {
  const used = { ...(record?.used ?? {}) };
  used.violations = nonNegativeInt(used.violations) + 1;
  return { ...(record ?? {}), used, updatedAt: now };
}

/** Record the first deliverable (a file) or first conclusion (a reply). */
export function markFirstDraft(record, now = Date.now()) {
  return { ...(record ?? {}), firstResponseAt: positiveInt(record?.firstResponseAt, now), updatedAt: now };
}

/** Record that a consult question entered, starting the first-response clock. */
export function markQuestion(record, now = Date.now()) {
  return { ...(record ?? {}), questionAt: now, updatedAt: now };
}

/** Remaining headroom. Zero means the next tool call is denied by the gate. */
export function remainingOf(record, now = Date.now()) {
  const lim = record?.limits ?? {};
  const used = record?.used ?? {};
  const elapsed = Math.max(0, nonNegativeInt(used.elapsedSec), Math.floor((now - (record?.startedAt ?? now)) / 1000));
  return {
    timeSec: Math.max(0, nonNegativeInt(lim.totalSec) - elapsed),
    steps: Math.max(0, nonNegativeInt(lim.steps) - nonNegativeInt(used.steps)),
    readonlySteps: Math.max(0, nonNegativeInt(lim.readonlyCap) - nonNegativeInt(used.readonlySteps)),
    outputFiles: Math.max(0, nonNegativeInt(lim.outputGoal) - nonNegativeInt(used.outputFiles)),
  };
}

/** Budget-file session records keep the same bounds as `state.json`. */
export const BUDGET_SESSION_CAP = 200;
export const BUDGET_SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Drop old budget sessions from a copied state object. A record with no
 * `updatedAt` is kept: guessing "old" would reset a live budget to fresh limits.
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
