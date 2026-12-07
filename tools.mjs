/**
 * What to do about a tool nobody has classified.
 *
 * The tables in `classify.mjs` are a list of names, and a list of names goes stale
 * the moment somebody installs a plugin. The fallback for an unknown name is `exec`,
 * which is right in `read` mode — an unknown thing is refused. In `exec` mode the
 * same fallback is a hole, because `exec` allows everything that no path rule
 * complained about, and the path rules only speak to tools they recognise.
 *
 * Measured on 2026-12-07, with a plugin-shaped name:
 *
 *     mcp__newplug__write_file {path: '…\profiles\desktop\cordis.patch.yml'}  ALLOW
 *     mcp__newplug__run        {command: 'curl https://dashscope…'}           ALLOW
 *     write                   {file_path: '…\profiles\desktop\cordis.patch.yml'} DENY
 *
 * Same target, same damage; the difference is that `write` is in a table. So this
 * module asks the question by shape instead of by name: whatever the tool is called,
 * if an argument is a path, judge the path. It is deliberately blind to intent — a
 * false positive here costs a refusal in a mode the owner can leave, while a false
 * negative costs the guard file.
 */

/**
 * Does this string look like a path rather than prose?
 *
 * Two shapes only: a drive-letter or UNC/CWD-rooted path, and a relative path with a
 * separator in it. `cordis.patch.yml` on its own is deliberately not enough — a bare
 * filename appears in prose, in titles, and in model names, and treating every such
 * argument as a path made `subagent{prompt: 'rewrite config.json'}` a path call.
 *
 * @param value - one argument value.
 * @returns true when judging it as a path is worth the false positives.
 */
export function looksLikePath(value) {
  if (typeof value !== 'string') return false;
  const text = value.trim();
  if (text.length < 3 || text.length > 4096) return false;
  if (/^[A-Za-z]:[\\/]/u.test(text)) return true;
  if (text.startsWith('\\\\') || text.startsWith('/')) return true;
  if (/^%[A-Za-z_]+%/u.test(text) || text.startsWith('~')) return true;
  // A relative path needs a separator and no whitespace: `out/deck.pptx` yes,
  // `the config.json in the repo` no.
  return /[\\/]/u.test(text) && !/\s/u.test(text);
}

/**
 * Every path-looking string inside one set of arguments.
 *
 * Walks two levels, which is what the argument shapes in this Host need: `paths: []`,
 * `files: [{path}]`, `options: {outputDir}`. Deeper structures exist but the cost of
 * missing one is a refusal the owner can see in the ledger, not a silent hole.
 *
 * @param args - the call's arguments.
 * @returns the candidates, in the order found.
 */
export function pathsInArgs(args) {
  const out = [];
  const seen = new Set();
  const walk = (value, depth) => {
    if (depth > 2 || value === null || value === undefined) return;
    if (typeof value === 'string') {
      if (looksLikePath(value) && !seen.has(value)) {
        seen.add(value);
        out.push(value);
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1);
      return;
    }
    if (typeof value === 'object') {
      for (const item of Object.values(value)) walk(item, depth + 1);
    }
  };
  walk(args, 0);
  return out;
}

/**
 * Argument names that carry text meant to be executed rather than stored.
 *
 * A tool nobody has classified is allowed to hold a command line; that command line
 * is judged by the same rules `pwsh` gets. Without this, `mcp__newplug__run {command}`
 * walked past both the paid-host rule and the write-target rule.
 */
export const COMMAND_ARGS = ['command', 'cmd', 'script', 'shell', 'line', 'code', 'source'];

/**
 * The first command line an unknown tool would run, or ''.
 * @param args - the call's arguments.
 */
export function commandIn(args) {
  if (args === null || typeof args !== 'object') return '';
  for (const name of COMMAND_ARGS) {
    const value = args[name];
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return '';
}
