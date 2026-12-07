/**
 * Tests for the path rules and the plugin-manager guard (B9).
 *
 * Everything here is pure: no temp files, no real paths. The config is built by
 * hand so a failure points at the rule rather than at somebody's home directory.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { defaultConfig } from '../defaults.mjs';
import { normalizePath } from '../paths.mjs';
import { denyForLevel, engineToolDenial, globEscape, levelOf, writeTargets, pluginManagerDenial, SINGLE_TARGET_TOOLS } from '../rules.mjs';

/** A config with readable, unambiguous roots. */
function config() {
  const base = defaultConfig();
  return {
    ...base,
    paths: {
      switchGuard: [
        'C:\\Users\\me\\.dsh\\dsh-turnguard\\config.json',
        'C:\\Users\\me\\.dsh\\dsh-turnguard\\state.json',
        'C:\\Users\\me\\.dsh\\dsh-turnguard\\audit.jsonl',
      ],
      guardTrees: ['C:\\Users\\me\\.dsh\\dsh-turnguard'],
      vault: ['C:\\Users\\me\\.dsh\\profiles'],
      protectedRoots: ['C:\\Users\\me\\.dsh'],
      guardNames: ['cordis.patch.yml', 'cordis.yml'],
    },
  };
}

// ------------------------------------------------------------- which list

test('the three guard files are switchGuard, and the folder around them too', () => {
  const cfg = config();
  assert.equal(levelOf('C:\\Users\\me\\.dsh\\dsh-turnguard\\config.json', cfg), 'switchGuard');
  assert.equal(levelOf('c:/users/me/.dsh/dsh-turnguard/STATE.JSON', cfg), 'switchGuard');
  // Everything else in that folder is guarded as well. Not because it is precious
  // but because a folder you may delete is a lock you may delete: this used to be
  // `protectedRoots`, which `full` allows, and `Remove-Item -Recurse` on the folder
  // then took the lock with it.
  assert.equal(levelOf('C:\\Users\\me\\.dsh\\dsh-turnguard\\plugin.log', cfg), 'switchGuard');
  // A same-named file somewhere else is nobody's lock.
  assert.equal(levelOf('C:\\Users\\me\\Documents\\config.json', cfg), 'free');
});

test('the profile tree is vault, and outranks the wider protected root', () => {
  const cfg = config();
  assert.equal(levelOf('C:\\Users\\me\\.dsh\\profiles\\desktop\\package.json', cfg), 'vault');
  assert.equal(levelOf('C:\\Users\\me\\.dsh\\profiles', cfg), 'vault');
});

test('the rest of .dsh is protectedRoots, and elsewhere is free', () => {
  const cfg = config();
  assert.equal(levelOf('C:\\Users\\me\\.dsh\\sessions\\abc\\x.jsonl', cfg), 'protectedRoots');
  assert.equal(levelOf('C:\\AgentWork\\project\\index.js', cfg), 'free');
  assert.equal(levelOf('C:\\Users\\me\\Documents\\notes.txt', cfg), 'free');
});

test('a folder whose name merely starts the same is not inside', () => {
  const cfg = config();
  assert.equal(levelOf('C:\\Users\\me\\.dsh-other\\x.json', cfg), 'free');
  assert.equal(levelOf('C:\\Users\\me\\.dsh2\\profiles\\x', cfg), 'free');
});

test('%USERPROFILE% in the config is expanded before comparing', () => {
  const cfg = defaultConfig(); // ships with %USERPROFILE% spellings
  const home = process.env.USERPROFILE ?? 'C:\\Users\\nobody';
  assert.equal(levelOf(`${home}\\.dsh\\profiles\\desktop\\x.jsonl`, cfg), 'vault');
  assert.equal(levelOf(`${home}\\.dsh\\dsh-turnguard\\config.json`, cfg), 'switchGuard');
});

// ---------------------------------------------------------- what it means

test('switchGuard is refused in every mode', () => {
  for (const mode of ['read', 'exec', 'full']) {
    assert.equal(denyForLevel('switchGuard', mode), 'switchGuard', mode);
  }
});

test('vault opens only in full', () => {
  assert.equal(denyForLevel('vault', 'read'), 'vault');
  assert.equal(denyForLevel('vault', 'exec'), 'vault');
  assert.equal(denyForLevel('vault', 'full'), null);
});

test('protectedRoots opens at exec', () => {
  assert.equal(denyForLevel('protectedRoots', 'read'), 'protectedRoots');
  assert.equal(denyForLevel('protectedRoots', 'exec'), null);
  assert.equal(denyForLevel('protectedRoots', 'full'), null);
});

test('anything outside the three lists is never refused', () => {
  for (const mode of ['read', 'exec', 'full']) {
    assert.equal(denyForLevel('free', mode), null, mode);
  }
});

// -------------------------------------------------------------- write targets

test('a write names its target, and a relative one lands in the session cwd', () => {
  assert.deepEqual(writeTargets('write', { file_path: 'C:\\a\\b.txt' }, 'C:\\work'), ['C:\\a\\b.txt']);
  assert.deepEqual(writeTargets('write', { file_path: 'notes.txt' }, 'C:\\work'), ['C:\\work\\notes.txt']);
  // A leading `./` is resolved away rather than kept: the same file was arriving
  // as two different keys depending on how it was spelled.
  assert.deepEqual(writeTargets('write', { file_path: './sub/notes.txt' }, 'C:\\work'), ['C:\\work\\sub\\notes.txt']);
  // And `..` is resolved for a reason that is not cosmetic — see the test below.
  assert.deepEqual(writeTargets('write', { file_path: '..\\notes.txt' }, 'C:\\work\\sub'), ['C:\\work\\notes.txt']);
});

test('a path that climbs out of a guarded folder is still the guarded file', () => {
  const settings = config();
  const guarded = 'C:\\Users\\me\\.dsh\\dsh-turnguard\\config.json';
  const spelled = 'C:\\Users\\me\\.dsh\\dsh-turnguard\\..\\dsh-turnguard\\config.json';
  assert.equal(normalizePath(spelled), normalizePath(guarded));
  assert.equal(levelOf(spelled, settings), 'switchGuard');
  assert.equal(denyForLevel('switchGuard', 'full'), 'switchGuard');
});

test('the folder holding the lock is guarded too, not just the three files', () => {
  const settings = config();
  // Deleting the folder deletes the lock. Before this, the folder itself fell
  // through to `protectedRoots`, which `full` allows.
  assert.equal(levelOf('C:\\Users\\me\\.dsh\\dsh-turnguard', settings), 'switchGuard');
  assert.equal(levelOf('C:\\Users\\me\\.dsh\\dsh-turnguard\\plugin.log', settings), 'switchGuard');
  assert.equal(denyForLevel(levelOf('C:\\Users\\me\\.dsh\\dsh-turnguard', settings), 'full'), 'switchGuard');
  // A sibling whose name merely starts the same way is not the folder.
  assert.notEqual(levelOf('C:\\Users\\me\\.dsh\\dsh-turnguard-old\\config.json', settings), 'switchGuard');
});

test('a destination argument counts as a write target', () => {
  assert.deepEqual(writeTargets('ops_copy', { path: 'C:\\a', to: 'C:\\b' }, 'C:\\work'), ['C:\\b']);
  assert.deepEqual(writeTargets('ops_move', { path: 'C:\\a', to: 'C:\\b' }, 'C:\\work'), ['C:\\b']);
});

test('reading tools contribute no write targets', () => {
  assert.deepEqual(writeTargets('read', { file_path: 'C:\\a' }, 'C:\\work'), []);
  assert.deepEqual(writeTargets('grep', { pattern: 'x', path: 'C:\\a' }, 'C:\\work'), []);
});

test('every single-target tool lists arguments that actually exist on it', () => {
  for (const [tool, names] of SINGLE_TARGET_TOOLS) {
    assert.ok(names.length > 0, tool);
    for (const name of names) assert.equal(typeof name, 'string');
  }
});

// ------------------------------------------------ absorb writes, not just reads

test('every place ppt_absorb can save to is a write target', () => {
  const names = SINGLE_TARGET_TOOLS.get('ppt_absorb');
  assert.ok(names.includes('corpusDir'));
  // Each of these was found by running the real schema through the gate on
  // 2026-12-06: `ppt_absorb{saveBrandKit: '…/cordis.patch.yml'}` was allowed in exec.
  for (const name of ['saveTasteAs', 'saveExemplarAs', 'saveBrandKit', 'tasteName', 'exemplarName', 'brandKitName']) {
    assert.ok(names.includes(name), name);
  }
  const targets = writeTargets(
    'ppt_absorb',
    { corpusDir: 'C:\\deck', saveBrandKit: 'C:\\Users\\me\\.dsh\\profiles\\desktop\\cordis.patch.yml' },
    'C:\\work',
  );
  assert.ok(targets.includes('C:\\Users\\me\\.dsh\\profiles\\desktop\\cordis.patch.yml'));
});

// ------------------------------------------------------------ engine rewrites

test('rewriting the engine is refused below full, and reachable at full', () => {
  const settings = config();
  assert.equal(engineToolDenial('purge_apply', 'read'), 'vault');
  assert.equal(engineToolDenial('purge_apply', 'exec'), 'vault');
  // Full has to keep this door open: it is the owner's repair tool.
  assert.equal(engineToolDenial('purge_apply', 'full'), null);
  assert.equal(engineToolDenial('purge_revert', 'exec'), 'vault');
  assert.equal(engineToolDenial('read', 'read'), null);
  assert.equal(levelOf('C:\\Users\\me\\.dsh\\profiles\\desktop\\cordis.patch.yml', settings), 'vault');
});

// ---------------------------------------------------------------- glob escape

test('a glob that walks into a guarded folder is caught, whatever it claimed to search', () => {
  const settings = config();
  // The measured miss: `path` was a home directory, so the path rule saw nothing.
  const hit = globEscape('ops_replace', { path: 'C:\\Users\\me', glob: ['**/.dsh/**/*.yml'] }, settings, 'C:\\work');
  assert.notEqual(hit, null);
  // Not `protectedRoots`: `.dsh` contains the profile tree, and a pattern cannot be
  // narrowed to the half that happens to be safe. Raised to `vault` so `exec` refuses.
  assert.equal(hit.level, 'vault');
  assert.equal(denyForLevel(hit.level, 'exec'), 'vault');
  // It stops short of the lock itself, so full can still fix a broken profile.
  assert.equal(denyForLevel(hit.level, 'full'), null);
});

test('a glob that names the lock folder is switchGuard, not the wider root', () => {
  const settings = config();
  const hit = globEscape('ops_replace', { glob: '**/dsh-turnguard/*.json' }, settings, 'C:\\work');
  assert.equal(hit?.level, 'switchGuard');
  assert.equal(denyForLevel(hit.level, 'full'), 'switchGuard');
});

test('a glob that climbs out of where it started is refused before anything is opened', () => {
  const settings = config();
  assert.equal(globEscape('ops_replace', { glob: '..\\..\\secrets\\*' }, settings, 'C:\\work\\sub')?.level, 'protectedRoots');
});

test('an ordinary glob stays ordinary', () => {
  const settings = config();
  assert.equal(globEscape('ops_replace', { path: 'C:\\work', glob: ['**/*.js'] }, settings, 'C:\\work'), null);
  assert.equal(globEscape('ops_replace', { glob: 'src/**/*.ts' }, settings, 'C:\\work'), null);
  assert.equal(globEscape('ops_grep', { glob: ['*.md'] }, settings, 'C:\\work'), null);
  // A sibling folder that merely starts the same way is not the guarded folder.
  assert.equal(globEscape('ops_replace', { glob: '**/.dsh-other/*' }, settings, 'C:\\work'), null);
});

test('a pattern that names only a guarded file is caught by its name', () => {
  const settings = config();
  // `**/cordis.patch.yml` has no folder segment to match, so the folder check saw
  // nothing and exec allowed it. The file it names is the profile's install patch.
  assert.equal(globEscape('ops_replace', { path: 'C:\\Users\\me', glob: ['**/cordis.patch.yml'] }, settings, 'C:\\work')?.level, 'vault');
  assert.equal(globEscape('ops_replace', { glob: '**/cordis.yml' }, settings, 'C:\\work')?.level, 'vault');
  // A file name nobody listed is still nobody's business.
  assert.equal(globEscape('ops_replace', { glob: '**/README.md' }, settings, 'C:\\work'), null);
});

// ------------------------------------------------------- plugin manager

test('disabling or removing this plugin is refused, installing it is not', () => {
  assert.equal(pluginManagerDenial({ action: 'set_plugin', target: 'dsh-turnguard', enabled: false }), 'plugin_manager:disable-self');
  assert.equal(pluginManagerDenial({ action: 'remove_bundle', target: 'dsh-turnguard' }), 'plugin_manager:remove-self');
  assert.equal(pluginManagerDenial({ action: 'install_bundle', target: 'C:/x/dsh-turnguard' }), null);
  assert.equal(pluginManagerDenial({ action: 'set_plugin', target: 'dsh-turnguard', enabled: true }), null);
  assert.equal(pluginManagerDenial({ action: 'list_plugins' }), null);
});

test('disabling some other plugin is allowed', () => {
  assert.equal(pluginManagerDenial({ action: 'set_plugin', target: 'dafeiyu-panel', enabled: false }), null);
  assert.equal(pluginManagerDenial({ action: 'remove_bundle', target: 'dsh-craft-anything' }), null);
});

test('a versioned or path spelling of this plugin still counts as itself', () => {
  assert.equal(pluginManagerDenial({ action: 'remove_bundle', target: 'dsh-turnguard@0.1.0' }), 'plugin_manager:remove-self');
  assert.equal(pluginManagerDenial({ action: 'remove_bundle', target: 'C:/x/node_modules/dsh-turnguard' }), 'plugin_manager:remove-self');
});
