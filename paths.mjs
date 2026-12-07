/**
 * Every path rule this plugin uses, as pure functions: no filesystem access, so
 * each one is unit-testable without a temp directory.
 *
 * Windows is the only platform we ship on, so normalisation follows Windows
 * rules: backslashes, a drive letter, and case-insensitive comparison.
 */

/** Environment variables a config file is allowed to reference. */
const VAR_PATTERN = /%(USERPROFILE|USERNAME|APPDATA|LOCALAPPDATA|TEMP|TMP|HOMEDRIVE|HOMEPATH|SystemDrive)%/giu;

/**
 * The same names, written the way PowerShell spells them: `$env:USERPROFILE`,
 * `${env:USERPROFILE}`, `$HOME`.
 *
 * This is not a nicety for config files. A command line is text, and once the
 * plugin started reading paths out of command lines, the spelling became the
 * attack: `Set-Content %USERPROFILE%\.dsh\dsh-turnguard\config.json` was refused in
 * exec mode while `Set-Content $env:USERPROFILE\.dsh\dsh-turnguard\config.json` was
 * allowed — same file, same damage, different nine characters. Measured 2026-12-07.
 */
const PS_VAR_PATTERN = /\$\{?env:([A-Za-z_][A-Za-z0-9_]*)\}?/gu;
const PS_HOME_PATTERN = /\$\{?HOME\}?/gu;

/** A `\\?\` or `\\.\` device prefix, which names the same file as the bare path. */
const DEVICE_PREFIX = /^\\\\[?.]\\/u;

/**
 * Expand `%VAR%` and `$env:VAR` references, and a leading `~` or `$HOME`.
 * @param value - a configured path, or a path lifted out of a command line.
 * @param env - the environment to read, injected so tests need no globals.
 * @returns the expanded path, or the input unchanged when a variable is unknown.
 */
export function expandVars(value, env = process.env) {
  if (typeof value !== 'string') return '';
  let out = value.trim();
  if (out === '') return '';
  const lookup = (name) => {
    const found = env?.[name] ?? env?.[name.toUpperCase()] ?? env?.[name.toLowerCase()];
    return typeof found === 'string' && found !== '' ? found : undefined;
  };
  out = out.replace(VAR_PATTERN, (whole, name) => lookup(name) ?? whole);
  out = out.replace(PS_VAR_PATTERN, (whole, name) => lookup(name) ?? whole);
  const home = env?.USERPROFILE ?? env?.HOME;
  if (typeof home === 'string' && home !== '') {
    out = out.replace(PS_HOME_PATTERN, home);
    if (out === '~') out = home;
    else if (out.startsWith('~/') || out.startsWith('~\\')) out = `${home}${out.slice(1)}`;
  }
  // `\\?\C:\x` is `C:\x`. The prefix is how a path escapes MAX_PATH, and how it used
  // to escape this plugin: the key never matched a guarded root. Measured 2026-12-07.
  out = out.replace(DEVICE_PREFIX, '');
  return out;
}

/**
 * Put a path in the one shape the rest of the plugin compares against.
 * @param value - a path, absolute or relative.
 * @returns the normalised path; an unparsable value becomes an empty string.
 */
export function normalizePath(value) {
  if (typeof value !== 'string') return '';
  let out = value.trim();
  if (out === '') return '';
  out = out.replace(/\//gu, '\\');
  const unc = out.startsWith('\\\\');
  out = out.replace(/\\{2,}/gu, '\\');
  if (unc) out = `\\${out}`;
  if (/^[a-z]:/u.test(out)) out = `${out[0].toUpperCase()}${out.slice(1)}`;
  if (out.length > 3) out = out.replace(/\\+$/u, '');
  if (/^[A-Z]:$/u.test(out)) out = `${out}\\`;
  return collapseDots(out, unc);
}

/**
 * Resolve `.` and `..` segments away.
 *
 * This is not cosmetic. `C:\…\dsh-turnguard\..\dsh-turnguard\config.json` names the
 * guarded file, and before this existed the comparison key still contained the
 * `..` — so the path read as "somewhere under `.dsh`", which `full` mode allows.
 * Measured on 2026-12-06: that spelling wrote the config in full mode.
 *
 * `..` above the anchor is dropped rather than kept, because `C:\..\x` is `C:\x`
 * on Windows. For a UNC path the anchor is the share (`\\host\share`), and walking
 * above it stays on the share for the same reason.
 *
 * @param path - a normalised, absolute-or-anchored path.
 * @param unc - whether `path` started with a double backslash.
 */
function collapseDots(path, unc) {
  let anchor = '';
  let rest = path;

  if (unc) {
    const parts = path.replace(/^\\+/u, '').split('\\');
    if (parts.length < 2 || parts[0] === '' || parts[1] === '') return path;
    anchor = `\\\\${parts[0]}\\${parts[1]}`;
    rest = parts.slice(2).join('\\');
  } else if (/^[A-Z]:/u.test(path)) {
    anchor = path.slice(0, 2);
    rest = path.slice(2).replace(/^\\+/u, '');
  }

  if (rest === '') return anchor === '' ? path : `${anchor}\\`;

  const kept = [];
  for (const part of rest.split('\\')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (kept.length > 0) kept.pop();
      continue;
    }
    kept.push(part);
  }

  const joined = kept.join('\\');
  if (anchor === '') return joined === '' ? '.' : joined;
  // The anchor is a drive (`C:`) or a share (`\\host\share`); neither carries its
  // own trailing separator, so exactly one is added here. Adding two is how the
  // first version of this produced `C:\\a\b.txt`.
  const root = anchor.endsWith('\\') ? anchor : `${anchor}\\`;
  return joined === '' ? root : `${root}${joined}`;
}

/**
 * The comparison key for a path. Windows is case-insensitive, so the key is
 * lowercased; keeping it separate from {@link normalizePath} leaves the display
 * form readable in logs and in the panel.
 * @param value - a path.
 * @param caseInsensitive - defaults to the platform's rule.
 */
export function pathKey(value, caseInsensitive = process.platform === 'win32') {
  // Expansion belongs here rather than at each call site. Two call sites already
  // disagreed about it — `writeTargets` expanded, `writePathsIn` did not — and the
  // disagreement was the hole: the comparison key for a `$env:`-spelled path never
  // matched a guarded root, so it fell through to `free`.
  const normal = normalizePath(expandVars(value));
  if (normal === '') return '';
  return caseInsensitive ? normal.toLowerCase() : normal;
}

/**
 * Whether a path lies at or below a root.
 * @param child - the path being written.
 * @param root - the directory that must contain it.
 * @param caseInsensitive - defaults to the platform's rule.
 */
export function isUnder(child, root, caseInsensitive = process.platform === 'win32') {
  const key = pathKey(child, caseInsensitive);
  const base = pathKey(root, caseInsensitive);
  if (key === '' || base === '') return false;
  if (key === base) return true;
  const prefixed = base.endsWith('\\') ? base : `${base}\\`;
  return key.startsWith(prefixed);
}

/**
 * Whether two spellings name the same location.
 * @param left - a path.
 * @param right - another spelling of it.
 * @param caseInsensitive - defaults to the platform's rule.
 */
export function samePath(left, right, caseInsensitive = process.platform === 'win32') {
  const a = pathKey(left, caseInsensitive);
  const b = pathKey(right, caseInsensitive);
  return a !== '' && a === b;
}

/**
 * The first root in a list that contains the path.
 * @param child - the path being written.
 * @param roots - candidate roots, in priority order.
 * @returns the matching root, or undefined when the path is outside all of them.
 */
export function firstRootContaining(child, roots, caseInsensitive = process.platform === 'win32') {
  if (!Array.isArray(roots)) return undefined;
  for (const root of roots) {
    if (typeof root !== 'string' || root.trim() === '') continue;
    if (isUnder(child, expandVars(root), caseInsensitive)) return root;
  }
  return undefined;
}
