/**
 * The hard gates: authorisation state machine + five ordered gates.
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
 *   - `auth`  = whether THIS turn's user message authorised work (consult / exec),
 *               derived only from a user's own words, never from a model claim.
 * A budget can only spend what `mode` permits; an exec authorisation in read
 * mode still cannot write. That is why gate 1 (path protection) still runs on
 * `mode`, while gates 2-5 run on the budget record.
 *
 * The gate order is fixed and asserted in tests. A new gate goes at a named
 * position, never "somewhere before the end" — an unlisted gate is a gate a
 * reader cannot reason about.
 */
import { segments } from './command.mjs';
import { defaultBudgetConfig, defaultConfig } from './defaults.mjs';
import { firstPathHit } from './gate.mjs';
import {
  AUTH_CONSULT,
  AUTH_EXEC,
  authorizationOf,
  countStep,
  countViolation,
  execScopeOf,
  freshSessionBudget,
  markFirstDraft,
  markQuestion,
  remainingOf,
  renewBudget,
} from './budget.mjs';
import { denyForLevel, globEscape, readDenial } from './rules.mjs';
import { classifyTool } from './classify.mjs';

/**
 * The fixed order. Names are stable rule-suffixes, also used in the ledger.
 * `firstResponse` is the extra consult-only gate from §8.4.1; it runs after the
 * five numbered gates so a hard cap always wins over a slow-answer nudge.
 */
export const GATE_ORDER = Object.freeze([
  'path',
  'install',
  'firstDraft',
  'readonlyCap',
  'hardCap',
  'firstResponse',
]);

/** Words that mean "continue" — a user renewing a budget, not a new authorisation. */
const CONTINUE_WORDS = ['继续', '接着', '接着做', '续上'];
/** A question wins over a continue word, same as it wins over an exec word. */
const QUESTION_PATTERN = /[?？]|吗[。!！\s]*$|呢[。!！\s]*$/u;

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
 * may change authorisation — there is deliberately no "model says the user
 * agreed" function. A model reply passed here is just text with no exec word,
 * so it resolves to consult; that is the whole protection against self-report.
 *
 * "继续" renews a whole fresh budget (not the remainder) and restores exec,
 * but only when it is not a question and carries no explicit read-only word.
 * A plain message resets authorisation to what THIS message says (§8.2: a
 * grant is bound to one message and is reclaimed by the next one without it)
 * while leaving the budget's used counters alone — only "继续" or a new turn
 * starts a new budget.
 *
 * @param record - the session budget record, or undefined for a fresh one.
 * @param text - the user's own message.
 * @param config - carries `budget.presets` for renewals.
 * @param now - timestamp.
 * @returns the next record (copy-on-write).
 */
export function applyUserMessage(record, text, config, now = Date.now()) {
  const body = typeof text === 'string' ? text.trim() : '';
  const question = QUESTION_PATTERN.test(body);
  const auth = authorizationOf(text);
  const scope = execScopeOf(text);

  // "继续" renews a whole fresh budget. It restores the previous exec grant when
  // there was one, and invents none when there was not. A renewing message is not
  // itself a question, so it must not start the first-response clock.
  const isContinue = !question && CONTINUE_WORDS.some((word) => body.includes(word)) && auth !== AUTH_EXEC;
  if (isContinue) {
    const renewed = renewBudget(record, config, now);
    return {
      ...renewed,
      auth: record?.auth === AUTH_EXEC ? AUTH_EXEC : AUTH_CONSULT,
      execScope: scope.length > 0 ? scope : (Array.isArray(record?.execScope) ? [...record.execScope] : []),
    };
  }

  const base = record ?? freshSessionBudget(config, config?.budget?.defaultPreset, now);
  // Every message re-declares what this turn is. An exec grant is bound to the one
  // message that carried it; a message without one falls back to consult. A consult
  // question starts the first-response clock (§8.4.1); an exec grant does not.
  const next = { ...base, auth, execScope: scope, updatedAt: now };
  // The first-response line is an optional consult feature. When the owner turns
  // it off, no question starts the clock and gate 6 stays dormant.
  return auth === AUTH_CONSULT && question && config?.budget?.consultEnabled !== false
    ? markQuestion(next, now)
    : next;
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
 * human question/answer turn. They can legitimately do 20+ reads and writes in
 * one go, so the per-turn budget gates must not cut them off. Prefix matching
 * means another `memory_*` tool needs no code change. Path protection and the
 * install gate still apply — those are safety, not budget.
 *
 * @param tool - tool name from the call.
 * @param config - the config carrying `budget.autonomousTools`.
 */
export function isAutonomousTool(tool, config) {
  if (typeof tool !== 'string') return false;
  const list = Array.isArray(config?.budget?.autonomousTools) ? config.budget.autonomousTools : [];
  return list.some((prefix) => typeof prefix === 'string' && prefix !== '' && tool.startsWith(prefix));
}

/**
 * A message injected by a background job (dream upkeep, schedule tick) rather
 * than typed by a person. It must not rewrite this turn's authorisation or start
 * a first-response clock — only a person's own words may do that.
 *
 * @param text - the incoming message text.
 * @param config - the config carrying `budget.autonomousMessageMarkers`.
 */
export function isAutonomousMessage(text, config) {
  if (typeof text !== 'string') return false;
  const list = Array.isArray(config?.budget?.autonomousMessageMarkers)
    ? config.budget.autonomousMessageMarkers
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

/** Record the first deliverable: sets the first-response stamp and bumps output. */
export function markOutput(record, now = Date.now()) {
  const drafted = markFirstDraft(record, now);
  const used = { ...(drafted.used ?? {}) };
  used.outputFiles = nonNegativeInt(used.outputFiles) + 1;
  return { ...drafted, used, updatedAt: now };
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
 * Decide one call against the authorisation state and the five gates.
 *
 * @param input - `{ tool, args, mode, config, cwd, budget, now, scriptScans, pulse }`.
 *                `budget` is a session budget record; when absent a fresh
 *                consult record is assumed (fail-closed).
 * @returns `{ allow, rule, detail, level, gate, reason }`. `reason` is the code
 *          the refusal text maps to a sentence; `gate` is which gate fired.
 */
export function decideHardGate(input) {
  const { tool, args, mode = 'read', config, cwd, now = Date.now() } = input ?? {};
  const settings = config ?? defaultConfig();
  const safeArgs = args !== null && typeof args === 'object' ? args : {};
  const record = input?.budget ?? freshSessionBudget(settings, settings?.budget?.defaultPreset, now);
  const lim = record?.limits ?? {};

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
    const allowed = Array.isArray(settings?.budget?.installAllow) ? settings.budget.installAllow : [];
    // The panel's mode is the ceiling. An exec authorisation in read mode still
    // cannot install: the budget never widens what a person forbade.
    if (mode === 'read') {
      return deny('gate:mode-read', `${target || tool}：当前是只读档，安装需要人把档位切到执行或全权`, null, 'install', 'gate:mode-read');
    }
    if (record?.auth !== AUTH_EXEC) {
      return deny('gate:install', `${target || tool}：本轮是咨询态，未授权安装`, null, 'install', 'gate:install');
    }
    const namedHit = named.some((name) => target.toLowerCase().includes(String(name).toLowerCase()));
    const allowedHit = allowed.some((name) => target.toLowerCase().includes(String(name).toLowerCase()));
    if (!namedHit && !allowedHit) {
      return deny(
        'gate:install',
        `${target || tool}：本轮授权未点名它，面板也未允许；请重发「动手安装 X」或在面板允许`,
        null,
        'install',
        'gate:install',
      );
    }
  }

  // ---- Budget gates (3-6) do not apply to autonomous background chores.
  // Gate 1 (path protection) and gate 2 (install) already ran above and still
  // hold: autonomy is not a safety bypass. A dream that reads fifteen projects
  // and writes nine memories would otherwise hit the step cap mid-cleanup.
  if (isAutonomousTool(tool, settings)) {
    return { allow: true, rule: 'gate:autonomous', detail: null, level: null, gate: null, reason: 'gate:autonomous' };
  }

  // ---- Gates 3-5 need the remaining headroom. `remainingOf` is fail-closed.
  const remaining = remainingOf(record, now);
  const elapsedSec = Math.max(
    0,
    Math.floor((now - (record?.startedAt ?? now)) / 1000),
    nonNegativeInt(record?.used?.elapsedSec),
  );
  const hasOutput = record?.firstResponseAt !== null && record?.firstResponseAt !== undefined;

  // ---- Gate 3: first-draft line. Only exec turns have a first-draft line;
  // consult turns use the first-response line (gate 6) instead.
  if (record?.auth === AUTH_EXEC && !hasOutput && elapsedSec >= nonNegativeInt(lim.firstDraftSec)) {
    return deny(
      'gate:first-draft',
      `已到首版线（${String(lim.firstDraftSec)} 秒）还没有交付首版，先汇报或先交一个可看版本`,
      null,
      'firstDraft',
      'gate:first-draft',
    );
  }

  // ---- Gate 4: readonly cap. A consult turn that keeps reading without a
  // conclusion is the "查到停不下来" case; the cap stops the next read call.
  const readonly = classifyTool(tool, settings?.tools?.readonly ?? null) === 'read';
  if (readonly && !hasOutput && remaining.readonlySteps <= 0) {
    return deny(
      'gate:readonly-cap',
      '只读勘察次数已到上限仍没有产出，先给结论或先交首版',
      null,
      'readonlyCap',
      'gate:readonly-cap',
    );
  }

  // ---- Gate 5: hard cap. Time, steps, or the output goal hit its line.
  // "继续" opens a whole new budget — handled by applyUserMessage, not here.
  if (remaining.timeSec <= 0) {
    return deny('gate:hard-cap', '本轮总时长已到顶，停手汇报；让人发「继续」开新预算', null, 'hardCap', 'gate:hard-cap');
  }
  if (remaining.steps <= 0) {
    return deny('gate:hard-cap', '本轮步数已到顶，停手汇报；让人发「继续」开新预算', null, 'hardCap', 'gate:hard-cap');
  }
  if (remaining.outputFiles <= 0 && !hasOutput) {
    return deny('gate:hard-cap', '本轮产出目标未达成且额度已用尽，停手汇报', null, 'hardCap', 'gate:hard-cap');
  }

  // ---- Gate 6: first-response line (§8.4.1), consult only. From the moment a
  // question entered, no first conclusion by the threshold denies the next
  // call. Owned by `budget.consultEnabled`: turning the consult feature off in
  // the panel leaves this gate dormant. A message that never started a question
  // clock (no question mark, or a resumed turn) is NOT late — fail-closed here
  // denied ordinary non-question work at second zero and broke memory upkeep.
  if (settings?.budget?.consultEnabled !== false && record?.auth === AUTH_CONSULT && !hasOutput) {
    const thresholdSec = positiveInt(lim.firstResponseSec, defaultBudgetConfig().firstResponseSec);
    const questionAt = positiveInt(record?.questionAt, null);
    if (questionAt !== null && now - questionAt >= thresholdSec * 1000) {
      return deny(
        'gate:first-response',
        `咨询态到首响线（${String(thresholdSec)} 秒）还没给第一句结论，先收口再查`,
        null,
        'firstResponse',
        'gate:first-response',
      );
    }
  }

  return { allow: true, rule: 'gate:allow', detail: null, level: null, gate: null, reason: 'gate:allow' };
}

/**
 * Advance a record by one tool call. Callers run this AFTER `decideHardGate`
 * returns allow, so a denied call does not spend a step. Read-only calls spend
 * both `steps` and `readonlySteps`; acts spend only `steps`.
 *
 * @param record - the session budget record.
 * @param readonly - whether the tool was a read-only one.
 * @param now - timestamp.
 */
export function spendStep(record, readonly, now = Date.now()) {
  return countStep(record, readonly === true, now);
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

/** Strip a leading path from a command head (`C:\...\npm` -> `npm`). */
function stripPath(word) {
  const cut = Math.max(word.lastIndexOf('\\'), word.lastIndexOf('/'));
  return cut === -1 ? word : word.slice(cut + 1);
}

/** A finite non-negative integer, or zero. */
function nonNegativeInt(value) {
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

/** A finite positive integer, or the fallback. */
function positiveInt(value, fallback) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

/** Build a deny decision. `reason` is kept separate from `rule` for the ledger. */
function deny(rule, detail, level, gate, reason) {
  return { allow: false, rule, detail, level, gate, reason };
}

export { AUTH_CONSULT, AUTH_EXEC };
