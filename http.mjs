/**
 * The panel's API, over HTTP.
 *
 * Every rule in here is a rule about *what the panel may change*, not about the
 * gate: the gate reads `config` and `state` from memory, and these two handlers are
 * the only ways those files may be rewritten from outside. So this file is where a
 * mistake becomes a privilege: a route that let the request name the file, or that
 * merged a patch blindly, would let a page in a browser tab widen the allow-list.
 *
 * Shape: `handle` is pure — it takes a described request and returns a status and a
 * body. `createHandler` is the Node adapter and the only code that touches
 * `req`/`res`. That split is what makes every rule below testable without a server.
 */
import { resolveMode, withWorkspaceMode, workspaceEntry, workspaceKey } from './scope.mjs';
import { hasAnyEntry } from './models.mjs';
import { applySwitch, viewOf } from './switch.mjs';
import { BUDGET_PRESETS, MODE_PRESETS, defaultBudgetConfig } from './defaults.mjs';
import { BUDGET_FIELDS } from './budget.mjs';

/** Everything the panel talks to. */
export const BASE_PATH = '/dsh-turnguard/api';

/** Custom header a state-changing ops POST must carry; a cross-site form cannot set it. */
export const CONTROL_HEADER = 'x-dsh-turnguard-control';
/** The exact word a temp-cleanup delete must carry. */
export const CLEANUP_CONFIRM = '确认清理';
/** The exact word an archived-session delete must carry (kept in sync with the module). */
export const DELETE_CONFIRM = '确认删除';

/** The most body a request may carry. Every body here is three short fields. */
const BODY_LIMIT = 64 * 1024;
/** Archived/temp listings carry more rows, but still bounded. */
const LIST_BODY_LIMIT = 256 * 1024;

/**
 * The limit keys the gate actually reads.
 *
 * Anything else arriving in a `limits` patch is reported back as ignored rather
 * than stored: a field nobody reads is worse than a missing field, because it looks
 * like it does something.
 */
const LIMIT_KEYS = new Set(['sameHostCooldownSec', 'scriptScanLines']);

/**
 * Is this socket one we are willing to believe?
 *
 * Loopback only. The Host binds loopback by default, but a check here means a
 * future change to that default does not quietly expose the switch to a network: on
 * a shared machine, "anyone who can reach the port" would otherwise be a second
 * person who can lift the gate.
 *
 * @param address - `req.socket.remoteAddress`.
 */
export function isLoopback(address) {
  const text = String(address ?? '');
  return text === '127.0.0.1' || text === '::1' || text === '::ffff:127.0.0.1';
}

/**
 * Does the `Host` header name a server we answer for?
 *
 * This is not authentication and is not pretending to be. It stops the one browser
 * attack that does not need to read a response: a page on another site posting a
 * form to `127.0.0.1`. Such a request arrives with that page's own name in `Host`,
 * because that is where the browser thought it was sending it. Refusing a foreign
 * `Host` is therefore cheap and catches the whole class.
 *
 * @param header - `req.headers.host`.
 * @param allowedHosts - `host:port` strings this server answers for.
 */
export function hostAccepted(header, allowedHosts) {
  const name = String(header ?? '').toLowerCase();
  if (name === '') return false;
  for (const allowed of Array.isArray(allowedHosts) ? allowedHosts : []) {
    if (String(allowed).toLowerCase() === name) return true;
  }
  // The loopback spellings, because the origin string may have used a different one
  // than the request did — `localhost:1234` and `127.0.0.1:1234` are one server.
  const host = name.startsWith('[') ? name.slice(0, name.indexOf(']') + 1) : name.split(':')[0];
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
}

/**
 * Read and parse a request body, with a ceiling.
 *
 * @param req - the Node request.
 * @param limit - maximum body bytes (defaults to BODY_LIMIT).
 * @returns the object, or null when absent, oversized, or not an object.
 */
export async function readJsonBody(req, limit = BODY_LIMIT) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) return null;
    chunks.push(chunk);
  }
  if (size === 0) return null;
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** @param value - candidate. @returns it when it is one of the three modes. */
function asMode(value) {
  return value === 'read' || value === 'exec' || value === 'full' ? value : undefined;
}

/**
 * @param value - candidate.
 * @returns a cleaned list of non-empty strings, or undefined when not a list.
 */
function asList(value) {
  if (!Array.isArray(value)) return undefined;
  return value.map((item) => String(item ?? '').trim()).filter((item) => item !== '');
}

/**
 * The whole picture the panel renders.
 *
 * `effective` and `source` answer the only question that matters while looking at
 * three levels of settings: which one is actually in force. The panel shows that on
 * hover rather than in the layout, because it is something you check once, not a
 * number you watch.
 *
 * @param api - see {@link panelApi}.
 * @param query - `{ session, cwd }` from the URL.
 */
export function stateView(api, query) {
  const sessionId = String(query?.session ?? '');
  const cwd = String(query?.cwd ?? '');
  const state = api.state();
  const config = api.config();
  const resolved = resolveMode(state, config, sessionId, cwd);
  const view = viewOf(state, resolved, sessionId);
  return {
    ok: true,
    dryRun: config.dryRun === true,
    global: config.mode?.global ?? 'read',
    // The workspace this request speaks for, spelled the way the config already
    // spells it when it is there. The panel highlights that row and edits that row; if
    // it had to re-derive the spelling itself, `c:\w` and `C:\w` would look like two
    // unrelated directories and a click would land on a row nobody displays.
    workspace: workspaceEntry(config, cwd) ?? workspaceKey(cwd),
    workspaces: { ...(config.mode?.workspaces ?? {}) },
    session: { id: sessionId, ...view },
    effective: resolved.mode,
    source: resolved.source,
    key: resolved.key ?? null,
    cooldownSec: Number(config.limits?.sameHostCooldownSec ?? 0),
    scriptScanLines: Number(config.limits?.scriptScanLines ?? 0),
    counts: {
      models: Array.isArray(config.models?.allowed) ? config.models.allowed.length : 0,
      hosts: Array.isArray(config.hosts?.blocked) ? config.hosts.blocked.length : 0,
    },
  };
}

/**
 * The budget picture the panel renders.
 *
 * The record itself is normalised by the plugin's `budget()` outlet, so this layer
 * never guesses at a missing or malformed record — it only turns the remaining
 * headroom into the alerts a person needs to see. An alert is a limit that is still
 * configured (> 0) but has run out (remaining === 0): the next tool call of that
 * kind is exactly what the gate refuses. A limit of 0 is "not in use", not "used
 * up", and must not raise a red bar.
 *
 * @param api - see {@link panelApi}.
 * @param query - `{ session }` from the URL.
 */
export function budgetView(api, query) {
  const sessionId = String(query?.session ?? '');
  const data = api.budget(sessionId);
  const limits = data?.limits ?? {};
  const remaining = data?.remaining ?? {};
  const alerts = [];
  if (Number(limits.totalSec) > 0 && Number(remaining.timeSec) === 0) alerts.push('timeSec');
  if (Number(limits.steps) > 0 && Number(remaining.steps) === 0) alerts.push('steps');
  if (Number(limits.readonlyCap) > 0 && Number(remaining.readonlySteps) === 0) alerts.push('readonlySteps');
  if (Number(limits.outputGoal) > 0 && Number(remaining.outputFiles) === 0) alerts.push('outputFiles');
  // The second level of the switch needs three facts the budget record alone does
  // not carry: which mode is in force (decides which presets are offered), the
  // documented numbers for each preset (to restore defaults), and the list this mode
  // offers. Sending them here keeps the client a pure renderer — it never re-derives
  // "read has no long preset" and so cannot disagree with the gate.
  const config = api.config();
  const resolved = resolveMode(api.state(), config, sessionId, String(query?.cwd ?? ''));
  const mode = resolved.mode;
  return {
    ok: true,
    session: sessionId,
    ...data,
    alerts,
    mode,
    presets: config.budget?.presets ?? defaultBudgetConfig().presets,
    offered: MODE_PRESETS[mode] ?? [],
  };
}

/**
 * The todo reminder view. Thin pass-through: the observation itself lives in the
 * plugin's in-memory state, and this only normalises it for the panel. Read-only —
 * there is deliberately no route that writes a todo or its counter.
 *
 * @param api - see {@link panelApi}.
 * @param query - `{ session }` from the URL.
 */
export function todoView(api, query) {
  const sessionId = String(query?.session ?? '');
  const data = api.todo(sessionId);
  return {
    ok: true,
    session: sessionId,
    steps: Number(data?.steps ?? 0),
    interval: Number(data?.interval ?? 0),
    stale: data?.stale === true,
  };
}

/**
 * The second level of the switch: a preset chosen under a mode.
 *
 * Two rules keep this write honest:
 *   1. the preset must be one that mode offers — `read` never gets `long`, because a
 *      forty-minute consult is the failure the gate exists to stop. A request that
 *      names `long` under `read` is refused, not silently downgraded.
 *   2. every number is checked as a positive integer; a bad one is reported as
 *      ignored and the preset default stands. A string "60" must never become a
 *      different limit than the one shown in the panel.
 *
 * When `custom` is false the five numbers are ignored entirely and the preset's
 * documented defaults are written — this is the "点预设恢复默认" behaviour.
 *
 * @param api - see {@link panelApi}.
 * @param body - `{ session, mode, preset, custom?, limits? }`.
 */
export function applyPreset(api, body) {
  const sessionId = String(body?.session ?? '');
  if (sessionId === '') return { status: 400, body: { ok: false, message: '选预设要带对话 id。' } };
  const mode = String(body?.mode ?? '');
  const offered = MODE_PRESETS[mode];
  if (offered === undefined) return { status: 400, body: { ok: false, message: '档位只能是 read、exec 或 full。' } };
  const preset = String(body?.preset ?? '');
  if (!BUDGET_PRESETS.includes(preset)) {
    return { status: 400, body: { ok: false, message: '预设只能是 quick、standard 或 long。' } };
  }
  if (!offered.includes(preset)) {
    return { status: 400, body: { ok: false, message: `${mode} 档不提供 ${preset} 预设。` } };
  }

  const custom = body?.custom === true;
  const ignored = [];
  const limits = {};
  if (custom) {
    for (const field of BUDGET_FIELDS) {
      if (body?.limits?.[field] === undefined) continue;
      const value = Number(body.limits[field]);
      if (Number.isFinite(value) && value > 0) limits[field] = Math.floor(value);
      else ignored.push(`limits.${field}`);
    }
  }

  const view = api.applyPreset(sessionId, preset, custom, limits);
  return { status: 200, body: { ok: true, session: sessionId, mode, preset, custom, ...view, ignored } };
}

/**
 * Change one level.
 *
 * The reply describes what happened, not what was asked: a change made mid-turn
 * comes back as `next-turn`, and the panel says so instead of showing a mode that is
 * not in force yet. A switch that silently took effect would be worse than one that
 * waits — the model would be judged by a rule the person believes they already set.
 *
 * @param api - see {@link panelApi}.
 * @param body - `{ scope, key, mode, inTurn }`.
 */
export function changeMode(api, body) {
  const scope = String(body?.scope ?? '');
  const mode = asMode(body?.mode);
  if (mode === undefined) {
    return { status: 400, body: { ok: false, message: '档位只能是 read、exec 或 full。' } };
  }
  const config = api.config();
  const state = api.state();

  if (scope === 'global') {
    api.saveConfig({ ...config, mode: { ...(config.mode ?? {}), global: mode } });
    return { status: 200, body: { ok: true, scope, mode, applied: 'now' } };
  }

  if (scope === 'workspace') {
    const key = String(body?.key ?? '');
    if (key === '') return { status: 400, body: { ok: false, message: '改工作区档位要带 key。' } };
    // `withWorkspaceMode` normalises the spelling and drops any other entry that
    // pointed at the same folder. Writing the key straight into the object would let
    // `c:\w` and `C:\w` coexist as two entries for one directory, and then which one
    // the resolver honours depends on object order — a setting that appears to revert.
    api.saveConfig(withWorkspaceMode(config, key, mode));
    return { status: 200, body: { ok: true, scope, key, mode, applied: 'now' } };
  }

  if (scope === 'session') {
    const key = String(body?.key ?? '');
    if (key === '') return { status: 400, body: { ok: false, message: '改对话档位要带 key。' } };
    const result = applySwitch(state, key, mode, body?.inTurn === true, Date.now());
    if (result.applied === 'ignored') {
      return { status: 400, body: { ok: false, message: '没认出这个档位或对话。' } };
    }
    api.saveState(result.state);
    return { status: 200, body: { ok: true, scope, key, mode, applied: result.applied } };
  }

  return { status: 400, body: { ok: false, message: 'scope 只能是 global、workspace 或 session。' } };
}

/**
 * Write back the parts of the config the panel edits.
 *
 * Field by field rather than a blind merge, and this is the important part: a patch
 * that arrives with `dryRun: "false"` must not be stored, because the gate compares
 * against `true` and a string would read as off. Unknown fields are reported rather
 * than dropped silently — a typo in a checkbox name should look like a typo, not
 * like a setting that had no effect.
 *
 * `paths` is deliberately *not* editable here. The three path lists are the lock, and
 * a panel that can rewrite the lock is a panel that can pick it.
 *
 * @param api - see {@link panelApi}.
 * @param patch - `{ models?, hosts?, limits?, budget?, dryRun? }`.
 */
export function patchConfig(api, patch) {
  const config = api.config();
  const next = { ...config };
  const changed = [];
  const ignored = [];
  // Only set when the whole classification table was wiped, so the response can say how
  // much went. See the `tools.readonly` branch below.
  let clearedCount = 0;

  if (patch?.models !== undefined) {
    const list = asList(patch.models?.allowed);
    if (list === undefined) ignored.push('models.allowed');
    else {
      next.models = { ...(config.models ?? {}), allowed: list };
      changed.push('models.allowed');
    }
  }

  if (patch?.hosts !== undefined) {
    const list = asList(patch.hosts?.blocked);
    if (list === undefined) ignored.push('hosts.blocked');
    else {
      next.hosts = { ...(config.hosts ?? {}), blocked: list.map((host) => host.toLowerCase()) };
      changed.push('hosts.blocked');
    }
  }

  if (patch?.limits !== undefined) {
    const limits = { ...(config.limits ?? {}) };
    for (const [key, raw] of Object.entries(patch.limits ?? {})) {
      // Two keys are read by the code and nothing else is. Accepting arbitrary ones
      // was harmless today and misleading tomorrow: `config.json` grows fields no
      // one reads, and the next person to open the file believes they do something.
      // Measured 2026-12-07: `limits.whatever` was written and reported as changed.
      if (!LIMIT_KEYS.has(key)) {
        ignored.push(`limits.${key}`);
        continue;
      }
      const value = Number(raw);
      if (!Number.isFinite(value) || value < 0) {
        ignored.push(`limits.${key}`);
        continue;
      }
      limits[key] = Math.floor(value);
      changed.push(`limits.${key}`);
    }
    next.limits = limits;
  }

  if (patch?.dryRun !== undefined) {
    if (typeof patch.dryRun !== 'boolean') ignored.push('dryRun');
    else if (patch.dryRun === false && !hasAnyEntry(next.models?.allowed)) {
      // Arming the gate with an empty model list is not a setting, it is a blackout:
      // every request would be refused, including the title and the compaction the
      // host needs to keep the conversation alive. The list is checked *after* this
      // patch is applied, so ticking a model and switching on in one request works.
      return {
        status: 400,
        body: {
          ok: false,
          message: '模型白名单是空的，现在正式启用会把所有模型调用一起拒掉。先勾至少一个模型。',
          ignored: [...ignored, 'dryRun'],
        },
      };
    } else {
      next.dryRun = patch.dryRun;
      changed.push('dryRun');
    }
  }

  if (patch?.budget !== undefined) {
    // The budget is the one setting that can *tighten* the gate, so every number is
    // checked as a positive integer and every preset name is checked against the
    // three known ones. A bad value is reported as ignored, never stored: a string
    // "60" or a negative would read as a different limit than the one shown here.
    const budget = { ...(config.budget ?? defaultBudgetConfig()) };
    const presets = { ...(budget.presets ?? {}) };
    let presetChanged = false;
    if (patch.budget.defaultPreset !== undefined) {
      if (BUDGET_PRESETS.includes(patch.budget.defaultPreset)) {
        budget.defaultPreset = patch.budget.defaultPreset;
        changed.push('budget.defaultPreset');
      } else ignored.push('budget.defaultPreset');
    }
    if (patch.budget.firstResponseSec !== undefined) {
      const value = Number(patch.budget.firstResponseSec);
      if (Number.isFinite(value) && value > 0) {
        budget.firstResponseSec = Math.floor(value);
        changed.push('budget.firstResponseSec');
      } else ignored.push('budget.firstResponseSec');
    }
    // The consult gate is an on/off switch, so a boolean is the only accepted
    // shape. A string "false" would be truthy in JS and silently leave the
    // gate on while the panel showed it off — report it, never store it.
    if (patch.budget.consultEnabled !== undefined) {
      if (typeof patch.budget.consultEnabled === 'boolean') {
        budget.consultEnabled = patch.budget.consultEnabled;
        changed.push('budget.consultEnabled');
      } else ignored.push('budget.consultEnabled');
    }
    // Autonomous tool prefixes: accepts an array of non-empty strings. An empty
    // array is a real instruction ("exclude nothing"), so it is stored.
    if (patch.budget.autonomousTools !== undefined) {
      if (Array.isArray(patch.budget.autonomousTools) && patch.budget.autonomousTools.every((v) => typeof v === 'string')) {
        budget.autonomousTools = patch.budget.autonomousTools.filter((v) => v.trim() !== '');
        changed.push('budget.autonomousTools');
      } else ignored.push('budget.autonomousTools');
    }
    const BUDGET_FIELDS = ['totalSec', 'firstDraftSec', 'steps', 'readonlyCap', 'outputGoal'];
    // A preset name that is not one of the three is reported, never stored: a typo
    // like `budget.presets.forever` must not look like a setting that took effect.
    for (const name of Object.keys(patch.budget.presets ?? {})) {
      if (!BUDGET_PRESETS.includes(name)) ignored.push(`budget.presets.${name}`);
    }
    for (const name of BUDGET_PRESETS) {
      const raw = patch.budget.presets?.[name];
      if (raw === undefined) continue;
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        ignored.push(`budget.presets.${name}`);
        continue;
      }
      const merged = { ...(presets[name] ?? {}) };
      for (const field of BUDGET_FIELDS) {
        if (raw[field] === undefined) continue;
        const value = Number(raw[field]);
        if (Number.isFinite(value) && value > 0) {
          merged[field] = Math.floor(value);
          changed.push(`budget.presets.${name}.${field}`);
        } else ignored.push(`budget.presets.${name}.${field}`);
      }
      presets[name] = merged;
      presetChanged = true;
    }
    if (presetChanged) budget.presets = presets;
    next.budget = budget;
  }

  if (patch?.paths !== undefined) ignored.push('paths');

  if (patch?.tools !== undefined) {
    const stated = patch.tools?.readonly;
    if (stated === null || typeof stated !== 'object' || Array.isArray(stated)) {
      ignored.push('tools.readonly');
    } else {
      // Only the two answers are stored, and a name is stored by name — never a
      // prefix or a wildcard. This is the one setting that can widen `read`, so it is
      // the one setting that may not be expressed as a pattern.
      const readonly = {};
      for (const [name, value] of Object.entries(stated)) {
        const clean = String(name ?? '').trim();
        if (clean === '' || (value !== 'read' && value !== 'exec')) {
          ignored.push(`tools.readonly.${clean === '' ? '?' : clean}`);
          continue;
        }
        readonly[clean] = value;
      }
      // An empty object is a real instruction: "forget every exception and go back to
      // the tables". A non-empty one that produced nothing is not — it is a typo, and
      // writing it would silently wipe the table the person was trying to edit.
      if (Object.keys(stated).length === 0 || Object.keys(readonly).length > 0) {
        // The answer says how many entries disappeared. On 2026-12-07 I sent `{}` as a
        // probe and 159 entries went with it; the response said only that the field had
        // been written, which is true and useless. A destructive write should report its
        // own size.
        const cleared = Object.keys(config.tools?.readonly ?? {}).length;
        next.tools = { ...(config.tools ?? {}), readonly };
        changed.push('tools.readonly');
        if (Object.keys(readonly).length === 0 && cleared > 0) clearedCount = cleared;
      }
    }
  }

  if (changed.length === 0) {
    return { status: 400, body: { ok: false, message: '没有可写的字段。', ignored } };
  }

  api.saveConfig(next);
  return {
    status: 200,
    body: { ok: true, changed, ignored, dryRun: next.dryRun === true, ...(clearedCount > 0 ? { cleared: clearedCount } : {}) },
  };
}

/**
 * One request, one answer.
 *
 * @param request - `{ method, path, query, body }`.
 * @param api - see {@link panelApi}.
 * @returns `{ status, body }`.
 */
export async function handle(request, api) {
  const method = String(request?.method ?? 'GET').toUpperCase();
  const path = String(request?.path ?? '');

  if (path === `${BASE_PATH}/state`) {
    if (method !== 'GET') return { status: 405, body: { ok: false, message: '这个地址只接受 GET。' } };
    return { status: 200, body: stateView(api, request?.query) };
  }

  if (path === `${BASE_PATH}/budget`) {
    if (method !== 'GET') return { status: 405, body: { ok: false, message: '这个地址只接受 GET。' } };
    return { status: 200, body: budgetView(api, request?.query) };
  }

  if (path === `${BASE_PATH}/todo`) {
    if (method !== 'GET') return { status: 405, body: { ok: false, message: '这个地址只接受 GET。' } };
    return { status: 200, body: todoView(api, request?.query) };
  }

  if (path === `${BASE_PATH}/mode`) {
    if (method !== 'POST') return { status: 405, body: { ok: false, message: '这个地址只接受 POST。' } };
    return changeMode(api, request?.body);
  }

  if (path === `${BASE_PATH}/preset`) {
    if (method !== 'POST') return { status: 405, body: { ok: false, message: '这个地址只接受 POST。' } };
    return applyPreset(api, request?.body);
  }

  if (path === `${BASE_PATH}/catalog`) {
    if (method !== 'GET') return { status: 405, body: { ok: false, message: '这个地址只接受 GET。' } };
    return { status: 200, body: { ok: true, ...(await api.catalog()) } };
  }

  if (path === `${BASE_PATH}/config`) {
    if (method === 'GET') return { status: 200, body: { ok: true, config: api.config() } };
    if (method === 'POST') return patchConfig(api, request?.body);
    return { status: 405, body: { ok: false, message: '这个地址只接受 GET 或 POST。' } };
  }

  if (path === `${BASE_PATH}/ledger`) {
    if (method !== 'GET') return { status: 405, body: { ok: false, message: '这个地址只接受 GET。' } };
    const wanted = Number(request?.query?.limit);
    const limit = Number.isFinite(wanted) && wanted > 0 ? Math.min(Math.floor(wanted), 500) : 200;
    const tail = api.ledger(limit);
    return { status: 200, body: { ok: true, ...tail } };
  }

  if (path === `${BASE_PATH}/tools`) {
    if (method !== 'GET') return { status: 405, body: { ok: false, message: '这个地址只接受 GET。' } };
    return { status: 200, body: { ok: true, ...(await api.tools()) } };
  }

  // ---- Desktop operations (control header required for every write) --------
  const hasControl = (request?.headers?.[CONTROL_HEADER] ?? request?.headers?.[CONTROL_HEADER.toUpperCase()]) !== undefined;
  if (!hasControl && method === 'POST' && path.startsWith(`${BASE_PATH}/ops/`)) {
    return { status: 403, body: { ok: false, code: 'no-control-header', message: '缺少控制头，已拒绝。' } };
  }

  if (path === `${BASE_PATH}/ops/restart`) {
    if (method === 'GET') return { status: 200, body: api.restartPlan() };
    if (method !== 'POST') return { status: 405, body: { ok: false, message: '这个地址只接受 GET 或 POST。' } };
    return { status: 202, body: api.restart() };
  }

  if (path === `${BASE_PATH}/ops/shutdown`) {
    if (method !== 'POST') return { status: 405, body: { ok: false, message: '这个地址只接受 POST。' } };
    return { status: 202, body: api.shutdown() };
  }

  if (path === `${BASE_PATH}/ops/cookies`) {
    if (method === 'GET') return { status: 200, body: api.cookiesHealth() };
    if (method !== 'POST') return { status: 405, body: { ok: false, message: '这个地址只接受 GET 或 POST。' } };
    const action = String(request?.body?.action ?? 'measure');
    if (action === 'measure') return { status: 200, body: api.cookiesMeasure() };
    if (action === 'clear') return { status: 202, body: api.cookiesClear() };
    return { status: 400, body: { ok: false, code: 'bad-action', message: `未知操作：${action}` } };
  }

  if (path === `${BASE_PATH}/ops/cleanup`) {
    if (method === 'GET') return { status: 200, body: await api.cleanupScan() };
    if (method !== 'POST') return { status: 405, body: { ok: false, message: '这个地址只接受 GET 或 POST。' } };
    if (request?.body?.confirm !== CLEANUP_CONFIRM) {
      return { status: 400, body: { ok: false, code: 'no-confirm', message: `删除请求必须带 confirm="${CLEANUP_CONFIRM}"。` } };
    }
    const names = Array.isArray(request?.body?.names) ? request.body.names : [];
    if (names.length === 0) return { status: 400, body: { ok: false, code: 'no-names', message: '没有指定要删除的条目。' } };
    const tiers = Array.isArray(request?.body?.tiers) && request.body.tiers.length > 0 ? request.body.tiers : ['safe'];
    return { status: 200, body: await api.cleanupRemove(names, tiers) };
  }

  if (path === `${BASE_PATH}/ops/archived`) {
    if (method === 'GET') {
      const brief = String(request?.query?.brief ?? '') === '1';
      return { status: 200, body: await api.archivedScan(brief) };
    }
    if (method !== 'POST') return { status: 405, body: { ok: false, message: '这个地址只接受 GET 或 POST。' } };
    const ids = Array.isArray(request?.body?.ids) ? request.body.ids.filter((id) => typeof id === 'string' && id !== '') : [];
    if (ids.length === 0) return { status: 400, body: { ok: false, code: 'no-ids', message: '没有指定要处理的会话。' } };
    const action = String(request?.body?.action ?? '');
    if (action === 'unarchive') return { status: 200, body: await api.archivedUnarchive(ids) };
    if (action !== 'delete') {
      return { status: 400, body: { ok: false, code: 'bad-action', message: '未知操作，只支持 unarchive 和 delete。' } };
    }
    if (request?.body?.confirm !== DELETE_CONFIRM) {
      return { status: 400, body: { ok: false, code: 'no-confirm', message: `删除请求必须带 confirm="${DELETE_CONFIRM}"。` } };
    }
    return { status: 200, body: await api.archivedDelete(ids) };
  }

  return { status: 404, body: { ok: false, message: '没有这个地址。' } };
}

/**
 * Wrap {@link handle} as a Node request handler.
 *
 * @param options - `{ api, allowedHosts }`.
 * @returns `(req, res) => Promise<void>`.
 */
export function createHandler(options) {
  const { api, allowedHosts } = options;
  return async function handler(req, res) {
    const send = (status, body) => {
      const text = JSON.stringify(body);
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(text),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(text);
    };

    if (!isLoopback(req.socket?.remoteAddress)) return send(403, { ok: false, message: '只接受本机请求。' });
    if (!hostAccepted(req.headers?.host, allowedHosts)) return send(403, { ok: false, message: 'Host 不认识。' });

    let url;
    try {
      url = new URL(String(req.url ?? '/'), 'http://127.0.0.1');
    } catch {
      return send(400, { ok: false, message: '地址读不出来。' });
    }
    if (!url.pathname.startsWith(`${BASE_PATH}/`)) return send(404, { ok: false, message: '没有这个地址。' });

    let body = null;
    if (String(req.method ?? '').toUpperCase() === 'POST') {
      const limit = url.pathname.startsWith(`${BASE_PATH}/ops/`) ? LIST_BODY_LIMIT : BODY_LIMIT;
      body = await readJsonBody(req, limit);
      if (body === null) return send(400, { ok: false, message: '请求体不是 JSON，或太大了。' });
    }

    const query = Object.fromEntries(url.searchParams.entries());
    try {
      const result = await handle({ method: req.method, path: url.pathname, query, body, headers: req.headers }, api);
      return send(result.status, result.body);
    } catch (error) {
      // The panel failing must never look like the API agreeing.
      return send(500, { ok: false, message: `处理失败：${String(error?.message ?? error)}` });
    }
  };
}
