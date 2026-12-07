/**
 * What happens when the switch moves.
 *
 * Two rules, and the second is the one that matters:
 *
 *   Idle      the change takes effect now. Next call is judged by the new mode.
 *   In a turn the change is queued. The turn finishes under the mode it started
 *             with, and the next turn begins under the new one.
 *
 * Queuing is not politeness. A turn that could be re-judged halfway through is a
 * turn where "I should not have done that" turns into "I will do it anyway", which
 * is the exact failure this plugin was written for. So the switch is honest about
 * being slow: it says "next turn", and the panel shows that.
 */
import { MODES, asMode, recordOf, sessionsOf } from './scope.mjs';

/**
 * @typedef {object} SwitchResult
 * @property state - the new state object (the input is untouched).
 * @property applied - `now` when the change is live, `next-turn` when it is queued.
 */

/**
 * Record a switch.
 *
 * @param state - current state.json contents.
 * @param sessionId - the session whose switch moved.
 * @param mode - the new mode.
 * @param inTurn - whether a turn is currently running for this session.
 * @param now - timestamp.
 * @returns the state to save, and what the caller should tell the user.
 */
export function applySwitch(state, sessionId, mode, inTurn, now = Date.now()) {
  const next = asMode(mode);
  if (next === undefined || typeof sessionId !== 'string' || sessionId === '') {
    return { state, applied: 'ignored' };
  }
  const sessions = { ...sessionsOf(state) };
  const current = recordOf(state, sessionId) ?? {};
  sessions[sessionId] = inTurn
    ? { ...current, pending: next, updatedAt: now }
    : { ...current, mode: next, pending: null, updatedAt: now };
  return {
    state: { ...(state ?? {}), version: 1, sessions },
    applied: inTurn ? 'next-turn' : 'now',
  };
}

/**
 * Promote a queued switch when a turn begins.
 *
 * Called from `turn/start` before the snapshot is taken, so a queued mode is the
 * one the new turn runs under.
 *
 * @param state - current state.json contents.
 * @param sessionId - the session.
 * @returns `{ state, mode }`; mode is the promoted one, or undefined when nothing
 * was queued.
 */
export function promotePending(state, sessionId) {
  const record = recordOf(state, sessionId);
  const pending = asMode(record?.pending);
  if (pending === undefined) return { state, mode: undefined };
  const sessions = { ...sessionsOf(state) };
  sessions[sessionId] = { ...record, mode: pending, pending: null };
  return { state: { ...(state ?? {}), version: 1, sessions }, mode: pending };
}

/**
 * What the panel shows for one session.
 *
 * @param state - current state.json contents.
 * @param resolved - `{ mode, source, key }` from `resolveMode`.
 * @param sessionId - the session.
 * @returns `{ mode, source, pending, options }`.
 */
export function viewOf(state, resolved, sessionId) {
  const record = recordOf(state, sessionId);
  const queued = asMode(record?.pending) ?? null;
  return {
    mode: resolved.mode,
    source: resolved.source,
    // A queue that would change nothing is not a pending change. Reporting it would
    // put "next turn: read" on screen while read is already in force — a line the
    // person has to decode every time, for no information.
    pending: queued === resolved.mode ? null : queued,
    options: [...MODES],
  };
}
