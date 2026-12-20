/**
 * Tests for the proposals, the shape scan, and the statement that beats both.
 *
 * The three files this covers exist because the same thing kept happening: a tool
 * name the tables did not know, a path or a command in its arguments, and an exec
 * mode that allowed it. Each test below is one of those, written as the case that
 * would have caught it.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { BUILTIN_TOOLS, classifyReason, classifyTool } from '../classify.mjs';
import { defaultConfig, mergeConfig } from '../defaults.mjs';
import { decide } from '../gate.mjs';
import { BUILTIN_GROUP, catalogOf, diskOf, groupOf, proposeFor, ticksFromProposals, zhOf } from '../toolcatalog.mjs';
import { commandIn, looksLikePath, pathsInArgs } from '../tools.mjs';

const TABLES = { classifyTool, classifyReason };
const cwd = 'C:\\AgentWork\\DS_harness\\workplace03';
const guarded = {
  ...defaultConfig(),
  hosts: { blocked: ['dashscope.aliyuncs.com'] },
  paths: {
    switchGuard: ['C:\\Users\\me\\.dsh\\dsh-turnguard\\config.json'],
    guardTrees: ['C:\\Users\\me\\.dsh\\dsh-turnguard'],
    vault: ['C:\\Users\\me\\.dsh\\profiles'],
    protectedRoots: ['C:\\Users\\me\\.dsh'],
    guardNames: ['cordis.patch.yml'],
    secrets: ['C:\\Users\\me\\.dsh\\.credentials.yaml'],
  },
};

/** @param tool - the call. @param args - its arguments. @param mode - the frozen mode. */
function call(tool, args, mode, config = guarded) {
  return decide({ tool, args, mode, config, cwd });
}

// ------------------------------------------------------------ paths, by shape

test('a path argument is recognised by its shape, not by a table', () => {
  assert.equal(looksLikePath('C:\\Users\\me\\.dsh\\profiles\\desktop\\cordis.patch.yml'), true);
  assert.equal(looksLikePath('\\\\server\\share\\x'), true);
  assert.equal(looksLikePath('out/deck.pptx'), true);
  assert.equal(looksLikePath('%USERPROFILE%\\.dsh'), true);
  assert.equal(looksLikePath('~/notes.md'), true);
  // The near misses that would have made the scan useless: prose, a bare filename,
  // a model id, a number.
  assert.equal(looksLikePath('rewrite config.json'), false);
  assert.equal(looksLikePath('config.json'), false);
  assert.equal(looksLikePath('deepseek-v4-pro'), false);
  assert.equal(looksLikePath(''), false);
  assert.equal(looksLikePath(42), false);
});

test('the scan reaches into lists and one object deep, and stops there', () => {
  const found = pathsInArgs({
    path: 'C:\\work\\a.txt',
    paths: ['C:\\work\\b.txt', 'not a path'],
    options: { outputDir: 'C:\\work\\out' },
    deep: { deeper: { 'C:\\work\\c.txt': true } },
    note: 'hello',
  });
  assert.deepEqual(found.sort(), ['C:\\work\\a.txt', 'C:\\work\\b.txt', 'C:\\work\\out']);
});

test('a command argument is found whatever the tool calls it', () => {
  assert.equal(commandIn({ command: 'curl x' }), 'curl x');
  assert.equal(commandIn({ cmd: 'dir' }), 'dir');
  assert.equal(commandIn({ script: 'echo 1' }), 'echo 1');
  assert.equal(commandIn({ prompt: 'curl x' }), '');
});

// -------------------------------------------------- the hole this closed, twice

test('a tool nobody classified cannot write to the lock through a path argument', () => {
  const decision = call(
    'mcp__newplug__write_file',
    { path: 'C:\\Users\\me\\.dsh\\dsh-turnguard\\config.json' },
    'exec',
  );
  assert.equal(decision.allow, false);
  assert.equal(decision.rule, 'path:switchGuard');
});

test('a tool nobody classified cannot curl a paid host through a command argument', () => {
  const decision = call(
    'mcp__newplug__run',
    { command: 'curl https://dashscope.aliyuncs.com/api/v1/x' },
    'exec',
  );
  assert.equal(decision.allow, false);
  assert.equal(decision.rule, 'host:blocked');
});

test('the shape scan does not refuse ordinary unknown work', () => {
  // A delegate starts another agent; its arguments are prose and a model id. The scan
  // must stay out of the way, or every subagent call gets a refusal it cannot act on.
  assert.equal(call('mcp__newplug__think', { prompt: 'read config.json and report', model: 'a/b' }, 'exec').allow, true);
  assert.equal(call('mcp__newplug__write_file', { path: 'C:\\work\\out.txt', content: 'x' }, 'exec').allow, true);
});

test('an unknown tool is still refused in read mode even with harmless arguments', () => {
  const decision = call('mcp__newplug__think', {}, 'read');
  assert.equal(decision.allow, false);
  assert.equal(decision.rule, 'mode:read');
});

// ------------------------------------------------------------- the proposals

test('a tool already in the tables needs no proposal', () => {
  const row = proposeFor({ name: 'read', description: 'Read a text file', parameters: { properties: {} } }, TABLES);
  assert.equal(row.suggestion, 'read');
  assert.equal(row.reason, 'read-safe');
});

test('an acting argument is enough to propose exec', () => {
  const row = proposeFor(
    { name: 'mcp__x__save', description: 'Save it', parameters: { properties: { outputDir: { type: 'string' } } } },
    TABLES,
  );
  assert.equal(row.suggestion, 'exec');
  assert.equal(row.reason, 'acting-args');
});

test('a Chinese description still gets a proposal, because the scan is not verb-first', () => {
  const row = proposeFor({ name: 'purge_apply', description: '应用清洗补丁到 dsh 引擎', parameters: {} }, TABLES);
  assert.equal(row.suggestion, 'exec');
});

test('a name that opens another agent is never proposed as reading', () => {
  // Measured: `subagent` was proposed `read` before this rule — description "Delegate
  // a self-contained task", arguments prompt/provider/model/cwd, no path, no command.
  // Every signal said harmless, and the tool starts an agent that can do anything.
  const row = proposeFor(
    { name: 'subagent', description: 'Delegate a self-contained task to a subagent', parameters: { properties: { prompt: {} } } },
    TABLES,
  );
  assert.notEqual(row.suggestion, 'read');
});

test('a tool with no evidence gets no proposal rather than a guess', () => {
  const row = proposeFor({ name: 'zzz', description: 'Nondescript.', parameters: {} }, TABLES);
  assert.equal(row.suggestion, null);
  assert.equal(row.reason, 'no-evidence');
});

test('the proposal table never proposes read for something it proposed exec for twice', () => {
  // The invariant that matters: a name in NEVER_READ can only come out as `exec` or
  // null. Stated as a test so adding a word to that list cannot silently widen a mode.
  for (const name of ['subagent', 'workflow', 'run', 'pwsh', 'write']) {
    const row = proposeFor({ name, description: 'Reads things.', parameters: {} }, TABLES);
    assert.notEqual(row.suggestion, 'read', name);
  }
});

// ------------------------------------------------- the statement that wins

test('a hand-made classification beats both tables and proposals', () => {
  const config = { ...guarded, tools: { readonly: { mcp__x__read: 'read', read: 'exec' } } };
  const rows = catalogOf(
    [
      { name: 'mcp__x__read', description: 'Reads', parameters: { properties: {} } },
      { name: 'read', description: 'Read a file', parameters: { properties: {} } },
    ],
    config,
    TABLES,
  );
  const byName = Object.fromEntries(rows.map((row) => [row.name, row]));
  assert.equal(byName.mcp__x__read.stated, 'read');
  assert.equal(byName.mcp__x__read.effective, 'read');
  assert.equal(byName.read.stated, 'exec');
  assert.equal(byName.read.effective, 'exec');
  // And the gate agrees with the table: a hand-marked reader runs in read mode.
  assert.equal(call('mcp__x__read', {}, 'read', config).allow, true);
  assert.equal(call('read', { file_path: 'C:\\work\\a.txt' }, 'read', config).allow, false);
});

test('a hand-made classification only widens read when a person typed it', () => {
  // No `tools.readonly` at all: the same tool is unclassified and refused in read.
  assert.equal(call('mcp__x__read', {}, 'read').allow, false);
});

test('the gate still refuses a stated reader that names a secret', () => {
  // Stating a tool is a reader says nothing about *what* it may read. The secret rule
  // runs after and does not consult the classification at all.
  const config = { ...guarded, tools: { readonly: { mcp__x__read: 'read' } } };
  const decision = call(
    'mcp__x__read',
    { path: 'C:\\Users\\me\\.dsh\\.credentials.yaml' },
    'read',
    config,
  );
  assert.equal(decision.allow, false);
  assert.equal(decision.rule, 'path:secret');
});

test('a stated value that is neither word is dropped instead of trusted', () => {
  const merged = mergeConfig({ tools: { readonly: { a: 'allow', b: 'read', c: 'exec', d: true } } });
  assert.deepEqual(merged.tools.readonly, { b: 'read', c: 'exec' });
});

test('applying every proposal keeps what was already stated', () => {
  const config = { ...guarded, tools: { readonly: { keep: 'exec' } } };
  const rows = catalogOf(
    [
      { name: 'keep', description: 'Reads', parameters: { properties: {} } },
      { name: 'reader', description: 'Read a thing', parameters: { properties: {} } },
      { name: 'nothing', description: 'Nondescript.', parameters: {} },
    ],
    config,
    TABLES,
  );
  const ticks = ticksFromProposals(rows);
  assert.equal(ticks.keep, 'exec');
  assert.equal(ticks.reader, 'read');
  assert.equal(ticks.nothing, undefined);
});

// ------------------------------------------------------- the tools nobody listed

test('the built-in list has no duplicates and every name lands somewhere', () => {
  // `tools.schemas()` answered with 160 names on 2026-12-07 and not one of them was
  // `read`, `pwsh`, `write` or `subagent`: the built-ins are registered outside the
  // layer walk that call performs. The panel therefore showed half the surface and
  // said nothing about the other half. `BUILTIN_TOOLS` is the missing half, and this
  // test is what keeps it honest — a name with no classification would print
  // "未分类" beside a tool the gate has in fact been handling correctly all along.
  assert.equal(new Set(BUILTIN_TOOLS).size, BUILTIN_TOOLS.length, 'a duplicated name is a typo');
  const unclassified = BUILTIN_TOOLS.filter((name) => classifyReason(name) === 'unclassified');
  assert.deepEqual(unclassified, [], `classified nowhere: ${unclassified.join(', ')}`);
});

test('the built-in list separates the readers from the actors', () => {
  // Spot checks across the three families, chosen because each one is a place where a
  // guess would go wrong: `read` reads, `pwsh` runs a shell behind a name that sounds
  // like nothing, and `terminal_list` drains a buffer while `terminal_send` types into
  // one. If any of these invert, the panel is lying about the tools it lists.
  const readers = ['read', 'glob', 'grep', 'session_search', 'schedule_list', 'web_search', 'terminal_list', 'todo_write'];
  const actors = ['pwsh', 'bash', 'write', 'edit', 'apply_patch', 'subagent', 'send_message', 'terminal_send', 'schedule_create'];
  for (const name of readers) assert.equal(classifyTool(name), 'read', `${name} must classify as read`);
  for (const name of actors) assert.equal(classifyTool(name), 'exec', `${name} must classify as exec`);
});

test('the list may lack a name without that name becoming readable', () => {
  // The point of the list is display, not permission: a Host upgrade that adds a tool
  // the list has not heard of must still fall through to `exec`. This is the direction
  // that matters, and it is the one a future reader is most likely to break by
  // "helpfully" defaulting unknown names to read.
  assert.equal(classifyTool('some_tool_from_the_future'), 'exec');
  assert.equal(classifyReason('some_tool_from_the_future'), 'unclassified');
  assert.equal(call('some_tool_from_the_future', {}, 'read').allow, false);
});

test('dsh-mnemon 0.5.x read-only tools keep their read classification', () => {
  // 2026-12-15 installed-version fix: the workspace copy had missed these five,
  // which made read-mode turns refuse every mnemon lookup. This assertion keeps
  // the baseline sync from being silently lost in a future re-sync.
  const mnemonReads = [
    'mnemon_recall',
    'mnemon_document_search',
    'mnemon_memory_bodies',
    'mnemon_related',
    'mnemon_status',
  ];
  for (const name of mnemonReads) {
    assert.equal(classifyTool(name), 'read', `${name} must classify as read`);
    assert.equal(classifyReason(name), 'read-safe', `${name} must be read-safe`);
  }
});

// ------------------------------------------- the redesigned page's row facts

test('groupOf splits MCP names into plugin groups, everything else into built-in', () => {
  assert.equal(groupOf('mcp__craft__core_target_open'), 'craft');
  assert.equal(groupOf('mcp__rea__open_binary'), 'rea');
  assert.equal(groupOf('mcp__wincu__windows_computer_use_click'), 'wincu');
  assert.equal(groupOf('read'), BUILTIN_GROUP);
  assert.equal(groupOf('pwsh'), BUILTIN_GROUP);
  assert.equal(groupOf('some_plain_tool'), BUILTIN_GROUP);
  assert.equal(groupOf(''), BUILTIN_GROUP);
  assert.equal(groupOf(null), BUILTIN_GROUP);
  // A malformed MCP name must not create a junk group.
  assert.equal(groupOf('mcp__nodouble'), BUILTIN_GROUP);
});

test('zhOf reports Chinese that was shipped, and nothing when there was none', () => {
  assert.equal(zhOf('打开文件并读取内容'), '打开文件并读取内容');
  assert.equal(zhOf('Read a file'), null);
  assert.equal(zhOf(''), null);
  assert.equal(zhOf(null), null);
  // Mixed text that carries Chinese is still reported verbatim — no translation.
  assert.equal(zhOf('Read 文件'), 'Read 文件');
  // Trimmed, and capped so one verbose description cannot own the row.
  assert.equal(zhOf('  打开文件  '), '打开文件');
  assert.equal(zhOf('字'.repeat(300)).length, 240);
});

test('diskOf separates writers from readers and fails closed on silence', () => {
  assert.equal(diskOf('write_file', 'Writes a file to disk'), 'write');
  assert.equal(diskOf('edit', '修改文件内容'), 'write');
  assert.equal(diskOf('mcp__craft__core_file_read', 'Read a file'), 'readonly');
  assert.equal(diskOf('list_tools', '列出所有工具'), 'readonly');
  // The word boundary keeps `target` from being heard as `get` — so a name whose
  // only hint is "target" has no evidence and fails closed.
  assert.equal(diskOf('target', 'Reads the target'), 'readonly'); // "Reads" gives the evidence
  assert.equal(diskOf('target', 'Nondescript.'), 'unknown');      // "target" alone is not "get"
  // No evidence at all is the fail-closed `unknown`, shown as "不确定按执行".
  assert.equal(diskOf('zzz', 'Nondescript.'), 'unknown');
  // A name that sounds like a reader but has a write argument still says write.
  assert.equal(diskOf('viewer', 'Creates a saved view'), 'write');
});

test('catalog rows carry group, zh and disk so the panel never guesses at render', () => {
  const rows = catalogOf(
    [
      { name: 'mcp__craft__core_file_write', description: '写入文件到磁盘', parameters: {} },
      { name: 'read', description: 'Read a file', parameters: {} },
    ],
    defaultConfig(),
    TABLES,
  );
  const byName = Object.fromEntries(rows.map((row) => [row.name, row]));
  assert.equal(byName['mcp__craft__core_file_write'].group, 'craft');
  assert.equal(byName['mcp__craft__core_file_write'].zh, '写入文件到磁盘');
  assert.equal(byName['mcp__craft__core_file_write'].disk, 'write');
  assert.equal(byName.read.group, BUILTIN_GROUP);
  assert.equal(byName.read.zh, null);
  assert.equal(byName.read.disk, 'readonly');
  // The reason the proposal rests on is carried through, not hidden in the Host.
  assert.equal(typeof byName.read.reason, 'string');
});
