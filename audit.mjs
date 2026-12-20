/**
 * The action ledger.
 *
 * It records refusals only. A log of everything would be a log nobody reads; the
 * interesting line is the one that says "this was stopped", with enough context
 * to tell a real save from an accident. What it is not: a proof. Anything that can
 * write the file can write a line into it, which is exactly why the file sits in
 * `switchGuard` and every mode refuses to touch it.
 */
import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

/** Rotate once the ledger passes this many bytes. */
export const AUDIT_LIMIT_BYTES = 5 * 1024 * 1024;

/** How much of a command a line keeps. */
export const AUDIT_DETAIL_CHARS = 200;

/**
 * Cut a value down to one short, single-line excerpt.
 * @param value - a command, a path, or any string.
 * @param limit - maximum characters to keep.
 */
export function excerpt(value, limit = AUDIT_DETAIL_CHARS) {
  if (value === undefined || value === null) return '';
  const text = String(value).replace(/[\r\n\t]+/gu, ' ').replace(/\s{2,}/gu, ' ').trim();
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}

/**
 * Turn a refusal into the one line the ledger stores.
 * @param entry - what happened.
 * @returns a plain object, JSON-ready.
 */
export function auditLine(entry) {
  return {
    ts: new Date(entry.now ?? Date.now()).toISOString(),
    session: entry.sessionId ?? '',
    cwd: entry.cwd ?? '',
    tool: entry.tool ?? '',
    mode: entry.mode ?? '',
    source: entry.source ?? '',
    rule: entry.rule ?? '',
    // Which hard gate fired, when the refusal came from the authorisation layer
    // rather than the mode ceiling. `null` for the older mode/path rules.
    ...(entry.gate === null || entry.gate === undefined ? {} : { gate: String(entry.gate) }),
    detail: excerpt(entry.detail),
    ...(entry.dryRun === true ? { wouldBlock: true } : {}),
  };
}

/**
 * Append one refusal, rotating first when the file has grown too large.
 *
 * Failure to write is swallowed: the ledger is evidence, not a gate, and a full
 * disk must not turn a refusal into a crash.
 *
 * @param file - absolute path of `audit.jsonl`.
 * @param entry - what happened.
 * @param limit - rotation threshold in bytes.
 * @returns whether the line was written.
 */
export function appendAudit(file, entry, limit = AUDIT_LIMIT_BYTES) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    rotateIfNeeded(file, limit);
    appendFileSync(file, `${JSON.stringify(auditLine(entry))}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

/**
 * Move the live ledger to `audit.1.jsonl` once it outgrows the limit.
 * @param file - absolute path of `audit.jsonl`.
 * @param limit - rotation threshold in bytes.
 */
export function rotateIfNeeded(file, limit = AUDIT_LIMIT_BYTES) {
  let size = 0;
  try {
    size = statSync(file).size;
  } catch {
    return false;
  }
  if (size <= limit) return false;
  try {
    renameSync(file, file.replace(/\.jsonl$/u, '.1.jsonl'));
    return true;
  } catch {
    return false;
  }
}

/** How much of the tail a panel read is willing to pull into memory. */
export const TAIL_BYTES = 256 * 1024;

/**
 * Read the last `limit` refusals, newest last.
 *
 * Reads backwards from the end rather than the whole file: the ledger is capped at
 * five megabytes, but a panel that slurps five megabytes every time it is opened is a
 * panel that stalls the UI thread on the one click a person makes when something went
 * wrong. One partial line at the front of the window is discarded rather than parsed.
 *
 * A malformed line is skipped, not fatal — this file is appended to by a process that
 * may be killed mid-write, and losing the torn last line is better than showing
 * nothing.
 *
 * @param file - absolute path of `audit.jsonl`.
 * @param limit - how many entries to return, newest last.
 * @returns `{ entries, total, bytes, readable }`; `total` counts what was parsed in
 * the window, not the whole file.
 */
export function readAuditTail(file, limit = 200) {
  const want = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 200;
  let handle;
  try {
    handle = openSync(file, 'r');
  } catch {
    return { entries: [], total: 0, bytes: 0, readable: false };
  }
  try {
    const size = fstatSync(handle).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const length = size - start;
    const buffer = Buffer.allocUnsafe(length);
    readSync(handle, buffer, 0, length, start);
    let text = buffer.toString('utf8');
    // Drop the partial first line when the window did not begin at the file's start.
    if (start > 0) {
      const firstBreak = text.indexOf('\n');
      text = firstBreak === -1 ? '' : text.slice(firstBreak + 1);
    }
    const lines = text.split('\n').filter((line) => line.trim() !== '');
    const entries = [];
    for (const line of lines) {
      try {
        entries.push(JSON.parse(line));
      } catch {
        // A torn line from a killed process. Skipping it is the whole point.
      }
    }
    const total = entries.length;
    return { entries: entries.slice(Math.max(0, total - want)), total, bytes: size, readable: true };
  } catch {
    return { entries: [], total: 0, bytes: 0, readable: false };
  } finally {
    try {
      closeSync(handle);
    } catch {
      // Already closed; nothing to do.
    }
  }
}
