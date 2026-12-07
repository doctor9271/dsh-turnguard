/**
 * The per-turn snapshot: which mode governs the calls being made right now.
 *
 * This is the part that fixes the failure the plugin exists for. A model that
 * decides "I should not act" at step three can decide "actually, go ahead" at step
 * five — nothing in a session log stops it, because a mode stored in the log is
 * just another thing to be re-read and re-judged. So the mode is frozen when the
 * turn starts and never consulted again during that turn. Changing the switch
 * mid-turn queues the change for the next turn, and says so.
 *
 * The snapshot lives in memory, not on disk: it is meaningless after a restart, and
 * a stale copy on disk is a stale answer waiting to be trusted.
 */

/**
 * @typedef {object} Snapshot
 * @property mode - the mode in force for this turn.
 * @property source - where the mode came from (`session`, `workspace`, `global`, `default`).
 * @property key - the key that matched, for the panel to explain itself.
 * @property turn - the turn number, or 0 before the first one.
 * @property cwd - the session's working directory when the snapshot was taken.
 */

/** One live turn per session. */
const live = new Map();

/**
 * Freeze the mode for a turn. Called from `turn/start` and lazily when a call
 * arrives before any turn event has been seen (a resumed session, a headless run).
 *
 * The working directory is captured here and not read again, for the same reason as
 * the mode: a call has no cwd of its own, and asking the session later would let a
 * mid-turn `working_directory` change re-judge an already-frozen turn.
 *
 * @param sessionId - the session.
 * @param resolved - `{ mode, source, key }` from `resolveMode`.
 * @param turn - the turn number, when known.
 * @param cwd - the session's working directory, when known.
 * @returns the snapshot now in force.
 */
export function beginTurn(sessionId, resolved, turn = 0, cwd = '') {
  const snapshot = { mode: resolved.mode, source: resolved.source, key: resolved.key, turn, cwd: String(cwd ?? '') };
  live.set(sessionId, snapshot);
  return snapshot;
}

/**
 * The snapshot for a session, or undefined when no turn has been seen.
 * @param sessionId - the session.
 */
export function snapshotOf(sessionId) {
  return live.get(sessionId);
}

/**
 * The snapshot that governs a session, following the subagent chain if needed.
 *
 * A subagent is a separate agent with a separate session id, so a plain lookup
 * misses and everything downstream falls back to the global level — which is how a
 * conversation set to read could be handed a subagent running at whatever global
 * happens to be. Inheriting from the ancestor that does have a snapshot closes that:
 * the subagent runs under the turn it was spawned in, not under its own directory's
 * default.
 *
 * @param sessionId - the session asking.
 * @param parentOf - resolves a session id to its parent's id, or '' at the root.
 * @returns the nearest snapshot, or undefined when nobody in the chain has one.
 */
export function coveringSnapshot(sessionId, parentOf) {
  let id = String(sessionId ?? '');
  const seen = new Set();
  while (id !== '' && !seen.has(id)) {
    seen.add(id);
    const found = live.get(id);
    if (found !== undefined) return found;
    id = String(parentOf(id) ?? '');
  }
  return undefined;
}

/**
 * Forget a session's snapshot. Called from `turn/end`; the next turn takes a fresh
 * one, which is how a queued change takes effect.
 * @param sessionId - the session.
 */
export function endTurn(sessionId) {
  live.delete(sessionId);
}

/**
 * Drop every snapshot. Only for tests and for unload.
 */
export function reset() {
  live.clear();
}

/**
 * How many sessions currently hold a snapshot.
 */
export function size() {
  return live.size;
}
