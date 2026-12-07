/**
 * The panel API.
 *
 * These tests are about the two ways this file could quietly become a hole: letting
 * a request that is not our page change the mode, and letting a patch write a value
 * the gate would misread. Everything else here is shape.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { BASE_PATH, changeMode, handle, hostAccepted, isLoopback, patchConfig, stateView } from '../http.mjs';
import { defaultConfig, defaultState } from '../defaults.mjs';

/** A panel API over in-memory copies, so a test never writes to the real files. */
function stub(overrides = {}) {
  let config = { ...defaultConfig(), dryRun: false, models: { allowed: ['p/m'] }, ...(overrides.config ?? {}) };
  let state = overrides.state ?? defaultState();
  const writes = [];
  return {
    writes,
    api: {
      state: () => state,
      config: () => config,
      saveConfig: (next) => {
        config = next;
        writes.push({ kind: 'config', next });
      },
      saveState: (next) => {
        state = next;
        writes.push({ kind: 'state', next });
      },
      catalog: async () => ({ providers: [{ id: 'p', name: 'P', models: [{ id: 'm', name: 'M' }] }] }),
      ledger: (limit) => ({
        entries: [
          { ts: '2026-12-06T00:00:00.000Z', tool: 'pwsh', rule: 'mode:read', detail: 'x', mode: 'read', source: 'global' },
        ].slice(-limit),
        total: 1,
        bytes: 120,
        readable: true,
      }),
      tools: async () => ({
        rows: [
          { name: 'read', description: 'Read a file', stated: null, proposal: 'read', evidence: '', effective: 'read', source: 'read-safe' },
          { name: 'pwsh', description: 'Run a command', stated: null, proposal: 'exec', evidence: '', effective: 'exec', source: 'unclassified' },
        ],
        counts: { total: 2, read: 1, exec: 1, stated: 0, unknown: 1 },
      }),
    },
  };
}

test('only loopback addresses are believed', () => {
  assert.equal(isLoopback('127.0.0.1'), true);
  assert.equal(isLoopback('::1'), true);
  assert.equal(isLoopback('::ffff:127.0.0.1'), true);
  assert.equal(isLoopback('192.168.1.4'), false);
  assert.equal(isLoopback(undefined), false);
});

test('a foreign Host is refused even from loopback', () => {
  assert.equal(hostAccepted('127.0.0.1:49717', ['127.0.0.1:49717']), true);
  assert.equal(hostAccepted('localhost:49717', ['127.0.0.1:49717']), true);
  assert.equal(hostAccepted('[::1]:49717', ['127.0.0.1:49717']), true);
  assert.equal(hostAccepted('evil.example', ['127.0.0.1:49717']), false);
  assert.equal(hostAccepted('', ['127.0.0.1:49717']), false);
});

test('the state view answers which level is in force', () => {
  const { api } = stub({ config: { mode: { global: 'read', workspaces: { 'C:\\w': 'exec' } } } });
  const view = stateView(api, { session: '', cwd: 'C:\\w' });
  assert.equal(view.ok, true);
  assert.equal(view.effective, 'exec');
  assert.equal(view.source, 'workspace');
  assert.equal(view.global, 'read');
});

test('the state view names the workspace the panel is looking at', () => {
  // The panel highlights one row of `workspaces` and edits that row. It must not have
  // to re-derive the key itself: two spellings of one path (`c:\w` and `C:\w`) would
  // then show as "not set" while a mode for that very directory is in force.
  const { api } = stub({ config: { mode: { global: 'read', workspaces: { 'C:\\w': 'exec' } } } });
  const view = stateView(api, { session: 's1', cwd: 'c:\\w' });
  assert.equal(view.workspace, 'C:\\w');
  assert.equal(view.workspaces['C:\\w'], 'exec');
  assert.equal(view.effective, 'exec');
});

test('a session with no record falls back to its workspace', () => {
  const { api } = stub({ config: { mode: { global: 'read', workspaces: { 'C:\\w': 'full' } } } });
  const view = stateView(api, { session: 's1', cwd: 'C:\\w' });
  assert.equal(view.effective, 'full');
  assert.equal(view.session.mode, 'full');
});

test('with nothing anywhere the answer is read', () => {
  const { api } = stub({ config: { mode: { global: 'read', workspaces: {} } } });
  assert.equal(stateView(api, { session: 's1', cwd: 'C:\\nowhere' }).effective, 'read');
});

test('changing the global level writes the config', () => {
  const { api, writes } = stub();
  const result = changeMode(api, { scope: 'global', mode: 'full' });
  assert.equal(result.status, 200);
  assert.equal(result.body.applied, 'now');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].next.mode.global, 'full');
});

test('a workspace level needs a key', () => {
  const { api } = stub();
  assert.equal(changeMode(api, { scope: 'workspace', mode: 'exec' }).status, 400);
  assert.equal(changeMode(api, { scope: 'workspace', key: 'C:\\w', mode: 'exec' }).status, 200);
});

test('setting a workspace replaces the other spelling of the same folder', () => {
  // `c:\w` and `C:\w` are one directory but two object keys. Left alone, a second
  // setting writes a second entry, and which one the resolver honours then depends on
  // object order — a mode that appears to revert on its own.
  const { api, writes } = stub({ config: { mode: { global: 'read', workspaces: { 'c:\\w': 'read' } } } });
  const result = changeMode(api, { scope: 'workspace', key: 'C:\\w', mode: 'exec' });
  assert.equal(result.status, 200);
  const saved = writes.filter((entry) => entry.kind === 'config').at(-1).next;
  const keys = Object.keys(saved.mode.workspaces);
  assert.equal(keys.length, 1, `one folder, one entry: ${keys.join(' | ')}`);
  assert.equal(saved.mode.workspaces[keys[0]], 'exec');
});

test('a mid-turn session change is reported as next-turn', () => {
  const { api } = stub();
  const result = changeMode(api, { scope: 'session', key: 's1', mode: 'exec', inTurn: true });
  assert.equal(result.status, 200);
  assert.equal(result.body.applied, 'next-turn');
});

test('an idle session change takes effect at once', () => {
  const { api } = stub();
  assert.equal(changeMode(api, { scope: 'session', key: 's1', mode: 'exec' }).body.applied, 'now');
});

test('a nonsense mode is refused before anything is written', () => {
  const { api, writes } = stub();
  const result = changeMode(api, { scope: 'global', mode: 'yolo' });
  assert.equal(result.status, 400);
  assert.equal(writes.length, 0);
});

test('an unknown scope is refused', () => {
  const { api } = stub();
  assert.equal(changeMode(api, { scope: 'cosmos', mode: 'exec' }).status, 400);
});

test('the model list is written as given', () => {
  const { api } = stub();
  const result = patchConfig(api, { models: { allowed: ['p/m', '  ', 'q/*'] } });
  assert.equal(result.status, 200);
  assert.deepEqual(api.config().models.allowed, ['p/m', 'q/*']);
});

test('a non-boolean dryRun is refused rather than coerced', () => {
  const { api, writes } = stub();
  const result = patchConfig(api, { dryRun: 'false' });
  assert.equal(result.status, 400);
  assert.equal(result.body.ignored.includes('dryRun'), true);
  assert.equal(writes.length, 0);
});

test('switching the gate on with an empty model list is refused', () => {
  // This is the trap the first dry run exposed: arming the gate before ticking a
  // model refuses every request, including the title and the compaction the host
  // needs. The panel has to say so rather than black out the editor.
  const { api, writes } = stub({ config: { models: { allowed: [] } } });
  const result = patchConfig(api, { dryRun: false });
  assert.equal(result.status, 400);
  assert.equal(result.body.ignored.includes('dryRun'), true);
  assert.match(result.body.message, /白名单是空的/);
  assert.equal(writes.length, 0);
});

test('ticking a model and switching on in the same request works', () => {
  const { api } = stub({ config: { models: { allowed: [] } } });
  const result = patchConfig(api, { models: { allowed: ['p/m'] }, dryRun: false });
  assert.equal(result.status, 200);
  assert.equal(api.config().dryRun, false);
  assert.deepEqual(api.config().models.allowed, ['p/m']);
});

test('an allow-list of blanks does not count as a model', () => {
  const { api } = stub({ config: { models: { allowed: ['', '   '] } } });
  assert.equal(patchConfig(api, { dryRun: false }).status, 400);
});

test('a bad limit is reported and the good ones still land', () => {
  const { api } = stub();
  const result = patchConfig(api, { limits: { sameHostCooldownSec: 60, scriptScanLines: -1 } });
  assert.equal(result.status, 200);
  assert.equal(api.config().limits.sameHostCooldownSec, 60);
  assert.equal(result.body.ignored.includes('limits.scriptScanLines'), true);
});

test('hosts are stored lower-case so matching cannot be widened by case', () => {
  const { api } = stub();
  patchConfig(api, { hosts: { blocked: ['API.Example.COM'] } });
  assert.deepEqual(api.config().hosts.blocked, ['api.example.com']);
});

test('a limit nothing reads is reported instead of stored', () => {
  // Measured 2026-12-07: `limits.whatever` landed in config.json and came back in
  // `changed`. The field was inert, which is exactly the problem — a later reader has
  // no way to tell an unused key from a broken one.
  const { api } = stub();
  const result = patchConfig(api, { limits: { sameHostCooldownSec: 45, whatever: 1 } });
  assert.equal(result.status, 200);
  assert.equal(result.body.ignored.includes('limits.whatever'), true);
  assert.equal(result.body.changed.includes('limits.whatever'), false);
  assert.equal('whatever' in api.config().limits, false);
  assert.equal(api.config().limits.sameHostCooldownSec, 45);
});

test('the three path lists cannot be written from the panel', () => {
  const { api, writes } = stub();
  const result = patchConfig(api, { paths: { vault: [] } });
  assert.equal(result.status, 400);
  assert.equal(result.body.ignored.includes('paths'), true);
  assert.equal(writes.length, 0);
});

test('an empty patch changes nothing', () => {
  const { api, writes } = stub();
  assert.equal(patchConfig(api, {}).status, 400);
  assert.equal(writes.length, 0);
});

test('the routes answer and the methods are enforced', async () => {
  const { api } = stub();
  assert.equal((await handle({ method: 'GET', path: `${BASE_PATH}/state` }, api)).status, 200);
  assert.equal((await handle({ method: 'POST', path: `${BASE_PATH}/state` }, api)).status, 405);
  assert.equal((await handle({ method: 'GET', path: `${BASE_PATH}/mode` }, api)).status, 405);
  assert.equal((await handle({ method: 'GET', path: `${BASE_PATH}/catalog` }, api)).status, 200);
  assert.equal((await handle({ method: 'GET', path: `${BASE_PATH}/config` }, api)).status, 200);
  assert.equal((await handle({ method: 'GET', path: `${BASE_PATH}/ledger` }, api)).status, 200);
  assert.equal((await handle({ method: 'POST', path: `${BASE_PATH}/ledger` }, api)).status, 405);
  assert.equal((await handle({ method: 'GET', path: `${BASE_PATH}/tools` }, api)).status, 200);
  assert.equal((await handle({ method: 'POST', path: `${BASE_PATH}/tools` }, api)).status, 405);
  assert.equal((await handle({ method: 'GET', path: `${BASE_PATH}/nope` }, api)).status, 404);
});

test('the tool list is served read-only, with its counts', async () => {
  const { api, writes } = stub();
  const result = await handle({ method: 'GET', path: `${BASE_PATH}/tools` }, api);
  assert.equal(result.status, 200);
  assert.equal(result.body.ok, true);
  assert.equal(result.body.rows.length, 2);
  assert.equal(result.body.counts.total, 2);
  assert.equal(writes.length, 0, 'reading the tool list must never write anything');
});

test('a stated classification is written and an unknown word is reported', async () => {
  const { api, writes } = stub();
  const result = await patchConfig(api, { tools: { readonly: { read: 'exec', weird: 'allow' } } });
  assert.equal(result.status, 200);
  assert.equal(result.body.changed.includes('tools.readonly'), true);
  assert.deepEqual(result.body.ignored, ['tools.readonly.weird']);
  const config = writes.at(-1).next;
  assert.deepEqual(config.tools.readonly, { read: 'exec' });
});

test('a classification patch that names nothing does not overwrite what is there', async () => {
  const { api, writes } = stub({ config: { tools: { readonly: { read: 'exec' } } } });
  const result = await patchConfig(api, { tools: { readonly: { other: 'nonsense' } } });
  assert.equal(result.status, 400);
  assert.equal(writes.length, 0);
});

test('an empty classification table is a real instruction, and it says how much it took', async () => {
  // This is the other half of the two-click button. The Host still accepts `{}` —
  // refusing it here would make "start over" impossible — but it now answers with the
  // number it removed, so a caller that did not mean to clear the table has something
  // to notice. On 2026-12-07 I sent this exact body as a probe and 159 entries went
  // with it, and the response only said `changed: ["tools.readonly"]`.
  const { api, writes } = stub({
    config: { tools: { readonly: { read: 'exec', grep: 'read', pwsh: 'exec' } } },
  });
  const result = await patchConfig(api, { tools: { readonly: {} } });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.changed, ['tools.readonly']);
  assert.equal(result.body.cleared, 3, 'the answer must say how many entries were dropped');
  assert.deepEqual(writes.at(-1).next.tools.readonly, {});
});

test('the ledger route is read-only and caps how much it returns', async () => {
  const { api, writes } = stub();
  const result = await handle({ method: 'GET', path: `${BASE_PATH}/ledger`, query: { limit: '99999' } }, api);
  assert.equal(result.status, 200);
  assert.equal(result.body.ok, true);
  assert.equal(result.body.readable, true);
  assert.equal(writes.length, 0, 'reading the ledger must never write anything');
});

test('a nonsense ledger limit falls back to the default rather than failing', async () => {
  const { api } = stub();
  const result = await handle({ method: 'GET', path: `${BASE_PATH}/ledger`, query: { limit: 'lots' } }, api);
  assert.equal(result.status, 200);
  assert.equal(result.body.ok, true);
});

test('the catalogue keeps providers whose models failed to load', async () => {
  const api = {
    state: () => defaultState(),
    config: () => defaultConfig(),
    saveConfig: () => {},
    saveState: () => {},
    catalog: async () => ({ providers: [{ id: 'p', name: 'P', models: [], error: 'no key' }] }),
  };
  const result = await handle({ method: 'GET', path: `${BASE_PATH}/catalog` }, api);
  assert.equal(result.status, 200);
  assert.equal(result.body.providers[0].error, 'no key');
});
