/**
 * Reading and writing the plugin's own JSON files.
 *
 * Two rules hold everywhere:
 *   - a write never leaves a half-written file behind: the bytes land in a
 *     sibling temp file and are renamed into place, so a crash mid-write leaves
 *     the previous content intact;
 *   - a read never throws: unreadable content is copied aside for inspection and
 *     the caller gets its fallback, because a corrupt state file must degrade to
 *     "read-only" rather than take the Host down.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** @returns a deep copy, so a caller cannot mutate the shared fallback. */
function clone(value) {
  if (value === undefined) return undefined;
  return structuredClone(value);
}

/**
 * Read a JSON file without ever throwing.
 * @param file - absolute path.
 * @param fallback - returned (copied) when the file is missing or unreadable.
 * @returns `{ value, status, backup }`; status is `ok`, `missing`, `repaired` or `unreadable`.
 */
export function readJson(file, fallback) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { value: clone(fallback), status: 'missing', backup: undefined };
    return { value: clone(fallback), status: 'unreadable', backup: undefined, error: String(error?.message ?? error) };
  }
  try {
    const parsed = JSON.parse(text);
    return { value: parsed, status: 'ok', backup: undefined };
  } catch (error) {
    const backup = `${file}.corrupt-${String(Date.now())}`;
    try {
      copyFileSync(file, backup);
    } catch {
      return { value: clone(fallback), status: 'unreadable', backup: undefined, error: String(error?.message ?? error) };
    }
    return { value: clone(fallback), status: 'repaired', backup, error: String(error?.message ?? error) };
  }
}

/**
 * Write JSON so that readers see either the old content or the new one.
 * @param file - absolute path; parent directories are created.
 * @param value - anything JSON-serialisable.
 * @returns the number of bytes written.
 */
export function writeJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  const staging = `${file}.tmp-${String(process.pid)}-${String(Date.now())}`;
  const text = `${JSON.stringify(value, null, 2)}\n`;
  try {
    writeFileSync(staging, text, 'utf8');
    renameSync(staging, file);
  } catch (error) {
    try {
      if (existsSync(staging)) unlinkSync(staging);
    } catch {
      // A leftover temp file is harmless; the next write overwrites it.
    }
    throw error;
  }
  return Buffer.byteLength(text);
}

/**
 * Whether a file is at least a given size.
 * @param file - absolute path.
 * @param limit - byte threshold.
 */
export function isLargerThan(file, limit) {
  try {
    return statSync(file).size > limit;
  } catch {
    return false;
  }
}
