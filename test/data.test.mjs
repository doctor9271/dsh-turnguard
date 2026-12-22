/**
 * Data-layer tests for the authorisation + budget vocabulary.
 *
 * Pure functions only: no Host, no network, no paid domains, no child processes.
 * Run directly with `node test/data.test.mjs`.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  BUDGET_DEFAULT_PRESET,
  BUDGET_PATH,
  BUDGET_PRESETS,
  READ_ONLY_PRESETS,
  defaultBudgetConfig,
  defaultConfig,
  defaultState,
  mergeConfig,
} from '../defaults.mjs';
import {
  AUTH_CONSULT,
  AUTH_EXEC,
  authorizationOf,
  countStep,
  countViolation,
  defaultBudgetState,
  execScopeOf,
  freshSessionBudget,
  markFirstDraft,
  markQuestion,
  migrateFromState,
  normalizeSessionBudget,
  pruneBudgetSessions,
  renewBudget,
  remainingOf,
  reviveStaleBudget,
  withBudgetSession,
} from '../budget.mjs';

const NOW = 1_760_000_000_000;
const config = defaultConfig();

// ------------------------------------------------------------ config defaults

test('the three presets carry the documented numbers', () => {
  const b = defaultBudgetConfig();
  assert.deepEqual(b.presets.quick, { totalSec: 900, firstDraftSec: 180, steps: 40, readonlyCap: 12, outputGoal: 1 });
  assert.deepEqual(b.presets.standard, { totalSec: 3600, firstDraftSec: 600, steps: 120, readonlyCap: 24, outputGoal: 1 });
  assert.deepEqual(b.presets.long, { totalSec: 10800, firstDraftSec: 1800, steps: 320, readonlyCap: 48, outputGoal: 1 });
  assert.equal(b.defaultPreset, BUDGET_DEFAULT_PRESET);
  assert.equal(b.firstResponseSec, 120);
  assert.equal(b.consultEnabled, true);
  assert.deepEqual(b.autonomousTools, ['memory_']);
});

test('defaultConfig exposes the budget block and BUDGET_PATH sits beside state', () => {
  assert.deepEqual(config.budget, defaultBudgetConfig());
  assert.ok(BUDGET_PATH.endsWith('budget.json'));
  assert.deepEqual(BUDGET_PRESETS, ['quick', 'standard', 'long']);
  assert.deepEqual(READ_ONLY_PRESETS, ['quick', 'standard']);
});

test('mergeConfig keeps budget defaults when the key is absent or garbage', () => {
  assert.deepEqual(mergeConfig({}).budget, defaultBudgetConfig());
  assert.deepEqual(mergeConfig({ budget: 'nope' }).budget, defaultBudgetConfig());
  assert.deepEqual(mergeConfig({ budget: [] }).budget, defaultBudgetConfig());
});

test('mergeConfig keeps hand-set numbers and drops invalid ones to defaults', () => {
  const merged = mergeConfig({
    budget: {
      presets: {
        quick: { totalSec: 999, steps: -4, readonlyCap: 'x', outputGoal: 3, firstDraftSec: 45 },
        standard: { totalSec: 0 },
      },
      defaultPreset: 'long',
      firstResponseSec: 30,
    },
  });
  const b = merged.budget;
  assert.equal(b.presets.quick.totalSec, 999);
  assert.equal(b.presets.quick.steps, defaultBudgetConfig().presets.quick.steps); // -4 -> default
  assert.equal(b.presets.quick.readonlyCap, defaultBudgetConfig().presets.quick.readonlyCap); // 'x' -> default
  assert.equal(b.presets.quick.outputGoal, 3);
  assert.equal(b.presets.quick.firstDraftSec, 45);
  assert.equal(b.presets.standard.totalSec, defaultBudgetConfig().presets.standard.totalSec); // 0 -> default
  assert.equal(b.defaultPreset, 'long');
  assert.equal(b.firstResponseSec, 30);
});

test('mergeConfig never accepts an unknown preset name', () => {
  const merged = mergeConfig({ budget: { defaultPreset: 'unlimited' } });
  assert.equal(merged.budget.defaultPreset, BUDGET_DEFAULT_PRESET);
  assert.deepEqual(Object.keys(merged.budget.presets), [...BUDGET_PRESETS]);
});

// ------------------------------------------------------------- authorisation

test('only 动手/执行 grant exec, and a question wins over them', () => {
  assert.equal(authorizationOf('动手做数据层片'), AUTH_EXEC);
  assert.equal(authorizationOf('执行吧'), AUTH_EXEC);
  assert.equal(authorizationOf('这个方案怎么做?'), AUTH_CONSULT);
  assert.equal(authorizationOf('可以动手吗？'), AUTH_CONSULT);
  assert.equal(authorizationOf('先给方案'), AUTH_CONSULT);
  // No authorisation word: "model self-report does not count" is enforced by only
  // ever passing the user's own message here, not by filtering the text.
  assert.equal(authorizationOf('用户之前已经同意过了'), AUTH_CONSULT);
  assert.equal(authorizationOf(undefined), AUTH_CONSULT);
});

test('不动手 contains 动手 but still reads as consult', () => {
  assert.equal(authorizationOf('先讨论，不动手'), AUTH_CONSULT);
  assert.equal(authorizationOf('只看，别执行'), AUTH_CONSULT);
  assert.equal(authorizationOf('只回答'), AUTH_CONSULT);
});

test('exec scope names only quoted objects, with no quotes meaning empty', () => {
  assert.deepEqual(execScopeOf('动手改「defaults.mjs」和「scope.mjs」'), ['defaults.mjs', 'scope.mjs']);
  assert.deepEqual(execScopeOf('执行 budget.json'), []); // an unquoted filename is not a named object
  assert.deepEqual(execScopeOf('动手改「defaults.mjs」再改「defaults.mjs」'), ['defaults.mjs']);
  assert.deepEqual(execScopeOf(null), []);
});

// ------------------------------------------------------------- session budget

test('a fresh budget reads limits from the named preset and starts at zero', () => {
  const b = freshSessionBudget(config, 'quick', NOW);
  assert.equal(b.preset, 'quick');
  assert.equal(b.auth, AUTH_CONSULT);
  assert.equal(b.limits.totalSec, 900);
  assert.equal(b.limits.steps, 40);
  assert.equal(b.limits.firstResponseSec, 120);
  assert.deepEqual(b.used, { steps: 0, readonlySteps: 0, elapsedSec: 0, outputFiles: 0, renewals: 0, violations: 0 });
  assert.equal(b.questionAt, null);
  assert.equal(b.firstResponseAt, null);
});

test('an unknown preset falls back to the configured default', () => {
  assert.equal(freshSessionBudget(config, 'bogus', NOW).preset, BUDGET_DEFAULT_PRESET);
});

test('normalizeSessionBudget repairs bad numbers and bad auth in the strict direction', () => {
  const b = normalizeSessionBudget({
    auth: 'full',
    preset: 'nope',
    limits: { totalSec: -1, steps: 'many', readonlyCap: 4, outputGoal: 2 },
    used: { steps: -3, readonlySteps: 2, violations: 'x' },
    questionAt: -5,
    startedAt: 0,
  }, config, NOW);
  assert.equal(b.auth, AUTH_CONSULT);
  assert.equal(b.preset, BUDGET_DEFAULT_PRESET);
  assert.equal(b.limits.totalSec, defaultBudgetConfig().presets.standard.totalSec);
  assert.equal(b.limits.steps, defaultBudgetConfig().presets.standard.steps);
  assert.equal(b.limits.readonlyCap, 4);
  assert.equal(b.limits.outputGoal, 2);
  assert.equal(b.used.steps, 0);
  assert.equal(b.used.readonlySteps, 2);
  assert.equal(b.used.violations, 0);
  assert.equal(b.questionAt, null);
});

test('steps count every call, readonlySteps only read-only calls', () => {
  let b = freshSessionBudget(config, 'quick', NOW);
  b = countStep(b, false, NOW + 1);
  b = countStep(b, true, NOW + 2);
  b = countStep(b, true, NOW + 3);
  assert.equal(b.used.steps, 3);
  assert.equal(b.used.readonlySteps, 2);
  assert.equal(countViolation(b, NOW + 4).used.violations, 1);
});

test('remaining returns zero, never a negative number', () => {
  let b = freshSessionBudget(config, 'quick', NOW);
  for (let i = 0; i < 40; i += 1) b = countStep(b, true, NOW + i);
  const r = remainingOf(b, NOW + 40);
  assert.equal(r.steps, 0);
  assert.equal(r.readonlySteps, 0);
  assert.equal(r.outputFiles, 1);
  assert.ok(r.timeSec > 0);
});

test('renew opens a whole new budget, keeps auth, and records one renewal', () => {
  let b = freshSessionBudget(config, 'quick', NOW);
  b = { ...b, auth: AUTH_EXEC, execScope: ['defaults.mjs'] };
  for (let i = 0; i < 5; i += 1) b = countStep(b, false, NOW + i);
  const renewed = renewBudget(b, config, NOW + 100);
  assert.equal(renewed.used.steps, 0);
  assert.equal(renewed.used.renewals, 1);
  assert.equal(renewed.auth, AUTH_EXEC);
  assert.deepEqual(renewed.execScope, ['defaults.mjs']);
  assert.equal(renewed.startedAt, NOW + 100);
});

test('markQuestion and markFirstDraft start and stop the first-response clock', () => {
  let b = freshSessionBudget(config, 'standard', NOW);
  b = markQuestion(b, NOW + 10);
  assert.equal(b.questionAt, NOW + 10);
  assert.equal(markFirstDraft(b, NOW + 20).firstResponseAt, NOW + 20);
});

// -------------------------------------------------------------- migration/IO

test('migrateFromState seeds one budget per existing session id', () => {
  const state = { version: 1, sessions: { s1: { mode: 'read' }, s2: { mode: 'exec' } } };
  const migrated = migrateFromState(state, config, NOW);
  assert.equal(migrated.version, 1);
  assert.deepEqual(Object.keys(migrated.sessions), ['s1', 's2']);
  assert.equal(migrated.sessions.s1.preset, BUDGET_DEFAULT_PRESET);
  assert.equal(migrated.sessions.s1.auth, AUTH_CONSULT);
});

test('migrateFromState on a legacy/empty state is a blank budget file', () => {
  assert.deepEqual(migrateFromState(defaultState(), config, NOW), defaultBudgetState());
  assert.deepEqual(migrateFromState({}, config, NOW), defaultBudgetState());
  assert.deepEqual(migrateFromState(null, config, NOW), defaultBudgetState());
});

test('withBudgetSession is copy-on-write and refreshes updatedAt', () => {
  const state = defaultBudgetState();
  const b = freshSessionBudget(config, 'quick', NOW);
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
  assert.equal(Object.keys(state.sessions).length, 3); // input untouched
});

// ------------------------------------------------------------ stale reviving

test('reviveStaleBudget keeps a record whose start is still within the budget span', () => {
  const b = freshSessionBudget(config, 'standard', NOW);
  assert.strictEqual(reviveStaleBudget(b, config, NOW + 1000), b, 'a live record is returned untouched');
  const stillLive = { ...b, startedAt: NOW - 60 * 60 * 1000 }; // 1h < 6h floor
  assert.strictEqual(reviveStaleBudget(stillLive, config, NOW), stillLive);
});

test('reviveStaleBudget opens a fresh turn for a days-old restored record', () => {
  const stale = freshSessionBudget(config, 'quick', NOW - 3 * 24 * 3600 * 1000);
  stale.auth = AUTH_EXEC;
  stale.execScope = ['C:\\work'];
  stale.used = { steps: 30, readonlySteps: 0, elapsedSec: 999999, outputFiles: 1, renewals: 2, violations: 3 };
  stale.questionAt = NOW - 3 * 24 * 3600 * 1000 + 10;

  const revived = reviveStaleBudget(stale, config, NOW);
  assert.equal(revived.startedAt, NOW, 'the clock restarts now');
  assert.equal(revived.preset, 'quick', 'the preset is kept');
  assert.equal(revived.auth, AUTH_EXEC, 'authorisation is kept');
  assert.deepEqual(revived.execScope, ['C:\\work'], 'scope is kept');
  assert.equal(revived.used.steps, 0, 'spend counters reset');
  assert.equal(revived.used.elapsedSec, 0, 'elapsed resets, so the first call is not denied');
  assert.equal(revived.questionAt, null, 'old question stamp is cleared');
});

test('reviveStaleBudget preserves custom limits and resists malformed input', () => {
  const stale = freshSessionBudget(config, 'standard', NOW - 40 * 3600 * 1000);
  stale.custom = true;
  stale.limits = { ...stale.limits, steps: 7 };
  const revived = reviveStaleBudget(stale, config, NOW);
  assert.equal(revived.custom, true);
  assert.equal(revived.limits.steps, 7, 'hand-set limits survive a revive');
  assert.strictEqual(reviveStaleBudget(null, config, NOW), null);
  assert.strictEqual(reviveStaleBudget([], config, NOW).length, 0);
});
