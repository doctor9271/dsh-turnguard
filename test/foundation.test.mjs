/**
 * The ground floor: path normalisation, containment, the resolve order, the
 * never-throwing store, and the ledger. Every case here runs without a Host.
 *
 *   node --test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { appendAudit, auditLine, excerpt, rotateIfNeeded } from '../audit.mjs';
import { classifyTool } from '../classify.mjs';
import { defaultConfig, defaultState } from '../defaults.mjs';
import { expandVars, firstRootContaining, isUnder, normalizePath, pathKey, samePath } from '../paths.mjs';
import { resolveMode, pruneSessions, withGlobalMode, withPendingMode, withSessionMode, withWorkspaceMode } from '../scope.mjs';
import { isLargerThan, readJson, writeJsonAtomic } from '../store.mjs';

/** A throwaway directory that each test may fill. */
function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'turnguard-'));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

// ---------------------------------------------------------------- paths (A3)

test('the three spellings of one directory normalise to one key', () => {
  const a = pathKey('C:\\a\\b');
  const b = pathKey('c:/a/b/');
  const c = pathKey('C:\\a\\b\\');
  assert.equal(a, 'c:\\a\\b');
  assert.equal(b, a);
  assert.equal(c, a);
});

test('normalisation keeps the display form but lowercases the key', () => {
  assert.equal(normalizePath('c:/AgentWork/x/'), 'C:\\AgentWork\\x');
  assert.equal(pathKey('c:/AgentWork/x/'), 'c:\\agentwork\\x');
});

test('a drive root keeps its backslash', () => {
  assert.equal(normalizePath('C:\\'), 'C:\\');
  assert.equal(normalizePath('C:'), 'C:\\');
});

test('unc paths keep their leading double backslash', () => {
  assert.equal(normalizePath('\\\\server\\share\\x'), '\\\\server\\share\\x');
});

test('%USERPROFILE% expands, and an unknown variable is left alone', () => {
  const env = { USERPROFILE: 'C:\\Users\\me' };
  assert.equal(expandVars('%USERPROFILE%\\.dsh', env), 'C:\\Users\\me\\.dsh');
  assert.equal(expandVars('%NOPE%\\x', env), '%NOPE%\\x');
});

test('a leading ~ expands to the profile', () => {
  const env = { USERPROFILE: 'C:\\Users\\me' };
  assert.equal(expandVars('~\\.dsh', env), 'C:\\Users\\me\\.dsh');
});

test('containment is by directory, not by string prefix', () => {
  assert.equal(isUnder('C:\\Users\\me\\.dsh\\a.json', 'C:\\Users\\me\\.dsh'), true);
  assert.equal(isUnder('C:\\Users\\me\\.dsh', 'C:\\Users\\me\\.dsh'), true);
  // The classic prefix trap: ".dsh-other" must not count as inside ".dsh".
  assert.equal(isUnder('C:\\Users\\me\\.dsh-other\\a.json', 'C:\\Users\\me\\.dsh'), false);
  assert.equal(isUnder('C:\\elsewhere\\a.json', 'C:\\Users\\me\\.dsh'), false);
});

test('samePath ignores case and separators, and refuses two empty strings', () => {
  assert.equal(samePath('C:\\A\\b', 'c:/a/B'), true);
  assert.equal(samePath('', ''), false);
});

test('the first matching root wins, in list order', () => {
  const roots = ['%USERPROFILE%\\\\.dsh\\\\profiles', '%USERPROFILE%\\\\.dsh'];
  const env = { USERPROFILE: 'C:\\Users\\me' };
  const probe = 'C:\\Users\\me\\.dsh\\profiles\\desktop\\package.json';
  const hit = firstRootContaining(probe, roots.map((r) => expandVars(r.replace(/\\\\/gu, '\\'), env)), true);
  assert.notEqual(hit, undefined);
  assert.match(String(hit), /profiles/u);
  assert.equal(firstRootContaining('C:\\Users\\me\\x.txt', ['C:\\Users\\me\\.dsh'], true), undefined);
});

// ------------------------------------------------------- scope resolution (A4)

const stateWith = (sessionId, mode) => withSessionMode(defaultState(), sessionId, mode, 1);
const configWith = (global, workspaces = {}) => ({ ...defaultConfig(), mode: { global, workspaces } });

test('a session choice wins over both defaults', () => {
  const got = resolveMode(stateWith('s1', 'full'), configWith('read', { 'C:\\w': 'read' }), 's1', 'C:\\w');
  assert.deepEqual({ mode: got.mode, source: got.source }, { mode: 'full', source: 'session' });
});

test('the workspace default wins over the global one', () => {
  const got = resolveMode(defaultState(), configWith('read', { 'C:\\w': 'exec' }), 's1', 'C:\\w');
  assert.deepEqual({ mode: got.mode, source: got.source }, { mode: 'exec', source: 'workspace' });
});

test('the global default applies to an unknown workspace', () => {
  const got = resolveMode(defaultState(), configWith('full', { 'C:\\w': 'read' }), 's1', 'C:\\other');
  assert.deepEqual({ mode: got.mode, source: got.source }, { mode: 'full', source: 'global' });
});

test('nothing configured means read, and says so', () => {
  const got = resolveMode(defaultState(), { version: 1 }, 's1', 'C:\\nowhere');
  assert.deepEqual({ mode: got.mode, source: got.source }, { mode: 'read', source: 'default' });
});

test('a garbage mode value is ignored rather than obeyed', () => {
  const got = resolveMode({ sessions: { s1: { mode: 'root' } } }, { mode: { global: 'nonsense' } }, 's1', 'C:\\w');
  assert.equal(got.mode, 'read');
  assert.equal(got.source, 'default');
});

test('a workspace key stored with different separators still matches', () => {
  const got = resolveMode(defaultState(), configWith('read', { 'c:/w/': 'exec' }), 's1', 'C:\\W');
  assert.equal(got.mode, 'exec');
  assert.equal(got.source, 'workspace');
});

test('writing a workspace default collapses duplicate spellings', () => {
  let config = configWith('read', { 'c:/w/': 'exec', 'C:\\other': 'read' });
  config = withWorkspaceMode(config, 'C:\\w', 'full');
  const keys = Object.keys(config.mode.workspaces);
  assert.equal(keys.length, 2);
  assert.equal(config.mode.workspaces['C:\\w'], 'full');
});

test('removing a workspace default leaves the global one to answer', () => {
  let config = withWorkspaceMode(configWith('read'), 'C:\\w', 'full');
  config = withWorkspaceMode(config, 'C:\\w', null);
  assert.deepEqual(config.mode.workspaces, {});
});

test('a session mode write does not mutate the input state', () => {
  const before = defaultState();
  const after = withSessionMode(before, 's1', 'exec', 7);
  assert.deepEqual(before.sessions, {});
  assert.equal(after.sessions.s1.mode, 'exec');
});

test('a pending mode is stored without changing the mode in force', () => {
  let state = withSessionMode(defaultState(), 's1', 'read', 1);
  state = withPendingMode(state, 's1', 'full', 2);
  assert.equal(state.sessions.s1.mode, 'read');
  assert.equal(state.sessions.s1.pending, 'full');
  assert.equal(resolveMode(state, configWith('read'), 's1', 'C:\\w').mode, 'read');
});

test('the global writer keeps the workspace map intact', () => {
  const config = withGlobalMode(configWith('read', { 'C:\\w': 'exec' }), 'full');
  assert.equal(config.mode.global, 'full');
  assert.equal(config.mode.workspaces['C:\\w'], 'exec');
});

// ------------------------------------------------------------ the store (A2)

test('a missing file yields the fallback and says missing', () => {
  const s = scratch();
  const got = readJson(join(s.dir, 'nope.json'), { a: 1 });
  assert.deepEqual(got.value, { a: 1 });
  assert.equal(got.status, 'missing');
  s.done();
});

test('the fallback is copied, so a caller cannot poison the default', () => {
  const s = scratch();
  const fallback = { list: [] };
  readJson(join(s.dir, 'nope.json'), fallback).value.list.push('x');
  assert.deepEqual(fallback.list, []);
  s.done();
});

test('a corrupt file is copied aside and the fallback returned', () => {
  const s = scratch();
  const file = join(s.dir, 'state.json');
  writeFileSync(file, '{{{', 'utf8');
  const got = readJson(file, defaultState());
  assert.equal(got.status, 'repaired');
  assert.ok(typeof got.backup === 'string' && existsSync(got.backup));
  assert.deepEqual(got.value, defaultState());
  s.done();
});

test('an atomic write leaves no temp file behind', () => {
  const s = scratch();
  const file = join(s.dir, 'deep', 'config.json');
  writeJsonAtomic(file, { ok: true });
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { ok: true });
  const stray = readdirSync(join(s.dir, 'deep')).filter((n) => n.includes('.tmp-'));
  assert.deepEqual(stray, []);
  s.done();
});

test('size probing reports false for a file that is not there', () => {
  const s = scratch();
  assert.equal(isLargerThan(join(s.dir, 'nope'), 1), false);
  s.done();
});

// ------------------------------------------------------------ the ledger (A5)

test('an excerpt is one line and respects the character limit', () => {
  assert.equal(excerpt('a\r\nb\tc'), 'a b c');
  assert.equal(excerpt('x'.repeat(400)).length, 201);
  assert.equal(excerpt(undefined), '');
});

test('a line carries the rule that fired, and marks a dry run', () => {
  const line = auditLine({ sessionId: 's1', tool: 'pwsh', mode: 'read', rule: 'read/needs-exec', detail: 'curl x', dryRun: true, now: 0 });
  assert.equal(line.session, 's1');
  assert.equal(line.rule, 'read/needs-exec');
  assert.equal(line.wouldBlock, true);
  assert.equal(line.ts, new Date(0).toISOString());
});

test('a non-dry-run line carries no wouldBlock flag', () => {
  assert.equal('wouldBlock' in auditLine({ tool: 'pwsh' }), false);
});

test('appending writes one parseable JSON object per line', () => {
  const s = scratch();
  const file = join(s.dir, 'audit.jsonl');
  appendAudit(file, { tool: 'pwsh', rule: 'read/needs-exec', detail: 'a' });
  appendAudit(file, { tool: 'write', rule: 'read/write', detail: 'b' });
  const lines = readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[0]).tool, 'pwsh');
  assert.equal(JSON.parse(lines[1]).tool, 'write');
  s.done();
});

test('a ledger past the limit rotates to audit.1.jsonl', () => {
  const s = scratch();
  const file = join(s.dir, 'audit.jsonl');
  writeFileSync(file, 'x'.repeat(200), 'utf8');
  assert.equal(rotateIfNeeded(file, 100), true);
  assert.equal(existsSync(file), false);
  assert.equal(existsSync(join(s.dir, 'audit.1.jsonl')), true);
  s.done();
});

test('an unwritable ledger reports failure instead of throwing', () => {
  assert.equal(appendAudit(join('\\\\?\\invalid<>', 'a.jsonl'), { tool: 'pwsh' }), false);
});

// -------------------------------------------------------- classification (B1)

test('read-only tools classify as read', () => {
  for (const name of [
    'read',
    'grep',
    'glob',
    'web_search',
    'mcp__wincu__windows_computer_use_screenshot',
    'mcp__wincu__windows_computer_use_list_windows',
    'memory_search',
    'vision_ocr',
    'ops_stat',
    'ppt_themes',
    'team_task_list',
  ]) {
    assert.equal(classifyTool(name), 'read', name);
  }
});

test('everything that can act, and everything unknown, classifies as exec', () => {
  for (const name of [
    'pwsh',
    'write',
    'edit',
    'plugin_manager',
    'mcp__wincu__windows_computer_use_click',
    'mcp__wincu__windows_computer_use_type_text',
    'vision_present',
    'vision_html_screenshot',
    'working_directory',
    'craft_mode',
    'memory_remember',
    'brand-new-tool',
    '',
    undefined,
  ]) {
    assert.equal(classifyTool(name), 'exec', String(name));
  }
});

test('every tool this machine reports lands in exactly one class', () => {
  // The names below were read off `cordis_inspect_query Tool.listTools` on
  // 2026-12-05 and trimmed to one member per family plus every tool whose
  // classification is not obvious. The point is not to pin the registry — it is
  // to notice the day a family member starts answering the wrong way.
  const mustRead = [
    'acp_cache',
    'cordis_inspect_list',
    'craft_status',
    'deck_issue_get',
    'job_output',
    'mcp__craft__core_evidence_browse',
    'mcp__craft__core_text_read',
    'mcp__rea__binary_session',
    'ops_diff',
    'ops_read_pdf',
    'propose_action',
    'purge_status',
    'remote_list_hosts',
    'remote_read_session',
    'schedule_view',
    'search_context',
    'suggest_next_steps',
    'vision_describe',
    'wait_agent',
    'weather',
  ];
  const mustExec = [
    'compress_no_such_tool',
    'craft_cli',
    'craft_install',
    'deck_issue_create',
    'deck_issue_patch',
    'edit',
    'job_kill',
    'mcp__craft__core_target_open',
    'mcp__craft__core_evidence_export',
    'mcp__rea__open_binary',
    'mcp__wincu__windows_computer_use_launch_app',
    'mcp__wincu__windows_computer_use_batch',
    'ops_copy',
    'ops_edit_file',
    'ops_move',
    'ops_remove',
    'ops_replace',
    'ops_write_file',
    'plugin_manager',
    'ppt_absorb',
    'ppt_create',
    'ppt_render',
    'present',
    'purge_apply',
    'purge_revert',
    'pwsh',
    'remote_send_message',
    'run_code',
    'schedule_create',
    'schedule_edit',
    'send_message',
    'sidebar_open',
    'subagent',
    'subagent_codex',
    'subagent_fork',
    'team_task_create',
    'team_task_update',
    'update_goal',
    'workflow',
    'write',
  ];
  for (const name of mustRead) assert.equal(classifyTool(name), 'read', name);
  for (const name of mustExec) assert.equal(classifyTool(name), 'exec', name);
});

test('the shipped defaults refuse every model until one is ticked', () => {
  const config = defaultConfig();
  assert.deepEqual(config.models.allowed, []);
  assert.equal(config.dryRun, true);
  // Empty, because a shipped list of hosts is a list of somebody else's providers.
  // The panel asks for the owner's own, and `hosts` is editable from there.
  assert.deepEqual(config.hosts.blocked, []);
  assert.equal(config.mode.global, 'read');
  assert.deepEqual(config.mode.workspaces, {});
});

test('the guarded roots follow DSH_HOME rather than one machine spelling', () => {
  // The bug this pins: `%USERPROFILE%\\.dsh` names the author's folder. A portable
  // install, a second account or a moved `.dsh` would have been guarded nowhere.
  const config = defaultConfig();
  const roots = [...config.paths.vault, ...config.paths.protectedRoots];
  assert.ok(roots.length > 0);
  assert.equal(pathKey(expandVars(config.paths.protectedRoots[0])) !== '', true);

  // Either spelling is acceptable as long as it resolves to where DSH actually keeps
  // its state. Written this way so the test stays true on a machine without
  // `%USERPROFILE%` (the fallback) and on one where `DSH_HOME` disagrees with it.
  const home = process.env.DSH_HOME ?? process.env.USERPROFILE ?? process.env.HOME;
  assert.ok(typeof home === 'string' && home !== '');
  // `DSH_HOME` already names `.dsh` itself; `%USERPROFILE%` names the folder above it.
  const expected = process.env.DSH_HOME !== undefined && process.env.DSH_HOME.trim() !== ''
    ? home
    : `${home}\\.dsh`;
  assert.equal(
    pathKey(expandVars(config.paths.protectedRoots[0])),
    pathKey(expected),
    'the protected root has to be the .dsh actually in use',
  );
});

test('a session record older than the age rule is dropped', () => {
  const old = 1000;
  const state = {
    version: 1,
    sessions: { 'stale-one': { mode: 'exec', pending: null, updatedAt: old } },
  };
  const { state: next, dropped } = pruneSessions(state, old + 31 * 24 * 60 * 60 * 1000);
  assert.equal(dropped, 1);
  assert.deepEqual(next.sessions, {});
});

test('a record with no timestamp is kept, because guessing old changes behaviour', () => {
  const state = { version: 1, sessions: { 'no-stamp': { mode: 'full' } } };
  const { state: next, dropped } = pruneSessions(state, Date.now());
  assert.equal(dropped, 0);
  assert.equal(next.sessions['no-stamp'].mode, 'full');
});

test('the cap keeps the newest records and drops the rest', () => {
  const now = 10_000_000;
  const sessions = {};
  for (let index = 0; index < 5; index += 1) {
    sessions[`s${String(index)}`] = { mode: 'read', pending: null, updatedAt: now - index * 10 };
  }
  const { state, dropped } = pruneSessions({ version: 1, sessions }, now, { cap: 2 });
  assert.equal(dropped, 3);
  assert.deepEqual(Object.keys(state.sessions).sort(), ['s0', 's1']);
});

test('a queued switch nobody stayed for stops being queued', () => {
  // The promise a pending mode makes is about the *next* turn. A conversation
  // that never had one has no next turn, so the line "next turn: exec" sat on the
  // panel for as long as the install lived. Measured 2026-12-07.
  const stamp = 1_000_000;
  const state = {
    version: 1,
    sessions: { 'closed-before-turn': { mode: 'read', pending: 'exec', updatedAt: stamp } },
  };
  const fresh = pruneSessions(state, stamp + 60_000);
  assert.equal(fresh.expired, 0);
  assert.equal(fresh.state.sessions['closed-before-turn'].pending, 'exec');

  const late = pruneSessions(state, stamp + 25 * 60 * 60 * 1000);
  assert.equal(late.expired, 1);
  assert.equal(late.state.sessions['closed-before-turn'].pending, null);
  assert.equal(late.state.sessions['closed-before-turn'].mode, 'read', 'the live mode is untouched');
  assert.equal(late.dropped, 0, 'expiring a queue is not dropping a record');
});
