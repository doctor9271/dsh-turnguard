/**
 * dsh-turnguard — Host half.
 *
 * A three-position gate in front of every tool: read-only, execute, full. The
 * position is chosen by a person, never by the model, and this file is the only
 * place that decides what a position permits.
 *
 * The modules beside this one hold the parts that can be tested without a running
 * Host:
 *
 *   paths.mjs     normalisation, containment, `%VAR%` expansion
 *   store.mjs     atomic JSON writes, never-throwing reads
 *   scope.mjs     which mode governs a session and where that answer came from
 *   audit.mjs     the refusal ledger
 *   classify.mjs  which tools may run in `read`
 *   rules.mjs     the three path lists and the "don't pull your own fuse" rule
 *   command.mjs   reading a command line for hosts and write targets
 *   gate.mjs      the decision, as one pure function
 *   snapshot.mjs  the mode frozen for the current turn
 *   switch.mjs    a mid-turn change waits for the next turn
 *   refuse.mjs    what a refusal says
 *   scripts.mjs   reading a script before running it
 *   pulse.mjs     the per-host cooldown
 *   models.mjs    which model calls may leave the machine
 *
 * Three hooks do the work: `turn/start` freezes the mode, `tools/pre-execute` judges
 * every tool call against it, and `llm/stream` judges every model call against the
 * allow-list. There is deliberately no fourth opinion — anything that skipped these
 * would be a hole, so there is nothing else.
 */
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

import { appendAudit, readAuditTail } from './audit.mjs';
import { BUILTIN_TOOLS, classifyReason, classifyTool } from './classify.mjs';
import { blockedHostIn } from './command.mjs';
import { AUDIT_PATH, CONFIG_PATH, LOG_PATH, STATE_PATH, defaultConfig, defaultState, mergeConfig } from './defaults.mjs';
import { COMMAND_TOOLS, decide } from './gate.mjs';
import { BASE_PATH, createHandler } from './http.mjs';
import { callRefusalText, decideCall, hasAnyEntry } from './models.mjs';
import { pulse, reset as pulseReset } from './pulse.mjs';
import { dryRunNote, refusalText } from './refuse.mjs';
import { resolveMode, pruneSessions } from './scope.mjs';
import { scanCommand } from './scripts.mjs';
import { beginTurn, coveringSnapshot, endTurn } from './snapshot.mjs';
import { promotePending } from './switch.mjs';
import { readJson, writeJsonAtomic } from './store.mjs';
import { catalogOf } from './toolcatalog.mjs';

/** Cached copy of what is on disk; the gate reads this, not the files. */
let config = defaultConfig();
/** Per-session modes. */
let state = defaultState();
/** The plugin's context, kept so the panel can reach services outside the gate. */
let hostCtx;

/** Rotate the diagnostic log once it passes this size. */
const LOG_LIMIT_BYTES = 1024 * 1024;

/** How long the panel waits for one provider to answer before calling it unreachable. */
const CATALOG_TIMEOUT_MS = 6000;

/**
 * Await a promise, or give up on it.
 *
 * `Promise.race` rather than `AbortSignal` because the call being guarded belongs to
 * another plugin and there is no way to cancel it from here — the point is only that
 * the panel gets an answer it can draw, not that the work stops.
 *
 * @param promise - what to wait for.
 * @param ms - the deadline.
 * @param message - the error to raise on timeout.
 */
function withDeadline(promise, ms, message = `超过 ${String(ms / 1000)} 秒没有响应`) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    // Never hold the process open for a timer whose only job is to lose a race.
    if (typeof timer?.unref === 'function') timer.unref();
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

/** Append one diagnostic line. A dead log must never stop the gate from working. */
function note(message) {
  try {
    mkdirSync(dirname(LOG_PATH), { recursive: true });
    // The ledger rotates and this file did not, so a long-running install grew a
    // second, unbounded log nobody had decided to keep. Same ceiling, same handling:
    // one old copy, then start over.
    try {
      if (statSync(LOG_PATH).size > LOG_LIMIT_BYTES) renameSync(LOG_PATH, `${LOG_PATH}.1`);
    } catch {
      // Absent or locked; either way the append below is still worth trying.
    }
    appendFileSync(LOG_PATH, `[${new Date().toISOString()}] ${message}\n`);
  } catch {
    // A diagnostics channel that throws would be worse than one that is silent.
  }
}

/**
 * Re-read both files. Called at start-up and after every panel write.
 *
 * A first run seeds both files rather than leaving them absent: the panel and the
 * user both need something concrete to look at, and "no file" and "all defaults"
 * behaving identically would hide a deleted state file until the next surprise.
 * A file that exists but cannot be parsed is *not* overwritten here — it keeps its
 * `.corrupt-<ts>` copy until someone decides what to do with it.
 */
export function reload() {
  const configRead = readJson(CONFIG_PATH, defaultConfig());
  config = mergeConfig(configRead.value);
  const stateRead = readJson(STATE_PATH, defaultState());
  state = stateRead.value !== null && typeof stateRead.value === 'object' ? stateRead.value : defaultState();

  if (configRead.status === 'missing') {
    try {
      writeJsonAtomic(CONFIG_PATH, config);
      note('config seeded');
    } catch (error) {
      note(`config seed failed: ${String(error?.message ?? error)}`);
    }
  }
  if (stateRead.status === 'missing') {
    try {
      writeJsonAtomic(STATE_PATH, state);
    } catch (error) {
      note(`state seed failed: ${String(error?.message ?? error)}`);
    }
  }
  if (configRead.status !== 'ok') {
    note(`config: ${configRead.status}${configRead.backup === undefined ? '' : ` (backup ${configRead.backup})`}`);
  }
  if (stateRead.status !== 'ok') {
    note(`state: ${stateRead.status}${stateRead.backup === undefined ? '' : ` (backup ${stateRead.backup})`}`);
  }
}

/** @returns the live config object. Treat as read-only; go through {@link setConfig}. */
export function getConfig() {
  return config;
}

/** @returns the live state object. */
export function getState() {
  return state;
}

/**
 * Replace the config in memory only.
 *
 * Split from {@link setConfig} so that a caller can decide the order: the panel
 * wants the file on disk to be the record, and a write that fails must not leave
 * memory believing a setting took hold. Tests use this to arrange a world without
 * touching the real files.
 *
 * @param next - a complete config object.
 */
export function applyConfig(next) {
  config = mergeConfig(next);
  return config;
}

/**
 * Replace the state in memory only.
 * @param next - a complete state object.
 */
export function applyState(next) {
  state = { ...(next ?? defaultState()), version: 1 };
  return state;
}

/**
 * Replace the config on disk and in memory.
 * @param next - a complete config object.
 */
export function setConfig(next) {
  config = mergeConfig(next);
  writeJsonAtomic(CONFIG_PATH, config);
  note('config written');
  return config;
}

/**
 * Replace the state on disk and in memory.
 *
 * Pruned on the way out: every conversation that ever picked a mode leaves a record,
 * and without a cap the file grows for the life of the install. Doing it here rather
 * than on a timer means the file is only ever rewritten when it was about to change
 * anyway.
 *
 * @param next - a complete state object.
 */
export function setState(next) {
  const pruned = pruneSessions({ ...(next ?? defaultState()), version: 1 });
  state = pruned.state;
  writeJsonAtomic(STATE_PATH, state);
  if (pruned.dropped > 0) note(`state pruned: ${String(pruned.dropped)} old sessions`);
  // A queued switch is a promise about the next turn. Nothing ever kept that
  // promise for a conversation that was closed before it started one, so the line
  // "next turn: exec" sat on the panel indefinitely. The promise expires instead.
  if (pruned.expired > 0) note(`state: ${String(pruned.expired)} stale queued switches dropped`);
  return state;
}

/**
 * The mode the resolution rules would pick for a session right now.
 * @param sessionId - the session.
 * @param cwd - its working directory.
 */
export function modeFor(sessionId, cwd) {
  return resolveMode(state, config, sessionId, cwd);
}

/**
 * Record one refusal.
 * @param entry - see {@link appendAudit}.
 */
export function record(entry) {
  if (config.dryRun === true) return appendAudit(AUDIT_PATH, { ...entry, dryRun: true });
  return appendAudit(AUDIT_PATH, entry);
}

/**
 * Judge one pending call.
 *
 * The mode and the directory both come from the snapshot taken at `turn/start`, not
 * from the call. That is the whole point of the snapshot: a call is judged by the
 * turn it is part of, not by whatever the turn has since become.
 *
 * @param exec - the `ToolExecution` the Host handed us.
 * @returns a decision from {@link decide}, with the mode it used.
 */
export function judge(exec) {
  const agent = exec?.agent;
  const sessionId = String(agent?.id ?? '');
  // A subagent is its own agent with its own session id, so a plain lookup misses.
  // Following the parent chain means a subagent spawned in a read turn is read, no
  // matter what the directory default or the global level say.
  const rootId = rootSessionOf(agent);
  // The climb has to be a real climb.
  //
  // This used to be `coveringSnapshot(sessionId, () => parentId)` — a *constant*
  // function, so the walk jumped one link and stopped. A delegate of a delegate has
  // no snapshot of its own (child turns are skipped on purpose), so the second hop
  // missed and the answer fell through to the global mode. Measured 2026-12-07:
  // `coveringSnapshot('sub2', () => 'sub1')` missed while the true chain found
  // `read`. Passing a constant where a function is expected reads like a climb and
  // behaves like a single step; nothing about it fails loudly.
  const climb = sessionClimb(agent, rootId);
  let snapshot = coveringSnapshot(sessionId, climb);
  if (snapshot === undefined) {
    // No `turn/start` seen yet: a resumed session, or a call that arrives before
    // the first turn event. Take the snapshot now rather than guessing a mode.
    //
    // A child session never gets one written. Freezing it here would hand
    // `coveringSnapshot` an answer on the next call, and that answer would be the
    // child's own level — the global mode — which is the bypass this whole climb
    // exists to close. Resolving from the parent instead keeps a resumed
    // conversation's own mode in force when no turn has been frozen yet.
    const resolved = modeFor(rootId === '' ? sessionId : rootId, '');
    snapshot = rootId === '' ? beginTurn(sessionId, resolved, 0, '') : { ...resolved, turn: 0, cwd: '' };
  }
  // A subagent starts in the directory it was given, but it runs under the root's
  // frozen mode *and* the root's directory: judging its paths against its own cwd
  // would move the protected roots with every delegation.
  const cwd = snapshot.cwd !== '' ? snapshot.cwd : currentCwd();
  const tool = exec?.name;
  const args = exec?.arguments;

  // Two questions need to look outside the call, and both answers are gathered
  // here so that `decide` stays a pure function of its arguments.
  const scans = COMMAND_TOOLS.has(tool) ? scanCommand(args?.command, cwd, config) : [];
  // The repeat counter is keyed by work unit: a turn in a session. A delegate counts
  // into the turn it was spawned in, so two delegates doing one job cannot both hit
  // the same host.
  //
  // With no frozen turn there is no such unit, and `turn: 0` is not an identity —
  // every unfrozen caller in the tree would land in the same bucket, so two agents
  // each making their first request would look like one agent making its second.
  // Measured 2026-12-07: the second delegate was refused with `waitedSec: 0`. Falling
  // back to the caller's own session keeps the cooldown doing its job on repeats
  // without inventing a collision.
  const beatSession = snapshot.turn === 0 ? sessionId : rootId === '' ? sessionId : rootId;
  const beat = COMMAND_TOOLS.has(tool) ? pulseFor(args?.command, snapshot.turn, beatSession) : undefined;

  const decision = decide({ tool, args, mode: snapshot.mode, config, cwd, scriptScans: scans, pulse: beat });
  return { ...decision, mode: snapshot.mode, source: snapshot.source, cwd };
}

/**
 * Ask the cooldown about the first blocked-looking host in a command line.
 *
 * Only a host that appears in the blocked list is worth counting: counting every
 * `github.com` request would refuse ordinary browsing, which is not what the
 * cooldown is for.
 *
 * @param command - the raw command string.
 * @param turn - the current turn number.
 * @param session - the session the turn belongs to; a delegate counts against the
 * conversation that spawned it, not against a session of its own.
 */
function pulseFor(command, turn, session) {
  const hit = blockedHostIn(command, config.hosts?.blocked ?? []);
  if (hit === null) return undefined;
  return pulse(hit.host, turn, config.limits?.sameHostCooldownSec ?? 0, Date.now(), session);
}

/**
 * One link up: the session that spawned this one, or '' at the top.
 *
 * The header on disk is the record; the `sessions` service is how a live session is
 * read back by id. Both are best-effort — an absent service is not a reason to stop
 * judging, it is a reason to judge with what we have.
 */
function parentSessionOf(sessionId) {
  if (sessionId === '') return '';
  try {
    const sessions = hostCtx?.get?.('sessions');
    const session = sessions?.get?.(sessionId);
    return String(session?.header?.parentSession ?? '');
  } catch {
    return '';
  }
}

/**
 * The root of the tree this agent belongs to.
 *
 * `subagents.rootOf` is authoritative while that service is loaded; otherwise the
 * `parentSession` chain in the session headers is followed to the top, which is what
 * a resumed session or a reloaded Host has to fall back on. Climbing here rather
 * than one link up matters: a delegate of a delegate would otherwise resolve its
 * mode against its direct parent, and a parent that never recorded a mode resolves
 * to the global one.
 *
 * @param agent - the agent the call came from; may be undefined.
 * @returns the root session id, or '' when the agent is the root itself.
 */
function rootSessionOf(agent) {
  const own = String(agent?.id ?? '');
  try {
    const subagents = hostCtx?.get?.('subagents');
    const root = subagents?.rootOf?.(agent);
    const id = String(root?.id ?? '');
    if (id !== '' && id !== own) return id;
  } catch {
    // Fall through to the headers.
  }
  const seen = new Set();
  let id = String(agent?.session?.header?.parentSession ?? '');
  while (id !== '' && !seen.has(id)) {
    seen.add(id);
    const next = parentSessionOf(id);
    if (next === '') return id;
    id = next;
  }
  return '';
}

/**
 * The step function `coveringSnapshot` walks with.
 *
 * The calling agent's own link is answered from the agent it arrived on — that is
 * the one hop no lookup is needed for — and every hop above that is read from the
 * session itself. Returning a constant here instead is what turned the climb into a
 * single step and let a delegate of a delegate fall back to the global mode.
 */
function sessionClimb(agent, rootId) {
  const own = String(agent?.id ?? '');
  const first = String(agent?.session?.header?.parentSession ?? '') || rootId;
  return (sessionId) => (sessionId === own ? first : parentSessionOf(sessionId));
}

/** Best-effort cwd for a call that did not carry one. */
function currentCwd() {
  try {
    return process.cwd();
  } catch {
    return '';
  }
}

/**
 * Host entry point.
 * @param ctx - the Cordis context for this plugin instance.
 */
export function apply(ctx) {
  hostCtx = ctx;
  reload();
  note(
    `loaded: dryRun=${String(config.dryRun)} global=${String(config.mode?.global)} guarded=${String(config.paths?.switchGuard?.length ?? 0)}`,
  );

  // A broken install must not leave the state directory missing.
  try {
    mkdirSync(dirname(CONFIG_PATH), { recursive: true });
  } catch (error) {
    note(`state directory unavailable: ${String(error?.message ?? error)}`);
  }

  // Freeze the mode at the start of every turn, and drop it at the end so the next
  // turn takes a fresh one. This pair is what makes a mid-turn change wait.
  ctx.on(
    'session/event',
    (session, event) => {
      const sessionId = String(session?.id ?? '');
      // A subagent session gets its own `turn/start`, and resolving from its own level
      // would give it the global mode — which is how a conversation set to read could
      // hand its delegate an exec turn. Leaving it without a snapshot is what makes
      // `coveringSnapshot` climb to the parent, so the delegate runs under the turn it
      // was spawned in.
      if (String(session?.header?.parentSession ?? '') !== '') return;
      if (event?.type === 'turn/start') {
        // A switch queued last turn becomes live here, before anything is judged.
        const promoted = promotePending(state, sessionId);
        if (promoted.mode !== undefined) {
          state = promoted.state;
          try {
            writeJsonAtomic(STATE_PATH, state);
          } catch (error) {
            note(`state write failed: ${String(error?.message ?? error)}`);
          }
          note(`promoted queued mode=${String(promoted.mode)} session=${sessionId}`);
        }
        const cwd = String(session?.header?.cwd ?? '');
        const resolved = modeFor(sessionId, cwd);
        const frozen = beginTurn(sessionId, resolved, event.data?.turn ?? 0, cwd);
        note(`turn ${String(frozen.turn)} mode=${frozen.mode} (${frozen.source}) session=${sessionId}`);
        return;
      }
      if (event?.type === 'turn/end') {
        endTurn(sessionId);
        // Clearing by turn alone would hand every other conversation sitting on the
        // same turn number a clean slate it never earned — the cooldown is per
        // session, so the reset has to be too.
        pulseReset(event.data?.turn, sessionId);
      }
    },
    { global: true, prepend: true },
  );

  // Judge every call. `next()` means "no opinion, let the rest decide".
  //
  // `global` is not optional. The Host fires this waterfall on a carrier scoped to
  // `exec.agent` (`dsh-tools/lib/pipeline.js:385`), so a listener that is merely
  // `prepend` only sees calls made by its own tree. Measured on 2026-12-06: a
  // subagent sent `curl https://api.deepseek.com/` and got a 401 back while the same
  // command from the root session was denied and audited — the subagent never
  // entered this hook at all.
  ctx.on(
    'tools/pre-execute',
    async (exec, next) => {
      const verdict = judge(exec);
      if (verdict.allow) return next();

      record({
        sessionId: String(exec?.agent?.id ?? ''),
        cwd: verdict.cwd ?? '',
        tool: String(exec?.name ?? ''),
        mode: verdict.mode,
        source: verdict.source,
        rule: verdict.rule,
        detail: verdict.detail,
      });

      if (config.dryRun === true) {
        note(`dryRun would refuse ${String(exec?.name)} (${String(verdict.rule)})`);
        return next();
      }

      return { kind: 'deny', reason: refusalText(verdict, verdict.mode), info: { name: 'turnguard', code: String(verdict.rule) } };
    },
    { global: true, prepend: true },
  );

  // Judge every model call. Two things can only be seen here: `subagent`'s
  // `provider`/`model` arguments, which no tool-level rule can catch because they
  // are what the *next* request will be made with; and the Host's own title and
  // compaction requests, which never pass through a tool at all.
  ctx.on(
    'llm/stream',
    (options, next) => {
      const sessionId = String(options?.sessionId ?? '');
      const verdict = decideCall({
        config,
        provider: options?.provider,
        model: options?.model,
        purpose: options?.purpose,
      });

      if (verdict.allow) return next();

      record({
        sessionId,
        cwd: '',
        tool: `llm:${String(options?.purpose ?? 'chat')}`,
        mode: 'model',
        source: 'models.allowed',
        rule: verdict.rule,
        detail: verdict.detail,
      });

      if (config.dryRun === true) {
        note(`dryRun would refuse model ${String(verdict.detail)}`);
        return next();
      }

      note(`refused model ${String(verdict.detail)} session=${sessionId}`);
      return failedStream(callRefusalText(verdict, !hasAnyEntry(config.models?.allowed)), 'TURNGUARD_MODEL_REFUSED');
    },
    { global: true, prepend: true },
  );

  ctx.effect(() => () => {
    note('unloaded');
  }, 'dsh-turnguard: lifetime');

  mountPanel(ctx);
}

/**
 * The panel's API, as the plugin's own state sees it.
 *
 * Written as a plain object so the HTTP layer can be tested against a stub: nothing
 * below this line knows what a Cordis context is, and everything above it knows
 * nothing about HTTP.
 */
function panelApi() {
  return {
    state: () => state,
    config: () => config,
    saveConfig: (next) => setConfig(next),
    saveState: (next) => setState(next),
    catalog: () => catalog(),
    // Read-only, and deliberately without a write path: the ledger is evidence. A
    // panel that could edit it would be a panel that could make a refusal disappear,
    // which is the one thing the file exists to prevent.
    ledger: (limit) => readAuditTail(AUDIT_PATH, limit),
    tools: () => toolCatalog(),
  };
}

/**
 * The Host's tool list, classified.
 *
 * Two sources, and the order matters. `tools.schemas()` is the Host's own answer to
 * "what can this Agent call right now" — it includes the tools plugins brought, which
 * is exactly the set the hand-written tables cannot know about. `classify.mjs` says
 * what those tables already decided. `toolcatalog.mjs` fills the gap between them with
 * a proposal plus the reason for it, and the owner's ticks win over all three.
 *
 * Failure is reported, not hidden: a Host where `tools` is unavailable still serves the
 * panel, with a message instead of a list. A blank list would read as "you have no
 * tools", which is a different and much more confusing fact.
 *
 * @returns `{ rows, counts }` or `{ rows: [], error }`.
 */
function toolCatalog() {
  const tools = hostCtx === undefined ? undefined : hostCtx.get('tools');
  if (tools === undefined) return { rows: [], error: 'tools 服务不可用。' };
  let schemas = [];
  try {
    schemas = tools.schemas();
  } catch (error) {
    return { rows: [], error: `读不到工具列表：${String(error?.message ?? error)}` };
  }
  // `tools.schemas()` covers the plugin layer and nothing else. Measured on
  // 2026-12-07 it returned 160 names and not one of them was `read`, `pwsh`, `write`,
  // `glob` or `subagent`: the built-ins are registered outside the layer walk that call
  // performs. The panel therefore showed half the surface and said nothing about the
  // other half, which reads as "those are fine, nothing to see".
  //
  // Two sources are tried, cheapest first. `view().knownNames` is the Host's own
  // answer to "what is registered in the global layer" — when a Host upgrade moves the
  // built-ins into that layer this picks them up with no edit here. `BUILTIN_TOOLS` is
  // the fallback for the Host we actually run, and it is display only: a name absent
  // from both still classifies as `exec`.
  const seen = new Set(schemas.map((schema) => String(schema?.name ?? '')));
  const merged = [...schemas];
  let registered = [];
  try {
    registered = [...(tools.view()?.knownNames ?? [])].map(String);
  } catch {
    // An older Host without `view()` simply gets the static list below.
  }
  for (const name of registered) {
    if (name === '' || seen.has(name)) continue;
    seen.add(name);
    merged.push({ name, description: '' });
  }
  const fromView = merged.length - schemas.length;
  const added = [];
  for (const name of BUILTIN_TOOLS) {
    if (seen.has(name)) continue;
    seen.add(name);
    merged.push({ name, description: '' });
    added.push(name);
  }
  const rows = catalogOf(merged, config, { classifyTool, classifyReason });
  const counts = { total: rows.length, read: 0, exec: 0, stated: 0, unknown: 0, builtin: fromView + added.length };
  for (const row of rows) {
    if (row.effective === 'read') counts.read += 1;
    else counts.exec += 1;
    if (row.stated !== null) counts.stated += 1;
    if (row.source === 'unclassified' && row.stated === null) counts.unknown += 1;
  }
  return { rows, counts };
}

/**
 * Register the panel's one route.
 *
 * `ctx.inject` rather than a hard dependency: the Panel API is a convenience, and a
 * Host that cannot serve it should still get a working gate. A gate that refused to
 * load because a web route failed would be exactly backwards.
 *
 * @param ctx - the Cordis context.
 */
function mountPanel(ctx) {
  ctx.inject(['webServer'], (webCtx) => {
    const allowedHosts = [];
    try {
      const origin = webCtx.webServer.getOrigin();
      if (typeof origin === 'string' && origin !== '') allowedHosts.push(new URL(origin).host.toLowerCase());
    } catch {
      // A carrier without an advertised origin still answers loopback Hosts, and
      // `hostAccepted` accepts those by name.
    }
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'prefix', path: BASE_PATH, handler: createHandler({ api: panelApi(), allowedHosts }) }),
      'dsh-turnguard: panel api',
    );
  });
}

/**
 * The model catalogue, shaped for a collapsible tree.
 *
 * Every provider is listed even when its models cannot be read: a provider with an
 * unanswered key is information the person needs ("this one is configured but not
 * reachable"), and silently dropping it would look like the provider was never
 * added.
 *
 * @returns `{ providers: [{ id, name, models: [{ id, name }], error? }] }`.
 */
async function catalog() {
  const providers = [];
  const llm = hostCtx === undefined ? undefined : hostCtx.get('llm');
  if (llm === undefined) return { providers, error: 'llm 服务不可用。' };

  let listed = [];
  try {
    listed = llm.listProviders() ?? [];
  } catch (error) {
    return { providers, error: `读不到供应商列表：${String(error?.message ?? error)}` };
  }

  const entries = await Promise.all(
    listed.map(async (provider) => {
      const id = String(provider?.id ?? '');
      if (id === '') return undefined;
      const entry = { id, name: String(provider?.name ?? id), models: [] };
      try {
        // A provider whose key is wrong or whose endpoint is unreachable does not
        // always fail — sometimes it simply never answers, and the panel spins on
        // "reading models" with no way to tell that from a slow network. Six seconds
        // is long enough for a real list and short enough that one dead provider is
        // reported as an error instead of freezing the whole catalogue.
        const models = await withDeadline(llm.listModels(id), CATALOG_TIMEOUT_MS);
        entry.models = (Array.isArray(models) ? models : [])
          .map((model) => ({
            id: String(model?.id ?? ''),
            name: String(model?.name ?? model?.id ?? ''),
          }))
          .filter((model) => model.id !== '');
      } catch (error) {
        entry.error = String(error?.message ?? error);
      }
      return entry;
    }),
  );
  for (const entry of entries) if (entry !== undefined) providers.push(entry);
  return { providers };
}


/**
 * A model call that terminates immediately with a stated reason.
 *
 * The Host reads model output as a stream, so a refusal has to be a stream: one
 * terminal `finish` chunk carrying a failure. Throwing would be read as a crash in
 * this plugin and would not reach the model as an explanation.
 *
 * @param message - what to tell the model and the transcript.
 * @param code - a stable code for the ledger and for whoever debugs this later.
 */
function failedStream(message, code) {
  const failure = { message, code };
  const chunk = { type: 'finish', reason: { kind: 'error', failure } };
  return (async function* only() {
    yield chunk;
  })();
}

export { dryRunNote };
