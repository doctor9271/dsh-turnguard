/**
 * v3.2: 安装意向 + 面板允许 + 轮尾安装选择卡的数据部分。
 * 纯函数测试（不挂 Host、不落盘、不联网）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AUTH_EXEC,
  applyUserMessage,
  decideHardGate,
  installAllowed,
  isInstallCall,
} from '../hardgate.mjs';
import { installIntentOf, freshSessionBudget } from '../budget.mjs';
import { defaultConfig, INSTALL_ALLOW_TTL_MS } from '../defaults.mjs';
import { addInstallAsk, clearInstallAsk, installAskOf } from '../installask.mjs';
import { answerInstallAsk, installAskView } from '../http.mjs';

const CONFIG = defaultConfig();
const NOW = 1_700_000_000_000;

function execBudget(overrides = {}) {
  return {
    ...freshSessionBudget(NOW),
    auth: AUTH_EXEC,
    resumeAuth: AUTH_EXEC,
    execScope: ['lodash'],
    ...overrides,
  };
}

test('installIntentOf reads a positive install sentence and rejects questions and negations', () => {
  assert.equal(installIntentOf('帮我安装这个插件'), true);
  assert.equal(installIntentOf('装一下'), true);
  assert.equal(installIntentOf('装个 lodash 吧'), true);
  assert.equal(installIntentOf('装'), true);
  assert.equal(installIntentOf('这个怎么安装？'), false);
  assert.equal(installIntentOf('不要安装它'), false);
  assert.equal(installIntentOf('先看看'), false);
  assert.equal(installIntentOf(''), false);
});

test('a positive install sentence sets installIntent; a question resets it', () => {
  const intent = applyUserMessage(undefined, '帮我安装这个插件', CONFIG, NOW);
  assert.equal(intent.installIntent, true);
  assert.equal(intent.auth, AUTH_EXEC);
  const asked = applyUserMessage(intent, '这个怎么安装？', CONFIG, NOW + 1);
  assert.equal(asked.installIntent, false);
  assert.equal(asked.auth, 'consult');
});

test('installIntent lets an un-named install through where a bare exec grant does not', () => {
  const withIntent = applyUserMessage(undefined, '帮我安装这个插件', CONFIG, NOW);
  const a = decideHardGate({
    tool: 'pwsh', args: { command: 'npm install left-pad' }, mode: 'exec',
    config: CONFIG, budget: withIntent, cwd: 'C:\\work', now: NOW,
  });
  assert.equal(a.allow, true);

  const noIntent = execBudget();
  const b = decideHardGate({
    tool: 'pwsh', args: { command: 'npm install left-pad' }, mode: 'exec',
    config: CONFIG, budget: noIntent, cwd: 'C:\\work', now: NOW,
  });
  assert.equal(b.allow, false);
  assert.equal(b.rule, 'gate:install');
  assert.equal(b.installAsk, true);
  assert.equal(b.installTarget, 'left-pad');
});

test('a panel allow entry is honoured for 24 hours and expires after', () => {
  const allowed = { ...CONFIG, timeLimit: { ...CONFIG.timeLimit, installAllow: [{ name: 'left-pad', expiresAt: NOW + INSTALL_ALLOW_TTL_MS }] } };
  const hit = decideHardGate({
    tool: 'pwsh', args: { command: 'npm install left-pad' }, mode: 'exec',
    config: allowed, budget: execBudget(), cwd: 'C:\\work', now: NOW,
  });
  assert.equal(hit.allow, true);

  const expired = { ...CONFIG, timeLimit: { ...CONFIG.timeLimit, installAllow: [{ name: 'left-pad', expiresAt: NOW - 1 }] } };
  const miss = decideHardGate({
    tool: 'pwsh', args: { command: 'npm install left-pad' }, mode: 'exec',
    config: expired, budget: execBudget(), cwd: 'C:\\work', now: NOW,
  });
  assert.equal(miss.allow, false);
  assert.equal(miss.rule, 'gate:install');
  assert.equal(installAllowed([{ name: 'left-pad', expiresAt: NOW + 1 }], 'left-pad', NOW), true);
  assert.equal(installAllowed([{ name: 'left-pad', expiresAt: NOW }], 'left-pad', NOW), false);
  assert.equal(installAllowed(['left-pad'], 'left-pad', NOW), true);
});

test('a full mode install skips the install gate entirely (no ask)', () => {
  const b = decideHardGate({
    tool: 'pwsh', args: { command: 'npm install left-pad' }, mode: 'full',
    config: CONFIG, budget: execBudget(), cwd: 'C:\\work', now: NOW,
  });
  assert.equal(b.allow, true);
});

test('installAsk data: add, read back, copy-on-write, clear', () => {
  const state = {};
  const next = addInstallAsk(state, { sessionId: 's1', turn: 3, target: 'left-pad', tool: 'pwsh' }, NOW);
  assert.equal(state.installAsks, undefined);
  const ask = installAskOf(next, 's1', 3);
  assert.equal(ask.items.length, 1);
  assert.equal(ask.items[0].target, 'left-pad');
  const again = addInstallAsk(next, { sessionId: 's1', turn: 3, target: 'left-pad', tool: 'pwsh' }, NOW + 1);
  assert.equal(installAskOf(again, 's1', 3).items.length, 1, 'dedupe by target');
  assert.equal(installAskOf(clearInstallAsk(next, 's1', 3), 's1', 3), null);
});

test('http install-ask view and answer route shape', () => {
  let state = addInstallAsk({}, { sessionId: 's1', turn: 3, target: 'left-pad', tool: 'pwsh' }, NOW);
  const called = [];
  const api = {
    installAsk: (sid, turn) => installAskOf(state, sid, turn),
    resolveInstallAsk: (sid, turn, action) => {
      called.push([sid, turn, action]);
      state = clearInstallAsk(state, sid, turn);
      return { ok: true, action };
    },
  };
  const view = installAskView(api, { session: 's1', turn: '3' });
  assert.equal(view.ok, true);
  assert.equal(view.ask.items[0].target, 'left-pad');
  assert.equal(installAskView(api, { session: 's1', turn: '4' }).ask, null);
  assert.equal(answerInstallAsk(api, { session: 's1', turn: 3, action: 'maybe' }).status, 400);
  const answered = answerInstallAsk(api, { session: 's1', turn: 3, action: 'allow' });
  assert.equal(answered.status, 200);
  assert.deepEqual(called, [['s1', 3, 'allow']]);
});
