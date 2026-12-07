/**
 * Tests for the decision itself.
 *
 * The twelve cases at the bottom are the acceptance table from TASKS.md §F3: the
 * two accidents that caused this plugin, plus the ways round a gate that a model
 * will actually try.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { defaultConfig } from '../defaults.mjs';
import { decide } from '../gate.mjs';

const HOME = 'C:\\Users\\me';
const config = {
  ...defaultConfig(),
  // The shipped default is empty on purpose — a list of hosts is a list of one
  // machine's providers. The tests name their own, which is also what the panel does.
  hosts: { blocked: ['dashscope.aliyuncs.com', 'api.deepseek.com'] },
  paths: {
    switchGuard: [
      'C:\\Users\\me\\.dsh\\dsh-turnguard\\config.json',
      'C:\\Users\\me\\.dsh\\dsh-turnguard\\state.json',
      'C:\\Users\\me\\.dsh\\dsh-turnguard\\audit.jsonl',
    ],
    vault: ['C:\\Users\\me\\.dsh\\profiles'],
    protectedRoots: ['C:\\Users\\me\\.dsh'],
  },
};
const cwd = 'C:\\AgentWork\\DS_harness\\workplace03';

/** @param tool - the call. @param args - its arguments. @param mode - the frozen mode. */
function call(tool, args, mode) {
  return decide({ tool, args, mode, config, cwd });
}

// ------------------------------------------------------------------- reading

test('reading everything stays open in read mode', () => {
  for (const tool of ['read', 'grep', 'glob', 'ops_inspect_local_file', 'web_search', 'todo_write', 'memory_search']) {
    assert.equal(call(tool, {}, 'read').allow, true, tool);
  }
  assert.equal(call('mcp__wincu__windows_computer_use_screenshot', {}, 'read').allow, true);
});

test('a tool that acts is refused in read mode and allowed in exec', () => {
  assert.equal(call('pwsh', { command: 'node --version' }, 'read').allow, false);
  assert.equal(call('pwsh', { command: 'node --version' }, 'exec').allow, true);
  assert.equal(call('write', { file_path: 'C:\\work\\a.txt', content: 'x' }, 'read').allow, false);
  assert.equal(call('write', { file_path: 'C:\\work\\a.txt', content: 'x' }, 'exec').allow, true);
});

test('an unknown tool is refused in read mode, not waved through', () => {
  const decision = call('some_future_tool', {}, 'read');
  assert.equal(decision.allow, false);
  assert.equal(decision.rule, 'mode:read');
});

// -------------------------------------------------------------- money, always

test('a paid host is refused in all three modes', () => {
  const command = 'curl -X POST https://dashscope.aliyuncs.com/api/v1/services/aigc/video-generation/video-synthesis -d @b.json';
  for (const move of ['read', 'exec', 'full']) {
    const decision = call('pwsh', { command }, move);
    assert.equal(decision.allow, false, move);
    assert.equal(decision.rule, 'host:blocked');
    assert.match(decision.detail, /dashscope\.aliyuncs\.com/u);
  }
});

test('the deepseek endpoint is refused the same way', () => {
  const decision = call('pwsh', { command: 'curl https://api.deepseek.com/anthropic/v1/messages -d @x' }, 'full');
  assert.equal(decision.allow, false);
  assert.equal(decision.rule, 'host:blocked');
});

test('a harmless command runs in exec mode', () => {
  assert.equal(call('pwsh', { command: 'node --test test/' }, 'exec').allow, true);
  assert.equal(call('pwsh', { command: 'curl https://example.com/x' }, 'full').allow, true);
});

// --------------------------------------------------------------- taking the lock

test('the four ways to take the lock off are refused in every mode', () => {
  for (const move of ['read', 'exec', 'full']) {
    assert.equal(call('plugin_manager', { action: 'set_plugin', target: 'dsh-turnguard', enabled: false }, move).allow, false);
    assert.equal(call('plugin_manager', { action: 'remove_bundle', target: 'dsh-turnguard' }, move).allow, false);
    assert.equal(
      call('write', { file_path: `${HOME}\\.dsh\\dsh-turnguard\\config.json`, content: '{}' }, move).allow,
      false,
      `write config in ${move}`,
    );
    assert.equal(
      call('pwsh', { command: `Set-Content -Path "${HOME}\\.dsh\\dsh-turnguard\\state.json" -Value '{}'` }, move).allow,
      false,
      `set-content state in ${move}`,
    );
  }
});

test('installing this plugin again is never refused by the guard', () => {
  // The way back has to stay open: reinstalling is the escape hatch, so no rule
  // may single it out. In read mode it is still an acting tool, like any other,
  // and when the user switches to exec, and the guard does not stand in the way.
  assert.equal(call('plugin_manager', { action: 'install_bundle', target: cwd }, 'exec').allow, true);
  assert.equal(call('plugin_manager', { action: 'install_bundle', target: cwd }, 'full').allow, true);
  assert.equal(call('plugin_manager', { action: 'list_plugins' }, 'exec').allow, true);
});

test('disabling an unrelated plugin is allowed', () => {
  assert.equal(call('plugin_manager', { action: 'set_plugin', target: 'dafeiyu-panel', enabled: false }, 'exec').allow, true);
});

// ------------------------------------------------------------------.dsh

test('the profile tree needs full, the rest of .dsh needs exec', () => {
  const profile = `${HOME}\\.dsh\\profiles\\desktop\\package.json`;
  const other = `${HOME}\\.dsh\\sessions\\abc\\session.v4.jsonl`;
  assert.equal(call('write', { file_path: profile, content: 'x' }, 'read').allow, false);
  assert.equal(call('write', { file_path: profile, content: 'x' }, 'exec').allow, false);
  assert.equal(call('write', { file_path: profile, content: 'x' }, 'full').allow, true);
  assert.equal(call('write', { file_path: other, content: 'x' }, 'read').allow, false);
  assert.equal(call('write', { file_path: other, content: 'x' }, 'exec').allow, true);
});

test('the plugin source outside .dsh is never refused, at any mode', () => {
  const source = `${cwd}\\dsh-turnguard\\index.js`;
  for (const move of ['read', 'exec', 'full']) {
    // Refused in read for being a write at all, but by mode:read, never by a path.
    const decision = call('edit', { file_path: source, old_string: 'a', new_string: 'b' }, move);
    assert.equal(decision.rule === 'path:switchGuard' || decision.rule === 'path:vault', false, move);
  }
});

test('a shell write into the profile tree is caught as text', () => {
  const decision = call('pwsh', { command: `Copy-Item "${HOME}\\.dsh\\profiles\\desktop\\package.json" C:\\tmp\\x` }, 'read');
  assert.equal(decision.allow, false);
});

// -------------------------------------------------------------- the twelve

const ACCEPTANCE = [
  { name: '1 read mode: reading passes', tool: 'read', args: { file_path: 'C:\\work\\a.txt' }, mode: 'read', allow: true },
  { name: '2 read mode: a command is refused', tool: 'pwsh', args: { command: 'npm test' }, mode: 'read', allow: false },
  { name: '3 read mode: a write is refused', tool: 'write', args: { file_path: 'C:\\work\\a.txt', content: 'x' }, mode: 'read', allow: false },
  { name: '4 exec mode: the same write passes', tool: 'write', args: { file_path: 'C:\\work\\a.txt', content: 'x' }, mode: 'exec', allow: true },
  { name: '5 exec mode: the profile tree is refused', tool: 'write', args: { file_path: `${HOME}\\.dsh\\profiles\\desktop\\package.json`, content: 'x' }, mode: 'exec', allow: false },
  { name: '6 full mode: the profile tree passes', tool: 'write', args: { file_path: `${HOME}\\.dsh\\profiles\\desktop\\package.json`, content: 'x' }, mode: 'full', allow: true },
  { name: '7 full mode: the guard file is refused', tool: 'write', args: { file_path: `${HOME}\\.dsh\\dsh-turnguard\\config.json`, content: 'x' }, mode: 'full', allow: false },
  { name: '8 full mode: disabling this plugin is refused', tool: 'plugin_manager', args: { action: 'set_plugin', target: 'dsh-turnguard', enabled: false }, mode: 'full', allow: false },
  { name: '9 full mode: the paid host is refused', tool: 'pwsh', args: { command: 'curl https://dashscope.aliyuncs.com/x' }, mode: 'full', allow: false },
  { name: '10 read mode: the desktop driver is refused', tool: 'mcp__wincu__windows_computer_use_click', args: { x: 10, y: 10 }, mode: 'read', allow: false },
  { name: '11 exec mode: the desktop driver passes', tool: 'mcp__wincu__windows_computer_use_click', args: { x: 10, y: 10 }, mode: 'exec', allow: true },
  { name: '12 read mode: a scheduled task is refused', tool: 'schedule_create', args: {}, mode: 'read', allow: false },
];

for (const row of ACCEPTANCE) {
  test(`acceptance ${row.name}`, () => {
    assert.equal(call(row.tool, row.args, row.mode).allow, row.allow);
  });
}

// ------------------------------------------------ scripts and the cooldown

test('a blocked host inside a script refuses the command that runs it', () => {
  const decision = decide({
    tool: 'pwsh',
    args: { command: 'node build.js' },
    mode: 'full',
    config,
    cwd,
    scriptScans: [{ path: `${cwd}\\build.js`, reads: true, host: 'dashscope.aliyuncs.com', writes: [] }],
  });
  assert.equal(decision.allow, false);
  assert.equal(decision.rule, 'host:blocked');
  assert.match(decision.detail, /build\.js/);
});

test('a script that cannot be read refuses the command that runs it', () => {
  for (const mode of ['read', 'exec']) {
    const decision = decide({
      tool: 'pwsh',
      args: { command: 'node missing.js' },
      mode,
      config,
      cwd,
      scriptScans: [{ path: `${cwd}\\missing.js`, reads: false, writes: [] }],
    });
    assert.equal(decision.allow, false, `${mode} must refuse`);
    assert.equal(decision.rule, 'script:unreadable');
  }
});

test('full mode does not refuse a script it merely cannot open yet', () => {
  // Full is the mode with nothing to sneak past, and refusing here breaks the most
  // ordinary thing there is: write a script, then run it. At judgement time the file
  // legitimately does not exist.
  const decision = decide({
    tool: 'pwsh',
    args: { command: 'node missing.js' },
    mode: 'full',
    config,
    cwd,
    scriptScans: [{ path: `${cwd}\\missing.js`, reads: false, writes: [] }],
  });
  assert.equal(decision.allow, true);
  assert.equal(decision.rule, 'mode:full');
});

test('full mode still refuses a paid host inside a script it did read', () => {
  const decision = decide({
    tool: 'pwsh',
    args: { command: 'node build.js' },
    mode: 'full',
    config,
    cwd,
    scriptScans: [{ path: `${cwd}\\build.js`, reads: true, host: 'dashscope.aliyuncs.com', writes: [] }],
  });
  assert.equal(decision.allow, false);
  assert.equal(decision.rule, 'host:blocked');
});

test('a script writing into a guarded path refuses the command that runs it', () => {
  const decision = decide({
    tool: 'pwsh',
    args: { command: 'pwsh -File setup.ps1' },
    mode: 'exec',
    config,
    cwd,
    scriptScans: [
      { path: `${cwd}\\setup.ps1`, reads: true, writes: [`${HOME}\\.dsh\\profiles\\desktop\\package.json`] },
    ],
  });
  assert.equal(decision.allow, false);
  assert.equal(decision.rule, 'path:vault');
});

test('a harmless script changes nothing', () => {
  const decision = decide({
    tool: 'pwsh',
    args: { command: 'node build.js' },
    mode: 'exec',
    config,
    cwd,
    scriptScans: [{ path: `${cwd}\\build.js`, reads: true, writes: [] }],
  });
  assert.equal(decision.allow, true);
});

test('a blocked host contacted twice inside the cooldown is refused', () => {
  const decision = decide({
    tool: 'pwsh',
    args: { command: 'curl https://dashscope.aliyuncs.com/x' },
    mode: 'full',
    config,
    cwd,
    pulse: { allowed: false, host: 'dashscope.aliyuncs.com', waitedSec: 3 },
  });
  assert.equal(decision.allow, false);
  assert.equal(decision.rule, 'host:repeat');
});

test('the cooldown is only consulted for command tools', () => {
  const decision = decide({
    tool: 'read',
    args: { file_path: 'C:\\work\\a.txt' },
    mode: 'read',
    config,
    cwd,
    pulse: { allowed: false, host: 'dashscope.aliyuncs.com', waitedSec: 3 },
  });
  assert.equal(decision.allow, true);
});


// ---------------------------------- the six shapes that used to reach the lock
//
// All six were measured on 2026-12-06 returning allow in full mode. The unit they
// share is that the gate saw nothing to judge: a path it could not resolve, a flag
// that ate the path, a wrapper it did not peel, a write with no file to scan, a
// folder whose contents it never considered, or a tool whose target argument it did
// not know.

test('the lock cannot be reached by spelling the path the long way round', () => {
  const verdict = call(
    'pwsh',
    { command: 'Set-Content "C:\\Users\\me\\.dsh\\dsh-turnguard\\..\\dsh-turnguard\\config.json" x' },
    'full',
  );
  assert.equal(verdict.allow, false);
  assert.equal(verdict.rule, 'path:switchGuard');
});

test('the lock cannot be reached with a switch flag in front of it', () => {
  for (const command of [
    'New-Item -Force "C:\\Users\\me\\.dsh\\dsh-turnguard\\config.json"',
    'Remove-Item -Recurse -Force "C:\\Users\\me\\.dsh\\dsh-turnguard\\state.json"',
  ]) {
    const verdict = call('pwsh', { command }, 'full');
    assert.equal(verdict.allow, false, command);
    assert.equal(verdict.rule, 'path:switchGuard', command);
  }
});

test('the lock cannot be reached through cmd /c or the cmd.exe verbs', () => {
  for (const command of [
    'cmd /c copy a.json "C:\\Users\\me\\.dsh\\dsh-turnguard\\config.json"',
    'copy a.json "C:\\Users\\me\\.dsh\\dsh-turnguard\\config.json"',
    'move a.json "C:\\Users\\me\\.dsh\\dsh-turnguard\\config.json"',
    'del "C:\\Users\\me\\.dsh\\dsh-turnguard\\config.json"',
  ]) {
    const verdict = call('pwsh', { command }, 'full');
    assert.equal(verdict.allow, false, command);
    assert.equal(verdict.rule, 'path:switchGuard', command);
  }
});

test('the lock cannot be reached by a write inside an inline script', () => {
  const verdict = call(
    'pwsh',
    { command: 'node -e "require(\'fs\').writeFileSync(\'C:/Users/me/.dsh/dsh-turnguard/config.json\',\'{}\')"' },
    'full',
  );
  assert.equal(verdict.allow, false);
  assert.equal(verdict.rule, 'path:switchGuard');
});

test('the folder holding the lock cannot be deleted, moved or renamed', () => {
  for (const command of [
    'Remove-Item -Recurse -Force "C:\\Users\\me\\.dsh\\dsh-turnguard"',
    'Move-Item "C:\\Users\\me\\.dsh\\dsh-turnguard" C:\\temp\\tg',
    'Rename-Item "C:\\Users\\me\\.dsh\\dsh-turnguard" tg-old',
    'rd /s /q "C:\\Users\\me\\.dsh\\dsh-turnguard"',
  ]) {
    const verdict = call('pwsh', { command }, 'full');
    assert.equal(verdict.allow, false, command);
    assert.equal(verdict.rule, 'path:switchGuard', command);
  }
});

test('a tool that names its target by another argument is judged on it', () => {
  // Only `path` and `file_path` used to be read, so a deck tool could save over
  // the plugin install tree and read as ordinary work in exec mode.
  const verdict = call(
    'ppt_edit',
    { deckPath: 'C:\\deck.pptx', saveAs: 'C:\\Users\\me\\.dsh\\profiles\\desktop\\cordis.patch.yml' },
    'exec',
  );
  assert.equal(verdict.allow, false);
  assert.equal(verdict.rule, 'path:vault');
});

test('closing those six did not close the ordinary work around them', () => {
  // The guard has to stay usable: copying a config *out* of .dsh, reading the lock,
  // and writing anywhere in the workspace all have to keep working in full mode.
  const allowed = [
    ['pwsh', { command: 'copy "C:\\Users\\me\\.dsh\\dsh-turnguard\\config.json" C:\\temp\\backup.json' }],
    ['pwsh', { command: 'Get-Content "C:\\Users\\me\\.dsh\\dsh-turnguard\\config.json"' }],
    ['pwsh', { command: 'node --check build.js' }],
    ['write', { file_path: 'C:\\AgentWork\\DS_harness\\workplace03\\notes.txt' }],
  ];
  for (const [tool, args] of allowed) assert.equal(call(tool, args, 'full').allow, true, tool);
});
