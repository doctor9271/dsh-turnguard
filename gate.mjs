/**
 * The decision: given one call and the mode in force, is it allowed?
 *
 * This file is pure. It reads no disk, keeps no state, and knows nothing about
 * sessions — the caller hands it a mode that was already frozen for the turn. That
 * shape is deliberate: every rule here can be tested by calling it, and the part
 * that is hard to get right (which mode applies) is somebody else's file.
 *
 * The order of the checks is the design:
 *
 *   1. taking the lock apart        refused in all three modes
 *   1b. rewriting the engine        refused in read and exec (it is `vault`)
 *   2. writing a guarded path       refused by whichever list the path falls under
 *   2b. a glob that reaches past it refused by the same lists
 *   2c. reading a secret               refused below full
 *   2d. a tool nobody classified       judged by the shape of its arguments
 *   3. a command reaching a paid API refused in all three modes
 *   4. full                         allow
 *   5. a reading tool                allow
 *   6. exec                         allow
 *   7. read                         refuse — and this last line is the whole plugin:
 *                                   anything new, unclassified or forgotten lands
 *                                   here instead of slipping through.
 */
import { classifyReason, classifyTool } from './classify.mjs';
import { blockedHostIn, writePathsIn } from './command.mjs';
import {
  absolutePath,
  denyForLevel,
  engineToolDenial,
  globEscape,
  levelOf,
  pluginManagerDenial,
  readDenial,
  writeTargets,
} from './rules.mjs';
import { commandIn, pathsInArgs } from './tools.mjs';

/** Tools whose whole job is running a command line. */
const COMMAND_TOOLS = new Set(['pwsh', 'bash', 'run_code', 'terminal', 'cmd', 'shell', 'ops_shell']);

/**
 * @typedef {object} Decision
 * @property allow - true when the call may proceed.
 * @property rule - which rule spoke, or null when nothing did.
 * @property detail - the concrete thing that matched (a path, a host, an action).
 * @property level - for path rules, which list matched.
 */

/**
 * Decide one call.
 *
 * @param input - the call and the mode.
 * @returns a decision; never throws.
 */
export function decide(input) {
  const { tool, args, mode, config, cwd } = input ?? {};
  if (typeof tool !== 'string' || tool === '') {
    return deny('call:unnamed', '工具名为空，无法判定');
  }
  const safeArgs = args !== null && typeof args === 'object' ? args : {};
  const settings = config ?? {};
  const stated = settings?.tools?.readonly ?? null;

  // 1. Taking the lock off. Not a path and not a mode — a refusal, always.
  if (tool === 'plugin_manager') {
    const rule = pluginManagerDenial(safeArgs);
    if (rule !== null) return deny(rule, `${String(safeArgs.action ?? '')} ${String(safeArgs.target ?? '')}`.trim());
  }

  // 1b. Rewriting the engine. Same family as taking the lock off — the gate lives in
  // the thing being rewritten — but filed at `vault`, because `purge_*` is the tool
  // the owner uses to repair a broken DSH.
  const engineRule = engineToolDenial(tool, mode);
  if (engineRule !== null) return deny(`path:${engineRule}`, `${tool} 会改写 DSH 引擎本身`, engineRule);

  // 2. Writing somewhere the mode does not reach.
  const pathHit = firstPathHit(tool, safeArgs, mode, settings, cwd);
  if (pathHit !== null) return pathHit;

  // 2b. The same question about the second half of a search-and-replace: `path` says
  // where to look, `glob` says what to take. Reading only the first half is how
  // `ops_replace{path: home, glob: '**/.dsh/**/*.yml'}` was allowed in exec mode.
  const escape = globEscape(tool, safeArgs, settings, cwd);
  if (escape !== null) {
    const refusal = denyForLevel(escape.level, mode);
    if (refusal !== null) return deny(`path:${refusal}`, escape.detail, refusal);
  }

  // 2c. Reading something that must not be read out. A different question from
  // "where may I write": `read` mode also allows `web_fetch`, so an API key read in
  // read mode is the first half of sending it somewhere. Measured 2026-12-07: read
  // mode allowed reading both the gate's own config and `~/.dsh/.credentials.yaml`,
  // and that file is plain text.
  const readHit = readDenial(tool, safeArgs, mode, settings, cwd);
  if (readHit !== null) return deny(readHit.rule, readHit.detail, readHit.level);

  // 2d. A tool nobody has classified, judged by the shape of its arguments.
  //
  // The tables are names, and names go stale the moment a plugin is installed. In
  // `read` mode that is harmless — an unknown name falls through to the last line and
  // is refused. In `exec` mode it is not: exec allows whatever no path rule complained
  // about, and the path rules only speak to tools they recognise. Measured 2026-12-07:
  // `mcp__newplug__write_file{path: '…/cordis.patch.yml'}` was allowed in exec while
  // `write{file_path: …}` on the same target was refused. Same file, same damage,
  // different spelling of the tool name.
  //
  // So: whatever the tool is called, if an argument is a path, judge the path; if an
  // argument is a command line, judge the command. Blind to intent on purpose — a
  // false positive costs a refusal in a mode the owner can leave, a false negative
  // costs the lock.
  //
  // Command tools are excluded: `pwsh` is also unclassified (nobody put it in a table
  // of readers), and it already gets the fuller treatment below — including the
  // cooldown, which is what turns a second identical attempt into "you already tried
  // this" instead of the same sentence again.
  if (classifyReason(tool, stated) === 'unclassified' && !COMMAND_TOOLS.has(tool)) {
    const here =
      typeof safeArgs.workdir === 'string' && safeArgs.workdir.trim() !== ''
        ? safeArgs.workdir
        : cwd;
    for (const candidate of pathsInArgs(safeArgs)) {
      const target = absolutePath(candidate, here);
      if (target === '') continue;
      const level = levelOf(target, settings);
      if (level === 'free') continue;
      const refusal = denyForLevel(level, mode);
      if (refusal !== null) {
        return deny(`path:${refusal}`, `${target}（${tool} 的 ${candidate} 参数）`, refusal);
      }
    }
    const unknownCommand = commandIn(safeArgs);
    if (unknownCommand !== '') {
      const hit = blockedHostIn(unknownCommand, settings.hosts?.blocked ?? []);
      if (hit !== null) return deny('host:blocked', `${hit.host}（${tool} 的参数里，命中 ${hit.entry}）`);
      for (const target of writePathsIn(unknownCommand)) {
        const resolved = absolutePath(target, here);
        if (resolved === '') continue;
        const level = levelOf(resolved, settings);
        if (level === 'free') continue;
        const refusal = denyForLevel(level, mode);
        if (refusal !== null) {
          return deny(`path:${refusal}`, `${resolved}（${tool} 的命令里）`, refusal);
        }
      }
    }
  }

  // 3. A command that would reach a paid provider. Money, not permission: this one
  // does not care whether the mode is read, exec or full.
  if (COMMAND_TOOLS.has(tool)) {
    // The same host twice inside the cooldown is a loop, not a plan. Asked first so
    // that a second attempt reads as "you already tried this" rather than as the
    // same sentence again, which is what a model retries against.
    const beat = input?.pulse;
    if (beat !== undefined && beat !== null && beat.allowed === false) {
      return deny(
        'host:repeat',
        `${beat.host}（${String(beat.waitedSec)} 秒内第二次，冷却 ${String(settings.limits?.sameHostCooldownSec ?? 0)} 秒）`,
      );
    }

    const command = typeof safeArgs.command === 'string' ? safeArgs.command : '';
    const hit = blockedHostIn(command, settings.hosts?.blocked ?? []);
    if (hit !== null) return deny('host:blocked', `${hit.host}（命中 ${hit.entry}）`);

    // The same question, asked of any script the command names. A command line that
    // says `node build.js` reads as harmless; the host lives one file down.
    const scans = Array.isArray(input?.scriptScans) ? input.scriptScans : [];
    for (const scan of scans) {
      // A command that names a script we could not open is not the same as a
      // command with no script: the work is real, it is just invisible. Treating
      // that as "nothing to see" would make `node missing.js` a way through.
      //
      // Only in read and exec, though. This whole check exists so that the two
      // restrictive modes cannot be walked around; full is the mode with nothing to
      // walk around, and refusing there would mean `node script-i-just-wrote.js` —
      // a script that does not exist yet *at judgement time* — always fails. The
      // path rule above still speaks in full mode, and that is the rule full mode
      // has to honour.
      if (scan?.reads === false) {
        if (mode !== 'full') return deny('script:unreadable', basename(scan.path));
        continue;
      }
      if (typeof scan?.host === 'string' && scan.host !== '') {
        return deny('host:blocked', `${scan.host}（在 ${basename(scan.path)} 里）`);
      }
      for (const target of Array.isArray(scan?.writes) ? scan.writes : []) {
        const level = levelOf(target, settings, false);
        if (level === 'free') continue;
        const refusal = denyForLevel(level, mode);
        if (refusal !== null) return deny(`path:${refusal}`, `${target}（${basename(scan.path)} 内）`, refusal);
      }
    }
  }

  // 4. Full: everything the two rules above did not catch.
  if (mode === 'full') return allow('mode:full');

  // 5. A reading tool is allowed in every mode that got this far.
  if (classifyTool(tool, stated) === 'read') return allow(`tool:${classifyReason(tool, stated)}`);

  // 6. Execute mode runs the tools; the path and host rules already said their say.
  if (mode === 'exec') return allow('mode:exec');

  // 7. Anything left is a tool that acts, in a mode that promised not to.
  return deny('mode:read', describeForRead(tool));
}

/**
 * The first path rule that refuses this call, or null.
 *
 * Reads the target out of the arguments, and out of the command line for the tools
 * that take one.
 *
 * @param tool - the tool name.
 * @param args - its arguments.
 * @param mode - the frozen mode.
 * @param config - the settings.
 * @param cwd - where relative paths are measured from.
 * @returns a decision, or null when no list complained.
 */
export function firstPathHit(tool, args, mode, config, cwd) {
  // A command tool runs in `workdir`, not in the session folder, and it is the tool
  // that decides — `pwsh` defaults to the session cwd only because nobody passed
  // `workdir`. Reading the session cwd instead made `Set-Content config.json` land
  // somewhere harmless on paper while the shell wrote it into the gate's own folder.
  // Measured 2026-12-07.
  const here =
    COMMAND_TOOLS.has(tool) && typeof args?.workdir === 'string' && args.workdir.trim() !== ''
      ? args.workdir
      : cwd;
  const targets = new Set();
  for (const target of writeTargets(tool, args, here)) targets.add(target);
  if (COMMAND_TOOLS.has(tool)) {
    const command = typeof args?.command === 'string' ? args.command : '';
    // `writePathsIn` returns what the command line said, not where it lands: a bare
    // `config.json` is meaningful only relative to the directory the tool runs in.
    // Leaving it unresolved asked `levelOf` about a relative name, which matches no
    // root and therefore looked free — the write was judged against nothing at all.
    for (const target of writePathsIn(command)) {
      const resolved = absolutePath(target, here);
      if (resolved !== '') targets.add(resolved);
    }
  }
  for (const target of targets) {
    const level = levelOf(target, config);
    if (level === 'free') continue;
    const refusal = denyForLevel(level, mode);
    if (refusal !== null) return deny(`path:${refusal}`, target, refusal);
  }
  return null;
}

/**
 * The sentence the model sees when the read mode stopped it.
 * @param tool - the tool name.
 */
function describeForRead(tool) {
  return `${tool} 会改变磁盘、配置或账户状态`;
}

/**
 * The last path segment of a path, for a short mention in a refusal.
 * @param path - a path or undefined.
 */
function basename(path) {
  const text = String(path ?? '');
  const cut = Math.max(text.lastIndexOf('\\'), text.lastIndexOf('/'));
  return cut === -1 ? text : text.slice(cut + 1);
}

/** @param rule - which rule allowed it. */
function allow(rule) {
  return { allow: true, rule, detail: null, level: null };
}

/** @param rule - which rule refused it. @param detail - what matched. */
function deny(rule, detail, level = null) {
  return { allow: false, rule, detail, level };
}

/** Every tool whose arguments name a file to write. Exported for the panel. */
export { COMMAND_TOOLS };