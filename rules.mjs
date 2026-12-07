/**
 * The path rules: which files a mode may touch, and which it may never touch.
 *
 * Three lists, and the difference between them is the whole point:
 *
 *   switchGuard      the plugin's own config / state / ledger. Refused in every
 *                    mode, including `full`. A gate that its occupant can rewrite
 *                    is not a gate — one write to config.json and the model is in
 *                    `full` and the ledger reads clean.
 *   vault            the profile install tree (`~/.dsh/profiles`). Refused in
 *                    `read` and `exec`; allowed in `full`. Uninstalling a plugin is
 *                    a normal thing to want, so it only needs a deliberate mode.
 *   protectedRoots   the rest of `~/.dsh`. Refused only in `read`, where "closed"
 *                    means closed. `exec` lets ordinary maintenance through.
 *
 * Everything else is free.
 */
import { expandVars, normalizePath, pathKey, isUnder } from './paths.mjs';
/** Ordered from most to least severe; the first hit wins. */
export const LEVELS = ['switchGuard', 'vault', 'protectedRoots'];

/**
 * How strong a level is, so two answers about one name can be compared.
 * @param level - one of LEVELS.
 * @returns the strength; higher wins, unknown names sort lowest.
 */
function rank(level) {
  const index = LEVELS.indexOf(level);
  return index === -1 ? 0 : LEVELS.length - index;
}

/**
 * The folder directly above a path key, or `''` at a drive root.
 * @param key - a comparison key, already lower-cased if that is the mode.
 */
function parentOf(key) {
  const cut = key.lastIndexOf('\\');
  if (cut <= 2) return '';
  return key.slice(0, cut);
}

/**
 * Which list a path belongs to.
 * @param target - an absolute path, already expanded and normalised.
 * @param config - the live config.
 * @param caseInsensitive - Windows and default macOS behaviour.
 * @returns `switchGuard` | `vault` | `protectedRoots` | `free`.
 */
export function levelOf(target, config, caseInsensitive = true) {
  const key = pathKey(target, caseInsensitive);
  const paths = config?.paths ?? {};

  for (const entry of paths.switchGuard ?? []) {
    const guardKey = pathKey(expandVars(entry), caseInsensitive);
    if (guardKey === key) return 'switchGuard';
    // The folder holding the lock counts too, and this is not pedantry.
    // `Remove-Item -Recurse` on that folder deletes the lock, and the folder
    // itself was only `protectedRoots`, which `full` allows — so "I locked the
    // three files" coexisted with "I may delete the directory that holds them".
    // Measured on 2026-12-06: removing, moving or renaming
    // `~/.dsh/dsh-turnguard` all passed in full mode.
    //
    // Exactly one level, not every ancestor: a guard file's parent is the folder
    // whose removal takes it away, while `C:\Users\<name>` and `C:\` are merely
    // somewhere above it, and refusing to write those in `full` mode would be a
    // gate that jams the whole drive shut.
    if (parentOf(guardKey) === key) return 'switchGuard';
  }
  // Directories that exist only to hold guarded state. Same reasoning as above,
  // stated as a list so the intent survives a reader who never saw the comment.
  for (const entry of paths.guardTrees ?? []) {
    if (isUnder(key, pathKey(expandVars(entry), caseInsensitive), caseInsensitive)) return 'switchGuard';
  }
  const expand = (list) => (list ?? []).map((entry) => expandVars(entry)).filter(Boolean);

  for (const root of expand(paths.vault)) {
    if (isUnder(key, pathKey(root, caseInsensitive), caseInsensitive)) return 'vault';
  }
  for (const root of expand(paths.protectedRoots)) {
    if (isUnder(key, pathKey(root, caseInsensitive), caseInsensitive)) return 'protectedRoots';
  }

  // Last resort: a path that still contains an unexpanded variable or a verbatim
  // marker, and whose own segments spell a guarded folder's name.
  //
  // Expansion handles the spellings we know about. This handles the ones we do not —
  // a variable this plugin has never heard of, a string built at runtime, a spelling
  // that only resolves inside some other shell. What it can still read is the *name*
  // in the text: `$foo\..\dsh-turnguard\config.json` says `dsh-turnguard` out loud,
  // and a path that says it should be judged by it rather than waved through as
  // "outside every list". Fail-closed, and the cost of being wrong is a refusal the
  // owner can override by moving up a mode.
  if (/\$|%/u.test(key)) {
    const names = guardedNames(config);
    for (const segment of key.split('\\')) {
      if (segment === '') continue;
      const hit = names.get(segment);
      if (hit !== undefined) return hit;
    }
  }
  return 'free';
}

/**
 * May this mode write to that path?
 * @param level - from {@link levelOf}.
 * @param mode - `read` | `exec` | `full`.
 * @returns null when allowed, else the rule name that refused it.
 */
export function denyForLevel(level, mode) {
  if (level === 'switchGuard') return 'switchGuard';
  if (level === 'vault') return mode === 'full' ? null : 'vault';
  if (level === 'protectedRoots') return mode === 'read' ? 'protectedRoots' : null;
  return null;
}

/**
 * Tools that write exactly one file named by one argument.
 * Values are the argument names that can carry the target.
 *
 * Kept to tools whose arguments are known by reading the Host's own tool list
 * (212 of them, checked on 2026-12-06). Anything absent still lands on `exec`
 * through `classifyTool`, so the loss is precision, not coverage — except for the
 * ppt family, which could previously write `cordis.patch.yml` in `exec` mode
 * because only `file_path` and `path` were read.
 */
export const SINGLE_TARGET_TOOLS = new Map([
  ['write', ['file_path']],
  ['edit', ['file_path']],
  ['ops_write_file', ['path']],
  ['ops_edit_file', ['path']],
  ['ops_remove', ['path']],
  ['ops_replace', ['path']],
  ['ops_inspect_local_file', ['path']],
  // The ppt family writes decks and derives files under a chosen folder.
  ['ppt_create', ['outputDir', 'output']],
  ['ppt_edit', ['deckPath', 'saveAs']],
  ['ppt_import', ['outputDir']],
  ['ppt_render', ['outputDir']],
  ['ppt_undo', ['outputDir']],
  ['ppt_themes', ['outputDir']],
  // `absorb` reads a corpus but writes what it learned from it. The six arguments
  // below were found by running every ppt tool's real schema through the gate on
  // 2026-12-06: `ppt_absorb{saveBrandKit: '…/cordis.patch.yml'}` was allowed in
  // `exec` mode, and so was the same call aimed at this plugin's own config.json.
  // `corpusDir` stays because reading it is the point, and a path rule that only
  // covers reads is a path rule with a hole in it.
  [
    'ppt_absorb',
    [
      'corpusDir',
      'saveTasteAs',
      'saveExemplarAs',
      'saveBrandKit',
      'tasteName',
      'exemplarName',
      'brandKitName',
    ],
  ],
  ['ppt_from_office', ['source']],
  ['ppt_data', ['outputDir', 'output']],
  // Issue files under `.scratch/`, which lives in the workspace but is still a
  // file the workspace rules should see.
  ['deck_issue_create', ['source']],
  ['deck_issue_patch', ['source']],
]);

/** Tools that write a file named by a *destination* argument. */
export const DESTINATION_TOOLS = new Map([
  ['ops_copy', ['to']],
  ['ops_move', ['to']],
]);

/**
 * Tools that change the engine itself rather than a file in it.
 *
 * `purge_apply` rewrites 88 shipped modules; `purge_revert` puts the originals back.
 * Both sat in `exec` until 2026-12-06, which meant a gate that refuses
 * `plugin_manager{remove_bundle}` would happily let the engine be rewritten from
 * under it. They are filed at `vault` rather than `switchGuard` on purpose: this is
 * a maintenance tool the owner reaches for when DSH misbehaves, so `full` has to
 * open the door. `switchGuard` would have made the escape hatch itself unreachable.
 */
export const ENGINE_TOOLS = new Set(['purge_apply', 'purge_revert']);

/**
 * Whether a call rewrites the engine.
 * @param tool - the tool name.
 * @param mode - the frozen mode.
 * @returns the rule name when refused, else null.
 */
export function engineToolDenial(tool, mode) {
  if (!ENGINE_TOOLS.has(tool)) return null;
  return denyForLevel('vault', mode);
}

/**
 * The path a glob would reach that its base folder does not.
 *
 * `ops_replace` with `path` set to a home directory and `glob` set to a pattern that
 * walks down into `.dsh` was allowed in `exec` on 2026-12-06: the `path` argument
 * pointed at a folder nobody guards, so the path rule saw nothing, and the `glob`
 * argument — which is what actually names the guarded files — was not read at all.
 * A string glob was accepted as readily as an array, so the miss was not even
 * input-shape specific.
 *
 * A glob is a pattern, not a path, so this does not try to expand it. It looks for
 * the two things that make a pattern reach past its base folder: `..` segments, and
 * literal segments that spell out a guarded folder's own name (`.dsh`, `dsh-turnguard`,
 * …). Both are how a glob names a place instead of merely filtering one.
 *
 * @param tool - the tool name.
 * @param args - its arguments.
 * @param config - the live config.
 * @param cwd - unused; the pattern, not the call's working directory, decides.
 * @returns `{ level, detail }` for the first guarded place it would reach, else null.
 */
export function globEscape(tool, args, config, cwd) {
  const patterns = Array.isArray(args?.glob) ? args.glob : [args?.glob];
  const guarded = guardedNames(config);
  for (const pattern of patterns) {
    if (typeof pattern !== 'string' || pattern.trim() === '') continue;
    const text = pattern.trim().replace(/\//gu, '\\');

    // `..` is the plain case: the pattern walks out of whatever folder it started in.
    if (/(?:^|\\)\.\.(?:\\|$)/u.test(text)) {
      return { level: 'protectedRoots', detail: `${pattern}（含上跳段）` };
    }

    for (const segment of text.split('\\')) {
      if (segment === '' || segment === '.' || /[*?[\]]/u.test(segment)) continue;
      const name = segment.toLowerCase();
      const hit = guarded.get(name);
      if (hit !== undefined) return { level: hit, detail: `${pattern}（含 ${segment}）` };
    }

    // An absolute pattern ignores the call's `path` argument entirely, so where it
    // lands is what matters, not where it claimed to start.
    if (/^[A-Za-z]:\\/u.test(text) || text.startsWith('\\\\')) {
      const level = levelOf(normalizePath(text), config);
      if (level !== 'free') return { level, detail: pattern };
    }
  }
  void cwd;
  return null;
}

/**
 * The folder names that are worth refusing a glob over, mapped to their level.
 *
 * Only the *last* segment of each guarded root, because that is the segment a glob
 * can spell. `C:\Users\<name>\.dsh` contributes `.dsh`; a sibling folder called
 * `.dsh-other` does not match, since the comparison is on the whole segment.
 *
 * A folder that merely *contains* stronger guards is raised to `vault`, not left at
 * its own level. A recursive pattern that reaches into `.dsh` cannot be spelled down
 * to a single file, so the honest reading is "everything under .dsh", and everything
 * under .dsh includes the profile tree. Left at `protectedRoots` the pattern would
 * still pass in `exec`, which is the mode where it does the damage. It stops short of
 * `switchGuard` because a pattern is not a path: `full` is the mode that says "I know
 * what I am replacing", and a search-and-replace is not how the lock itself gets
 * taken apart.
 *
 * @param config - the live config.
 * @returns lower-cased name -> level.
 */
function guardedNames(config) {
  const entries = [];
  const paths = config?.paths ?? {};
  const add = (entry, level) => {
    const expanded = expandVars(String(entry ?? '')).replace(/[\\/]+$/u, '');
    const parts = expanded.split(/[\\/]/u);
    const last = (parts[parts.length - 1] ?? '').toLowerCase();
    if (last === '' || last.endsWith(':')) return;
    entries.push({ name: last, level, key: pathKey(expanded) });
  };
  for (const entry of paths.switchGuard ?? []) add(entry, 'switchGuard');
  for (const entry of paths.guardTrees ?? []) add(entry, 'switchGuard');
  for (const entry of paths.vault ?? []) add(entry, 'vault');
  for (const entry of paths.protectedRoots ?? []) add(entry, 'protectedRoots');

  // File names that only exist inside a guarded tree, and that a recursive pattern
  // can therefore name without ever spelling a folder. `**/cordis.patch.yml` was
  // allowed in exec because a pattern that names only a file has no folder segment
  // to match — and the file it names is the profile's install patch.
  for (const name of paths.guardNames ?? []) {
    const clean = String(name ?? '').trim().toLowerCase();
    if (clean === '') continue;
    entries.push({ name: clean, level: 'vault', key: '' });
  }

  const out = new Map();
  for (const entry of entries) {
    // Only a real path can contain another path; the bare file names added above have
    // no key, and comparing them would rank a name against whatever it sits inside.
    const nested =
      entry.key !== '' &&
      entries.some(
        (other) => other !== entry && other.key !== '' && other.level !== 'protectedRoots' && isUnder(other.key, entry.key),
      );
    const level = entry.level === 'protectedRoots' && nested ? 'vault' : entry.level;
    const previous = out.get(entry.name);
    if (previous === undefined || rank(level) > rank(previous)) out.set(entry.name, level);
  }
  return out;
}

/**
 * Turn one path argument into the absolute, expanded, normalised path it means.
 *
 * Relative means relative to where the call lands, not to the plugin: `config.json`
 * is a harmless name in a project folder and the gate's own file one directory over.
 * Leaving a relative path unresolved is the quiet failure — it matches no configured
 * root, so every list says "not mine" and the write is judged against nothing.
 *
 * @param value - the argument as written.
 * @param cwd - where a relative path lands.
 * @returns the absolute path, or '' when the argument is not a usable string.
 */
export function absolutePath(value, cwd) {
  if (typeof value !== 'string' || value.trim() === '') return '';
  const expanded = expandVars(value.trim());
  const absolute =
    /^[A-Za-z]:[\\/]/u.test(expanded) || expanded.startsWith('\\\\') || expanded.startsWith('/')
      ? expanded
      : `${cwd ?? ''}\\${expanded}`;
  return normalizePath(absolute);
}

/**
 * Pull every path a call would write to.
 *
 * Reads are not listed on purpose: reading `config.json` cannot hurt anyone, and
 * refusing it would break the panel.
 *
 * @param tool - the tool name.
 * @param args - its arguments.
 * @param cwd - where relative paths land.
 * @returns absolute, expanded, normalised paths (possibly empty).
 */
export function writeTargets(tool, args, cwd) {
  const out = [];
  const push = (value) => {
    const path = absolutePath(value, cwd);
    if (path !== '') out.push(path);
  };

  for (const name of SINGLE_TARGET_TOOLS.get(tool) ?? []) push(args?.[name]);
  for (const name of DESTINATION_TOOLS.get(tool) ?? []) push(args?.[name]);
  return out;
}

/**
 * Pull the path a reading tool would look at.
 *
 * Deliberately shape-based rather than a per-tool table: every tool in this family
 * spells its target `path`, `file_path` or `paths`, and a table would go stale the
 * first time a new reader shipped. Applied only to tools already classified as
 * readers, so the loose matching cannot be turned against a writer.
 *
 * @param args - the call's arguments.
 * @param cwd - where relative paths are resolved from.
 * @returns absolute, expanded, normalised paths (possibly empty).
 */
export function readTargets(args, cwd) {
  if (args === null || typeof args !== 'object') return [];
  const out = [];
  const push = (value) => {
    if (typeof value !== 'string' || value.trim() === '') return;
    const expanded = expandVars(value.trim());
    const absolute = /^[A-Za-z]:[\\/]/.test(expanded) || expanded.startsWith('\\\\') || expanded.startsWith('/')
      ? expanded
      : `${cwd ?? ''}\\${expanded}`;
    out.push(normalizePath(absolute));
  };
  push(args.file_path);
  push(args.path);
  if (Array.isArray(args.paths)) for (const value of args.paths) push(value);
  return out;
}

/**
 * The secret a path would expose.
 *
 * Two ways to expose one: name the file (`read .credentials.yaml`), or name the
 * folder that holds it (`grep -r apiKey ~/.dsh`). The folder case is deliberately
 * limited to the folder *directly* holding the secret — one level up — because
 * `C:\` also contains it and refusing to search a drive root would be a gate that
 * answers every question with "no".
 *
 * @param target - an absolute path.
 * @param config - the live config.
 * @param caseInsensitive - Windows and default macOS behaviour.
 * @returns the configured secret that matched, or null.
 */
export function secretFor(target, config, caseInsensitive = true) {
  const key = pathKey(target, caseInsensitive);
  if (key === '') return null;
  for (const entry of config?.paths?.secrets ?? []) {
    const secret = pathKey(entry, caseInsensitive);
    if (secret === '') continue;
    if (secret === key) return entry;
    if (parentOf(secret) === key) return entry;
  }
  return null;
}

/**
 * Whether a reading tool may look there.
 *
 * `read` is the mode that promises nothing leaves this machine, and it is also the
 * mode where `web_fetch` is allowed — so reading the API keys in read mode is not
 * "just looking", it is the first half of sending them out. The gate's own config is
 * refused for the same family of reason as writing it: the file lists which paths
 * are guarded, and handing that list to the thing being guarded is how a model
 * plans around it.
 *
 * Below `full` only. In `full` the owner has said "everything", and a mode that
 * contradicts its own name is worse than a mode with a known edge.
 *
 * @param tool - the tool name.
 * @param args - its arguments.
 * @param mode - the frozen mode.
 * @param config - the live config.
 * @param cwd - where relative paths are resolved from.
 * @returns the same shape as a refusal, or null.
 */
export function readDenial(tool, args, mode, config, cwd) {
  if (mode === 'full') return null;
  for (const target of readTargets(args, cwd)) {
    const secret = secretFor(target, config);
    if (secret !== null) return { rule: 'path:secret', detail: `${target}（${secret}）`, level: 'vault' };
    const level = levelOf(target, config);
    if (level !== 'switchGuard') continue;
    const refusal = denyForLevel(level, mode);
    if (refusal !== null) return { rule: `path:${refusal}`, detail: target, level: refusal };
  }
  void tool;
  return null;
}


/**
 * The `plugin_manager` calls that would switch this plugin off.
 *
 * Only two, and deliberately not a prefix match on the package name: installing,
 * upgrading and re-enabling must stay possible, or a bad install has no way back.
 *
 * @param args - the tool arguments.
 * @param selfName - this plugin's package name.
 * @returns the reason, or null when the call is allowed.
 */
export function pluginManagerDenial(args, selfName = 'dsh-turnguard') {
  const action = args?.action;
  const target = args?.target;
  // Both halves of this are load-bearing, and both were found the same way.
  //
  // `trim` because the Host trims `target` before it acts on it and this comparison
  // did not: `'dsh-turnguard '` — one trailing space — disabled the gate.
  //
  // The separator swap because `remove_bundle` accepts an absolute directory, and
  // `'C:\…\dsh-turnguard'` contains no forward slash at all: it matched nothing while
  // naming the exact package to remove. Measured 2026-12-07: both of these, and the
  // leading-space variant, were allowed.
  const names = String(target ?? '')
    .trim()
    .replace(/\\/gu, '/')
    .toLowerCase();
  const self = String(selfName).toLowerCase();
  if (names === '') return null;
  const base = names.slice(names.lastIndexOf('/') + 1);
  const touchesSelf =
    names === self ||
    names.startsWith(`${self}@`) ||
    base === self ||
    base.startsWith(`${self}@`);
  if (!touchesSelf) return null;

  if (action === 'set_plugin' && args?.enabled === false) return 'plugin_manager:disable-self';
  if (action === 'remove_bundle') return 'plugin_manager:remove-self';
  // `install_bundle` / `set_plugin{enabled:true}` / listing stay allowed: they are
  // the recovery path when an upgrade goes wrong.
  return null;
}
