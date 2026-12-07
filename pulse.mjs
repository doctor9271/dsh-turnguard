/**
 * Counting how often the same thing has been tried.
 *
 * One refusal in a log is a curiosity; five in four seconds is a run-away loop.
 * This module keeps the second kind from reaching the network: a host contacted
 * more than once inside a cooldown window is refused outright, with no switch to
 * flip, because the only thing the model would do with a switch is flip it.
 *
 * The window is per turn on purpose. Across turns the record would be stale
 * evidence of a previous intention, and a person who resumes work hours later
 * should not be inheriting a cooldown they cannot see.
 *
 * The count is also per session. A turn number alone is not an identity: two
 * conversations both sitting on turn 3 are two different pieces of work, and
 * sharing one counter between them meant the second one got refused for a first
 * attempt. Measured 2026-12-06 across two sessions in the same workspace.
 *
 * Nothing here is persisted. A restart forgets every count — which is right, since
 * a restart also ends whatever loop was counting.
 */

/** @type {Map<string, number>} key → timestamp of the last allowed contact. */
const seen = new Map();

/**
 * @typedef {object} PulseResult
 * @property allowed - whether this contact may go ahead.
 * @property host - the host asked about, when there was one.
 * @property waitedSec - seconds since the last contact, when there was one.
 */

/**
 * Ask whether a host may be contacted now.
 *
 * A call records itself when allowed, so two calls in the same millisecond cannot
 * both pass: the second one sees the first one's stamp.
 *
 * @param host - lower-cased host name.
 * @param turn - a turn identifier; changing it clears the counts.
 * @param cooldownSec - window length; `0` disables the check.
 * @param now - timestamp in milliseconds.
 * @param session - the session the turn belongs to; counts never cross sessions.
 * @returns a {@link PulseResult}.
 */
export function pulse(host, turn, cooldownSec, now = Date.now(), session = '') {
  const name = String(host ?? '').toLowerCase();
  if (name === '') return { allowed: true };
  const window = Number(cooldownSec ?? 0);
  if (!Number.isFinite(window) || window <= 0) return { allowed: true };

  const key = `${String(turn ?? '')}\u0000${String(session ?? '')}\u0000${name}`;
  const last = seen.get(key);
  if (last !== undefined) {
    const elapsed = now - last;
    if (elapsed < window * 1000) {
      return { allowed: false, host: name, waitedSec: Math.round(elapsed / 1000) };
    }
  }
  seen.set(key, now);
  return { allowed: true, host: name };
}

/**
 * Forget the counts for one turn of one session.
 *
 * The session has to be part of the prefix, for the same reason it is part of the
 * key: clearing "turn 3" without saying whose turn 3 hands the second conversation
 * a clean slate it never earned. Measured 2026-12-06 — session A ended turn 3 and
 * session B's second call to the same host went through, which is the direction of
 * a hole rather than a nuisance.
 *
 * @param turn - the turn identifier to clear; omit to clear everything.
 * @param session - the session the turn belonged to; omit to clear the turn in
 * every session (only useful from a test).
 */
export function reset(turn, session) {
  if (turn === undefined) {
    // No turn named means no scope at all: the caller wants a clean slate. Only a
    // test has any business doing that mid-run.
    seen.clear();
    return;
  }
  const prefix =
    session === undefined
      ? `${String(turn)}\u0000`
      : `${String(turn)}\u0000${String(session)}\u0000`;
  for (const key of [...seen.keys()]) {
    if (key.startsWith(prefix)) seen.delete(key);
  }
}

/** @returns how many keys are being tracked; used by tests. */
export function size() {
  return seen.size;
}
