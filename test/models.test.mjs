/**
 * Tests for the model allow-list.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { callRefusalText, decideCall, hasAnyEntry, isBackgroundPurpose, matchModel, normaliseEntry } from '../models.mjs';

const config = { models: { allowed: ['our-free-model/hy4flash-free', 'dashscope/*'] } };

test('an entry needs both halves', () => {
  assert.equal(normaliseEntry('a/b'), 'a/b');
  assert.equal(normaliseEntry('  a / b  '), 'a/b');
  assert.equal(normaliseEntry('a'), null);
  assert.equal(normaliseEntry('/b'), null);
  assert.equal(normaliseEntry('a/'), null);
  assert.equal(normaliseEntry(''), null);
  assert.equal(normaliseEntry(null), null);
});

test('an exact pair matches only itself', () => {
  assert.equal(matchModel(['p/m'], 'p', 'm'), 'p/m');
  assert.equal(matchModel(['p/m'], 'p', 'n'), null);
  assert.equal(matchModel(['p/m'], 'q', 'm'), null);
});

test('a wildcard covers the provider and nothing else', () => {
  assert.equal(matchModel(['p/*'], 'p', 'anything'), 'p/*');
  assert.equal(matchModel(['p/*'], 'q', 'anything'), null);
});

test('case is significant', () => {
  assert.equal(matchModel(['P/m'], 'p', 'm'), null);
});

test('an empty list refuses everything', () => {
  assert.equal(decideCall({ config: { models: { allowed: [] } }, provider: 'p', model: 'm' }).allow, false);
  assert.equal(hasAnyEntry([]), false);
});

test('a listed model is allowed', () => {
  const verdict = decideCall({ config, provider: 'dashscope', model: 'qwen-max' });
  assert.equal(verdict.allow, true);
  assert.equal(verdict.rule, 'model:listed');
});

test('an unlisted model is refused and named', () => {
  const verdict = decideCall({ config, provider: 'api', model: 'paid' });
  assert.equal(verdict.allow, false);
  assert.equal(verdict.detail, 'api/paid');
});

test('housekeeping on the session route is allowed when that route is listed', () => {
  const verdict = decideCall({ config, provider: 'dashscope', model: 'qwen-max', purpose: 'session-title', route: 'dashscope/qwen-max' });
  assert.equal(verdict.allow, true);
  assert.equal(verdict.rule, 'model:listed');
});

test('housekeeping is exempt from the list, because a session that cannot compact dies', () => {
  const empty = { models: { allowed: [] } };
  const verdict = decideCall({ config: empty, provider: 'p', model: 'housekeeping-model', purpose: 'compaction' });
  assert.equal(verdict.allow, true);
  assert.equal(verdict.rule, 'model:housekeeping');
  assert.equal(verdict.background, true);
  assert.equal(hasAnyEntry([]), false);
});

test('a conversation call is never housekeeping', () => {
  const verdict = decideCall({ config: { models: { allowed: [] } }, provider: 'p', model: 'm', purpose: 'chat' });
  assert.equal(verdict.allow, false);
  assert.equal(verdict.background, false);
});

test('no purpose is not housekeeping either', () => {
  assert.equal(decideCall({ config: { models: { allowed: [] } }, provider: 'p', model: 'm' }).allow, false);
});

test('the three background purposes are recognised', () => {
  assert.equal(isBackgroundPurpose('session-title'), true);
  assert.equal(isBackgroundPurpose('compaction'), true);
  assert.equal(isBackgroundPurpose('auto-review'), true);
  assert.equal(isBackgroundPurpose('chat'), false);
  assert.equal(isBackgroundPurpose(undefined), false);
});

test('the refusal names the model and does not invite a retry', () => {
  const text = callRefusalText({ detail: 'api/paid' }, false);
  assert.match(text, /api\/paid/);
  assert.match(text, /不会成功/);
});

test('an empty list gets its own instruction', () => {
  const text = callRefusalText({ detail: 'api/paid' }, true);
  assert.match(text, /读取模型/);
});
