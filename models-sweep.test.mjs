/**
 * Model-sweep behaviour tests.
 *
 * These pin the properties a screenshot cannot show: a stopped sweep stops
 * handing out models, the cause chips are derived from the results rather than a
 * hard-coded list, and both locales carry every key the section renders.
 */
import { readFileSync } from 'node:fs';

const source = readFileSync('C:/AgentWork/DS_harness/workplace03/dafeiyu-panel/client.js', 'utf8');

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail: detail === undefined ? '' : String(detail) });
}

// --- sweep control -----------------------------------------------------------

check('sweep token guards hand-out', source.includes('if (token.stopped) return;'));
check('stop sets the token, not the state', source.includes('token.stopped = true'));
check(
  'sweep refuses to start twice',
  source.includes('if (list.length === 0 || sweepToken.current !== null) return;'),
);
check(
  'lanes bounded by PROBE_CONCURRENCY',
  source.includes('for (let index = 0; index < PROBE_CONCURRENCY; index += 1) lanes.push(lane());'),
);
check(
  'duplicate click guarded by inflight ref',
  source.includes('if (inflight.current[key] === true) return Promise.resolve();'),
);
check('stop button calls stopSweep', source.includes('onClick: stopSweep'));
check('stop button label from locale', source.includes("t('models.stop')"));
check('retest-failed reuses the same sweep', source.includes('sweep(failures);'));
check('per-provider sweep exists', source.includes("t('models.testProvider')"));
check('cause chips derived from results', source.includes('...byCategory.map(([key, count]) => ({'));
check('stale cause filter falls back to all', source.includes("filter.startsWith('cat:') && !byCategory.some"));
check('cause filter matching', source.includes("String(result.category ?? 'unknown') === activeFilter.slice(4)"));
check('progress suppressed before any result', source.includes('entries.length === 0 || measured === 0'));

check('results seeded from cache', source.includes('React.useState(() => readProbeCache().results)'));
check('cache written on every result change', source.includes('writeProbeCache(results);'));
check('cache key is namespaced', source.includes("PROBE_CACHE_KEY = 'dafeiyu-panel:probe-cache'"));
check('cache entry is bounded', source.includes('PROBE_CACHE_LIMIT'));
check('clear removes the stored entry', source.includes('window.localStorage.removeItem(PROBE_CACHE_KEY)'));
check('sweptAt only after a real sweep', source.includes('sweptAt === 0'));
check('clear button hidden when nothing measured', source.includes('measured === 0'));
// --- locale parity -----------------------------------------------------------

function localeBlock(startMarker) {
  const start = source.indexOf(startMarker);
  if (start < 0) return '';
  const end = source.indexOf('\n    };', start);
  return source.slice(start, end < 0 ? source.length : end);
}

const zhBlock = localeBlock('const zh = {');
const enBlock = localeBlock('const en = {');
const keysOf = (block) => [...block.matchAll(/'([a-zA-Z][A-Za-z0-9_.]*)':/gu)].map((match) => match[1]);
const zh = new Set(keysOf(zhBlock));
const en = new Set(keysOf(enBlock));
const onlyZh = [...zh].filter((key) => !en.has(key));
const onlyEn = [...en].filter((key) => !zh.has(key));

check('both locale blocks found', zh.size > 50 && en.size > 50, `zh=${zh.size} en=${en.size}`);
check('zh and en carry the same keys', onlyZh.length === 0 && onlyEn.length === 0, `${onlyZh.join(',')} | ${onlyEn.join(',')}`);

const NEEDED = [
  'models.sweeping',
  'models.stop',
  'models.retestFailed',
  'models.testProvider',
  'models.progress',
  'models.filterAll',
  'models.filterOk',
  'models.filterFailed',
  'models.filterUntested',
  'models.filterEmpty',
  'models.sweptAt',
  'models.clearResults',
];
for (const key of NEEDED) check(`locale has ${key}`, zh.has(key) && en.has(key));

// `t('models.cat.' + category)` builds its key at runtime, so every emitted
// category needs a label or the row shows the raw slug.
const CATEGORIES = [
  'auth',
  'chain',
  'config',
  'cooldown',
  'empty',
  'mismatch',
  'quota',
  'region',
  'runtime',
  'timeout',
  'toolonly',
  'transport',
  'truncated',
  'unknown',
];
for (const category of CATEGORIES) {
  check(`category label for ${category}`, zh.has(`models.cat.${category}`) && en.has(`models.cat.${category}`));
}

// --- classification contract -------------------------------------------------
// The failure causes the section can receive must be exactly the ones the server
// classifies to, otherwise a cause renders as an unlabelled chip.
const server = readFileSync('C:/AgentWork/DS_harness/workplace03/dafeiyu-panel/index.js', 'utf8');
const emitted = new Set([...server.matchAll(/return '([a-z]+)';/gu)].map((match) => match[1]));
const unknownToClient = [...emitted].filter((name) => CATEGORIES.includes(name) === false);
check('every server cause has a label', unknownToClient.length === 0, unknownToClient.join(','));

check('toolonly classified', server.includes("/non-empty 'tools'|requires a non-empty|tool_choice|only respond with a tool/i"));
check('toolonly label present', zh.has('models.cat.toolonly') && en.has('models.cat.toolonly'));

// --- report ------------------------------------------------------------------

const failed = results.filter((row) => !row.ok);
for (const row of results) {
  console.log(`${row.ok ? 'PASS' : 'FAIL'}  ${row.name}${row.detail ? `  [${row.detail}]` : ''}`);
}
console.log(`\n${String(results.length - failed.length)}/${String(results.length)} passed`);
process.exitCode = failed.length === 0 ? 0 : 1;
