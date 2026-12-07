/**
 * Tests for reading scripts before running them.
 *
 * Every fixture here is a temporary file, so the assertions are about behaviour and
 * not about whatever happens to be on this machine.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { looksLikeScript, readHead, scanCommand, scanScript, scriptIn } from '../scripts.mjs';

const root = mkdtempSync(join(tmpdir(), 'turnguard-scripts-'));
process.on('exit', () => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // best effort
  }
});

const config = {
  hosts: { blocked: ['dashscope.aliyuncs.com', 'api.deepseek.com'] },
  limits: { scriptScanLines: 200 },
  paths: { switchGuard: [], vault: [], protectedRoots: [] },
};

/** Write a fixture and return its path. */
function fixture(name, body) {
  const path = join(root, name);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, body, 'utf8');
  return path;
}

test('a known extension is a script, an unknown one is not', () => {
  assert.equal(looksLikeScript('build.ps1'), true);
  assert.equal(looksLikeScript('run.js'), true);
  assert.equal(looksLikeScript('notes.txt'), false);
  assert.equal(looksLikeScript('pwsh'), false);
});

test('a script named by -File is found', () => {
  assert.equal(scriptIn(`pwsh -File ${root}\\a.ps1`, root), `${root}\\a.ps1`);
});

test('a bare interpreter call finds its first script argument', () => {
  assert.equal(scriptIn(`node --inspect ${root}\\b.js --flag`, root), `${root}\\b.js`);
  assert.equal(scriptIn(`python -u ${root}\\c.py`, root), `${root}\\c.py`);
});

test('a command with no script returns nothing', () => {
  assert.equal(scriptIn('curl https://example.com', root), undefined);
  assert.equal(scriptIn('node --version', root), undefined);
});

test('a relative script is resolved against the working directory', () => {
  const found = scriptIn('node run.js', root);
  assert.equal(found, join(root, 'run.js'));
});

test('a script path built from a variable is not guessed at', () => {
  assert.equal(scriptIn('node $env:SCRIPT', root), undefined);
  assert.equal(scriptIn('node %TEMP%\\x.js', root), undefined);
});

test('the head reader stops at the line limit', () => {
  const path = fixture('long.js', Array.from({ length: 50 }, (_, i) => `// ${i}`).join('\n'));
  const head = readHead(path, 10);
  assert.equal(head.lines, 50);
  assert.equal(head.head.split('\n').length, 10);
});

test('a missing file reads as nothing rather than throwing', () => {
  assert.equal(readHead(join(root, 'nope.js'), 10), undefined);
});

test('a scan reports a blocked host and the line it is on', () => {
  const path = fixture('pay.js', "const url = 'https://dashscope.aliyuncs.com/v1';\n");
  const scan = scanScript(path, config, 200);
  assert.equal(scan.host, 'dashscope.aliyuncs.com');
  assert.equal(scan.reads, true);
});

test('a scan of a harmless script reports no host', () => {
  const path = fixture('plain.js', "console.log('hello');\n");
  const scan = scanScript(path, config, 200);
  assert.equal(scan.host, undefined);
  assert.deepEqual(scan.writes, []);
});

test('a host past the line limit is not read', () => {
  const lines = [...Array.from({ length: 30 }, () => '// filler'), "fetch('https://api.deepseek.com/v1')"];
  const path = fixture('deep.js', lines.join('\n'));
  assert.equal(scanScript(path, config, 10).host, undefined);
  assert.equal(scanScript(path, config, 200).host, 'api.deepseek.com');
});

test('a command that names a paying script is scanned through', () => {
  const path = fixture('call.js', "fetch('https://dashscope.aliyuncs.com/api/v1');\n");
  const scans = scanCommand(`node ${path}`, root, config);
  assert.equal(scans.length, 1);
  assert.equal(scans[0].host, 'dashscope.aliyuncs.com');
});

test('the same script named twice is scanned once', () => {
  const path = fixture('twice.js', 'console.log(1);\n');
  const scans = scanCommand(`node ${path} && node ${path}`, root, config);
  assert.equal(scans.length, 1);
});

test('a scan reports writes that the script would perform', () => {
  const path = fixture('writer.ps1', "Set-Content -Path 'C:\\x\\y.txt' -Value 'hi'\n");
  const scan = scanScript(path, config, 200);
  assert.ok(scan.writes.some((target) => target.toLowerCase().includes('y.txt')));
});
