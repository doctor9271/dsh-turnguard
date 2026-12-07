/**
 * Reading a shell command the way the gate needs to read it: which hosts would it
 * reach, and which files would it write.
 *
 * This is deliberately not a shell parser. A parser would tell a lie — it would
 * claim to know what PowerShell does with a here-string, and be wrong. What this
 * file does is narrower and honest: it finds hostnames and write verbs as text,
 * and errs toward "this looked like it might", because a false alarm costs one
 * refusal while a missed host costs five yuan.
 */

/** Characters that end one command and start the next. */
const SEPARATORS = /(?:&&|\|\||;|\r?\n|\|)/u;

/**
 * Split a command line into segments, without being fooled by separators inside
 * quotes or inside a here-string body.
 *
 * @param command - the raw text.
 * @returns the segments, trimmed, empty ones dropped.
 */
export function segments(command) {
  if (typeof command !== 'string' || command === '') return [];
  const out = [];
  let buffer = '';
  let quote = null;
  let escaped = false;

  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];
    if (escaped) {
      buffer += char;
      escaped = false;
      continue;
    }
    if (char === '`' && quote !== "'") {
      buffer += char;
      escaped = true;
      continue;
    }
    if (quote !== null) {
      buffer += char;
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      buffer += char;
      continue;
    }
    // Two-character separators first, or `&&` would read as two segment breaks.
    const pair = command.slice(index, index + 2);
    if (pair === '&&' || pair === '||') {
      out.push(buffer);
      buffer = '';
      index += 1;
      continue;
    }
    if (char === ';' || char === '\n' || char === '\r' || char === '|') {
      out.push(buffer);
      buffer = '';
      continue;
    }
    buffer += char;
  }
  out.push(buffer);
  return out.map((part) => part.trim()).filter((part) => part !== '');
}

/**
 * Every hostname-looking token in a piece of text.
 *
 * A URL is matched by its host part; a bare `host/path` is matched too, because
 * `curl dashscope.aliyuncs.com/x` is just as expensive as the https spelling.
 *
 * @param text - raw text.
 * @returns lower-cased hostnames, deduplicated.
 */
export function hostsIn(text) {
  if (typeof text !== 'string' || text === '') return [];
  const found = new Set();
  // scheme://host  or  //host
  for (const match of text.matchAll(/\b(?:[a-z][a-z0-9+.-]*:\/\/)([^\s/?#"'`<>|;,)]+)/giu)) {
    const host = cleanHost(match[1]);
    if (host !== '') found.add(host);
  }
  // Bare hostnames are only claimed when a path follows them (`curl host/x`).
  // On their own, `a.txt` and `config.json` look exactly like a two-label name,
  // and guessing wrong there would put a filename on the blocked list.
  for (const match of text.matchAll(/\b((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,})(?::\d+)?\//giu)) {
    const host = cleanHost(match[1]);
    if (host !== '' && host.includes('.')) found.add(host);
  }
  return [...found];
}

/**
 * @param raw - a candidate host, possibly with userinfo or a port.
 * @returns just the host, lower-cased.
 */
function cleanHost(raw) {
  let host = String(raw ?? '').trim().toLowerCase();
  if (host === '') return '';
  const at = host.lastIndexOf('@');
  if (at !== -1) host = host.slice(at + 1);
  host = host.replace(/:\d+$/u, '');
  host = host.replace(/\.+$/u, '');
  // A bare IPv4 or IPv6 literal is not a blocked name, and never matches one.
  return host;
}

/**
 * Does a host fall under one of the blocked names?
 *
 * A blocked entry covers itself and every subdomain: blocking `aliyuncs.com` is
 * too broad to ship, but blocking `dashscope.aliyuncs.com` must also cover
 * `dashscope.aliyuncs.com.cn`-style lookalikes? No — it must not, because that is
 * a different company. It covers `x.dashscope.aliyuncs.com` and nothing else.
 *
 * @param host - a hostname from {@link hostsIn}.
 * @param blocked - the configured list.
 * @returns the entry that matched, or null.
 */
export function hostMatch(host, blocked) {
  if (typeof host !== 'string' || host === '') return null;
  const target = host.toLowerCase();
  for (const entry of blocked ?? []) {
    if (typeof entry !== 'string') continue;
    const name = entry.trim().toLowerCase().replace(/^\.+/u, '');
    if (name === '') continue;
    if (target === name || target.endsWith(`.${name}`)) return entry;
  }
  return null;
}

/**
 * Which blocked entry, if any, this command would reach.
 * @param command - the raw command line.
 * @param blocked - the configured list.
 * @returns `{ host, entry }` for the first hit, or null.
 */
export function blockedHostIn(command, blocked) {
  for (const segment of segments(command)) {
    for (const host of hostsIn(segment)) {
      const entry = hostMatch(host, blocked);
      if (entry !== null) return { host, entry };
    }
  }
  return null;
}

/**
 * Write verbs, and what each one touches.
 *
 * `in` is the path being written (or an existing path being changed), `out` is the
 * destination a copy or move creates. `Copy-Item` is the one verb whose source is
 * only read, so its positional first argument is not a write target — otherwise
 * backing a config file out of `.dsh` would be refused for no reason.
 *
 * The lower-case block is not decoration: PowerShell aliases every one of them to
 * the cmdlet above it, and `cmd`'s own `copy`/`move`/`del`/`ren` spell the same
 * operations. Missing them was a measured hole — `copy a.json <guarded>` wrote the
 * file in full mode (2026-12-06).
 */
const VERBS = new Map(
  [
    ['Set-Content', 'in'],
    ['Add-Content', 'in'],
    ['Clear-Content', 'in'],
    ['Out-File', 'in'],
    ['Tee-Object', 'in'],
    ['New-Item', 'in'],
    ['Remove-Item', 'in'],
    ['Set-Item', 'in'],
    ['Set-ItemProperty', 'in'],
    ['New-ItemProperty', 'in'],
    ['Remove-ItemProperty', 'in'],
    ['Rename-Item', 'in'],
    ['Move-Item', 'both'],
    ['Copy-Item', 'out'],
    // Aliases and cmd.exe built-ins. `copy` keeps its source read-only, like
    // Copy-Item; `move` and `ren` change two locations and so get `both`.
    ['copy', 'out'],
    ['xcopy', 'out'],
    ['robocopy', 'both'],
    ['move', 'both'],
    ['ren', 'both'],
    ['rename', 'both'],
    ['del', 'in'],
    ['erase', 'in'],
    ['rd', 'in'],
    ['rmdir', 'in'],
    ['md', 'in'],
    ['mkdir', 'in'],
    ['mklink', 'in'],
    ['icacls', 'in'],
    ['takeown', 'in'],
    ['attrib', 'in'],
  ].map(([name, kind]) => [name.toLowerCase(), { name, kind }]),
);

/** Flags whose next token is a path being read from or written to. */
const PATH_FLAGS = new Map([
  ['-path', 'in'],
  ['-filepath', 'in'],
  ['-literalpath', 'in'],
  ['-name', 'in'],
  ['-destination', 'out'],
  ['-target', 'out'],
]);

/** Flags whose next token is a value, not a path. Skipped with their argument. */
const VALUE_FLAGS = new Set(
  [
    '-value',
    '-encoding',
    '-inputobject',
    '-stream',
    '-filter',
    '-include',
    '-exclude',
    '-erroraction',
    '-credential',
    '-itemtype',
    '-property',
    '-membername',
    '-capacity',
  ].map((flag) => flag.toLowerCase()),
);

/**
 * Flags that stand alone.
 *
 * These used to live in `VALUE_FLAGS`, which is how `New-Item -Force <guarded>`
 * won: the flag swallowed the path as its argument, no positional was left, and
 * nothing was judged. A switch takes no argument, so the walk must stay put.
 */
const SWITCH_FLAGS = new Set(
  [
    '-force',
    '-recurse',
    '-confirm',
    '-whatif',
    '-verbose',
    '-debug',
    '-passthru',
    '-nonewline',
    '-append',
    '-wait',
    '-noclobber',
    '-asbyteStream'.toLowerCase(),
  ].map((flag) => flag.toLowerCase()),
);

/**
 * A leading `cmd /c …` (or `/k`) wrapper. Unwrapped before tokenising so that the
 * inner command keeps its own quoting, which re-joining stripped tokens would lose.
 */
const CMD_WRAPPER = /^\s*(?:cmd(?:\.exe)?)\s+\/[ckCK]\s+(.*)$/isu;

/**
 * A leading `pwsh -Command …` / `powershell -c …` wrapper. The inner text is read
 * as a command line of its own, because that is what it is.
 */
const PS_WRAPPER = /^\s*(?:pwsh|powershell)(?:\.exe)?\s+(?:-\w*command|-\w*c)\s+(.*)$/isu;

/** Write-shaped calls inside an inline script (`node -e "…"`). */
const INLINE_WRITES = /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|outputFileSync|mkdirSync|rmSync|rmdirSync|unlinkSync|renameSync|copyFileSync|copyFile|truncateSync|chmodSync|openSync)\s*\(\s*(['"`])([^'"`]{1,400})\1/gu;

/**
 * The paths a command would write to, as far as text can tell.
 *
 * Two sources: the arguments of a write verb (`-Path`, `-Destination`, or a bare
 * positional), and any redirection target (`> file`, `>> file`).
 *
 * Quoted strings are kept as one token so a path with spaces survives.
 *
 * @param command - the raw command line.
 * @returns the candidate paths, unexpanded.
 */
export function writePathsIn(command) {
  if (typeof command !== 'string' || command === '') return [];
  const out = new Set();

  for (const segment of segments(command)) {
    collectWrites(unwrap(segment), out, 0);
  }
  return [...out].filter((item) => item !== '');
}

/**
 * Peel `cmd /c` and `pwsh -Command` wrappers off one segment.
 * @param segment - one command segment.
 */
function unwrap(segment) {
  let text = segment;
  // A bounded loop: `cmd /c cmd /c …` nests in reality too, but four deep is far
  // past anything a person types and far short of a hang.
  for (let depth = 0; depth < 4; depth += 1) {
    const next = CMD_WRAPPER.exec(text) ?? PS_WRAPPER.exec(text);
    if (next === null) break;
    // Quotes have to come off here, not later. `pwsh -c "Set-Content <guarded> x"`
    // used to arrive at the tokeniser as one quoted blob, so no verb was found and
    // the write was invisible — while the `cmd /c` spelling of the same line was
    // caught. Measured 2026-12-07.
    text = stripQuotes(next[1]);
  }
  return text;
}

/**
 * Add everything one (already unwrapped) segment would write.
 * @param segment - one command segment.
 * @param out - the set being filled.
 * @param depth - how many wrappers have been peeled, to keep recursion finite.
 */
function collectWrites(segment, out, depth) {
  const tokens = tokenise(segment);
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === '>' || token === '>>') {
      const next = tokens[index + 1];
      if (typeof next === 'string' && !next.startsWith('-')) out.add(next);
      continue;
    }
    const verb = VERBS.get(token.toLowerCase());
    if (verb === undefined) continue;
    for (const path of pathsAfter(tokens, index + 1, verb.kind)) out.add(path);
  }

  // `node -e "…"` and friends: the write is in a string, not in a file we can open.
  for (const match of segment.matchAll(INLINE_WRITES)) out.add(match[2]);

  // `& { Remove-Item … }` and `Invoke-Expression "…"`: one more level of text.
  if (depth >= 2) return;
  const inner = innerCommandOf(segment);
  if (inner !== undefined && inner !== segment) collectWrites(inner, out, depth + 1);
}

/**
 * The command text a wrapper is about to evaluate, when it is not already a
 * separate token.
 * @param segment - one command segment.
 */
function innerCommandOf(segment) {
  const invoke = /^\s*(?:&\s*)?(?:iex|invoke-expression)\s+(.*)$/isu.exec(segment);
  if (invoke !== null) return stripQuotes(invoke[1]);
  return undefined;
}

/**
 * @param text - a possibly quoted string.
 */
function stripQuotes(text) {
  const trimmed = String(text ?? '').trim();
  const first = trimmed[0];
  if ((first === '"' || first === "'") && trimmed.endsWith(first)) return trimmed.slice(1, -1);
  return trimmed;
}


/**
 * A `cmd`-style switch: `/s`, `/q`, `/f`, `/y`.
 *
 * `cmd` spells its switches with a slash, and PowerShell does not — so a leading
 * `/` followed by one to four letters is a switch, while `/home/x` is a path. This
 * distinction is what let `rd /s /q <guarded folder>` through: `/s` was read as the
 * first positional and became the only path anybody looked at.
 */
const CMD_SWITCH = /^\/[A-Za-z]{1,4}$/u;

/**
 * Walk the arguments of one verb and pick out the paths it would write.
 *
 * Stops at the next command word, so `Copy-Item a b; Remove-Item c` does not let
 * the first verb claim the second's arguments.
 *
 * @param tokens - the whole segment, tokenised.
 * @param start - the index just after the verb.
 * @param kind - `in`, `out`, or `both`.
 * @returns the paths this verb writes.
 */
function pathsAfter(tokens, start, kind) {
  const inPaths = [];
  const outPaths = [];
  const positionals = [];

  for (let index = start; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === undefined) break;
    if (VERBS.has(token.toLowerCase())) break;
    if (CMD_SWITCH.test(token)) continue;

    if (token.startsWith('-') && token.length > 1 && !/^-\d/u.test(token)) {
      const flag = token.toLowerCase();
      if (PATH_FLAGS.has(flag)) {
        const next = tokens[index + 1];
        if (next === undefined) break;
        (PATH_FLAGS.get(flag) === 'out' ? outPaths : inPaths).push(next);
        index += 1;
        continue;
      }
      // A switch takes no argument: `New-Item -Force <path>` must still see the
      // path. Treating these as value flags is what let `-Force` eat it.
      if (SWITCH_FLAGS.has(flag)) continue;
      if (VALUE_FLAGS.has(flag)) {
        index += 1;
        continue;
      }
      // An unknown flag: skip it, and its argument when the argument is not a
      // path-looking token. Being wrong here only loses precision, and the walk
      // still had the positional.
      continue;
    }

    if (/^[A-Za-z][\w.-]*$/u.test(token) && positionals.length === 0 && inPaths.length === 0) {
      // A bare command word right after the verb would already have been caught
      // as a verb; this is the first positional.
      positionals.push(token);
      continue;
    }
    positionals.push(token);
  }

  const picked = [];
  if (kind === 'in' || kind === 'both') picked.push(...inPaths);
  if (kind === 'out' || kind === 'both') picked.push(...outPaths);
  if (inPaths.length === 0 && positionals.length > 0 && (kind === 'in' || kind === 'both')) {
    picked.push(positionals[0]);
  }
  if (outPaths.length === 0 && positionals.length > 1 && (kind === 'out' || kind === 'both')) {
    picked.push(positionals[1]);
  }
  if (kind === 'out' && outPaths.length === 0 && positionals.length === 1) {
    // `Copy-Item a` with no destination writes nothing; do not claim the source.
    picked.length = 0;
  }
  // Sorted, so the answer does not depend on whether the flag or the positional
  // came first. The gate only asks "is any of these protected", never "which one".
  return [...new Set(picked)].sort();
}

/**
 * Split one segment into tokens, keeping quoted runs whole.
 * @param segment - one command segment.
 */
function tokenise(segment) {
  const out = [];
  let buffer = '';
  let quote = null;
  for (const char of segment) {
    if (quote !== null) {
      if (char === quote) quote = null;
      else buffer += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (/\s/u.test(char)) {
      if (buffer !== '') {
        out.push(buffer);
        buffer = '';
      }
      continue;
    }
    buffer += char;
  }
  if (buffer !== '') out.push(buffer);
  // Re-join a `>` that arrived glued to its target, e.g. `x>file`.
  return out
    .flatMap((token) => {
      const match = /^(.*?)(>>|>)(.+)$/u.exec(token);
      if (match === null) return [token];
      return [match[1], match[2], match[3]].filter((part) => part !== '');
    })
    .map((token) => {
      // A stream redirect stands alone: `2>`, `*>`, `2>>`.
      const stream = /^\d*(>>|>)$/u.exec(token);
      return stream === null ? token : stream[1];
    });
}

/* `looksInteractive` used to live here and nothing ever called it: the tools that
 * drive the desktop are already classified `exec`, so the sentence it fed was never
 * needed. Deleted rather than kept "for later" — an unused export is a claim that
 * something depends on it. */
