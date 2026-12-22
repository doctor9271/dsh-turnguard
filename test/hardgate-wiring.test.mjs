/**
 * The hard-gate slice, wired through the real Host hooks.
 *
 * hardgate.test.mjs tests the pure state machine and gate order. This suite tests
 * the seam: that `session/event` really files a user's own words into the budget,
 * that `tools/pre-execute` really consults it, and that a delegate reaches the
 * root's record rather than inventing its own. One bug this pins down: the gate
 * used to look up `rootSessionOf(root)` === '' while the event handler filed under
 * the real session id, so a live user's authorisation was never seen.
 *
 * Every path the plugin writes is redirected to a scratch folder before the module
 * graph is evaluated. Nothing here opens a socket or calls a provider.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRATCH = mkdtempSync(join(tmpdir(), 'turnguard-hardgate-wiring-'));
process.env.DSH_TURNGUARD_HOME = SCRATCH;

const {
  apply,
  applyConfig,
  applyState,
  applyBudgetState,
  getBudgetState,
  getTodoState,
  applyTodoState,
} = await import('../index.js');
const { reset } = await import('../snapshot.mjs');
const {
  AUDIT_PATH,
  BUDGET_PATH,
  CONFIG_PATH,
  LOG_PATH,
  STATE_PATH,
  defaultConfig,
  defaultState,
} = await import('../defaults.mjs');
const { freshSessionBudget } = await import('../budget.mjs');
const { applyUserMessage } = await import('../hardgate.mjs');

const SESSION = 'session-root';
const CWD = 'C:\\work';

/** Config that lets the *mode* allow writes, so only the hard gates can refuse. */
function execConfig(overrides = {}) {
  const base = defaultConfig();
  return {
    ...base,
    dryRun: false,
    mode: { global: 'exec', workspaces: {} },
    models: { allowed: [] },
    // Empty guard lists: a write/install in C:\work must not be stopped by an
    // unrelated path rule, otherwise this suite would pass for the wrong reason.
    paths: { switchGuard: [], guardTrees: [], vault: [], protectedRoots: [], guardNames: [], secrets: [] },
    ...overrides,
  };
}

function stubCtx() {
  const handlers = new Map();
  return {
    handlers,
    on(name, handler) {
      handlers.set(name, handler);
    },
    effect() {
      return () => {};
    },
    inject() {
      return () => {};
    },
    get() {
      return undefined;
    },
  };
}

/** Mount once with an exec mode and a clean budget, return the hook table. */
function mounted(overrides = {}) {
  const ctx = stubCtx();
  apply(ctx);
  applyConfig(execConfig(overrides));
  applyState(defaultState());
  applyBudgetState(undefined);
  reset();
  return ctx;
}

function turnHook(ctx) {
  return ctx.handlers.get('session/event');
}

function beginTurn(ctx, session = SESSION, turn = 1) {
  turnHook(ctx)({ id: session, header: { cwd: CWD } }, { type: 'turn/start', data: { turn } });
}

function userMessage(ctx, text, session = SESSION) {
  turnHook(ctx)({ id: session, header: { cwd: CWD } }, { type: 'user/message', data: { content: text } });
}

async function gate(ctx, name, args, agent = { id: SESSION }) {
  const handler = ctx.handlers.get('tools/pre-execute');
  let nextCalled = false;
  const decision = await handler({ name, arguments: args, agent }, () => {
    nextCalled = true;
  });
  return { decision, nextCalled };
}

// ---------------------------------------------------------------------------
// Isolation — the wiring layer must honour it too, not just the paths module.
// ---------------------------------------------------------------------------

test('the wired plugin writes only inside DSH_TURNGUARD_HOME', () => {
  mounted();
  for (const p of [CONFIG_PATH, STATE_PATH, BUDGET_PATH, AUDIT_PATH, LOG_PATH]) {
    assert.equal(p.startsWith(SCRATCH), true, `${p} escaped ${SCRATCH}`);
  }
});

// ---------------------------------------------------------------------------
// The user's own words are the only authorisation input.
// ---------------------------------------------------------------------------

test('a user message with an exec word and a named scope is filed into the budget', () => {
  const ctx = mounted();
  beginTurn(ctx);
  userMessage(ctx, '动手安装「lodash」');
  const rec = getBudgetState().sessions[SESSION];
  assert.ok(rec, 'the user message created a budget record under the real session id');
  assert.equal(rec.auth, 'exec');
  assert.deepEqual(rec.execScope, ['lodash']);
});

test('a question wins over an exec word and starts the first-response clock', () => {
  const ctx = mounted();
  beginTurn(ctx);
  userMessage(ctx, '能动手装个「lodash」吗？');
  const rec = getBudgetState().sessions[SESSION];
  assert.equal(rec.auth, 'consult');
  assert.notEqual(rec.questionAt, null);
});

test('a plain message resets a prior exec grant to consult', () => {
  const ctx = mounted();
  beginTurn(ctx);
  userMessage(ctx, '动手做「X」');
  assert.equal(getBudgetState().sessions[SESSION].auth, 'exec');
  userMessage(ctx, '这个怎么样');
  assert.equal(getBudgetState().sessions[SESSION].auth, 'consult');
});

// ---------------------------------------------------------------------------
// The gate actually reads the record — mode is a ceiling, not a grant.
// ---------------------------------------------------------------------------

test('an authorised install passes, an un-named one is denied by the install gate', async () => {
  const ctx = mounted();
  beginTurn(ctx);
  userMessage(ctx, '动手安装「lodash」');

  const named = await gate(ctx, 'pwsh', { command: 'npm install lodash' });
  assert.equal(named.nextCalled, true, 'a named install under an exec grant passes');

  const unnamed = await gate(ctx, 'pwsh', { command: 'npm install left-pad' });
  assert.equal(unnamed.nextCalled, false);
  assert.equal(unnamed.decision.kind, 'deny');
  assert.equal(unnamed.decision.info.code, 'gate:install');
});

test('a consult turn denies an install even though the mode permits writes', async () => {
  const ctx = mounted();
  beginTurn(ctx);
  userMessage(ctx, '这个能装吗？');
  const result = await gate(ctx, 'pwsh', { command: 'npm install lodash' });
  assert.equal(result.decision.kind, 'deny');
  assert.equal(result.decision.info.code, 'gate:install');
});

test('without a user message the mode decision stands (no record, no hard gate)', async () => {
  const ctx = mounted();
  beginTurn(ctx);
  // No user/message: budgetState has no record, so the install gate does not run
  // and exec mode allows the call. This is what keeps the mode regression table green.
  const result = await gate(ctx, 'pwsh', { command: 'npm install lodash' });
  assert.equal(result.nextCalled, true);
});

// ---------------------------------------------------------------------------
// Continuation and delegation share the root's record.
// ---------------------------------------------------------------------------

test('继续 renews the budget and restores the exec grant', async () => {
  const ctx = mounted();
  beginTurn(ctx);
  userMessage(ctx, '动手做「X」');
  // Spend one step through the real hook.
  await gate(ctx, 'read', { file_path: 'C:\\work\\a.txt' });
  assert.equal(getBudgetState().sessions[SESSION].used.steps, 1);

  userMessage(ctx, '继续');
  const rec = getBudgetState().sessions[SESSION];
  assert.equal(rec.auth, 'exec');
  assert.equal(rec.used.steps, 0, 'a renewal zeroes the spend counters');
  assert.equal(rec.used.renewals, 1);
});

test('a delegate reaches the root budget record, not an empty session of its own', async () => {
  const ctx = mounted();
  beginTurn(ctx);
  userMessage(ctx, '动手安装「lodash」');

  const child = {
    id: 'session-child',
    session: { header: { cwd: CWD, parentSession: SESSION } },
  };
  // rootSessionOf walks the header chain to SESSION; budgetKeyOf therefore finds
  // the record the root user message filed. Before the fix this looked under ''
  // and the delegate saw no authorisation at all.
  const named = await gate(ctx, 'pwsh', { command: 'npm install lodash' }, child);
  assert.equal(named.nextCalled, true, 'delegate inherits the root exec grant');

  const unnamed = await gate(ctx, 'pwsh', { command: 'npm install left-pad' }, child);
  assert.equal(unnamed.decision?.info?.code, 'gate:install', 'delegate inherits the scope too');
});

// ---------------------------------------------------------------------------
// The consult-only first-response line fails closed when there is no answer.
// ---------------------------------------------------------------------------

test('an unanswered consult question past the first-response line denies the next call', async () => {
  const ctx = mounted();
  beginTurn(ctx);
  const old = Date.now() - 200_000;
  // File a consult record whose question started long ago — the only way to age a
  // clock without sleeping. A model answer would set firstResponseAt and disarm it.
  const aged = applyUserMessage(undefined, '这个怎么弄？', execConfig(), old);
  applyBudgetState({ version: 1, sessions: { [SESSION]: aged } });

  const result = await gate(ctx, 'read', { file_path: 'C:\\work\\a.txt' });
  assert.equal(result.decision.kind, 'deny');
  assert.equal(result.decision.info.code, 'gate:first-response');
});

test('a first answer disarms the first-response line', async () => {
  const ctx = mounted();
  beginTurn(ctx);
  const old = Date.now() - 200_000;
  const aged = applyUserMessage(undefined, '这个怎么弄？', execConfig(), old);
  const answered = { ...aged, firstResponseAt: Date.now() - 190_000 };
  applyBudgetState({ version: 1, sessions: { [SESSION]: answered } });

  const result = await gate(ctx, 'read', { file_path: 'C:\\work\\a.txt' });
  assert.equal(result.nextCalled, true);
});

test('a consult record with no question stamp is not late', async () => {
  const ctx = mounted();
  beginTurn(ctx);
  const rec = { ...freshSessionBudget(execConfig(), 'standard', Date.now()), auth: 'consult', questionAt: null };
  applyBudgetState({ version: 1, sessions: { [SESSION]: rec } });

  const result = await gate(ctx, 'read', { file_path: 'C:\\work\\a.txt' });
  // No question mark means no first-response clock was ever started. The gate
  // must not deny at second zero — that broke ordinary non-question work and
  // the memory upkeep that runs without a user question.
  assert.equal(result.nextCalled, true);
  assert.equal(result.decision, undefined);
});

// ---------------------------------------------------------------------------
// Deny wording — the reason reaches the model, not just an internal code.
// ---------------------------------------------------------------------------

test('a hard-gate deny carries a human reason in the decision', async () => {
  const ctx = mounted();
  beginTurn(ctx);
  userMessage(ctx, '这个能装吗？');
  const result = await gate(ctx, 'pwsh', { command: 'npm install lodash' });
  assert.match(result.decision.reason, /执行闸门|安装/u);
  assert.match(result.decision.reason, /本轮内重复这一调用不会成功/u);
});

// ---------------------------------------------------------------------------
// Todo nudge — observed through the real `tools/pre-execute` hook, in memory only.
// ---------------------------------------------------------------------------

test('the gate hook observes tool calls as steps without touching the todo list', async () => {
  const ctx = mounted();
  beginTurn(ctx);
  applyTodoState(undefined);
  for (let i = 0; i < 3; i += 1) await gate(ctx, 'read', { file_path: 'C:\\work\\a.txt' });
  const state = getTodoState();
  assert.equal(state.sessions[SESSION].steps, 3, 'three read calls counted as three steps');
  // The observation is only a counter object — there is no todo list in it to advance.
  assert.deepEqual(Object.keys(state.sessions[SESSION]).sort(), ['steps', 'updatedAt']);
});

test('a todo_write call reaching the gate resets the observed counter', async () => {
  const ctx = mounted();
  beginTurn(ctx);
  applyTodoState(undefined);
  for (let i = 0; i < 4; i += 1) await gate(ctx, 'read', { file_path: 'C:\\work\\a.txt' });
  assert.equal(getTodoState().sessions[SESSION].steps, 4);
  // todo_write is a real tool name here; the observer must recognise it and reset.
  await gate(ctx, 'todo_write', { todos: [] });
  assert.equal(getTodoState().sessions[SESSION].steps, 0, 'the list was just updated');
});

test('a new turn resets the todo counter so the nudge does not follow a person', async () => {
  const ctx = mounted();
  beginTurn(ctx);
  applyTodoState(undefined);
  for (let i = 0; i < 6; i += 1) await gate(ctx, 'read', { file_path: 'C:\\work\\a.txt' });
  assert.equal(getTodoState().sessions[SESSION].steps, 6);
  beginTurn(ctx, SESSION, 2);
  assert.equal(getTodoState().sessions[SESSION].steps, 0, 'turn/start cleared it');
});

test('observing the todo nudge never changes a gate deny or allow', async () => {
  const ctx = mounted();
  beginTurn(ctx);
  userMessage(ctx, '这个能装吗？');
  applyTodoState(undefined);
  const result = await gate(ctx, 'pwsh', { command: 'npm install lodash' });
  assert.equal(result.decision.kind, 'deny', 'the hard gate still refuses');
  assert.equal(getTodoState().sessions[SESSION].steps, 1, 'the refused call was still observed as one step');
});
