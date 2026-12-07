/**
 * Tests for the switch: when a change is live, and when it waits.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { applySwitch, promotePending, viewOf } from '../switch.mjs';

const empty = { version: 1, sessions: {} };

test('an idle switch takes effect at once', () => {
  const { state, applied } = applySwitch(empty, 's1', 'exec', false, 1000);
  assert.equal(applied, 'now');
  assert.equal(state.sessions.s1.mode, 'exec');
  assert.equal(state.sessions.s1.pending, null);
  assert.equal(empty.sessions.s1, undefined, 'the input is not mutated');
});

test('a switch during a turn is queued and does not touch the live mode', () => {
  const started = applySwitch(empty, 's1', 'read', false, 1000).state;
  const { state, applied } = applySwitch(started, 's1', 'full', true, 2000);
  assert.equal(applied, 'next-turn');
  assert.equal(state.sessions.s1.mode, 'read');
  assert.equal(state.sessions.s1.pending, 'full');
});

test('the queued mode is what the next turn runs under', () => {
  const started = applySwitch(empty, 's1', 'read', false, 1000).state;
  const queued = applySwitch(started, 's1', 'full', true, 2000).state;
  const promoted = promotePending(queued, 's1');
  assert.equal(promoted.mode, 'full');
  assert.equal(promoted.state.sessions.s1.mode, 'full');
  assert.equal(promoted.state.sessions.s1.pending, null);
});

test('promoting with nothing queued changes nothing', () => {
  const started = applySwitch(empty, 's1', 'exec', false, 1000).state;
  const promoted = promotePending(started, 's1');
  assert.equal(promoted.mode, undefined);
  assert.equal(promoted.state, started);
});

test('a second queued switch replaces the first', () => {
  // There is only ever one queue. Two clicks before the turn ends means the second
  // wins, which is what a person expects from a switch — and it is why the queue is
  // a single field rather than a list.
  const started = applySwitch(empty, 's1', 'read', false, 1000).state;
  const queued = applySwitch(started, 's1', 'exec', true, 2000).state;
  const requeued = applySwitch(queued, 's1', 'full', true, 3000).state;
  assert.equal(requeued.sessions.s1.mode, 'read', 'the live mode never moves mid-turn');
  assert.equal(requeued.sessions.s1.pending, 'full');
});

test('a nonsense mode is ignored rather than stored', () => {
  const { state, applied } = applySwitch(empty, 's1', 'root', false, 1000);
  assert.equal(applied, 'ignored');
  assert.equal(state, empty);
});

test('an empty session id is ignored', () => {
  assert.equal(applySwitch(empty, '', 'exec', false, 1000).applied, 'ignored');
});

test('the panel view says which level answered and what is queued', () => {
  const started = applySwitch(empty, 's1', 'read', false, 1000).state;
  const queued = applySwitch(started, 's1', 'exec', true, 2000).state;
  const view = viewOf(queued, { mode: 'read', source: 'session', key: 's1' }, 's1');
  assert.deepEqual(view, { mode: 'read', source: 'session', pending: 'exec', options: ['read', 'exec', 'full'] });
});

test('a session with no record shows no queued mode', () => {
  const view = viewOf(empty, { mode: 'read', source: 'global', key: 'global' }, 'new');
  assert.equal(view.pending, null);
  assert.equal(view.source, 'global');
});

test('a queue that would change nothing is not reported as pending', () => {
  // Clicking the mode you are already in queues the same mode. Promoting it later is
  // harmless, but showing "next turn: read" while read is already in force is noise
  // the person has to decode every time they look at the panel.
  const started = applySwitch(empty, 's1', 'read', false, 1000).state;
  const queued = applySwitch(started, 's1', 'read', true, 2000).state;
  const view = viewOf(queued, { mode: 'read', source: 'session', key: 's1' }, 's1');
  assert.equal(view.pending, null);
  assert.equal(view.mode, 'read');
});
