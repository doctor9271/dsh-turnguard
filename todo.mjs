/**
 * The todo reminder: OBSERVATION ONLY.
 *
 * 再开发文档 §10.1: the task list uses DSH's built-in `todo_write`; this plugin
 * must never advance a todo itself (that would be a fake progress record) and must
 * never call `todo_write` (acceptance is files, tests and the ledger — not the list).
 * What it may do is notice when the list has not been touched for a while and say so.
 *
 * The signal is deliberately cheap and structural: a `todo_write` call means the
 * list was just updated, so it resets the counter; every other tool call adds one
 * step. When the count reaches `interval` the panel shows "已 N 步未更新" and the
 * host writes one diagnostic line. Nothing here denies a call or changes a todo.
 *
 * This file is DATA + PURE HELPERS: an in-memory state object, copy-on-write, no IO,
 * no hooks, no Host reachable. That is what makes the rule testable without a run-
 * ning Host, and why the whole thing lives in one small file beside `budget.mjs`.
 */

/** The one tool whose call means "the list was just updated". */
export const TODO_WRITE = 'todo_write';
/** Default reminder cadence, the middle of the documented 4–6 step range. */
export const TODO_DEFAULT_INTERVAL = 5;
/** In-memory sessions are capped like the ledger: a long install has many sessions. */
const TODO_SESSION_CAP = 200;

/** A blank in-memory todo state. Never read from disk: this is live observation. */
export function defaultTodoState() {
  return { version: 1, sessions: {} };
}

/**
 * Observe one tool call.
 *
 * @param state - the current in-memory todo state.
 * @param sessionId - the ROOT session id (`budgetKeyOf`); empty means "no session",
 *                    which is skipped so a stray hook event cannot invent a record.
 * @param toolName - the called tool's name.
 * @param interval - how many steps since the last `todo_write` trigger a reminder.
 * @param now - timestamp.
 * @returns `{ state, crossed, steps }`; `state` is a fresh object, `crossed` is true
 *          only on the call that first reaches the threshold (so the log is one line,
 *          not one per step past it).
 */
export function observeTool(state, sessionId, toolName, interval, now = Date.now()) {
  const idle = { state: state ?? defaultTodoState(), crossed: false, steps: 0 };
  if (typeof sessionId !== 'string' || sessionId === '') return idle;
  const n = positiveInt(interval, TODO_DEFAULT_INTERVAL);
  const sessions = { ...(state?.sessions ?? {}) };
  const prev = sessions[sessionId] ?? { steps: 0, updatedAt: now };
  const before = nonNegativeInt(prev.steps);
  const steps = toolName === TODO_WRITE ? 0 : before + 1;
  const crossed = steps > 0 && before < n && steps >= n;
  sessions[sessionId] = { steps, updatedAt: now };
  return { state: pruneTodoSessions({ version: 1, sessions }, now), crossed, steps };
}

/** Clear one session's counter (used at `turn/start`, so a new turn starts fresh). */
export function resetTodo(state, sessionId, now = Date.now()) {
  if (typeof sessionId !== 'string' || sessionId === '') return state ?? defaultTodoState();
  const sessions = { ...(state?.sessions ?? {}) };
  sessions[sessionId] = { steps: 0, updatedAt: now };
  return { version: 1, sessions };
}

/**
 * The panel's read model. Fail-closed toward "fresh": an unseen session has zero
 * steps and is not stale, so opening a new conversation never shows a false alarm.
 */
export function todoView(state, sessionId, interval) {
  const n = positiveInt(interval, TODO_DEFAULT_INTERVAL);
  const record = state?.sessions?.[sessionId];
  const steps = record ? nonNegativeInt(record.steps) : 0;
  return {
    session: sessionId,
    steps,
    interval: n,
    stale: steps >= n,
    updatedAt: record ? nonNegativeInt(record.updatedAt) : 0,
  };
}

/** Drop the oldest sessions past the cap. Copy-on-write; the input is untouched. */
export function pruneTodoSessions(state, now = Date.now()) {
  const sessions = state?.sessions ?? {};
  const rows = Object.entries(sessions);
  if (rows.length <= TODO_SESSION_CAP) return { version: 1, sessions };
  const kept = rows
    .sort((a, b) => nonNegativeInt(b[1]?.updatedAt) - nonNegativeInt(a[1]?.updatedAt))
    .slice(0, TODO_SESSION_CAP);
  const next = {};
  for (const [id, record] of kept) next[id] = record;
  return { version: 1, sessions: next };
}

/** A finite positive integer, or the fallback. */
function positiveInt(value, fallback) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

/** A finite non-negative integer, or zero. */
function nonNegativeInt(value) {
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}
