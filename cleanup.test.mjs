/**
 * Standalone check for cleanup.mjs: scan, then delete one known-safe entry from
 * a throwaway temp directory, and verify that every guard refuses what it should.
 */
import { mkdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { RECENT_FLOOR_MS, RUNNER_FLOOR_MS, isProtected, remove, ruleFor, scan } from './cleanup.mjs';

const root = tmpdir();
const results = [];
const check = (name, ok, detail) => results.push({ name, ok, detail });

// --- rule matching -----------------------------------------------------------
check('safe: subprocess', ruleFor('dsh-subprocess-abc123')?.tier === 'safe');
check('safe: acl-skill', ruleFor('dsh-acl-skill-1llitV')?.tier === 'safe');
check('caution: compile cache', ruleFor('node-compile-cache')?.tier === 'caution');
check('caution: niu exec', ruleFor('dsh-ops-niu-exec-1Us8Bg')?.tier === 'caution');
check('danger: runner', ruleFor('dsh-1Eh6R2')?.tier === 'danger');
check('danger: runner lowercase', ruleFor('dsh-zWG4pE')?.tier === 'danger');
check('unmatched: ordinary name', ruleFor('something-else') === undefined);
check('unmatched: too long for runner', ruleFor('dsh-abcdefgh') === undefined);

// --- protection --------------------------------------------------------------
check('protected: purge log', isProtected('dsh-purge-desktop.log'));
check('protected: purge log 1', isProtected('dsh-purge-desktop.log.1'));
check('protected: acl locks', isProtected('dsh-acl-locks'));
check('protected: diagnostic', isProtected('dsh-main-diagnostic.js'));
check('protected: handoff', isProtected('dsh-purge-handoff-aec19bce-0141-41bd-baa5-82c8d41a8446.ps1'));
check('protected: official restart js', isProtected('dsh-purge-official-restart-ab12.js'));
check('purge log has no rule either', ruleFor('dsh-purge-desktop.log') === undefined);

// --- scan shape --------------------------------------------------------------
const report = await scan();
check('scan ok', report.ok === true, report.message ?? '');
check('scan root is temp', report.root === root, report.root);
check('scan returns groups array', Array.isArray(report.groups));
check('scan totals numeric', typeof report.totals.bytes === 'number' && typeof report.totals.count === 'number');
const tiersPresent = report.groups.map((group) => group.tier);
check('tiers are a subset of the catalogue', tiersPresent.every((tier) => ['safe', 'caution', 'danger'].includes(tier)), tiersPresent.join(','));
const allItems = report.groups.flatMap((group) => group.rules.flatMap((rule) => rule.items));
check('every item has a boolean deletable', allItems.every((item) => typeof item.deletable === 'boolean'));
check('every item carries a reason when undeletable', allItems.every((item) => item.deletable || item.reason !== ''));
check('protected names never appear', allItems.every((item) => !isProtected(item.name)), allItems.filter((item) => isProtected(item.name)).map((i) => i.name).join(','));

// --- removal guards ----------------------------------------------------------
const victims = [
  'dsh-subprocess-zzTEST1',
  'dsh-acl-skill-zzTEST2',
  'dsh-spill-zzTEST3',
  'dsh-1a2B3c',
];
for (const name of victims) {
  const path = join(root, name);
  await mkdir(path, { recursive: true });
  await writeFile(join(path, 'payload.bin'), Buffer.alloc(4096, 7));
  // Age everything past the longest floor so the delete path is reachable.
  const old = new Date(Date.now() - RUNNER_FLOOR_MS - 60_000);
  await utimes(path, old, old);
}

const refused = await remove(
  ['dsh-purge-desktop.log', 'dsh-acl-locks', 'nonsense-name', '..', 'a/b', ''],
  { tiers: ['safe', 'caution', 'danger'] },
);
check('refusals reported per name', refused.skipped.length === 6, JSON.stringify(refused.skipped.map((r) => r.reason)));
check('nothing deleted from the refusal batch', refused.deleted.length === 0);

const tierGuard = await remove(['dsh-1a2B3c'], { tiers: ['safe'] });
check('danger tier refused when not enabled', tierGuard.deleted.length === 0 && tierGuard.skipped[0]?.reason.includes('danger'), JSON.stringify(tierGuard.skipped));

const freed = await remove(victims, { tiers: ['safe', 'danger'] });
check('all four victims deleted', freed.deleted.length === 4, JSON.stringify(freed.skipped));
check('freed bytes counted', freed.freed.bytes >= 4096 * 4, String(freed.freed.bytes));
for (const name of victims) {
  let exists = true;
  try {
    await stat(join(root, name));
  } catch {
    exists = false;
  }
  check(`gone: ${name}`, exists === false);
}

// --- a fresh directory is not deletable --------------------------------------
const freshName = 'dsh-subprocess-zzTEST4';
await mkdir(join(root, freshName), { recursive: true });
const fresh = await remove([freshName], { tiers: ['safe'] });
check('fresh directory refused', fresh.deleted.length === 0 && fresh.skipped[0]?.reason.includes('30'), JSON.stringify(fresh.skipped));
await rm(join(root, freshName), { recursive: true, force: true });

// --- report ------------------------------------------------------------------
const failed = results.filter((row) => !row.ok);
for (const row of results) {
  console.log(`${row.ok ? 'PASS' : 'FAIL'}  ${row.name}${row.detail ? `  [${row.detail}]` : ''}`);
}
console.log(`\n${String(results.length - failed.length)}/${String(results.length)} passed`);
console.log(`floor constants: recent=${String(RECENT_FLOOR_MS)} runner=${String(RUNNER_FLOOR_MS)}`);
process.exitCode = failed.length === 0 ? 0 : 1;
