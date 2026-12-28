/**
 * The shape of the plugin's settings. Nothing here reads IO: it is the vocabulary
 * the rest of the plugin speaks.
 *
 * Tool classification lives in `classify.mjs` — it is a list long enough to want
 * its own file, and it is the single most opinionated thing in the plugin.
 */
import { join } from 'node:path';
import { homedir } from 'node:os';
import { expandVars, pathKey } from './paths.mjs';
import { TODO_DEFAULT_INTERVAL } from './todo.mjs';

/**
 * Root of everything this plugin owns.
 *
 * `DSH_TURNGUARD_HOME` exists so a test can point the whole data directory at a
 * temporary folder. Without it the wiring test — the only one that drives the real
 * `apply()` — would write refusals into the live ledger, and a test that dirties
 * the record it is testing is worse than no test.
 */
export const DATA_DIR =
  typeof process.env.DSH_TURNGUARD_HOME === 'string' && process.env.DSH_TURNGUARD_HOME !== ''
    ? process.env.DSH_TURNGUARD_HOME
    : join(homedir(), '.dsh', 'dsh-turnguard');

/** Where the two mutable files and the ledger live. */
export const CONFIG_PATH = join(DATA_DIR, 'config.json');
export const STATE_PATH = join(DATA_DIR, 'state.json');
export const BUDGET_PATH = join(DATA_DIR, 'budget.json');
export const AUDIT_PATH = join(DATA_DIR, 'audit.jsonl');
export const LOG_PATH = join(DATA_DIR, 'plugin.log');

/**
 * Where DSH keeps its state on this machine.
 *
 * `DSH_HOME` first, because that is the variable the Host itself reads and it was
 * already set to a real path here (`C:\\Users\\<name>\\.dsh`). Spelling
 * `%USERPROFILE%\\.dsh` instead meant the plugin guarded a folder that exists on the
 * author's machine and not necessarily anywhere else — a portable install, a second
 * account, or `.dsh` moved to another drive would all get a gate protecting nothing.
 *
 * The `%USERPROFILE%` fallback stays for a Host that predates the variable, and
 * because a literal spelling survives being copied between machines unchanged.
 */
const FALLBACK_HOME = '%USERPROFILE%\\.dsh';
const DSH_HOME =
  typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME.trim()
    : FALLBACK_HOME;

/**
 * The same place written the way a config file can re-expand it.
 *
 * A literal `C:\\Users\\<name>` in `config.json` is a path on one machine; a
 * `%USERPROFILE%` spelling is a path on every machine where that variable exists.
 * So the portable spelling is kept whenever it resolves to where DSH actually lives,
 * and only replaced when it does not — a moved `.dsh`, a second account, a portable
 * install. Both answers agree on this machine, which is what the tests pin.
 */
const PORTABLE_HOME = '%USERPROFILE%\\.dsh';
const agreesWithPortable = pathKey(expandVars(PORTABLE_HOME)) === pathKey(DSH_HOME);
const DSH_ROOT = agreesWithPortable ? PORTABLE_HOME : DSH_HOME;
/** The profile tree that `plugin_manager` writes into. */
const PROFILE_ROOT = agreesWithPortable ? `${PORTABLE_HOME}\\profiles` : join(DSH_HOME, 'profiles');

/** 只读档每轮默认最多 5 分钟（秒）。 */
export const DEFAULT_READ_LIMIT_SEC = 300;
/** 执行档每轮默认最多 15 分钟（秒）。 */
export const DEFAULT_EXEC_LIMIT_SEC = 900;
/** 咨询态（问句 / 只读语气）每轮默认最多 3 分钟（秒）。 */
export const DEFAULT_CONSULT_LIMIT_SEC = 180;
/** 面板「允许安装」一次的有效期：一天（毫秒），过期要再授权。 */
export const INSTALL_ALLOW_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * 按档位的时长上限。不再有预算预设：只有 read / exec 两个秒数，面板可直接改；
 * full 档恒为不限制（0 表示不限，仅内部读取用，不写进配置）。
 *
 * autonomousTools 是后台自主工具前缀（如记忆整理 dream），它们不属于
 * "一轮人问人答"的计时/限流范围，命中时跳过时长闸；path/install 闸仍然生效。
 */
export function defaultTimeLimitConfig() {
  return {
    consultSec: DEFAULT_CONSULT_LIMIT_SEC,
    readSec: DEFAULT_READ_LIMIT_SEC,
    execSec: DEFAULT_EXEC_LIMIT_SEC,
    autonomousTools: ['memory_'],
    installAllow: [],
  };
}

/**
 * The default configuration.
 *
 * `dryRun` starts true on purpose: the first week is for reading the ledger, not
 * for trusting the rules. `models.allowed` starts empty, which refuses every
 * conversation call until the user ticks a model in the panel.
 */
export function defaultConfig() {
  return {
    version: 1,
    dryRun: true,
    mode: {
      global: 'read',
      workspaces: {},
    },
    models: {
      allowed: [],
    },
    hosts: {
      // Empty on purpose. The two names that used to be here were this machine's
      // providers, so every other install shipped a gate whose paid-host rule
      // guarded two strangers' domains and nothing of its owner's. The panel asks
      // for them on first open instead, and `hosts` is editable from there.
      blocked: [],
    },
    paths: {
      switchGuard: [CONFIG_PATH, STATE_PATH, AUDIT_PATH],
      // The folder those three files live in. Without it, `Remove-Item -Recurse`
      // on the folder deleted the lock in full mode: the folder itself was only
      // `protectedRoots`, and `protectedRoots` is free in full. Measured 2026-12-06.
      guardTrees: [DATA_DIR],
      vault: [PROFILE_ROOT],
      protectedRoots: [DSH_ROOT],
      // File names a recursive pattern can name without spelling a folder. Without
      // these, `ops_replace{glob: '**/cordis.patch.yml'}` walked past the folder
      // check in exec mode: a pattern that names only a file has no segment to match.
      // Kept to names that only exist in the DSH tree — `package.json` is everywhere,
      // and guarding it would refuse ordinary project work in exec mode.
      guardNames: ['cordis.patch.yml', 'cordis.yml'],
      // Files whose *contents* must not be read below full mode. Different question
      // from "may I write there": `read` mode also allows `web_fetch`, so reading an
      // API key in read mode is the first half of sending it out. Measured 2026-12-07:
      // read mode allowed reading both of these, and `.credentials.yaml` is plain text.
      secrets: [join(DSH_ROOT, '.credentials.yaml'), CONFIG_PATH, STATE_PATH],
    },
    limits: {
      sameHostCooldownSec: 30,
      scriptScanLines: 200,
    },
    // Names the owner classified by hand in the panel: `read` or `exec`, exactly.
    // Nothing else reads this. It is what makes a newly installed plugin's tools
    // manageable without editing `classify.mjs` — the panel lists what the Host can
    // actually see and lets the owner say which of them only read.
    tools: {
      readonly: {},
    },
    timeLimit: defaultTimeLimitConfig(),
    // Todo reminder: how many steps since the last `todo_write` before the panel
    // says "已 N 步未更新". Observation only — the plugin never advances a todo.
    todo: { interval: TODO_DEFAULT_INTERVAL },
  };
}

/** A blank state file. */
export function defaultState() {
  return { version: 1, sessions: {} };
}

/**
 * Fill in keys a hand-edited config may have dropped.
 * @param raw - whatever was on disk.
 * @returns a config with every key present; unknown keys are preserved.
 */
export function mergeConfig(raw) {
  const base = defaultConfig();
  if (raw === null || typeof raw !== 'object') return base;
  const { budget: legacyBudget, ...rest } = raw;
  return {
    ...base,
    ...rest,
    version: 1,
    mode: {
      ...base.mode,
      ...(raw.mode ?? {}),
      workspaces: { ...(raw.mode?.workspaces ?? {}) },
    },
    models: { ...base.models, ...(raw.models ?? {}), allowed: arrayOf(raw.models?.allowed) },
    hosts: { ...base.hosts, ...(raw.hosts ?? {}), blocked: arrayOf(raw.hosts?.blocked) },
    paths: {
      ...base.paths,
      ...(raw.paths ?? {}),
      switchGuard: arrayOf(raw.paths?.switchGuard, base.paths.switchGuard),
      guardTrees: arrayOf(raw.paths?.guardTrees, base.paths.guardTrees),
      vault: arrayOf(raw.paths?.vault, base.paths.vault),
      protectedRoots: arrayOf(raw.paths?.protectedRoots, base.paths.protectedRoots),
      guardNames: arrayOf(raw.paths?.guardNames, base.paths.guardNames),
      secrets: arrayOf(raw.paths?.secrets, base.paths.secrets),
    },
    limits: { ...base.limits, ...(raw.limits ?? {}) },
    tools: { readonly: statedNames(raw.tools?.readonly) },
    timeLimit: mergeTimeLimit(raw.timeLimit, raw.budget),
    todo: { interval: positiveInt(raw.todo?.interval, TODO_DEFAULT_INTERVAL) },
    dryRun: raw.dryRun !== false,
  };
}

/**
 * Fill a hand-edited time-limit config with defaults. An invalid number falls back
 * to the documented default (fail-closed), never to "unlimited" or "zero".
 *
 * `legacy` is the old `budget` block: a config written by an older version keeps
 * its autonomous tool prefixes when the new block is absent, then the old block
 * stops being read.
 */
function mergeTimeLimit(raw, legacy) {
  const base = defaultTimeLimitConfig();
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  return {
    consultSec: positiveInt(source?.consultSec, base.consultSec),
    readSec: positiveInt(source?.readSec, base.readSec),
    execSec: positiveInt(source?.execSec, base.execSec),
    autonomousTools: arrayOf(
      source?.autonomousTools ?? legacy?.autonomousTools,
      base.autonomousTools,
    ),
    installAllow: installAllowEntries(source?.installAllow ?? legacy?.installAllow),
  };
}

/**
 * The panel's 24-hour install allow list: `{ name, expiresAt }` entries.
 * A malformed entry is dropped — the list only ever shortens permission, never
 * widens it by guessing what a broken value meant.
 */
function installAllowEntries(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    const expiresAt = Number(item.expiresAt);
    if (name === '' || !Number.isFinite(expiresAt) || expiresAt <= 0) continue;
    out.push({ name, expiresAt: Math.floor(expiresAt) });
  }
  return out;
}

/** A finite positive integer, or the fallback. */
function positiveInt(value, fallback) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

/**
 * Keep only the two answers the classifier understands.
 *
 * A hand-edited config is the one place where a third answer could be invented, and
 * an invented answer must not become "allow": anything that is not exactly `read` or
 * `exec` is dropped, so the name falls back to the tables.
 *
 * @param value - whatever `tools.readonly` held.
 * @returns name -> `read` | `exec`.
 */
function statedNames(value) {
  const out = {};
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [name, stated] of Object.entries(value)) {
    if (typeof name !== 'string' || name.trim() === '') continue;
    if (stated === 'read' || stated === 'exec') out[name] = stated;
  }
  return out;
}

/**
 * @param value - a candidate list.
 * @param fallback - used when the candidate is absent entirely.
 * @returns the candidate when it is an array of strings, else the fallback.
 */
function arrayOf(value, fallback = []) {
  if (!Array.isArray(value)) return [...fallback];
  return value.filter((item) => typeof item === 'string' && item.trim() !== '');
}
