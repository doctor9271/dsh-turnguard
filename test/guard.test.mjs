/**
 * Tests for the snapshot and for the sentence the model sees.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { LEVELS } from '../rules.mjs';
import { MODE_LABEL, RULE_REASON, dryRunNote, refusalText } from '../refuse.mjs';
import { beginTurn, endTurn, reset, size, snapshotOf } from '../snapshot.mjs';

test('a snapshot is frozen for the turn and dropped when it ends', () => {
  reset();
  beginTurn('s1', { mode: 'read', source: 'global', key: 'global' }, 1);
  assert.equal(snapshotOf('s1').mode, 'read');
  // A second begin for the same session replaces it — that is the next turn.
  beginTurn('s1', { mode: 'exec', source: 'session', key: 's1' }, 2);
  assert.equal(snapshotOf('s1').mode, 'exec');
  assert.equal(snapshotOf('s1').turn, 2);
  endTurn('s1');
  assert.equal(snapshotOf('s1'), undefined);
  assert.equal(size(), 0);
});

test('sessions do not see each other', () => {
  reset();
  beginTurn('a', { mode: 'read', source: 'global', key: 'global' }, 1);
  beginTurn('b', { mode: 'full', source: 'session', key: 'b' }, 1);
  assert.equal(snapshotOf('a').mode, 'read');
  assert.equal(snapshotOf('b').mode, 'full');
  endTurn('a');
  assert.equal(snapshotOf('b').mode, 'full');
  reset();
});

test('a refusal names the mode, the thing it hit, and that retrying is pointless', () => {
  const text = refusalText({ rule: 'mode:read', detail: 'pwsh 会改变磁盘' }, 'read');
  assert.match(text, /只读/u);
  assert.match(text, /pwsh/u);
  assert.match(text, /本轮内重复这一调用不会成功/u);
  assert.match(text, /下一轮/u);
});

test('a paid host refusal says it is about money, in every mode', () => {
  const text = refusalText({ rule: 'host:blocked', detail: 'dashscope.aliyuncs.com（命中 dashscope.aliyuncs.com）' }, 'full');
  assert.match(text, /全权/u);
  assert.match(text, /付费供应商/u);
  assert.match(text, /dashscope\.aliyuncs\.com/u);
});

test('a guard-file refusal does not suggest a mode would help', () => {
  const text = refusalText({ rule: 'path:switchGuard', detail: 'C:\\x\\config.json' }, 'full');
  assert.match(text, /任何档位/u);
});

test('a dry-run note quotes the rule without pretending to refuse', () => {
  const note = dryRunNote({ rule: 'mode:read', detail: 'pwsh' });
  assert.match(note, /dryRun/u);
  assert.match(note, /mode:read/u);
});

test('a long command is cut, and stays on one line', () => {
  const detail = `pwsh ${'x'.repeat(400)}\nsecond line`;
  const text = refusalText({ rule: 'mode:read', detail }, 'read');
  assert.equal(text.split('\n').some((line) => line.includes('second line')), false);
  assert.match(text, /…/u);
});

/**
 * The ledger and the refusals both print a bare rule name. A name with no sentence
 * beside it forces whoever reads the log to guess, and a guess made twice becomes a
 * belief. So the table has to keep up with the code — and this test is how it does
 * that without a human remembering to.
 */
test('every rule the code can emit has a sentence in the table', () => {
  const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const sources = ['gate.mjs', 'models.mjs', 'rules.mjs', 'hardgate.mjs'].map(read).join('\n');

  const found = new Set();
  for (const match of sources.matchAll(/['"`]([a-z_]+:[a-z-]+)['"`]/gu)) found.add(match[1]);
  // Two rules are built from a template rather than written out, so the scan above
  // cannot see them. Expanded from the same constants the gate uses.
  for (const level of LEVELS) found.add(`path:${level}`);
  for (const reason of ['read-safe', 'read-family']) found.add(`tool:${reason}`);

  const missing = [...found].filter((rule) => RULE_REASON[rule] === undefined).sort();
  assert.deepEqual(missing, [], `rules with no sentence: ${missing.join(', ')}`);
});

test('the table has no sentences for rules nothing emits', () => {
  const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const sources = ['gate.mjs', 'models.mjs', 'rules.mjs', 'hardgate.mjs'].map(read).join('\n');
  const orphans = Object.keys(RULE_REASON)
    .filter((rule) => !sources.includes(`'${rule}'`) && !rule.startsWith('path:') && !rule.startsWith('tool:'))
    .sort();
  assert.deepEqual(orphans, [], `sentences for rules nothing emits: ${orphans.join(', ')}`);
});

test('every mode has a label the model can read', () => {
  for (const mode of ['read', 'exec', 'full']) assert.equal(typeof MODE_LABEL[mode], 'string');
});
