/**
 * Tests for the cooldown.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { pulse, reset, size } from '../pulse.mjs';

test('the first contact with a host is allowed', () => {
  reset();
  assert.equal(pulse('a.example', 1, 30, 1000).allowed, true);
});

test('a second contact inside the window is refused, with the wait', () => {
  reset();
  pulse('a.example', 1, 30, 1000);
  const second = pulse('a.example', 1, 30, 5000);
  assert.equal(second.allowed, false);
  assert.equal(second.waitedSec, 4);
});

test('a contact after the window is allowed again', () => {
  reset();
  pulse('a.example', 1, 30, 1000);
  assert.equal(pulse('a.example', 1, 30, 31_000).allowed, true);
});

test('different hosts do not share a window', () => {
  reset();
  pulse('a.example', 1, 30, 1000);
  assert.equal(pulse('b.example', 1, 30, 1500).allowed, true);
});

test('a new turn starts with a clean record', () => {
  reset();
  pulse('a.example', 1, 30, 1000);
  assert.equal(pulse('a.example', 2, 30, 1500).allowed, true);
});

test('resetting one turn leaves the others alone', () => {
  reset();
  pulse('a.example', 1, 30, 1000);
  pulse('a.example', 2, 30, 1000);
  reset(1);
  assert.equal(size(), 1);
  assert.equal(pulse('a.example', 1, 30, 1100).allowed, true);
  assert.equal(pulse('a.example', 2, 30, 1100).allowed, false);
});

test('a window of zero disables the check', () => {
  reset();
  assert.equal(pulse('a.example', 1, 0, 1000).allowed, true);
  assert.equal(pulse('a.example', 1, 0, 1000).allowed, true);
  assert.equal(size(), 0);
});

test('an empty host is always allowed and never counted', () => {
  reset();
  assert.equal(pulse('', 1, 30, 1000).allowed, true);
  assert.equal(size(), 0);
});

// Restored: the newline after the opening brace belongs to the file, not to the
// formatter. Losing it here made the first statement part of the test title's line,
// which still parsed — the kind of damage that only shows up when someone edits it.
test('two sessions on the same turn number count separately', () => {
  reset();
  pulse('a.example', 3, 30, 1000, 's1');
  assert.equal(pulse('a.example', 3, 30, 1500, 's2').allowed, true);
  assert.equal(pulse('a.example', 3, 30, 2000, 's1').allowed, false);
});

test('ending a turn clears that session only', () => {
  reset();
  pulse('a.example', 3, 30, 1000, 's1');
  pulse('a.example', 3, 30, 1000, 's2');
  reset(3, 's1');
  assert.equal(size(), 1);
  // s2 never got its first attempt refused because s1 happened to finish.
  assert.equal(pulse('a.example', 3, 30, 1200, 's2').allowed, false);
  assert.equal(pulse('a.example', 3, 30, 1200, 's1').allowed, true);
});

test('clearing a turn without naming a session still clears all of them', () => {
  reset();
  pulse('a.example', 3, 30, 1000, 's1');
  pulse('a.example', 3, 30, 1000, 's2');
  reset(3);
  assert.equal(size(), 0);
});
