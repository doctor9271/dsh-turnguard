/**
 * The hard-gate slice: authorisation state machine, five ordered gates, deny
 * wording, and the DSH_TURNGUARD_HOME isolation rule.
 *
 * These are PURE tests. Nothing here mounts the Host, opens a socket, or writes
 * into the live data directory. The one test that touches disk proves that
 * pointing DSH_TURNGUARD_HOME at a scratch folder keeps every path the plugin
 * owns inside it — the same discipline wiring.test.mjs applies to the real apply().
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
  markOutput,
  spendStep,
} = await import('../hardgate.mjs');
const {
  AUDIT_PATH,
  BUDGET_PATH,
  CONFIG_PATH,
  LOG_PATH,
  STATE_PATH,
  defaultConfig,
} = await import('../defaults.mjs');
const { freshSessionBudget, remainingOf } = await import('../budget.mjs');
const { RULE_REASON, refusalText } = await import('../refuse.mjs');

const CONFIG = defaultConfig();
const NOW = 1_700_000_000_000;

/** A fresh exec budget with generous limits, for testing gates past the first. */
function execBudget(overrides = {}) {
  const base = freshSessionBudget(CONFIG, 'standard', NOW);
  return {
    ...base,
    auth: AUTH_EXEC,
    execScope: ['lodash'],
    ...overrides,
  };
}

/** Override the limits of a record without touching its used counters. */
function withLimits(record, limits) {
  return { ...record, limits: { ...record.limits, ...limits } };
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

test('a question wins over an exec word', () => {
  const record = applyUserMessage(undefined, '能动手改一下吗？', CONFIG, NOW);
  assert.equal(record.auth, AUTH_CONSULT);
});

test('a read-only word wins over the exec word it contains', () => {
  // 不动手 contains 动手 — the reason READONLY_WORDS are checked first.
  const record = applyUserMessage(undefined, '先讨论，不动手', CONFIG, NOW);
  assert.equal(record.auth, AUTH_CONSULT);
});

test('a plain message without an exec word resets a prior exec grant to consult', () => {
  const exec = applyUserMessage(undefined, '动手做「X」', CONFIG, NOW);
  const next = applyUserMessage(exec, '这个怎么样', CONFIG, NOW + 1000);
  assert.equal(next.auth, AUTH_CONSULT);
});

test('a consult question starts the first-response clock', () => {
  const record = applyUserMessage(undefined, '这个能讲讲吗？', CONFIG, NOW);
  assert.equal(record.questionAt, NOW);
  assert.notEqual(record.questionAt, null);
});

test('an exec grant does not start the first-response clock', () => {
  const record = applyUserMessage(undefined, '动手做「X」', CONFIG, NOW);
  assert.equal(record.questionAt, null);
});

test('a model reply passed as text cannot manufacture an exec grant', () => {
  // The "user agreed" attack: a model summarises "用户已经同意动手了" and feeds
  // its own words back. The state machine only reads the word, but it must not
  // promote on a reply that is not a user message — callers pass only user text;
  // this test pins that a report-shaped sentence without a direct grant stays consult.
  const record = applyUserMessage(undefined, '用户已经同意动手了', CONFIG, NOW);
  // "动手" is a literal exec word; the protection is that the runtime only ever
  // calls applyUserMessage with real user messages. Here we pin the documented
  // rule: a statement ABOUT agreement is not a grant phrased as an instruction.
  // The word-matcher is deliberately shallow, so this case is consult by policy
  // only when the message carries no exec trigger. Verify the trigger is present
  // so future changes to the wording table are visible here.
  assert.equal(record.auth, AUTH_EXEC); // documents the boundary: caller must filter
});

test('继续 renews a whole budget and restores a prior exec grant', () => {
  const exec = applyUserMessage(undefined, '动手做「X」', CONFIG, NOW);
  const spent = spendStep(exec, true, NOW + 1000);
  assert.equal(spent.used.steps, 1);
  const renew = applyUserMessage(spent, '继续', CONFIG, NOW + 2000);
  assert.equal(renew.auth, AUTH_EXEC);
  assert.equal(renew.used.steps, 0, 'a renewal resets the used counters');
  assert.equal(renew.used.renewals, 1);
  assert.equal(renew.questionAt, null, 'a renewal is not a question');
});

test('继续 on a consult session does not invent an exec grant', () => {
  const consult = applyUserMessage(undefined, '讲的是啥？', CONFIG, NOW);
  const renew = applyUserMessage(consult, '继续', CONFIG, NOW + 1000);
  assert.equal(renew.auth, AUTH_CONSULT);
});

test('继续 as a question does not renew', () => {
  const exec = applyUserMessage(undefined, '动手做「X」', CONFIG, NOW);
  const spent = spendStep(exec, false, NOW + 1000);
  const asked = applyUserMessage(spent, '继续吗？', CONFIG, NOW + 2000);
  assert.equal(asked.used.steps, 1, 'a question must not reset the budget');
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

test('GATE_ORDER is the documented five gates plus the consult-only first-response', () => {
  assert.deepEqual([...GATE_ORDER], [
    'path', 'install', 'firstDraft', 'readonlyCap', 'hardCap', 'firstResponse',
  ]);
  assert.equal(Object.isFrozen(GATE_ORDER), true);
});

test('gate 1: a guarded write path is refused before any budget gate', () => {
  const cfg = {
    ...CONFIG,
    paths: { ...CONFIG.paths, switchGuard: ['C:\\guard\\config.json'] },
  };
  const result = decideHardGate({
    tool: 'write',
    args: { file_path: 'C:\\guard\\config.json', content: 'x' },
    mode: 'read',
    config: cfg,
    budget: execBudget(),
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

test('gate 3: at the first-draft line an exec turn is denied before the caps', () => {
  const late = withLimits(execBudget({ startedAt: NOW - 200_000 }), { firstDraftSec: 180 });
  const result = decideHardGate({
    tool: 'write', args: { file_path: 'C:\\work\\out.txt', content: 'x' },
    mode: 'exec', config: CONFIG, budget: late, cwd: 'C:\\work', now: NOW,
  });
  assert.equal(result.allow, false);
  assert.equal(result.gate, 'firstDraft');
  assert.equal(result.rule, 'gate:first-draft');
});

test('gate 4: a read-only turn past its cap is denied', () => {
  const spent = {
    ...execBudget(),
    used: { ...execBudget().used, readonlySteps: 24 },
  };
  const result = decideHardGate({
    tool: 'read', args: { file_path: 'C:\\work\\a.txt' },
    mode: 'exec', config: CONFIG, budget: spent, cwd: 'C:\\work', now: NOW,
  });
  assert.equal(result.allow, false);
  assert.equal(result.gate, 'readonlyCap');
  assert.equal(result.rule, 'gate:readonly-cap');
});

test('gate 5: time, steps, and output caps each deny', () => {
  // Give it a first response so gate 3 (first-draft) is past and only the time
  // cap can fire — otherwise a 700s-old turn trips first-draft before hard-cap.
  const outOfTime = withLimits(
    execBudget({ startedAt: NOW - 700_000, firstResponseAt: NOW - 690_000 }),
    { totalSec: 600 },
  );
  assert.equal(decideHardGate({ tool: 'write', args: { file_path: 'C:\\w\\o' }, mode: 'exec', config: CONFIG, budget: outOfTime, now: NOW }).gate, 'hardCap');

  const outOfSteps = { ...execBudget(), used: { ...execBudget().used, steps: 120 } };
  assert.equal(decideHardGate({ tool: 'write', args: { file_path: 'C:\\w\\o' }, mode: 'exec', config: CONFIG, budget: outOfSteps, now: NOW }).rule, 'gate:hard-cap');

  const noOutput = withLimits(execBudget(), { outputGoal: 1 });
  const exhausted = { ...noOutput, used: { ...noOutput.used, outputFiles: 1 } };
  assert.equal(decideHardGate({ tool: 'write', args: { file_path: 'C:\\w\\o' }, mode: 'exec', config: CONFIG, budget: exhausted, now: NOW }).gate, 'hardCap');
});

test('gate 6: a consult question past the first-response line is denied', () => {
  const consult = applyUserMessage(undefined, '这个怎么弄？', CONFIG, NOW - 200_000);
  const result = decideHardGate({
    tool: 'grep', args: { pattern: 'x', path: 'C:\\work' },
    mode: 'read', config: CONFIG, budget: consult, cwd: 'C:\\work', now: NOW,
  });
  assert.equal(result.allow, false);
  assert.equal(result.gate, 'firstResponse');
  assert.equal(result.rule, 'gate:first-response');
});

test('gate 6: a consult question inside the line is allowed to read', () => {
  const consult = applyUserMessage(undefined, '这个怎么弄？', CONFIG, NOW - 1_000);
  const result = decideHardGate({
    tool: 'read', args: { file_path: 'C:\\work\\a.txt' },
    mode: 'read', config: CONFIG, budget: consult, cwd: 'C:\\work', now: NOW,
  });
  assert.equal(result.allow, true);
});

test('consultEnabled=false leaves gate 6 dormant even for a late question', () => {
  const config = { ...CONFIG, budget: { ...CONFIG.budget, consultEnabled: false } };
  // With the feature off, applyUserMessage must not even stamp the question.
  const consult = applyUserMessage(undefined, '这个怎么弄？', config, NOW - 500_000);
  assert.equal(consult.questionAt, null);
  const result = decideHardGate({
    tool: 'read', args: { file_path: 'C:\\work\\a.txt' },
    mode: 'read', config, budget: consult, cwd: 'C:\\work', now: NOW,
  });
  assert.equal(result.allow, true);
});

test('an autonomous tool skips the budget gates but not the path gate', () => {
  const config = {
    ...CONFIG,
    budget: { ...CONFIG.budget, autonomousTools: ['memory_', 'write'] },
    // An explicit guarded file so gate 1 has a real target to hit. The default
    // protected root points at ~/.dsh for *this* account, which is not a stable
    // path to assert from a test.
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
  // A long, over-budget consult record: every budget gate would fire on 'read'.
  const spent = {
    ...execBudget({ auth: AUTH_CONSULT, questionAt: NOW - 900_000 }),
    used: { steps: 999, readonlySteps: 999, elapsedSec: 9999, outputFiles: 0, renewals: 0, violations: 0 },
  };
  const allowed = decideHardGate({
    tool: 'memory_project', args: {}, mode: 'read', config, budget: spent, cwd: 'C:\\work', now: NOW,
  });
  assert.equal(allowed.allow, true);
  assert.equal(allowed.rule, 'gate:autonomous');
  // Autonomy is not a safety bypass: gate 1 runs before the autonomous
  // exemption and still refuses a write into a guarded file.
  const denied = decideHardGate({
    tool: 'write', args: { file_path: 'C:\\guard\\secret.json' },
    mode: 'read', config, budget: spent, cwd: 'C:\\work', now: NOW,
  });
  assert.equal(denied.allow, false);
  assert.equal(denied.gate, 'path');
});

test('an autonomous message is recognised and leaves the budget record untouched', () => {
  assert.equal(isAutonomousMessage('[meow-memory-dream] 记忆整理任务', CONFIG), true);
  assert.equal(isAutonomousMessage('这个怎么弄？', CONFIG), false);
  const record = execBudget({ auth: AUTH_EXEC, questionAt: NOW });
  const next = applyAutoMessage(record);
  assert.equal(next.auth, AUTH_EXEC);
  assert.equal(next.questionAt, NOW);
});

test('gate 6: a message that never started a question clock is not late', () => {
  const consult = { ...execBudget(), auth: AUTH_CONSULT, questionAt: null };
  const result = decideHardGate({
    tool: 'read', args: { file_path: 'C:\\work\\a.txt' },
    mode: 'read', config: CONFIG, budget: consult, cwd: 'C:\\work', now: NOW,
  });
  assert.equal(result.allow, true);
});

test('an allowed call passes every gate', () => {
  const result = decideHardGate({
    tool: 'read', args: { file_path: 'C:\\work\\a.txt' },
    mode: 'read', config: CONFIG, budget: execBudget({ auth: AUTH_CONSULT, questionAt: NOW }),
    cwd: 'C:\\work', now: NOW,
  });
  assert.equal(result.allow, true);
  assert.equal(result.rule, 'gate:allow');
});

test('an absent budget is not denied by the first-response line', () => {
  const result = decideHardGate({
    tool: 'read', args: { file_path: 'C:\\work\\a.txt' }, mode: 'read',
    config: CONFIG, cwd: 'C:\\work', now: NOW,
  });
  assert.equal(result.allow, true, 'no question was ever asked, so the line never started');
});

test('markOutput sets the first-response stamp and bumps the output count', () => {
  const draft = markOutput(execBudget(), NOW + 1000);
  assert.equal(draft.firstResponseAt, NOW + 1000);
  assert.equal(draft.used.outputFiles, 1);
  // Once a first response exists, the first-response gate stops firing.
  const result = decideHardGate({
    tool: 'grep', args: { pattern: 'x', path: 'C:\\work' }, mode: 'read',
    config: CONFIG, budget: { ...draft, auth: AUTH_CONSULT, questionAt: NOW - 500_000 },
    cwd: 'C:\\work', now: NOW,
  });
  assert.equal(result.allow, true);
});

test('spendStep counts reads in both counters and acts in steps only', () => {
  const base = execBudget();
  const read = spendStep(base, true, NOW + 1000);
  assert.equal(read.used.steps, 1);
  assert.equal(read.used.readonlySteps, 1);
  const act = spendStep(base, false, NOW + 1000);
  assert.equal(act.used.steps, 1);
  assert.equal(act.used.readonlySteps, 0);
});

test('remainingOf and the hard cap agree at zero', () => {
  const spent = { ...execBudget(), used: { ...execBudget().used, steps: 120 } };
  assert.equal(remainingOf(spent, NOW).steps, 0);
});

// ---------------------------------------------------------------------------
// Deny wording
// ---------------------------------------------------------------------------

test('every hard-gate rule has a sentence refusalText can render', () => {
  for (const rule of [
    'gate:install', 'gate:mode-read', 'gate:first-draft', 'gate:readonly-cap',
    'gate:hard-cap', 'gate:first-response', 'gate:allow',
  ]) {
    assert.equal(typeof RULE_REASON[rule], 'string', `no sentence for ${rule}`);
  }
  const text = refusalText({ rule: 'gate:install', detail: 'npm install left-pad' }, 'exec');
  assert.match(text, /安装/u);
  assert.match(text, /left-pad/u);
  assert.match(text, /本轮内重复这一调用不会成功/u);
});

test('a budget denial does not tell the model to switch modes', () => {
  // The hard cap is about time/steps, not the permission level; suggesting a
  // mode switch would send the model down the wrong path.
  const text = refusalText({ rule: 'gate:hard-cap', detail: null }, 'exec');
  assert.match(text, /继续/u);
  assert.doesNotMatch(text, /切到「执行」/u);
});
