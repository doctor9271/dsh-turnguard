/**
 * The hard-gate slice: authorisation state machine, ordered gates (path / install /
 * per-mode time limit), deny wording, and the DSH_TURNGUARD_HOME isolation rule.
 *
 * These are PURE tests. Nothing here mounts the Host, opens a socket, or writes
 * into the live data directory.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Must be set before importing defaults.mjs — it reads this env at module load.
const SCRATCH = mkdtempSync(join(tmpdir(), 'turnguard-hardgate-'));
process.env.DSH_TURNGUARD_HOME = SCRATCH;

const {
  AUTH_CONSULT,
  AUTH_EXEC,
  GATE_ORDER,
  applyAutoMessage,
  applyUserMessage,
  applyViolation,
  decideHardGate,
  isInstallCall,
  isAutonomousTool,
  isAutonomousMessage,
} = await import('../hardgate.mjs');
const {
  AUDIT_PATH,
  BUDGET_PATH,
  CONFIG_PATH,
  LOG_PATH,
  STATE_PATH,
  defaultConfig,
} = await import('../defaults.mjs');
const { countViolation, freshSessionBudget, timeLimitOf } = await import('../budget.mjs');
const { RULE_REASON, refusalText } = await import('../refuse.mjs');

const CONFIG = defaultConfig();
const NOW = 1_700_000_000_000;

/** A fresh exec record with a named scope, for testing gates past the first. */
function execBudget(overrides = {}) {
  const base = freshSessionBudget(NOW);
  return {
    ...base,
    auth: AUTH_EXEC,
    resumeAuth: AUTH_EXEC,
    execScope: ['lodash'],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// DSH_TURNGUARD_HOME isolation
// ---------------------------------------------------------------------------

test('DSH_TURNGUARD_HOME keeps every plugin-owned path inside the scratch folder', () => {
  for (const p of [CONFIG_PATH, STATE_PATH, BUDGET_PATH, AUDIT_PATH, LOG_PATH]) {
    assert.equal(p.startsWith(SCRATCH), true, `${p} escaped ${SCRATCH}`);
  }
});

// ---------------------------------------------------------------------------
// Authorisation state machine
// ---------------------------------------------------------------------------

test('an exec word grants exec only with a named scope', () => {
  const record = applyUserMessage(undefined, '动手安装「lodash」', CONFIG, NOW);
  assert.equal(record.auth, AUTH_EXEC);
  assert.deepEqual(record.execScope, ['lodash']);
});

test('an ordinary question enters consult', () => {
  const record = applyUserMessage(undefined, '能改一下吗？', CONFIG, NOW);
  assert.equal(record.auth, AUTH_CONSULT);
});

test('执行 / 动手 override a question mark and grant exec', () => {
  const a = applyUserMessage(undefined, '能动手改一下吗？', CONFIG, NOW);
  assert.equal(a.auth, AUTH_EXEC);
  const b = applyUserMessage(undefined, '可以执行吗？', CONFIG, NOW);
  assert.equal(b.auth, AUTH_EXEC);
});

test('explicit negations stay consult even though they contain 执行 / 动手', () => {
  assert.equal(applyUserMessage(undefined, '不要执行，先看看？', CONFIG, NOW).auth, AUTH_CONSULT);
  assert.equal(applyUserMessage(undefined, '可以不要动手吗？', CONFIG, NOW).auth, AUTH_CONSULT);
  assert.equal(applyUserMessage(undefined, '先讨论，继续', CONFIG, NOW).auth, AUTH_CONSULT);
});

test('a read-only word wins over the exec word it contains', () => {
  const record = applyUserMessage(undefined, '先讨论，不动手', CONFIG, NOW);
  assert.equal(record.auth, AUTH_CONSULT);
});

test('an ordinary question resets a prior exec grant to consult', () => {
  const exec = applyUserMessage(undefined, '动手做「X」', CONFIG, NOW);
  const next = applyUserMessage(exec, '这个怎么样？', CONFIG, NOW + 1000);
  assert.equal(next.auth, AUTH_CONSULT);
  assert.equal(next.resumeAuth, AUTH_EXEC, 'the prior grant is remembered for 继续');
  assert.equal(next.startedAt, NOW + 1000, 'the consult window starts at the question');
});

test('继续 renews the time window and restores a prior exec grant', () => {
  const exec = applyUserMessage(undefined, '动手做「X」', CONFIG, NOW);
  const violated = countViolation(exec, NOW + 500);
  const renew = applyUserMessage(violated, '继续', CONFIG, NOW + 2000);
  assert.equal(renew.auth, AUTH_EXEC);
  assert.equal(renew.startedAt, NOW + 2000, 'the timer restarts');
  assert.equal(renew.used.renewals, 1);
  assert.equal(renew.used.violations, 1);
});

test('继续 restores the exec grant remembered across a consult detour', () => {
  const asked = applyUserMessage(execBudget(), '这一步为什么失败？', CONFIG, NOW + 1000);
  assert.equal(asked.auth, AUTH_CONSULT);
  assert.equal(asked.resumeAuth, AUTH_EXEC);
  const back = applyUserMessage(asked, '继续', CONFIG, NOW + 2000);
  assert.equal(back.auth, AUTH_EXEC);
  assert.equal(back.resumeAuth, AUTH_EXEC);
  assert.equal(back.startedAt, NOW + 2000);
});

test('继续 on a consult session does not invent an exec grant', () => {
  const consult = applyUserMessage(undefined, '讲的是啥？', CONFIG, NOW);
  const renew = applyUserMessage(consult, '继续', CONFIG, NOW + 1000);
  assert.equal(renew.auth, AUTH_CONSULT);
  assert.equal(renew.startedAt, NOW + 1000);
});

test('继续 as a question starts a consult window instead of a renewal', () => {
  const exec = applyUserMessage(undefined, '动手做「X」', CONFIG, NOW);
  const asked = applyUserMessage(exec, '继续吗？', CONFIG, NOW + 2000);
  assert.equal(asked.startedAt, NOW + 2000, 'the consult window starts at the question');
  assert.equal(asked.auth, AUTH_CONSULT);
  assert.equal(asked.used.renewals, 0, 'a question is not a renewal');
});

test('an automatic message changes nothing', () => {
  const record = execBudget();
  const next = applyAutoMessage(record);
  assert.deepEqual(next, record);
  assert.notEqual(next, record, 'copy-on-write: the input is never mutated');
  assert.equal(applyAutoMessage(undefined), undefined);
});

test('the second boundary violation revokes this turn exec until re-authorised', () => {
  const exec = execBudget();
  const first = applyViolation(exec, NOW + 1000);
  assert.equal(first.revoked, false);
  assert.equal(first.record.auth, AUTH_EXEC);
  const second = applyViolation(first.record, NOW + 2000);
  assert.equal(second.revoked, true);
  assert.equal(second.record.auth, AUTH_CONSULT);
});

// ---------------------------------------------------------------------------
// Gate order and deny decisions
// ---------------------------------------------------------------------------

test('GATE_ORDER is path, install, timeLimit — and frozen', () => {
  assert.deepEqual([...GATE_ORDER], ['path', 'install', 'timeLimit']);
  assert.equal(Object.isFrozen(GATE_ORDER), true);
});

test('gate 1: a guarded write path is refused before the time limit', () => {
  const cfg = {
    ...CONFIG,
    paths: { ...CONFIG.paths, switchGuard: ['C:\\guard\\config.json'] },
  };
  const result = decideHardGate({
    tool: 'write',
    args: { file_path: 'C:\\guard\\config.json', content: 'x' },
    mode: 'read',
    config: cfg,
    budget: execBudget({ startedAt: NOW - 999_000 }),
    cwd: 'C:\\work',
    now: NOW,
  });
  assert.equal(result.allow, false);
  assert.equal(result.gate, 'path');
  assert.match(result.rule, /^path:/u);
});

test('gate 1: reading a secret is refused by the path gate', () => {
  const cfg = {
    ...CONFIG,
    paths: { ...CONFIG.paths, secrets: ['C:\\vault\\.credentials.yaml'] },
  };
  const result = decideHardGate({
    tool: 'read',
    args: { file_path: 'C:\\vault\\.credentials.yaml' },
    mode: 'read',
    config: cfg,
    budget: execBudget(),
    cwd: 'C:\\work',
    now: NOW,
  });
  assert.equal(result.allow, false);
  assert.equal(result.gate, 'path');
});

test('gate 2: an install needs exec authorisation naming the target', () => {
  const result = decideHardGate({
    tool: 'pwsh',
    args: { command: 'npm install lodash' },
    mode: 'exec',
    config: CONFIG,
    budget: execBudget(),
    cwd: 'C:\\work',
    now: NOW,
  });
  assert.equal(result.allow, true, 'named in execScope, exec mode');

  const unnamed = decideHardGate({
    tool: 'pwsh',
    args: { command: 'npm install left-pad' },
    mode: 'exec',
    config: CONFIG,
    budget: execBudget(),
    cwd: 'C:\\work',
    now: NOW,
  });
  assert.equal(unnamed.allow, false);
  assert.equal(unnamed.gate, 'install');
  assert.equal(unnamed.rule, 'gate:install');
});

test('gate 2: read mode cannot install even with an exec authorisation', () => {
  const result = decideHardGate({
    tool: 'pwsh',
    args: { command: 'npm install lodash' },
    mode: 'read',
    config: CONFIG,
    budget: execBudget(),
    cwd: 'C:\\work',
    now: NOW,
  });
  assert.equal(result.allow, false);
  assert.equal(result.gate, 'install');
  assert.equal(result.rule, 'gate:mode-read');
});

test('gate 2: a consult turn cannot install', () => {
  const consult = applyUserMessage(undefined, '能装个 lodash 吗？', CONFIG, NOW);
  const result = decideHardGate({
    tool: 'pwsh', args: { command: 'npm install lodash' }, mode: 'exec',
    config: CONFIG, budget: consult, cwd: 'C:\\work', now: NOW,
  });
  assert.equal(result.allow, false);
  assert.equal(result.rule, 'gate:install');
});

test('isInstallCall recognises package managers and install tools', () => {
  assert.equal(isInstallCall('pwsh', { command: 'pnpm add react' }), true);
  assert.equal(isInstallCall('pwsh', { command: 'pip install requests' }), true);
  assert.equal(isInstallCall('plugin_manager', {}), true);
  assert.equal(isInstallCall('pwsh', { command: 'git status' }), false);
  assert.equal(isInstallCall('read', { file_path: 'x' }), false);
});

test('gate 3: read mode is denied once 5 minutes have passed', () => {
  const late = execBudget({ startedAt: NOW - 300_000 });
  const result = decideHardGate({
    tool: 'read', args: { file_path: 'C:\\work\\a.txt' },
    mode: 'read', config: CONFIG, budget: late, cwd: 'C:\\work', now: NOW,
  });
  assert.equal(result.allow, false);
  assert.equal(result.gate, 'timeLimit');
  assert.equal(result.rule, 'gate:time-limit');
  assert.match(result.detail, /只读/u);
  assert.match(result.detail, /300 秒/u);
});

test('gate 3: a consult turn is denied at 3 minutes in either mode', () => {
  const late = freshSessionBudget(NOW - 180_000);
  for (const mode of ['read', 'exec']) {
    const result = decideHardGate({
      tool: 'read', args: { file_path: 'C:\\work\\a.txt' },
      mode, config: CONFIG, budget: late, cwd: 'C:\\work', now: NOW,
    });
    assert.equal(result.allow, false);
    assert.equal(result.gate, 'timeLimit');
    assert.match(result.detail, /咨询态/u);
    assert.match(result.detail, /180 秒/u);
  }
});

test('gate 3: exec mode gets 15 minutes, not 5', () => {
  const atTen = execBudget({ startedAt: NOW - 600_000 });
  const allowed = decideHardGate({
    tool: 'write', args: { file_path: 'C:\\work\\out.txt' },
    mode: 'exec', config: CONFIG, budget: atTen, cwd: 'C:\\work', now: NOW,
  });
  assert.equal(allowed.allow, true);

  const atFifteen = execBudget({ startedAt: NOW - 900_000 });
  const denied = decideHardGate({
    tool: 'write', args: { file_path: 'C:\\work\\out.txt' },
    mode: 'exec', config: CONFIG, budget: atFifteen, cwd: 'C:\\work', now: NOW,
  });
  assert.equal(denied.allow, false);
  assert.equal(denied.gate, 'timeLimit');
  assert.equal(denied.rule, 'gate:time-limit');
  assert.match(denied.detail, /执行/u);
  assert.match(denied.detail, /900 秒/u);
});

test('gate 3: full mode is unlimited, even for an hours-old record', () => {
  const old = freshSessionBudget(NOW - 99 * 3600 * 1000);
  const result = decideHardGate({
    tool: 'write', args: { file_path: 'C:\\work\\out.txt' },
    mode: 'full', config: CONFIG, budget: old, cwd: 'C:\\work', now: NOW,
  });
  assert.equal(result.allow, true);
  assert.equal(result.rule, 'gate:allow');
});

test('gate 3: the numbers come from config and apply immediately', () => {
  const config = { ...CONFIG, timeLimit: { ...CONFIG.timeLimit, readSec: 60, execSec: 120 } };
  const fiveMin = execBudget({ startedAt: NOW - 300_000 });
  assert.equal(
    decideHardGate({ tool: 'read', args: { file_path: 'C:\\work\\a.txt' }, mode: 'read', config, budget: fiveMin, cwd: 'C:\\work', now: NOW }).rule,
    'gate:time-limit',
  );
  const oneMin = execBudget({ startedAt: NOW - 60_000 });
  assert.equal(
    decideHardGate({ tool: 'read', args: { file_path: 'C:\\work\\a.txt' }, mode: 'read', config, budget: oneMin, cwd: 'C:\\work', now: NOW }).rule,
    'gate:time-limit',
  );
  const fifty = execBudget({ startedAt: NOW - 50_000 });
  assert.equal(
    decideHardGate({ tool: 'read', args: { file_path: 'C:\\work\\a.txt' }, mode: 'read', config, budget: fifty, cwd: 'C:\\work', now: NOW }).allow,
    true,
  );
});

test('gate 3: a fresh window after 继续 is allowed again', () => {
  const late = execBudget({ startedAt: NOW - 900_000 });
  const renewed = applyUserMessage(late, '继续', CONFIG, NOW);
  assert.equal(renewed.startedAt, NOW);
  const result = decideHardGate({
    tool: 'write', args: { file_path: 'C:\\work\\out.txt' },
    mode: 'exec', config: CONFIG, budget: renewed, cwd: 'C:\\work', now: NOW + 1000,
  });
  assert.equal(result.allow, true);
});

test('an autonomous tool skips the time limit but not the path gate', () => {
  const config = {
    ...CONFIG,
    timeLimit: { ...CONFIG.timeLimit, autonomousTools: ['memory_', 'write'] },
    paths: {
      ...CONFIG.paths,
      switchGuard: ['C:\\guard\\secret.json'],
      guardTrees: [], vault: [], protectedRoots: [], guardNames: [], secrets: [],
    },
  };
  assert.equal(isAutonomousTool('memory_project', config), true);
  assert.equal(isAutonomousTool('memory_dream', config), true);
  assert.equal(isAutonomousTool('write', config), true);
  assert.equal(isAutonomousTool('read', config), false);
  const spent = freshSessionBudget(NOW - 900_000);
  const allowed = decideHardGate({
    tool: 'memory_project', args: {}, mode: 'read', config, budget: spent, cwd: 'C:\\work', now: NOW,
  });
  assert.equal(allowed.allow, true);
  assert.equal(allowed.rule, 'gate:autonomous');
  const denied = decideHardGate({
    tool: 'write', args: { file_path: 'C:\\guard\\secret.json' },
    mode: 'read', config, budget: spent, cwd: 'C:\\work', now: NOW,
  });
  assert.equal(denied.allow, false);
  assert.equal(denied.gate, 'path');
});

test('an autonomous message is recognised and leaves the record untouched', () => {
  assert.equal(isAutonomousMessage('[meow-memory-dream] 记忆整理任务', CONFIG), true);
  assert.equal(isAutonomousMessage('这个怎么弄？', CONFIG), false);
  const record = execBudget();
  const next = applyAutoMessage(record);
  assert.equal(next.auth, AUTH_EXEC);
  assert.equal(next.startedAt, record.startedAt);
});

test('a question does not start any timer of its own', () => {
  const consult = applyUserMessage(undefined, '这个怎么弄？', CONFIG, NOW - 500_000);
  assert.equal(consult.startedAt, NOW - 500_000);
  assert.equal('questionAt' in consult, false);
});

test('an allowed call passes every gate', () => {
  const result = decideHardGate({
    tool: 'read', args: { file_path: 'C:\\work\\a.txt' },
    mode: 'read', config: CONFIG, budget: freshSessionBudget(NOW),
    cwd: 'C:\\work', now: NOW,
  });
  assert.equal(result.allow, true);
  assert.equal(result.rule, 'gate:allow');
});

test('an absent budget starts a fresh window at now', () => {
  const result = decideHardGate({
    tool: 'read', args: { file_path: 'C:\\work\\a.txt' }, mode: 'read',
    config: CONFIG, cwd: 'C:\\work', now: NOW,
  });
  assert.equal(result.allow, true);
});

test('timeLimitOf and the gate agree at the limit boundary', () => {
  const b = execBudget({ startedAt: NOW - 899_000 });
  assert.equal(timeLimitOf(b, 'exec', CONFIG, NOW).exceeded, false);
  assert.equal(timeLimitOf(b, 'exec', CONFIG, NOW + 1000).exceeded, true);
});

// ---------------------------------------------------------------------------
// Deny wording
// ---------------------------------------------------------------------------

test('every hard-gate rule has a sentence refusalText can render', () => {
  for (const rule of ['gate:install', 'gate:mode-read', 'gate:time-limit', 'gate:autonomous', 'gate:allow']) {
    assert.equal(typeof RULE_REASON[rule], 'string', `no sentence for ${rule}`);
  }
  const text = refusalText({ rule: 'gate:install', detail: 'npm install left-pad' }, 'exec');
  assert.match(text, /安装/u);
  assert.match(text, /left-pad/u);
  assert.match(text, /本轮内重复这一调用不会成功/u);
});

test('a time-limit denial does not tell the model to switch modes', () => {
  const text = refusalText({ rule: 'gate:time-limit', detail: null }, 'exec');
  assert.match(text, /继续/u);
  assert.doesNotMatch(text, /切到「执行」/u);
});
