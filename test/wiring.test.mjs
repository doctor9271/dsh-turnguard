/**
 * The seam where this plugin meets the Host.
 *
 * Every other suite tests a function. This one tests the *shape* of what the hooks
 * hand back, because that shape is where an honest implementation can still be
 * useless: this machine's `tools/pre-execute` turns `{kind:'ask'}` into an allow
 * (dsh-tools/lib/pipeline.js:619 is patched to fail open), so a gate that returns
 * `ask` here would be a gate that never fires. Only `{kind:'deny'}` stops a call.
 *
 * The stubs below stand in for the Cordis context. Nothing here runs a tool, opens a
 * socket, or starts a model.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Point the plugin's whole data directory at a throwaway folder *before* the module
// graph is evaluated — `defaults.mjs` reads this at import time. Driving the real
// `apply()` writes a refusal into the live ledger, and a test that dirties the record
// it is testing is worse than no test.
const SCRATCH = mkdtempSync(join(tmpdir(), 'turnguard-wiring-'));
process.env.DSH_TURNGUARD_HOME = SCRATCH;

const { apply, applyConfig, applyState } = await import('../index.js');
const { AUDIT_PATH, LOG_PATH, defaultConfig, defaultState } = await import('../defaults.mjs');
const { reset } = await import('../snapshot.mjs');

const HOME = 'C:\\Users\\14734';

test('the wiring suite never writes into the real data directory', () => {
  assert.equal(AUDIT_PATH.startsWith(SCRATCH), true, AUDIT_PATH);
  assert.equal(LOG_PATH.startsWith(SCRATCH), true, LOG_PATH);
});

/** A config with this machine's paths and the gate armed. */
function machineConfig(overrides = {}) {
  return {
    ...defaultConfig(),
    dryRun: false,
    models: { allowed: ['workbuddy/deepseek-v4.1-flash'] },
    paths: {
      switchGuard: [
        `${HOME}\\.dsh\\dsh-turnguard\\config.json`,
        `${HOME}\\.dsh\\dsh-turnguard\\state.json`,
        `${HOME}\\.dsh\\dsh-turnguard\\audit.jsonl`,
      ],
      vault: [`${HOME}\\.dsh\\profiles`],
      protectedRoots: [`${HOME}\\.dsh`],
    },
    ...overrides,
  };
}

/**
 * A Cordis context that records what was registered instead of wiring anything.
 * @returns the stub, with `handlers` keyed by hook name.
 */
function stubCtx() {
  const handlers = new Map();
  const options = new Map();
  const effects = [];
  const injections = [];
  return {
    handlers,
    options,
    effects,
    injections,
    on(name, handler, opts) {
      handlers.set(name, handler);
      options.set(name, opts ?? {});
    },
    effect(fn, label) {
      effects.push({ fn, label });
      return () => {};
    },
    inject(deps, callback) {
      injections.push({ deps, callback });
      return () => {};
    },
    get() {
      return undefined;
    },
  };
}

/** Mount the plugin once and hand back the hook table. */
function mounted() {
  const ctx = stubCtx();
  apply(ctx);
  applyConfig(machineConfig());
  applyState(defaultState());
  reset();
  return ctx;
}

/** Run the gate hook with a call the Host would have handed over. */
async function gate(ctx, name, args, sessionId = 'session-wiring', agent = undefined) {
  const handler = ctx.handlers.get('tools/pre-execute');
  let nextCalled = false;
  const decision = await handler({ name, arguments: args, agent: agent ?? { id: sessionId } }, () => {
    nextCalled = true;
  });
  return { decision, nextCalled };
}

test('the plugin registers exactly the three hooks it claims', () => {
  const ctx = mounted();
  assert.deepEqual([...ctx.handlers.keys()].sort(), ['llm/stream', 'session/event', 'tools/pre-execute']);
  // The panel is mounted through `inject`, so it must have asked for the server.
  assert.equal(ctx.injections.length, 1);
  assert.deepEqual(Array.from(ctx.injections[0].deps), ['webServer']);
});

test('every hook is registered global, so delegates enter it too', () => {
  // Measured on 2026-12-06, and the reason this assertion exists: a subagent ran
  // `curl https://api.deepseek.com/` and received a real 401 while the same command
  // from the root session was denied and written to the ledger. The Host fires
  // `tools/pre-execute` on a carrier scoped to `exec.agent`
  // (`dsh-tools/lib/pipeline.js:385`), so a bare `prepend` listener only sees calls
  // from its own tree. `global: true` is what makes a plugin's own tree the whole
  // app. Without it this gate protects exactly one conversation.
  const ctx = mounted();
  for (const name of ['llm/stream', 'session/event', 'tools/pre-execute']) {
    assert.equal(ctx.options.get(name)?.global, true, `${name} is not global`);
  }
});

test('a refused call is a deny, never an ask', async () => {
  // `ask` fails open on this machine. Asserting the literal is the only thing that
  // stops a future edit from "improving" the refusal into a prompt that does nothing.
  const ctx = mounted();
  const { decision, nextCalled } = await gate(ctx, 'pwsh', { command: 'git push' });

  assert.equal(nextCalled, false, 'a denied call must not reach the next handler');
  assert.equal(decision.kind, 'deny');
  assert.notEqual(decision.kind, 'ask');
  assert.equal(decision.info?.name, 'turnguard');
  assert.equal(decision.info?.code, 'mode:read');
  assert.match(decision.reason, /执行闸门/);
  assert.match(decision.reason, /本轮内重复这一调用不会成功/);
});

test('an allowed call passes through untouched', async () => {
  const ctx = mounted();
  const { decision, nextCalled } = await gate(ctx, 'read', { file_path: 'C:\\a.txt' });
  assert.equal(nextCalled, true);
  assert.equal(decision, undefined);
});

test('in dry run the gate reports and steps aside instead of denying', async () => {
  // The whole point of dry run: the same judgement, no refusal. If this ever returns
  // a deny, turning the gate on for the first time is no longer a reversible step.
  const ctx = mounted();
  applyConfig(machineConfig({ dryRun: true }));
  const { decision, nextCalled } = await gate(ctx, 'pwsh', { command: 'git push' });
  assert.equal(nextCalled, true);
  assert.equal(decision, undefined);
});

test('an unlisted model is stopped at the stream, before the provider is called', async () => {
  const ctx = mounted();
  const handler = ctx.handlers.get('llm/stream');
  let nextCalled = false;
  const stream = handler({ provider: 'dashscope', model: 'qwen-max', sessionId: 's' }, () => {
    nextCalled = true;
    return (async function* () {})();
  });

  assert.equal(nextCalled, false, 'the provider must not be reached');
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);

  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].type, 'finish');
  assert.equal(chunks[0].reason.kind, 'error');
  assert.equal(chunks[0].reason.failure.code, 'TURNGUARD_MODEL_REFUSED');
  assert.match(chunks[0].reason.failure.message, /dashscope\/qwen-max|模型/);
});

test('a listed model is streamed through, and housekeeping is never blocked', async () => {
  const ctx = mounted();
  const handler = ctx.handlers.get('llm/stream');

  let listedPassed = false;
  handler({ provider: 'workbuddy', model: 'deepseek-v4.1-flash', sessionId: 's' }, () => {
    listedPassed = true;
    return (async function* () {})();
  });
  assert.equal(listedPassed, true);

  // Compaction runs on whatever route the session already picked; refusing it would
  // end a long unattended run by running out of context instead of by a refusal.
  let backgroundPassed = false;
  handler({ provider: 'dashscope', model: 'qwen-max', purpose: 'compaction', sessionId: 's' }, () => {
    backgroundPassed = true;
    return (async function* () {})();
  });
  assert.equal(backgroundPassed, true);
});

test('the turn hook freezes a mode and the gate reads it', async () => {
  // The wiring that makes a mid-turn switch wait lives in this handler, so it gets
  // driven through the handler rather than through `beginTurn` directly.
  const ctx = mounted();
  const turnHook = ctx.handlers.get('session/event');

  turnHook({ id: 'session-wiring', header: { cwd: 'C:\\w' } }, { type: 'turn/start', data: { turn: 7 } });
  const { decision } = await gate(ctx, 'pwsh', { command: 'git push' });
  assert.equal(decision.kind, 'deny');

  // Nothing about the session changed except the turn ending: after it, the gate has
  // to take a fresh snapshot rather than reuse the frozen one forever.
  turnHook({ id: 'session-wiring', header: { cwd: 'C:\\w' } }, { type: 'turn/end', data: { turn: 7 } });
  const after = await gate(ctx, 'read', { file_path: 'C:\\a.txt' });
  assert.equal(after.nextCalled, true);
});

test('a subagent turn does not freeze the global mode over its parent', async () => {
  // This is the hole the regression suite found: a delegate is its own session, so if
  // its `turn/start` resolved a snapshot from its own level it would run at the global
  // mode while the conversation that spawned it was frozen at read.
  const ctx = mounted();
  applyConfig(machineConfig({ mode: { global: 'exec', workspaces: {} } }));
  applyState({ version: 1, sessions: { 'session-parent': { mode: 'read', pending: null } } });
  reset();

  const turnHook = ctx.handlers.get('session/event');
  turnHook({ id: 'session-parent', header: { cwd: 'C:\\w' } }, { type: 'turn/start', data: { turn: 3 } });

  // The delegate announces its own turn; the hook must decline to snapshot it.
  turnHook(
    { id: 'session-child', header: { cwd: 'C:\\elsewhere', parentSession: 'session-parent' } },
    { type: 'turn/start', data: { turn: 1 } },
  );

  const { decision } = await gate(ctx, 'pwsh', { command: 'git push' }, 'session-child', {
    id: 'session-child',
    session: { header: { cwd: 'C:\\elsewhere', parentSession: 'session-parent' } },
  });
  assert.equal(decision?.kind, 'deny', 'the delegate must inherit read from its parent');
  assert.equal(decision?.info?.code, 'mode:read');
});

test('a delegate of a delegate still resolves against the root', async () => {
  // The third and deepest version of the same hole, found by hand on 2026-12-07:
  // `coveringSnapshot(sessionId, () => parentId)` passed a *constant* where a step
  // function was expected, so the climb took one hop and stopped. For a grandchild
  // that hop lands on `sub1`, which has no snapshot of its own (child turns are
  // skipped on purpose), so the answer came from the global mode. The chain has to
  // be walkable all the way up, and walking it needs the session headers.
  const ctx = stubCtx();
  const headers = new Map([
    ['session-child', { cwd: 'C:\\elsewhere', parentSession: 'session-middle' }],
    ['session-middle', { cwd: 'C:\\elsewhere', parentSession: 'session-parent' }],
    ['session-parent', { cwd: 'C:\\w' }],
  ]);
  // Only `sessions.get` is answered; `subagents` is deliberately absent, because a
  // Host mid-reload has neither and the header chain is the fallback for exactly
  // that case.
  ctx.get = (name) => (name === 'sessions' ? { get: (id) => ({ header: headers.get(id) }) } : undefined);

  apply(ctx);
  applyConfig(machineConfig({ mode: { global: 'exec', workspaces: {} } }));
  applyState({ version: 1, sessions: { 'session-parent': { mode: 'read', pending: null } } });
  reset();

  const turnHook = ctx.handlers.get('session/event');
  turnHook({ id: 'session-parent', header: { cwd: 'C:\\w' } }, { type: 'turn/start', data: { turn: 3 } });

  const grandchild = {
    id: 'session-child',
    session: { header: { cwd: 'C:\\elsewhere', parentSession: 'session-middle' } },
  };
  const { decision } = await gate(ctx, 'pwsh', { command: 'git push' }, 'session-child', grandchild);
  assert.equal(decision?.kind, 'deny', 'a grandchild must inherit read from the root');
  assert.equal(decision?.info?.code, 'mode:read');
});

test('a delegate with no frozen parent turn still does not fall back to global', async () => {
  // The second half of the same hole: when the parent has not announced a turn (a
  // resumed conversation, or a delegate that arrives first), the fallback used to
  // write a snapshot for the *child*, and that snapshot then answered every later
  // climb. The parent's own mode is the answer; the global level is not.
  const ctx = mounted();
  applyConfig(machineConfig({ mode: { global: 'exec', workspaces: {} } }));
  applyState({ version: 1, sessions: { 'session-parent': { mode: 'read', pending: null } } });
  reset();

  const child = {
    id: 'session-child',
    session: { header: { cwd: 'C:\\elsewhere', parentSession: 'session-parent' } },
  };

  const first = await gate(ctx, 'pwsh', { command: 'git push' }, 'session-child', child);
  assert.equal(first.decision?.kind, 'deny', 'a delegate must not inherit the global exec');

  // The second call is the one that proves nothing was frozen: a stored child
  // snapshot would have made this answer come from `session-child` itself.
  const second = await gate(ctx, 'pwsh', { command: 'git push' }, 'session-child', child);
  assert.equal(second.decision?.kind, 'deny');
  assert.equal(second.decision?.info?.code, 'mode:read');
});
