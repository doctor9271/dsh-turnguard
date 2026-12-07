/**
 * The ledger, read side.
 *
 * Appending is tested elsewhere; this file is about the panel being able to show the
 * ledger without turning a torn line into an empty page.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { readAuditTail } from '../audit.mjs';

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'turnguard-ledger-'));
  return { dir, file: join(dir, 'audit.jsonl'), done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('the tail is read newest last, and a torn line is skipped', () => {
  const spot = scratch();
  writeFileSync(
    spot.file,
    ['{"ts":"a","tool":"pwsh"}', 'not json at all', '{"ts":"b","tool":"write"}', ''].join('\n'),
    'utf8',
  );
  const read = readAuditTail(spot.file, 10);
  assert.equal(read.readable, true);
  assert.equal(read.entries.length, 2, 'the unparsable line is dropped, the rest survive');
  assert.deepEqual(read.entries.map((entry) => entry.tool), ['pwsh', 'write']);
  assert.equal(read.total, 2);
  spot.done();
});

test('the limit keeps the newest entries, not the first ones', () => {
  const spot = scratch();
  const lines = [];
  for (let index = 0; index < 40; index += 1) lines.push(JSON.stringify({ ts: String(index), tool: 'pwsh' }));
  writeFileSync(spot.file, `${lines.join('\n')}\n`, 'utf8');
  const read = readAuditTail(spot.file, 5);
  assert.deepEqual(read.entries.map((entry) => entry.ts), ['35', '36', '37', '38', '39']);
  assert.equal(read.total, 40, 'the total still counts the whole window');
  spot.done();
});

test('a missing ledger is reported, not thrown', () => {
  const spot = scratch();
  const read = readAuditTail(join(spot.dir, 'nope.jsonl'), 5);
  assert.equal(read.readable, false);
  assert.deepEqual(read.entries, []);
  spot.done();
});

test('an empty ledger reads as empty rather than unreadable', () => {
  const spot = scratch();
  writeFileSync(spot.file, '', 'utf8');
  const read = readAuditTail(spot.file, 5);
  assert.equal(read.readable, true);
  assert.equal(read.entries.length, 0);
  spot.done();
});
