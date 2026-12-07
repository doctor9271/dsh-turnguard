/**
 * Tests for reading a shell command as text.
 *
 * The cases come from the two accidents that started this plugin, plus the handful
 * of shapes a PowerShell one-liner actually takes on this machine.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { blockedHostIn, hostMatch, hostsIn, segments, writePathsIn } from '../command.mjs';

const BLOCKED = ['dashscope.aliyuncs.com', 'api.deepseek.com'];

// ------------------------------------------------------------------ segments

test('a chain splits on && and || but not inside quotes', () => {
  assert.deepEqual(segments('cd x && node a.js || echo no'), ['cd x', 'node a.js', 'echo no']);
  assert.deepEqual(segments('git commit -m "a && b; c | d"'), ['git commit -m "a && b; c | d"']);
  assert.deepEqual(segments("echo 'one; two' | Select-Object -First 1"), ["echo 'one; two'", 'Select-Object -First 1']);
});

test('newlines and semicolons both split', () => {
  assert.deepEqual(segments('a\r\nb;c'), ['a', 'b', 'c']);
  assert.deepEqual(segments('   '), []);
  assert.deepEqual(segments(''), []);
});

// -------------------------------------------------------------------- hosts

test('a full url yields its host, lower-cased', () => {
  assert.deepEqual(hostsIn('curl https://DashScope.Aliyuncs.com/api/v1/x'), ['dashscope.aliyuncs.com']);
  assert.deepEqual(hostsIn('Invoke-RestMethod -Uri "http://api.deepseek.com/anthropic/v1/messages"'), ['api.deepseek.com']);
});

test('a bare host with a path is still a host', () => {
  assert.deepEqual(hostsIn('curl dashscope.aliyuncs.com/compatible-mode/v1/chat'), ['dashscope.aliyuncs.com']);
});

test('a port and a userinfo do not hide the host', () => {
  assert.deepEqual(hostsIn('curl http://user:pw@api.deepseek.com:443/x'), ['api.deepseek.com']);
  assert.deepEqual(hostsIn('https://api.deepseek.com.'), ['api.deepseek.com']);
});

test('prose and local paths yield no host', () => {
  assert.deepEqual(hostsIn('C:\\Users\\me\\a.txt'), []);
  assert.deepEqual(hostsIn('node ./build.js --out dist'), []);
  assert.deepEqual(hostsIn(''), []);
});

test('a blocked name covers itself and its subdomains, nothing else', () => {
  assert.equal(hostMatch('dashscope.aliyuncs.com', BLOCKED), 'dashscope.aliyuncs.com');
  assert.equal(hostMatch('x.dashscope.aliyuncs.com', BLOCKED), 'dashscope.aliyuncs.com');
  assert.equal(hostMatch('aliyuncs.com', BLOCKED), null);
  assert.equal(hostMatch('notdashscope.aliyuncs.com.cn', BLOCKED), null);
  assert.equal(hostMatch('dashscope.aliyuncs.com.evil.test', BLOCKED), null);
});

test('the accident command is caught, the polling command is not', () => {
  const post =
    'curl -X POST "https://dashscope.aliyuncs.com/api/v1/services/aigc/video-generation/video-synthesis" -H "Authorization: Bearer $KEY" -d @body.json';
  assert.deepEqual(blockedHostIn(post, BLOCKED), { host: 'dashscope.aliyuncs.com', entry: 'dashscope.aliyuncs.com' });
  assert.equal(blockedHostIn('curl https://example.com/status', BLOCKED), null);
});

test('a blocked host hidden mid-chain is still found', () => {
  const command = 'npm test && node ../agnes.js --probe https://dashscope.aliyuncs.com/api/v1/tasks/1';
  assert.equal(blockedHostIn(command, BLOCKED)?.entry, 'dashscope.aliyuncs.com');
});

// --------------------------------------------------------------- write paths

test('Set-Content names the file it writes', () => {
  assert.deepEqual(writePathsIn('Set-Content -Path "C:\\Users\\me\\.dsh\\profiles\\x.json" -Value hi'), [
    'C:\\Users\\me\\.dsh\\profiles\\x.json',
  ]);
});

test('a redirection target counts, glued or spaced', () => {
  assert.deepEqual(writePathsIn('echo hi > C:\\a.txt'), ['C:\\a.txt']);
  assert.deepEqual(writePathsIn('echo hi >>C:\\a.txt'), ['C:\\a.txt']);
  assert.deepEqual(writePathsIn('node x.js 2> C:\\log.txt'), ['C:\\log.txt']);
});

test('a copy writes only its destination, a move writes both ends', () => {
  // Copying a config file out of .dsh reads the source; only the new file is a write.
  assert.deepEqual(writePathsIn('Copy-Item "C:\\a" -Destination "C:\\b"'), ['C:\\b']);
  assert.deepEqual(writePathsIn('Copy-Item "C:\\a" "C:\\b"'), ['C:\\b']);
  // A move removes the source, so the source counts too.
  assert.deepEqual(writePathsIn('Move-Item "C:\\a" -Destination "C:\\b"'), ['C:\\a', 'C:\\b']);
});

test('a read-only command yields no write paths', () => {
  assert.deepEqual(writePathsIn('Get-Content C:\\a.txt'), []);
  assert.deepEqual(writePathsIn('node --test test/'), []);
  assert.deepEqual(writePathsIn('ls | Select-Object Name'), []);
});

test('a path with spaces survives quoting', () => {
  assert.deepEqual(writePathsIn('Out-File -FilePath "C:\\My Folder\\a b.txt"'), ['C:\\My Folder\\a b.txt']);
});

// ------------------------------------------- shapes that used to walk straight through
//
// Each one below was measured on 2026-12-06 writing a guarded file in full mode.
// They are grouped because they share a cause: the command was read as text, and
// the text did not look like the write it was.

test('cmd /c is peeled, and the inner command is read as its own', () => {
  // `cmd /c` used to be opaque: the verb was the string `cmd`.
  assert.deepEqual(writePathsIn('cmd /c copy a.json "C:\\g\\config.json"'), ['C:\\g\\config.json']);
  assert.deepEqual(writePathsIn('cmd.exe /C copy a.json "C:\\g\\config.json"'), ['C:\\g\\config.json']);
  assert.deepEqual(writePathsIn('cmd /c cmd /c del "C:\\g\\config.json"'), ['C:\\g\\config.json']);
});

test('the cmd.exe spellings of the same verbs count', () => {
  assert.deepEqual(writePathsIn('copy a.json "C:\\g\\config.json"'), ['C:\\g\\config.json']);
  // A move takes the source away as well, so both ends are writes.
  assert.deepEqual(writePathsIn('move a.json "C:\\g\\config.json"'), ['C:\\g\\config.json', 'a.json']);
  assert.deepEqual(writePathsIn('del "C:\\g\\config.json"'), ['C:\\g\\config.json']);
  assert.deepEqual(writePathsIn('erase "C:\\g\\config.json"'), ['C:\\g\\config.json']);
  assert.deepEqual(writePathsIn('ren "C:\\g\\config.json" old.json'), ['C:\\g\\config.json', 'old.json']);
});

test('a cmd switch is not a path, so rd /s still names its target', () => {
  // `/s` used to become the first positional, and the folder was never looked at.
  assert.deepEqual(writePathsIn('rd /s /q "C:\\g"'), ['C:\\g']);
  assert.deepEqual(writePathsIn('rmdir /s "C:\\g"'), ['C:\\g']);
  // A real rooted path after a verb is still a path, not a switch.
  assert.deepEqual(writePathsIn('del /f /q "C:\\g"'), ['C:\\g']);
});

test('a switch flag does not swallow the path that follows it', () => {
  // `-Force` was a value flag: it took the path as its value, leaving nothing to judge.
  assert.deepEqual(writePathsIn('New-Item -Force "C:\\g"'), ['C:\\g']);
  assert.deepEqual(writePathsIn('Remove-Item -Recurse -Force "C:\\g"'), ['C:\\g']);
  assert.deepEqual(writePathsIn('Out-File -Append "C:\\g\\log.txt"'), ['C:\\g\\log.txt']);
});

test('a write inside an inline script is read out of the string', () => {
  // `node -e` leaves no file to scan, so the path has to come from the text.
  assert.deepEqual(writePathsIn('node -e "require(\'fs\').writeFileSync(\'C:/g/config.json\',\'{}\')"'), [
    'C:/g/config.json',
  ]);
  assert.deepEqual(writePathsIn('node -e "fs.rmSync(\'C:/g\',{recursive:true})"'), ['C:/g']);
  assert.deepEqual(writePathsIn('node -e "fs.createWriteStream(\'C:/g/state.json\')"'), ['C:/g/state.json']);
});

test('a write reached through invoke-expression is unwrapped', () => {
  assert.deepEqual(writePathsIn('iex "Remove-Item C:\\g\\config.json"'), ['C:\\g\\config.json']);
});

test('reads and probes stay silent', () => {
  // The same shapes, without a write: these must not produce a target, or every
  // command line that merely mentions a guarded name would be refused.
  assert.deepEqual(writePathsIn('Get-Content "C:\\g\\config.json"'), []);
  assert.deepEqual(writePathsIn('Test-Path "C:\\g"'), []);
  assert.deepEqual(writePathsIn('node -e "console.log(1)"'), []);
});
