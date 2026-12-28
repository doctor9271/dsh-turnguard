/**
 * The hard gates: authorisation state machine + per-mode time limit.
 *
 * This is the "hard gate slice" of 再开发文档 §8.2 / §8.4 / §8.4.1. It is PURE:
 * no disk, no Host, no events. The caller freezes a budget record for the turn
 * and hands it in; this file only decides "may this call proceed" and returns
 * the record advanced by one step. Runtime wiring (who reads `budget.json`,
 * who feeds user messages in, who writes the ledger) is the next slice.
 *
 * Two independent axes meet here and must not be confused:
 *   - `mode`  = the three-position permission ceiling (read / exec / full),
 *               set by a person in the panel. It is a ceiling, never widened here.
 *   - `auth`  = whether THIS turn's user message is work (exec) or a question /
 *               read-only remark (consult), derived only from a user's own words,
 *               never from a model claim or an injected message.
 *
 * The only per-turn limit is wall-clock time, keyed by the frozen mode:
 *   consult (question in read/exec) -> timeLimit.consultSec (default 180s / 3 minutes)
 *   read                            -> timeLimit.readSec    (default 300s / 5 minutes)
 *   exec                            -> timeLimit.execSec    (default 900s / 15 minutes)
 *   full                            -> unlimited
 * The numbers are editable in the panel; "继续" starts a fresh window.
 *
 * The gate order is fixed and asserted in tests. A new gate goes at a named
 * position, never "somewhere before the end" — an unlisted gate is a gate a
 * reader cannot reason about.
 */
import { segments } from './command.mjs';
import { defaultConfig } from './defaults.mjs';
import { firstPathHit } from './gate.mjs';
import {
  AUTH_CONSULT,
  AUTH_EXEC,
  authorizationOf,
  countViolation,
  execScopeOf,
  freshSessionBudget,
  installIntentOf,
  isQuestionMessage,
  renewBudget,
  timeLimitOf,
} from './budget.mjs';
import { denyForLevel, globEscape, readDenial } from './rules.mjs';

/**
 * The fixed order. Names are stable rule-suffixes, also used in the ledger.
 */
export const GATE_ORDER = Object.freeze([
  'path',
  'install',
  'timeLimit',
]);

/** Words that mean "continue" — a user renewing a budget, not a new authorisation. */
const CONTINUE_WORDS = ['继续', '接着', '接着做', '续上'];

/** Package-manager command heads, matched on the first token of each segment. */
const INSTALL_COMMANDS = new Set([
  'npm', 'pnpm', 'yarn', 'bun', 'npx', 'pnpx',
  'pip', 'pip3', 'pipx', 'poetry', 'pipenv',
  'cargo', 'gem', 'bundle', 'composer',
  'apt', 'apt-get', 'yum', 'dnf', 'brew', 'choco', 'winget',
  'go', 'dotnet', 'mvn', 'gradle',
]);
/** Verbs that turn a package-manager head into an install. `go get`, `npm i`. */
const INSTALL_VERBS = new Set(['install', 'i', 'add', 'get', 'require']);
/** Tool names whose whole job is installing something. */
const INSTALL_TOOLS = new Set(['install_bundle', 'plugin_manager', 'craft_install']);

/**
 * Apply one message the user actually sent. This is the ONLY entry point that
 * may change authorisation — and the runtime only feeds it `source.kind ===
 * 'user'` events, so memory snapshots / time-context injections never touch it.
 *
 * A question (or explicit read-only wording) enters consult and RESTARTS the
 * timer, so the consult window is the 3 minutes that follow the question. A
 * normal instruction is exec and leaves the timer alone. "继续" opens a fresh
 * window and restores exec. In read mode the mode ceiling still forbids writes.
 *
 * @param record - the session budget record, or undefined for a fresh one.
 * @param text - the user's own message.
 * @param now - timestamp.
 * @returns the next record (copy-on-write).
 */
export function applyUserMessage(record, text, _config, now = Date.now()) {
  const body = typeof text === 'string' ? text.trim() : '';
  if (body === '') return record === undefined ? undefined : { ...record };
  const question = isQuestionMessage(body);
  const auth = authorizationOf(text);
  const scope = execScopeOf(text);
  const base = record ?? freshSessionBudget(now);

  // "继续" is a direct instruction to keep working, not a question. It opens a
  // fresh window and restores whatever grant was in force before a consult
  // detour — exec only if it had been exec. Read mode still forbids writes.
  const isContinue = !question && auth === AUTH_EXEC && CONTINUE_WORDS.some((word) => body.includes(word));
  if (isContinue) {
    const renewed = renewBudget(base, now);
    const restored = base.resumeAuth === AUTH_EXEC ? AUTH_EXEC : AUTH_CONSULT;
    return {
      ...renewed,
      auth: restored,
      resumeAuth: restored,
      execScope: scope.length > 0 ? scope : (Array.isArray(base.execScope) ? [...base.execScope] : []),
      installIntent: base.installIntent === true,
    };
  }

  // A question / read-only remark enters consult and starts the short window
  // now. The previously held exec grant is remembered for a later "继续", while
  // the current auth is consult so install-shaped calls stay blocked.
  if (auth === AUTH_CONSULT) {
    return {
      ...base,
      auth: AUTH_CONSULT,
      resumeAuth: base.auth === AUTH_EXEC ? AUTH_EXEC : base.resumeAuth,
      installIntent: false,
      startedAt: now,
      updatedAt: now,
    };
  }

  // A normal instruction is exec. It re-declares the named scope (empty means
  // no named object) while leaving the running timer alone.
  return {
    ...base,
    auth: AUTH_EXEC,
    resumeAuth: AUTH_EXEC,
    execScope: scope,
    installIntent: installIntentOf(text),
    updatedAt: now,
  };
}

/**
 * A background/automatic message (goal continuation, schedule tick, timeout
 * follow-up). It changes nothing: no authorisation, no renewal, no counters.
 * Returned as a copy so callers can treat every message uniformly.
 *
 * @param record - the session budget record.
 */
export function applyAutoMessage(record) {
  return record === undefined ? undefined : { ...record };
}

/**
 * Autonomous-run tools (memory upkeep and friends) are background chores, not a
 * human question/answer turn, so the per-turn time limit must not cut them off.
 * Prefix matching means another `memory_*` tool needs no code change. Path
 * protection and the install gate still apply — those are safety, not timing.
 *
 * @param tool - tool name from the call.
 * @param config - the config carrying `timeLimit.autonomousTools`.
 */
export function isAutonomousTool(tool, config) {
  if (typeof tool !== 'string') return false;
  const list = Array.isArray(config?.timeLimit?.autonomousTools) ? config.timeLimit.autonomousTools : [];
  return list.some((prefix) => typeof prefix === 'string' && prefix !== '' && tool.startsWith(prefix));
}

/**
 * A message injected by a background job (dream upkeep, schedule tick) rather
 * than typed by a person. It must not rewrite this turn's authorisation or
 * renew the timer — only a person's own words may do that.
 *
 * @param text - the incoming message text.
 * @param config - the config carrying `timeLimit.autonomousMessageMarkers`.
 */
export function isAutonomousMessage(text, config) {
  if (typeof text !== 'string') return false;
  const list = Array.isArray(config?.timeLimit?.autonomousMessageMarkers)
    ? config.timeLimit.autonomousMessageMarkers
    : ['[meow-memory-dream]'];
  return list.some((marker) => typeof marker === 'string' && marker !== '' && text.includes(marker));
}

/**
 * One boundary violation. The second in a turn revokes this turn's exec grant
 * until the user authorises again (§8.2 "越界两次收回"). The first only counts.
 *
 * @param record - the session budget record.
 * @param now - timestamp.
 * @returns the next record and whether exec was revoked by this violation.
 */
export function applyViolation(record, now = Date.now()) {
  const next = countViolation(record, now);
  const revoked = next.used.violations >= 2 && next.auth === AUTH_EXEC;
  return { record: revoked ? { ...next, auth: AUTH_CONSULT } : next, revoked };
}

/**
 * Is this call an install? True for a known install tool, or for a command
 * whose any segment starts with a package-manager head plus an install verb
 * (or a bare `npm` / `pip` with no verb — still an install-shaped action).
 *
 * @param tool - tool name.
 * @param args - its arguments.
 */
export function isInstallCall(tool, args) {
  if (typeof tool === 'string' && INSTALL_TOOLS.has(tool)) return true;
  if (typeof tool !== 'string') return false;
  const command = typeof args?.command === 'string' ? args.command : '';
  if (command === '') return false;
  for (const part of segments(command)) {
    const words = part.split(/\s+/u).filter((word) => word !== '');
    if (words.length === 0) continue;
    const head = stripPath(words[0]).toLowerCase();
    if (!INSTALL_COMMANDS.has(head)) continue;
    const verb = words[1] === undefined ? '' : words[1].toLowerCase();
    if (verb === '' || INSTALL_VERBS.has(verb)) return true;
  }
  return false;
}

/**
 * Decide one call against the authorisation state, the mode ceiling and the
 * per-mode wall-clock limit.
 *
 * @param input - `{ tool, args, mode, config, cwd, budget, now, scriptScans, pulse }`.
 *                `budget` is a session turn record; when absent a fresh record is
 *                assumed (fail-closed).
 * @returns `{ allow, rule, detail, level, gate, reason }`. `reason` is the code
 *          the refusal text maps to a sentence; `gate` is which gate fired.
 */
export function decideHardGate(input) {
  const { tool, args, mode = 'read', config, cwd, now = Date.now() } = input ?? {};
  const settings = config ?? defaultConfig();
  const safeArgs = args !== null && typeof args === 'object' ? args : {};
  const record = input?.budget ?? freshSessionBudget(now);

  // ---- Gate 1: path protection. Reuse the existing permission rules verbatim,
  // judged on `mode` (the ceiling), so a budget can never widen what a person
  // forbade. Paid-host / script scans stay in gate.mjs's cost口 and are a
  // separate decision the runtime runs before this one.
  const pathHit = firstPathHit(tool, safeArgs, mode, settings, cwd);
  if (pathHit !== null) return { ...pathHit, gate: 'path', reason: pathHit.rule };
  const escape = globEscape(tool, safeArgs, settings, cwd);
  if (escape !== null) {
    const refusal = denyForLevel(escape.level, mode);
    if (refusal !== null) return deny(`path:${refusal}`, escape.detail, refusal, 'path', `path:${refusal}`);
  }
  const readHit = readDenial(tool, safeArgs, mode, settings, cwd);
  if (readHit !== null) return { ...readHit, allow: false, gate: 'path', reason: readHit.rule };

  // ---- Gate 2: install. An install-shaped call needs exec authorisation that
  // names the thing being installed, or an explicit panel allow. consult mode
  // is always refused, and the message says which grant is missing.
  if (isInstallCall(tool, safeArgs)) {
    const target = installTarget(tool, safeArgs);
    const named = Array.isArray(record?.execScope) ? record.execScope : [];
    const allowed = Array.isArray(settings?.timeLimit?.installAllow)
      ? settings.timeLimit.installAllow
      : Array.isArray(settings?.budget?.installAllow)
        ? settings.budget.installAllow
        : [];
    // The panel's mode is the ceiling. An exec authorisation in read mode still
    // cannot install: the budget never widens what a person forbade.
    if (mode === 'read') {
      return deny('gate:mode-read', `${target || tool}：当前是只读档，安装需要人把档位切到执行或全权`, null, 'install', 'gate:mode-read');
    }
    // 全权档原本就不受安装闸限制：不弹卡，也不要求点名。
    if (mode !== 'full') {
      if (record?.auth !== AUTH_EXEC) {
        return deny('gate:install', `${target || tool}：本轮是咨询态，未授权安装`, null, 'install', 'gate:install');
      }
      const namedHit = named.some((name) => target.toLowerCase().includes(String(name).toLowerCase()));
      const allowedHit = installAllowed(allowed, target, now);
      // 「安装 / 装 / 装一下」的肯定句本身就是安装意向，可直接放行；问句不算
      // （authorizationOf 已把它判成 consult，轮不到这里）。
      const intentHit = record?.installIntent === true;
      if (!namedHit && !allowedHit && !intentHit) {
        const refused = deny(
          'gate:install',
          `${target || tool}：本轮授权未点名它，面板也未允许；可在本轮结尾的选项卡里选择「允许」，或重发「动手安装 X」`,
          null,
          'install',
          'gate:install',
        );
        refused.installAsk = true;
        refused.installTarget = target;
        return refused;
      }
    }
  }

  // ---- The time limit does not apply to autonomous background chores.
  // Gate 1 (path protection) and gate 2 (install) already ran above and still
  // hold: autonomy is not a safety bypass.
  if (isAutonomousTool(tool, settings)) {
    return { allow: true, rule: 'gate:autonomous', detail: null, level: null, gate: null, reason: 'gate:autonomous' };
  }

  // ---- Gate 3: wall-clock time limit for the frozen mode. `full` is unlimited;
  // read/exec deny once elapsed reaches the configured seconds. The limit is read
  // from config on every call so editing the number takes effect immediately.
  const timer = timeLimitOf(record, mode, settings, now);
  if (timer.exceeded) {
    const label = timer.consult ? '咨询态' : mode === 'exec' ? '执行' : '只读';
    return deny(
      'gate:time-limit',
      `本轮${label}时长已到上限（${String(timer.limitSec)} 秒），停手汇报；发「继续」重新计时`,
      null,
      'timeLimit',
      'gate:time-limit',
    );
  }

  return { allow: true, rule: 'gate:allow', detail: null, level: null, gate: null, reason: 'gate:allow' };
}

/** The target named by an install call, for scope matching and the ledger. */
function installTarget(tool, args) {
  if (typeof args?.target === 'string') return args.target;
  if (typeof args?.package === 'string') return args.package;
  const command = typeof args?.command === 'string' ? args.command : '';
  for (const part of segments(command)) {
    const words = part.split(/\s+/u).filter((word) => word !== '');
    if (words.length === 0) continue;
    const head = stripPath(words[0]).toLowerCase();
    if (!INSTALL_COMMANDS.has(head)) continue;
    // `npm install lodash` -> lodash; `npm i -D lodash` -> lodash; skip flags.
    const candidates = words.slice(1).filter((word) => !word.startsWith('-') && !INSTALL_VERBS.has(word.toLowerCase()));
    if (candidates.length > 0) return candidates[0];
  }
  return typeof tool === 'string' ? tool : '';
}

/**
 * Whether the panel's allow list covers this install target at `now`.
 * Entries are `{ name, expiresAt }` and last one day; expired entries do not
 * count. A bare string (the old shape) is still honoured with no expiry.
 */
export function installAllowed(entries, target, now = Date.now()) {
  if (!Array.isArray(entries)) return false;
  const lower = String(target ?? '').toLowerCase();
  if (lower === '') return false;
  return entries.some((entry) => {
    if (typeof entry === 'string') return entry !== '' && lower.includes(entry.toLowerCase());
    if (entry === null || typeof entry !== 'object') return false;
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    const expiresAt = Number(entry.expiresAt);
    if (name === '' || !Number.isFinite(expiresAt) || expiresAt <= now) return false;
    return lower.includes(name.toLowerCase());
  });
}

/** Strip a leading path from a command head (`C:\...\npm` -> `npm`). */
function stripPath(word) {
  const cut = Math.max(word.lastIndexOf('\\'), word.lastIndexOf('/'));
  return cut === -1 ? word : word.slice(cut + 1);
}

/** Build a deny decision. `reason` is kept separate from `rule` for the ledger. */
function deny(rule, detail, level, gate, reason) {
  return { allow: false, rule, detail, level, gate, reason };
}

export { AUTH_CONSULT, AUTH_EXEC };
