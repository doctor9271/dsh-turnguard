/**
 * Reading a script before running it.
 *
 * `pwsh -File build.ps1` hides its real work in a file, and so does `node run.js`.
 * Judging only the command line would let every interesting action through as long
 * as it is one indirection deep. So when a command names a script on disk, the
 * first N lines are read and scanned with the same two questions asked of a command
 * line: does it name a blocked host, does it write somewhere it may not.
 *
 * What this cannot do:
 *
 *   Compose the URL at run time — `'https://' + host + '/v1'` has no host in it.
 *   Decode it — `atob(...)`, a base64 blob, an encrypted config.
 *   Follow it — `require('./other')`, `import x from 'y'`.
 *
 * Those are covered by the last rule in the gate instead: a call whose shape we
 * cannot read is not allowed to run. This scanner exists to make the common case
 * pleasant, not to be the thing that saves you.
 *
 * Reading the script is done with `fs`, not through the tools service, for a
 * circular reason worth stating: a scan that went through the guard would be
 * judged by the guard, and a script in a protected directory would then be
 * unreadable by the very code trying to decide whether to run it.
 */
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

import { blockedHostIn, writePathsIn } from './command.mjs';

/** Extensions worth reading when a command names them. */
const SCRIPT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.py', '.ps1', '.psm1', '.sh', '.bat', '.cmd']);

/** Interpreters whose first argument is a script path. */
const INTERPRETERS = new Map([
  ['node', true],
  ['deno', true],
  ['bun', true],
  ['python', true],
  ['python3', true],
  ['py', true],
  ['pwsh', true],
  ['powershell', true],
  ['bash', true],
  ['sh', true],
]);

/**
 * Flags that always name a script file — but only after an interpreter.
 *
 * The interpreter check is not decoration. `Get-ChildItem -File` is a file listing,
 * not a request to run anything, and reading `-ErrorAction` as a script path turned
 * every directory listing into a refusal. Measured on a real session: 62 of 341
 * commands were misread that way, which is how a guard gets switched off.
 *
 * `-m` is deliberately absent: in Python it names a module (`-m http.server`), and
 * resolving it as a path produces a file that cannot be read, which the gate would
 * then treat as a concealed script.
 */
const SCRIPT_FLAGS = new Set(['-file', '--file']);

/** `-f` is `-File` in PowerShell but a format operator elsewhere, so it needs proof. */
const WEAK_SCRIPT_FLAGS = new Set(['-f']);

/** Interpreter flags that mean "do not run a file": syntax check, version, help. */
const INERT_FLAGS = new Set(['--check', '--version', '-v', '--help', '-h']);

/** Commands that move the working directory for whatever follows them. */
const CD_COMMANDS = new Set(['cd', 'chdir', 'set-location', 'sl', 'pushd']);

/**
 * Split a command line into tokens, keeping quoted runs together.
 * @param segment - one `;`/`&&`-free piece of a command.
 */
function tokens(segment) {
  const out = [];
  let current = '';
  let quote = '';
  for (const char of String(segment ?? '')) {
    if (quote !== '') {
      if (char === quote) quote = '';
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === ' ' || char === '\t') {
      if (current !== '') {
        out.push(current);
        current = '';
      }
      continue;
    }
    current += char;
  }
  if (current !== '') out.push(current);
  return out;
}

/**
 * Strip a leading `&`/`.` call operator and surrounding quotes.
 * @param token - one raw token.
 */
function unquote(token) {
  return String(token ?? '').replace(/^[&.]/, '').replace(/^["']|["']$/g, '');
}

/**
 * Is this token a script path we are willing to open?
 * @param token - one raw token.
 */
export function looksLikeScript(token) {
  const name = unquote(token).toLowerCase();
  if (name === '') return false;
  const dot = name.lastIndexOf('.');
  if (dot === -1) return false;
  return SCRIPT_EXTENSIONS.has(name.slice(dot));
}

/**
 * Find the script a single command segment is about to run.
 *
 * @param segment - one piece of a command line.
 * @param cwd - the working directory the command runs in.
 * @returns an absolute path, or undefined when no script is named.
 */
export function scriptIn(segment, cwd) {
  const parts = tokens(segment).map(unquote);
  if (parts.length === 0) return undefined;

  // `pwsh -File x.ps1`, `node --inspect x.js`, `python -u x.py`.
  //
  // Every flag below is read as belonging to the interpreter named in the first
  // token, because that is the only reading under which `-File` means a file.
  const head = parts[0].toLowerCase();
  if (INTERPRETERS.has(head)) {
    for (let index = 1; index < parts.length; index += 1) {
      const part = parts[index].toLowerCase();
      // `node --check a.js` parses and stops. There is nothing to scan, and calling
      // it a script run made every syntax check look like an attempt to hide work.
      if (INERT_FLAGS.has(part)) return undefined;
      const next = parts[index + 1];
      if (next === undefined) break;
      if (SCRIPT_FLAGS.has(part)) return settle(next, cwd);
      if (WEAK_SCRIPT_FLAGS.has(part) && looksLikeScript(next)) return settle(next, cwd);
    }

    // Bare interpreter call: the first script-looking argument after the command.
    for (const part of parts.slice(1)) {
      if (part.startsWith('-')) continue;
      if (!looksLikeScript(part)) continue;
      return settle(part, cwd);
    }
    return undefined;
  }

  // Direct invocation: `.\build.ps1` or `build.ps1`.
  if (looksLikeScript(parts[0])) return settle(parts[0], cwd);
  return undefined;
}

/**
 * The directory a `cd` segment moves to, if this segment is one.
 *
 * Kept separate from {@link scriptIn} because a `cd` both names no script and
 * changes the meaning of every segment after it: `cd repo; node build.js` reads as
 * two harmless pieces and one real path, and judging the second piece against the
 * first piece's directory made the path wrong in exactly one direction — it looked
 * for a file that was not there and refused on "cannot read".
 *
 * @param segment - one piece of a command line.
 * @param cwd - the directory that piece runs in.
 * @returns the new directory, or undefined when the segment is not a `cd`.
 */
export function chdirIn(segment, cwd) {
  const parts = tokens(segment).map(unquote);
  if (parts.length < 2) return undefined;
  if (!CD_COMMANDS.has(parts[0].toLowerCase())) return undefined;
  const target = parts[1];
  if (target === '' || target.includes('$') || target.includes('%')) return undefined;
  try {
    return isAbsolute(target) ? target : resolve(String(cwd ?? '.'), target);
  } catch {
    return undefined;
  }
}

/**
 * Split a command line into segments, keeping quoted runs intact.
 *
 * A plain `split(/[;|]/)` breaks `node -e "a;b"` into two commands that were never
 * written, and one of them may name a file. Quoting is cheap to respect here.
 *
 * @param command - the raw command string.
 */
export function splitSegments(command) {
  const out = [];
  let current = '';
  let quote = '';
  let index = 0;
  const text = String(command ?? '');
  while (index < text.length) {
    const char = text[index];
    if (quote !== '') {
      current += char;
      if (char === quote) quote = '';
      index += 1;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      index += 1;
      continue;
    }
    if (char === '&' && text[index + 1] === '&') {
      out.push(current);
      current = '';
      index += 2;
      continue;
    }
    if (char === '|' && text[index + 1] === '|') {
      out.push(current);
      current = '';
      index += 2;
      continue;
    }
    if (char === ';' || char === '|' || char === '\n' || char === '\r') {
      out.push(current);
      current = '';
      index += 1;
      continue;
    }
    current += char;
    index += 1;
  }
  out.push(current);
  return out.map((piece) => piece.trim()).filter((piece) => piece !== '');
}

/**
 * Turn a script argument into an absolute path, refusing the ones we cannot place.
 * @param value - the token as written.
 * @param cwd - the working directory.
 */
function settle(value, cwd) {
  const text = String(value ?? '');
  if (text === '' || text.includes('$') || text.includes('%')) return undefined;
  try {
    return isAbsolute(text) ? text : resolve(String(cwd ?? '.'), text);
  } catch {
    return undefined;
  }
}

/**
 * Read the head of a script.
 *
 * @param path - absolute path.
 * @param lineLimit - how many lines to keep.
 * @returns `{ head, lines, linesTotal }` or undefined when it cannot be read.
 */
export function readHead(path, lineLimit) {
  try {
    const info = statSync(path);
    if (!info.isFile()) return undefined;
    // A megabyte of head is far more than `lineLimit` lines of any real script;
    // reading more would be a way to make the gate slow on purpose.
    const raw = readFileSync(path, { encoding: 'utf8', flag: 'r' }).slice(0, 1_000_000);
    const lines = raw.split(/\r?\n/);
    return { head: lines.slice(0, lineLimit).join('\n'), lines: lines.length, linesTotal: lines.length };
  } catch {
    return undefined;
  }
}

/**
 * Scan one script with the same questions a command line gets.
 *
 * @param path - absolute script path.
 * @param config - the live config.
 * @param lineLimit - from `limits.scriptScanLines`.
 * @returns `{ path, host?, hostEntry?, writes, lines }`; `host` means refuse.
 */
export function scanScript(path, config, lineLimit) {
  const head = readHead(path, lineLimit);
  if (head === undefined) return { path, reads: false, writes: [], lines: 0 };

  const found = blockedHostIn(head.head, config?.hosts?.blocked ?? []);
  return {
    path,
    reads: true,
    lines: head.linesTotal,
    host: found?.host,
    hostEntry: found?.entry,
    writes: writePathsIn(head.head),
  };
}

/**
 * Scan every script named by a command line.
 *
 * @param command - the raw command string.
 * @param cwd - where it runs.
 * @param config - the live config.
 * @returns an array of {@link scanScript} results, one per script found.
 */
export function scanCommand(command, cwd, config) {
  const results = [];
  const seen = new Set();
  const limit = Number(config?.limits?.scriptScanLines ?? 200);
  const lines = Number.isFinite(limit) && limit > 0 ? limit : 200;
  let here = String(cwd ?? '.');

  // Segments are walked in order rather than filtered, so that a `cd` earlier in the
  // line applies to the script named later. The old version judged every segment
  // against the caller's directory, which is right only when nobody moves.
  for (const segment of splitSegments(command)) {
    const moved = chdirIn(segment, here);
    if (moved !== undefined) {
      here = moved;
      continue;
    }
    const path = scriptIn(segment, here);
    if (path === undefined || seen.has(path)) continue;
    seen.add(path);
    results.push(scanScript(path, config, lines));
  }
  return results;
}
