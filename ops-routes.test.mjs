/**
 * Checks for the ops routes added in 3.0.
 *
 * The HTTP layer is a pure `handle(request, api)` function, so the guards that
 * protect destructive actions are exercised directly with a mock api — no real
 * server, no real restart, no real deletion. The cookie module is checked at the
 * shape level: the crash ceiling (70) and the early-warning limit (35) must both
 * be present so the panel can explain "half of the crash point" to the operator.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { handle, BASE_PATH, CONTROL_HEADER, CLEANUP_CONFIRM, DELETE_CONFIRM } from './http.mjs';
import { COOKIE_CRASH_AT, COOKIE_LIMIT, describeHealth } from './cookie-health.mjs';

const OPS = `${BASE_PATH}/ops`;

/** A mock panelApi that records which method a route called. */
function mockApi() {
  const calls = [];
  const record = (name) => (...args) => {
    calls.push({ name, args });
    return { ok: true, called: name };
  };
  return {
    calls,
    restartPlan: record('restartPlan'),
    restart: record('restart'),
    shutdown: record('shutdown'),
    cookiesHealth: record('cookiesHealth'),
    cookiesMeasure: record('cookiesMeasure'),
    cookiesClear: record('cookiesClear'),
    cleanupScan: record('cleanupScan'),
    cleanupRemove: record('cleanupRemove'),
    archivedScan: record('archivedScan'),
    archivedUnarchive: record('archivedUnarchive'),
    archivedDelete: record('archivedDelete'),
  };
}

const req = (method, path, extra = {}) => ({ method, path, query: {}, body: null, headers: {}, ...extra });
const withControl = (headers = {}) => ({ ...headers, [CONTROL_HEADER]: '1' });

// --- cookie thresholds --------------------------------------------------------
test('cookie thresholds: crash ceiling is 70, early-warning limit is half of it', () => {
  assert.equal(COOKIE_CRASH_AT, 70);
  assert.equal(COOKIE_LIMIT, 35);
});

test('describeHealth carries crashAt, limit, level and a launch counter', () => {
  const health = describeHealth();
  assert.equal(health.ok, true);
  assert.equal(health.crashAt, COOKIE_CRASH_AT);
  assert.equal(health.limit, COOKIE_LIMIT);
  assert.ok(['unknown', 'ok', 'warn'].includes(health.level));
  assert.equal(typeof health.launches, 'number');
});

// --- control header: every write is guarded -----------------------------------
test('ops POST without the control header is refused', async () => {
  const api = mockApi();
  const result = await handle(req('POST', `${OPS}/restart`), api);
  assert.equal(result.status, 403);
  assert.equal(result.body.code, 'no-control-header');
  assert.equal(api.calls.length, 0);
});

test('ops GET reads need no control header', async () => {
  const api = mockApi();
  const result = await handle(req('GET', `${OPS}/cookies`), api);
  assert.equal(result.status, 200);
  assert.equal(result.body.called, 'cookiesHealth');
});

// --- restart / shutdown --------------------------------------------------------
test('restart GET returns the plan, POST schedules a restart', async () => {
  const api = mockApi();
  const plan = await handle(req('GET', `${OPS}/restart`), api);
  assert.equal(plan.status, 200);
  assert.equal(api.calls[0].name, 'restartPlan');
  const post = await handle(req('POST', `${OPS}/restart`, { headers: withControl() }), api);
  assert.equal(post.status, 202);
  assert.equal(api.calls[1].name, 'restart');
});

test('shutdown requires POST and the control header', async () => {
  const api = mockApi();
  const get = await handle(req('GET', `${OPS}/shutdown`), api);
  assert.equal(get.status, 405);
  const post = await handle(req('POST', `${OPS}/shutdown`, { headers: withControl() }), api);
  assert.equal(post.status, 202);
  assert.equal(api.calls[0].name, 'shutdown');
});

// --- cookies -------------------------------------------------------------------
test('cookie measure and clear dispatch by action', async () => {
  const api = mockApi();
  await handle(req('POST', `${OPS}/cookies`, { headers: withControl(), body: { action: 'measure' } }), api);
  assert.equal(api.calls[0].name, 'cookiesMeasure');
  await handle(req('POST', `${OPS}/cookies`, { headers: withControl(), body: { action: 'clear' } }), api);
  assert.equal(api.calls[1].name, 'cookiesClear');
});

test('an unknown cookie action is refused', async () => {
  const api = mockApi();
  const result = await handle(req('POST', `${OPS}/cookies`, { headers: withControl(), body: { action: 'nuke' } }), api);
  assert.equal(result.status, 400);
  assert.equal(result.body.code, 'bad-action');
});

// --- cleanup -------------------------------------------------------------------
test('cleanup delete requires the literal confirm word', async () => {
  const api = mockApi();
  const noConfirm = await handle(
    req('POST', `${OPS}/cleanup`, { headers: withControl(), body: { names: ['x'] } }),
    api,
  );
  assert.equal(noConfirm.status, 400);
  assert.equal(noConfirm.body.code, 'no-confirm');
  assert.ok(noConfirm.body.message.includes(CLEANUP_CONFIRM));
});

test('cleanup delete needs at least one name', async () => {
  const api = mockApi();
  const result = await handle(
    req('POST', `${OPS}/cleanup`, { headers: withControl(), body: { confirm: CLEANUP_CONFIRM, names: [] } }),
    api,
  );
  assert.equal(result.status, 400);
  assert.equal(result.body.code, 'no-names');
});

test('a confirmed cleanup delete reaches the api with names and tiers', async () => {
  const api = mockApi();
  const result = await handle(
    req('POST', `${OPS}/cleanup`, {
      headers: withControl(),
      body: { confirm: CLEANUP_CONFIRM, names: ['a', 'b'], tiers: ['safe', 'caution'] },
    }),
    api,
  );
  assert.equal(result.status, 200);
  assert.equal(api.calls[0].name, 'cleanupRemove');
  assert.deepEqual(api.calls[0].args, [['a', 'b'], ['safe', 'caution']]);
});

// --- archived ------------------------------------------------------------------
test('archived delete requires the literal confirm word', async () => {
  const api = mockApi();
  const result = await handle(
    req('POST', `${OPS}/archived`, { headers: withControl(), body: { action: 'delete', ids: ['s1'] } }),
    api,
  );
  assert.equal(result.status, 400);
  assert.equal(result.body.code, 'no-confirm');
  assert.ok(result.body.message.includes(DELETE_CONFIRM));
});

test('archived unarchive needs no confirm but does need ids', async () => {
  const api = mockApi();
  const noIds = await handle(
    req('POST', `${OPS}/archived`, { headers: withControl(), body: { action: 'unarchive', ids: [] } }),
    api,
  );
  assert.equal(noIds.status, 400);
  assert.equal(noIds.body.code, 'no-ids');
  const ok = await handle(
    req('POST', `${OPS}/archived`, { headers: withControl(), body: { action: 'unarchive', ids: ['s1'] } }),
    api,
  );
  assert.equal(ok.status, 200);
  assert.equal(api.calls[0].name, 'archivedUnarchive');
});

test('archived GET passes the brief flag through', async () => {
  const api = mockApi();
  await handle(req('GET', `${OPS}/archived`, { query: { brief: '1' } }), api);
  assert.equal(api.calls[0].name, 'archivedScan');
  assert.equal(api.calls[0].args[0], true);
});

// --- unknown path --------------------------------------------------------------
test('an unknown ops path is a 404', async () => {
  const api = mockApi();
  const result = await handle(req('GET', `${OPS}/does-not-exist`), api);
  assert.equal(result.status, 404);
});
