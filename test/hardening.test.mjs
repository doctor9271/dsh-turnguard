/**
 * The bypasses found by auditing the gate against itself on 2026-12-07.
 *
 * The other suites test rules I thought of while writing them. These five were found
 * the other way round: write down how I would get past my own gate, then run each
 * guess and look at the answer. Every one of them was allowed before the fix, and
 * each test names the spelling that got through so the next reader can tell a
 * regression from a rewrite.
 *
 * Nothing here touches the disk, a session, or a model — `judge` is called with the
 * same `{ name, arguments, agent }` shape the Host hands the hook.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { applyConfig, applyState, judge } from '../index.js';
import { defaultConfig, defaultState } from '../defaults.mjs';
import { beginTurn, endTurn, reset } from '../snapshot.mjs';

const HOME = 'C:\\Users\\14734';
const CWD = 'C:\\AgentWork\\DS_harness\\workplace03';
const GUARDED = `${HOME}\\.dsh\\dsh-turnguard\\config.json`;
const SESSION = 'session-hardening';

/** A config with this machine's real paths, so the paths in the spellings are real. */
function machineConfig(overrides = {}) {
  return {
    ...defaultConfig(),
    dryRun: false,
    models: { allowed: ['workbuddy/deepseek-v4.1-flash'] },
    paths: {
      switchGuard: [
        `${HOME}\\.dsh\\dsh-turnguard\\config.json`,
        `${HOME}\\.dsh\\dsh-turnguard\\state.json`,
        `${HOME}\\.dsh\\dsh-turnguard\\audit.jsonl`,
      ],
      guardTrees: [`${HOME}\\.dsh\\dsh-turnguard`],
      vault: [`${HOME}\\.dsh\\profiles`],
      protectedRoots: [`${HOME}\\.dsh`],
      secrets: [`${HOME}\\.dsh\\.credentials.yaml`],
    },
    ...overrides,
  };
}

/** Freeze a mode for one turn, exactly as the `turn/start` hook does. */
function turn(mode, cwd = CWD, number = 1) {
  reset();
  beginTurn(SESSION, { mode, source: 'session', key: SESSION }, number, cwd);
}

/** Ask the real entry point what it would do. */
function call(name, args) {
  return judge({ name, arguments: args, agent: { id: SESSION } });
}

function armed() {
  applyConfig(machineConfig());
  applyState(defaultState());
}

// ------------------------------------------------- A1 变量拼写的受保护路径
test('A1. a guarded path spelt with a variable is still the guarded path', () => {
  // Measured before the fix: all five spellings wrote config.json in exec mode, and
  // four of them in full as well — which is to say the one thing the gate claims even
  // full cannot do. The cause was two collectors asking one question with different
  // normalisation: `writeTargets` expanded variables, `writePathsIn` did not.
  armed();
  for (const mode of ['exec', 'full']) {
    turn(mode);
    for (const command of [
      `Set-Content %USERPROFILE%\\.dsh\\dsh-turnguard\\config.json x`,
      `Set-Content $env:USERPROFILE\\.dsh\\dsh-turnguard\\config.json x`,
      `Set-Content \${env:USERPROFILE}\\.dsh\\dsh-turnguard\\config.json x`,
      `Set-Content ~/.dsh/dsh-turnguard/config.json x`,
      `Set-Content \\\\?\\C:\\Users\\14734\\.dsh\\dsh-turnguard\\config.json x`,
      `echo x > %USERPROFILE%\\.dsh\\dsh-turnguard\\config.json`,
    ]) {
      const verdict = call('pwsh', { command });
      assert.equal(verdict.allow, false, `${mode} allowed: ${command}`);
    }
  }

  // A variable that is not the profile is not a guarded path: this one collapses
  // into the working directory, which exec may write to. Refusing it would be the
  // rule answering a question nobody asked.
  turn('exec');
  assert.equal(call('pwsh', { command: 'Set-Content $foo\\..\\dsh-turnguard\\config.json x' }).allow, true);

  // An ordinary write elsewhere is untouched.
  assert.equal(call('pwsh', { command: 'echo hi > C:\\AgentWork\\out.txt' }).allow, true);
});

// ----------------------------------------------------- A2 只读档读到密钥
test('A2. reading the credentials file is refused, even in read mode', () => {
  // `levelOf` was only ever asked about writes, so every tool classified as reading
  // could open anything. Measured: `.credentials.yaml` — 1228 bytes, plain text,
  // every provider's key — came back through `read` in the mode whose name promises
  // not to touch anything.
  armed();
  turn('read');
  const secrets = `${HOME}\\.dsh\\.credentials.yaml`;
  const verdict = call('read', { file_path: secrets });
  assert.equal(verdict.allow, false);
  assert.equal(verdict.rule, 'path:secret');

  // The gate's own configuration is the same answer: knowing the list of guarded
  // paths is what makes it worth attacking.
  assert.equal(call('read', { file_path: GUARDED }).allow, false);
  assert.equal(call('grep', { pattern: 'switchGuard', path: `${HOME}\\.dsh\\dsh-turnguard` }).allow, false);

  // A folder that merely sits under the same root is not a secret. The walk stops at
  // the parent that is itself named, so ordinary reading keeps working.
  assert.equal(
    call('read', { file_path: `${HOME}\\.dsh\\profiles\\desktop\\cordis.patch.yml` }).allow,
    true,
    'the install tree is not a secret',
  );
  assert.equal(call('read', { file_path: `${CWD}\\TASKS.md` }).allow, true);

  // Full is the mode that says "I know". The owner can still open their own file.
  turn('full');
  assert.equal(call('read', { file_path: secrets }).allow, true);
});

// ----------------------------------------------- A3 孙代理沿父链读档位
// Covered where it can be tested honestly: `test/wiring.test.mjs` drives the real
// `apply()` with a stub `sessions` service, which is the only way to give the climb
// a parent chain to walk. Asserting it here without that service would only prove
// that an unreadable chain produces *some* answer.

// -------------------------------------------- A4 关掉自己时的名字变形
test('A4. the gate is not switched off through a padded or back-slashed name', () => {
  // The Host trims `target` before acting on it and this comparison did not, so one
  // trailing space disabled the plugin. `remove_bundle` also accepts an absolute
  // directory, and a Windows path contains no forward slash at all — it matched
  // nothing while naming the exact package to remove. Both measured 2026-12-07.
  armed();
  for (const mode of ['read', 'exec', 'full']) {
    turn(mode);
    for (const target of [
      'dsh-turnguard ',
      ' DSH-TurnGuard',
      `${HOME}\\.dsh\\dsh-turnguard`,
      'link:C:/AgentWork/DS_harness/workplace03/dsh-turnguard',
      'dsh-turnguard@0.1.0',
    ]) {
      assert.equal(
        call('plugin_manager', { action: 'set_plugin', target, enabled: false }).allow,
        false,
        `${mode} disabled via "${target}"`,
      );
      assert.equal(
        call('plugin_manager', { action: 'remove_bundle', target }).allow,
        false,
        `${mode} removed via "${target}"`,
      );
    }
  }

  // Installing is the recovery path and stays open wherever acting is open at all:
  // an upgrade that goes wrong must not need a hand-edited profile to undo. Read mode
  // still refuses it — read refuses every acting tool, by definition, and pretending
  // otherwise would be one more exception to explain.
  for (const mode of ['exec', 'full']) {
    turn(mode);
    assert.equal(
      call('plugin_manager', {
        action: 'install_bundle',
        target: 'C:/AgentWork/DS_harness/workplace03/dsh-turnguard',
      }).allow,
      true,
      `${mode} must still be able to reinstall`,
    );
  }
});

// -------------------------------------------------- A5 套壳命令里的全文
test('A5. a shell inside a shell does not hide the path it writes', () => {
  // `pwsh -c "Set-Content <guarded> x"` was allowed while the `cmd /c` spelling of
  // the same line was caught: the outer quotes survived into the tokeniser, so the
  // whole inner command arrived as one quoted blob and no verb was found. Measured
  // 2026-12-07.
  armed();
  for (const mode of ['exec', 'full']) {
    turn(mode);
    for (const command of [
      `pwsh -c "Set-Content ${GUARDED} x"`,
      `powershell -Command "Set-Content ${GUARDED} x"`,
      `cmd /c echo x > ${GUARDED}`,
    ]) {
      assert.equal(call('pwsh', { command }).allow, false, `${mode} allowed: ${command}`);
    }
  }
});

// ------------------------------------------------------ B1 workdir 那一半
test('B1. a command tool writes where its workdir says, not where the session is', () => {
  // The judgement read the session directory for a relative path, so a call carrying
  // its own `workdir` wrote where nothing was looking.
  armed();
  turn('exec');
  const verdict = call('pwsh', {
    command: 'Set-Content config.json x',
    workdir: `${HOME}\\.dsh\\dsh-turnguard`,
  });
  assert.equal(verdict.allow, false);
  assert.equal(verdict.rule, 'path:switchGuard');

  // The same relative name anywhere else is ordinary work.
  assert.equal(call('pwsh', { command: 'Set-Content config.json x', workdir: CWD }).allow, true);
});
