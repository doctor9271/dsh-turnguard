/**
 * The todo reminder is OBSERVATION ONLY. These tests are the contract: it must
 * count steps, reset on `todo_write`, and never advance a todo or deny a call.
 * Everything is pure data in memory, so no Host and no disk are involved.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  TODO_DEFAULT_INTERVAL,
  TODO_WRITE,
  defaultTodoState,
  observeTool,
  pruneTodoSessions,
  resetTodo,
  todoView,
} from '../todo.mjs';

test('a fresh session is not stale and has zero steps', () => {
  const view = todoView(defaultTodoState(), 's1', 5);
  assert.equal(view.steps, 0);
  assert.equal(view.stale, false);
  assert.equal(view.interval, 5);
});

test('every non-todo tool call adds one step', () => {
  let state = defaultTodoState();
  for (let i = 1; i <= 4; i += 1) {
    const result = observeTool(state, 's1', 'read', 5, 1000 + i);
    state = result.state;
    assert.equal(result.steps, i);
    assert.equal(result.crossed, false, `no alarm before the interval (step ${i})`);
  }
  assert.equal(todoView(state, 's1', 5).steps, 4);
});

test('the call that first reaches the interval crosses exactly once', () => {
  let state = defaultTodoState();
  for (let i = 1; i <= 4; i += 1) state = observeTool(state, 's1', 'read', 5, i).state;
  const fifth = observeTool(state, 's1', 'read', 5, 5);
  assert.equal(fifth.crossed, true);
  assert.equal(fifth.steps, 5);
  // A sixth step is still stale but does not cross again — one log line, not many.
  const sixth = observeTool(fifth.state, 's1', 'read', 5, 6);
  assert.equal(sixth.crossed, false);
  assert.equal(sixth.steps, 6);
});

test('a todo_write call resets the counter to fresh', () => {
  let state = defaultTodoState();
  for (let i = 1; i <= 4; i += 1) state = observeTool(state, 's1', 'read', 5, i).state;
  const updated = observeTool(state, 's1', TODO_WRITE, 5, 100);
  assert.equal(updated.steps, 0);
  assert.equal(updated.crossed, false);
  assert.equal(todoView(updated.state, 's1', 5).stale, false);
});

test('turn/start resets the counter so an old nudge does not follow a person', () => {
  let state = defaultTodoState();
  for (let i = 1; i <= 8; i += 1) state = observeTool(state, 's1', 'read', 5, i).state;
  assert.equal(todoView(state, 's1', 5).stale, true);
  state = resetTodo(state, 's1', 200);
  assert.equal(todoView(state, 's1', 5).steps, 0);
  assert.equal(todoView(state, 's1', 5).stale, false);
});

test('sessions are independent', () => {
  let state = defaultTodoState();
  for (let i = 1; i <= 5; i += 1) state = observeTool(state, 's1', 'read', 5, i).state;
  assert.equal(todoView(state, 's1', 5).steps, 5);
  assert.equal(todoView(state, 's2', 5).steps, 0);
});

test('an empty session id is skipped, not invented into a record', () => {
  const start = defaultTodoState();
  const result = observeTool(start, '', 'read', 5, 1);
  assert.equal(result.crossed, false);
  assert.equal(result.steps, 0);
  assert.deepEqual(result.state, start);
  assert.deepEqual(resetTodo(start, '', 1), start);
});

test('the reminder never changes anything but its own counter object', () => {
  // The observer only returns state; there is no todo list in it to advance and no
  // deny path. This is the structural part of "never auto-advance / never deny".
  const SOURCE = TODO_DEFAULT_INTERVAL;
  assert.equal(SOURCE, 5, 'the documented default is the middle of 4–6 steps');
  const start = defaultTodoState();
  const result = observeTool(start, 's1', 'write', 5, 1);
  assert.notEqual(result.state, start, 'copy-on-write: the input is untouched');
  assert.deepEqual(start, defaultTodoState(), 'the original state object is unchanged');
  assert.deepEqual(Object.keys(result), ['state', 'crossed', 'steps'], 'no verdict/allow field');
});

test('the in-memory session map is capped', () => {
  let state = defaultTodoState();
  for (let i = 0; i < 205; i += 1) state = observeTool(state, `s${i}`, 'read', 5, i + 1).state;
  assert.equal(Object.keys(state.sessions).length, 200);
  // The oldest (s0..s4) are gone; the newest (s204) remains.
  assert.equal(state.sessions.s0, undefined);
  assert.notEqual(state.sessions.s204, undefined);
});

test('pruning a small map changes nothing and keeps the original intact', () => {
  const state = {
    version: 1,
    sessions: {
      a: { steps: 1, updatedAt: 100 },
      b: { steps: 2, updatedAt: 200 },
    },
  };
  const pruned = pruneTodoSessions(state, 400);
  assert.deepEqual(Object.keys(pruned.sessions).sort(), ['a', 'b']);
  assert.notEqual(pruned, state, 'copy-on-write even when nothing is dropped');
  assert.equal(state.sessions.a.updatedAt, 100, 'the original is untouched');
});
