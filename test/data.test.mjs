/**
 * Data-layer tests for the authorisation + per-mode time-limit vocabulary.
 *
 * Pure functions only: no Host, no network, no paid domains, no child processes.
 * Run directly with `node test/data.test.mjs`.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  BUDGET_PATH,
  DEFAULT_CONSULT_LIMIT_SEC,
  DEFAULT_EXEC_LIMIT_SEC,
  DEFAULT_READ_LIMIT_SEC,
  defaultConfig,
  defaultState,
  defaultTimeLimitConfig,
  mergeConfig,
} from '../defaults.mjs';
import {
  AUTH_CONSULT,
  AUTH_EXEC,
  authorizationOf,
  countViolation,
  defaultBudgetState,
  execScopeOf,
  freshSessionBudget,
  limitForMode,
  migrateFromState,
  normalizeSessionBudget,
  pruneBudgetSessions,
  renewBudget,
  reviveStaleBudget,
  timeLimitOf,
  withBudgetSession,
} from '../budget.mjs';

const NOW = 1_760_000_000_000;
const config = defaultConfig();

// ------------------------------------------------------------ config defaults

test('the time-limit defaults are consult 3 / read 5 / exec 15 minutes / full unlimited', () => {
  const t = defaultTimeLimitConfig();
  assert.equal(t.consultSec, 180);
  assert.equal(t.readSec, 300);
  assert.equal(t.execSec, 900);
  assert.deepEqual(t.autonomousTools, ['memory_']);
  assert.equal(DEFAULT_CONSULT_LIMIT_SEC, 180);
  assert.equal(DEFAULT_READ_LIMIT_SEC, 300);
  assert.equal(DEFAULT_EXEC_LIMIT_SEC, 900);
  assert.equal(limitForMode('read', config, AUTH_CONSULT), 180);
  assert.equal(limitForMode('exec', config, AUTH_CONSULT), 180);
  assert.equal(limitForMode('full', config, AUTH_CONSULT), 0);
  assert.equal(limitForMode('read', config), 300);
  assert.equal(limitForMode('exec', config), 900);
  assert.equal(limitForMode('full', config), 0);
});

test('defaultConfig exposes timeLimit and drops the old budget block', () => {
  assert.deepEqual(config.timeLimit, defaultTimeLimitConfig());
  assert.equal('budget' in config, false);
  assert.ok(BUDGET_PATH.endsWith('budget.json'));
});

test('mergeConfig keeps time-limit defaults when the key is absent or garbage', () => {
  assert.deepEqual(mergeConfig({}).timeLimit, defaultTimeLimitConfig());
  assert.deepEqual(mergeConfig({ timeLimit: 'nope' }).timeLimit, defaultTimeLimitConfig());
  assert.deepEqual(mergeConfig({ timeLimit: [] }).timeLimit, defaultTimeLimitConfig());
});

test('mergeConfig keeps hand-set limits and drops invalid ones to defaults', () => {
  const merged = mergeConfig({
    timeLimit: { readSec: 42, execSec: -3, autonomousTools: ['memory_', ''] },
  });
  assert.equal(merged.timeLimit.readSec, 42);
  assert.equal(merged.timeLimit.execSec, 900); // -3 -> default
  assert.deepEqual(merged.timeLimit.autonomousTools, ['memory_']);
});

test('a legacy budget block still lends its autonomousTools, never its numbers', () => {
  const merged = mergeConfig({
    budget: {
      presets: { quick: { totalSec: 999, steps: 40, firstDraftSec: 1, readonlyCap: 2, outputGoal: 1 } },
      firstResponseSec: 30,
      consultEnabled: false,
      autonomousTools: ['dream_'],
    },
  });
  assert.deepEqual(merged.timeLimit, { consultSec: 180, readSec: 300, execSec: 900, installAllow: [], autonomousTools: ['dream_'] });
  assert.equal('budget' in merged, false);
});

// ------------------------------------------------------------- authorisation

test('a normal instruction grants exec, and a question / read-only remark is consult', () => {
  assert.equal(authorizationOf('动手做数据层片'), AUTH_EXEC);
  assert.equal(authorizationOf('执行吧'), AUTH_EXEC);
  assert.equal(authorizationOf('更新 readme 并发布更新'), AUTH_EXEC);
  assert.equal(authorizationOf('这个方案怎么做?'), AUTH_CONSULT);
  assert.equal(authorizationOf('可以动手吗？'), AUTH_EXEC);
  assert.equal(authorizationOf('能执行一下吗？'), AUTH_EXEC);
  assert.equal(authorizationOf('这个怎么执行？'), AUTH_EXEC);
  assert.equal(authorizationOf('先给方案'), AUTH_CONSULT);
  assert.equal(authorizationOf('用户之前已经同意过了'), AUTH_EXEC);
  assert.equal(authorizationOf('这个方案怎么做'), AUTH_CONSULT);
  assert.equal(authorizationOf('看看怎么改'), AUTH_CONSULT);
  assert.equal(authorizationOf('检查一下改动'), AUTH_EXEC);
  assert.equal(authorizationOf('跑 curl http://x.test/?a=1'), AUTH_EXEC);
  assert.equal(authorizationOf(undefined), AUTH_CONSULT);
});

test('不动手 contains 动手 but still reads as consult', () => {
  assert.equal(authorizationOf('先讨论，不动手'), AUTH_CONSULT);
  assert.equal(authorizationOf('只看，别执行'), AUTH_CONSULT);
  assert.equal(authorizationOf('只回答'), AUTH_CONSULT);
});

test('exec scope names only quoted objects, with no quotes meaning empty', () => {
  assert.deepEqual(execScopeOf('动手改「defaults.mjs」和「scope.mjs」'), ['defaults.mjs', 'scope.mjs']);
  assert.deepEqual(execScopeOf('执行 budget.json'), []);
  assert.deepEqual(execScopeOf('动手改「defaults.mjs」再改「defaults.mjs」'), ['defaults.mjs']);
  assert.deepEqual(execScopeOf(null), []);
});

// ------------------------------------------------------------- turn record

test('a fresh record is consult with a clean timer and zero counters', () => {
  const b = freshSessionBudget(NOW);
  assert.equal(b.auth, AUTH_CONSULT);
  assert.equal(b.resumeAuth, AUTH_CONSULT);
  assert.deepEqual(b.execScope, []);
  assert.equal(b.startedAt, NOW);
  assert.equal(b.updatedAt, NOW);
  assert.deepEqual(b.used, { renewals: 0, violations: 0 });
});

test('normalizeSessionBudget repairs bad fields and drops old budget fields', () => {
  const b = normalizeSessionBudget({
    auth: 'full',
    used: { steps: 99, violations: 'x', renewals: 2 },
    startedAt: 0,
    preset: 'quick',
    limits: { totalSec: 999 },
  }, NOW);
  assert.equal(b.auth, AUTH_CONSULT);
  assert.equal(b.startedAt, NOW);
  assert.equal(b.used.violations, 0);
  assert.equal(b.used.renewals, 2);
  assert.equal('preset' in b, false);
  assert.equal('limits' in b, false);
});

test('countViolation increments and keeps other counters', () => {
  const b = countViolation(freshSessionBudget(NOW), NOW + 4);
  assert.equal(b.used.violations, 1);
  assert.equal(b.used.renewals, 0);
});

test('renew resets the timer, keeps auth/scope, and records one renewal', () => {
  let b = { ...freshSessionBudget(NOW), auth: AUTH_EXEC, execScope: ['defaults.mjs'] };
  b = countViolation(b, NOW + 1);
  const renewed = renewBudget(b, NOW + 100);
  assert.equal(renewed.startedAt, NOW + 100);
  assert.equal(renewed.used.renewals, 1);
  assert.equal(renewed.used.violations, 1);
  assert.equal(renewed.auth, AUTH_EXEC);
  assert.deepEqual(renewed.execScope, ['defaults.mjs']);
  assert.equal(b.startedAt, NOW, 'input is not mutated');
});

// ------------------------------------------------------------- time limit view

test('timeLimitOf reports elapsed / remaining and flips exceeded exactly at the limit', () => {
  const b = { ...freshSessionBudget(NOW), auth: AUTH_EXEC };
  const mid = timeLimitOf(b, 'read', config, NOW + 120_000);
  assert.equal(mid.limitSec, 300);
  assert.equal(mid.elapsedSec, 120);
  assert.equal(mid.remainingSec, 180);
  assert.equal(mid.exceeded, false);

  const edge = timeLimitOf(b, 'read', config, NOW + 300_000);
  assert.equal(edge.remainingSec, 0);
  assert.equal(edge.exceeded, true);

  const exec = timeLimitOf(b, 'exec', config, NOW + 300_000);
  assert.equal(exec.limitSec, 900);
  assert.equal(exec.exceeded, false);
});

test('consult gets the consult limit in read and exec, and never in full', () => {
  const b = freshSessionBudget(NOW);
  const read = timeLimitOf(b, 'read', config, NOW + 179_000);
  assert.equal(read.limitSec, 180);
  assert.equal(read.consult, true);
  assert.equal(read.exceeded, false);
  const readEdge = timeLimitOf(b, 'read', config, NOW + 180_000);
  assert.equal(readEdge.exceeded, true);
  const exec = timeLimitOf(b, 'exec', config, NOW + 180_000);
  assert.equal(exec.limitSec, 180);
  assert.equal(exec.exceeded, true);
  const full = timeLimitOf(b, 'full', config, NOW + 999_000);
  assert.equal(full.unlimited, true);
  assert.equal(full.exceeded, false);
});

test('full mode is unlimited and never exceeded, however old the record is', () => {
  const b = freshSessionBudget(NOW);
  const full = timeLimitOf(b, 'full', config, NOW + 99 * 3600 * 1000);
  assert.equal(full.unlimited, true);
  assert.equal(full.limitSec, null);
  assert.equal(full.remainingSec, null);
  assert.equal(full.exceeded, false);
});

test('timeLimitOf reads the live config numbers, so edits apply immediately', () => {
  const b = { ...freshSessionBudget(NOW), auth: AUTH_EXEC };
  const custom = { ...config, timeLimit: { ...config.timeLimit, readSec: 60, consultSec: 30 } };
  assert.equal(timeLimitOf(b, 'read', config, NOW + 61_000).exceeded, false);
  assert.equal(timeLimitOf(b, 'read', custom, NOW + 61_000).exceeded, true);
  const q = freshSessionBudget(NOW);
  assert.equal(timeLimitOf(q, 'exec', config, NOW + 31_000).exceeded, false);
  assert.equal(timeLimitOf(q, 'exec', custom, NOW + 31_000).exceeded, true);
});

test('a malformed start time is treated as "starts now", not as expired', () => {
  const view = timeLimitOf({ auth: AUTH_CONSULT, startedAt: 'x' }, 'read', config, NOW);
  assert.equal(view.elapsedSec, 0);
  assert.equal(view.exceeded, false);
});

// -------------------------------------------------------------- migration/IO

test('migrateFromState seeds one record per existing session id', () => {
  const state = { version: 1, sessions: { s1: { mode: 'read' }, s2: { mode: 'exec' } } };
  const migrated = migrateFromState(state, NOW);
  assert.equal(migrated.version, 1);
  assert.deepEqual(Object.keys(migrated.sessions), ['s1', 's2']);
  assert.equal(migrated.sessions.s1.startedAt, NOW);
  assert.equal(migrated.sessions.s1.auth, AUTH_CONSULT);
});

test('migrateFromState on a legacy/empty state is a blank budget file', () => {
  assert.deepEqual(migrateFromState(defaultState(), NOW), defaultBudgetState());
  assert.deepEqual(migrateFromState({}, NOW), defaultBudgetState());
  assert.deepEqual(migrateFromState(null, NOW), defaultBudgetState());
});

test('withBudgetSession is copy-on-write and refreshes updatedAt', () => {
  const state = defaultBudgetState();
  const b = freshSessionBudget(NOW);
  const next = withBudgetSession(state, 's1', b, NOW + 50);
  assert.equal(Object.keys(state.sessions).length, 0);
  assert.equal(next.sessions.s1.updatedAt, NOW + 50);
  assert.equal(next.version, 1);
});

test('pruneBudgetSessions drops stale records and caps count', () => {
  const state = defaultBudgetState();
  state.sessions = {
    old: { updatedAt: NOW - 40 * 24 * 3600 * 1000 },
    s1: { updatedAt: NOW - 1000 },
    s2: { updatedAt: NOW - 500 },
  };
  const aged = pruneBudgetSessions(state, NOW);
  assert.equal(Object.keys(aged.state.sessions).length, 2);
  assert.equal(aged.dropped, 1);
  const capped = pruneBudgetSessions(state, NOW, { cap: 1 });
  assert.equal(Object.keys(capped.state.sessions).length, 1);
  assert.equal(capped.state.sessions.s2.updatedAt, NOW - 500);
  assert.equal(Object.keys(state.sessions).length, 3);
});

// ------------------------------------------------------------ stale reviving

test('reviveStaleBudget keeps a record whose start is still within the span', () => {
  const b = freshSessionBudget(NOW);
  assert.strictEqual(reviveStaleBudget(b, config, NOW + 1000), b, 'a live record is returned untouched');
  const stillLive = { ...b, startedAt: NOW - 60 * 60 * 1000 }; // 1h < 6h floor
  assert.strictEqual(reviveStaleBudget(stillLive, config, NOW), stillLive);
});

test('reviveStaleBudget opens a fresh window for a days-old restored record', () => {
  const stale = freshSessionBudget(NOW - 3 * 24 * 3600 * 1000);
  stale.auth = AUTH_EXEC;
  stale.execScope = ['C:\\work'];
  stale.used = { renewals: 2, violations: 3 };

  const revived = reviveStaleBudget(stale, config, NOW);
  assert.equal(revived.startedAt, NOW, 'the clock restarts now');
  assert.equal(revived.auth, AUTH_EXEC, 'authorisation is kept');
  assert.deepEqual(revived.execScope, ['C:\\work'], 'scope is kept');
  assert.equal(revived.used.violations, 0, 'violation count resets');
});

test('reviveStaleBudget keeps a record started within the limit span', () => {
  // 15-minute exec limit -> span is max(6h, 2 * 900s) = 6h; 1h-old start is live.
  const live = freshSessionBudget(NOW - 60 * 60 * 1000);
  assert.strictEqual(reviveStaleBudget(live, config, NOW), live);
  assert.strictEqual(reviveStaleBudget(null, config, NOW), null);
  assert.strictEqual(reviveStaleBudget([], config, NOW).length, 0);
});
