/**
 * The client half, loaded the way the browser loads it.
 *
 * `client.js` is a classic script, not a module: it calls `window.__ModuleLoader__.load`
 * and receives React from the host's module table. So the only honest test is to run it
 * through that same door — a `vm` context with a `window` and a `require` that hands back
 * a stand-in React — and then check the two things the host actually consumes: the module
 * shape (`{ inject, apply }`) and the slots `apply` registers.
 *
 * Rendering is deliberately out of scope. Hooks need a renderer, and a renderer here would
 * be testing my stub rather than the plugin; what can go wrong silently is the wiring —
 * a slot name, an order, a locale namespace, a missing cleanup — and that is all visible
 * from the registrations alone.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';

const HERE = dirname(fileURLToPath(import.meta.url));
const SOURCE = readFileSync(join(HERE, '..', 'client.js'), 'utf8');

/** Just enough React for the module body to evaluate; no component is invoked. */
const reactStub = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useCallback: (fn) => fn,
  useEffect: () => {},
  useMemo: (fn) => fn(),
  useRef: (value) => ({ current: value }),
  useState: (value) => [value, () => {}],
};

/**
 * Evaluate `client.js` and return what the module table was given.
 *
 * @returns `{ modules, required }` — the load calls, and every module id asked for.
 */
function load() {
  const modules = [];
  const required = [];
  const window = { __ModuleLoader__: { load: (spec) => modules.push(spec) } };
  const context = vm.createContext({
    window,
    document: { title: '' },
    fetch: () => Promise.reject(new Error('no network in this test')),
    setTimeout: () => 0,
    clearTimeout: () => {},
    console,
  });
  vm.runInContext(SOURCE, context, { filename: 'client.js' });

  assert.equal(modules.length, 1, 'the script must register exactly one module');
  const spec = modules[0];
  const react = spec.factory((id) => {
    required.push(id);
    if (id === 'react') return reactStub;
    throw new Error(`unexpected module: ${id}`);
  });
  return { spec, react, required };
}

/** A Cordis context that records instead of doing. */
function fakeCtx() {
  const slots = [];
  const localeRegistrations = [];
  const effects = [];
  const ctx = {
    effect: (factory, label) => {
      const dispose = factory();
      effects.push({ label, dispose });
      return () => {};
    },
    locale: {
      // The real service returns a disposer; the cleanup test is about *that* being
      // handed back out of `apply`, so the stub has to behave the same way.
      register: (ns, id, dict) => {
        localeRegistrations.push({ ns, id, dict });
        return () => {};
      },
      bind: (ns) => (key) => `${ns}:${key}`,
    },
    slots: {
      inject: (name, callback) => {
        slots.push({ name, deferred: true });
        callback();
      },
      register: (registration, component) => {
        slots.push({ ...registration, component });
        return () => {};
      },
    },
  };
  return { ctx, slots, localeRegistrations, effects };
}

/** The registrations, without the `inject` bookkeeping around them. */
function registrationsOf(slots) {
  return slots.filter((entry) => entry.deferred !== true);
}

test('the module id is the package name', () => {
  const { spec } = load();
  assert.equal(spec.id, 'dsh-turnguard');
});

test('nothing is required except react', () => {
  const { required } = load();
  assert.deepEqual(required, ['react']);
});

test('the module exports the two things the loader reads', () => {
  const { react } = load();
  // `inject` is built inside the vm realm, so its array prototype is not ours; compare
  // by value rather than by identity of the container.
  assert.deepEqual(Array.from(react.inject), ['slots', 'locale']);
  assert.equal(typeof react.apply, 'function');
});

test('apply registers both languages under one namespace', () => {
  const { react } = load();
  const { ctx, localeRegistrations } = fakeCtx();
  react.apply(ctx);
  assert.deepEqual(
    localeRegistrations.map((entry) => [entry.ns, entry.id]),
    [
      ['dsh-turnguard', 'zh'],
      ['dsh-turnguard', 'en'],
    ],
  );
});

test('the two dictionaries describe the same keys', () => {
  const { react } = load();
  const { ctx, localeRegistrations } = fakeCtx();
  react.apply(ctx);
  const zh = localeRegistrations.find((entry) => entry.id === 'zh').dict;
  const en = localeRegistrations.find((entry) => entry.id === 'en').dict;
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort());
  for (const key of Object.keys(zh)) {
    assert.notEqual(String(zh[key]).trim(), '', `zh.${key} is empty`);
    assert.notEqual(String(en[key]).trim(), '', `en.${key} is empty`);
  }
});

test('every mode has a label in both languages', () => {
  const { react } = load();
  const { ctx, localeRegistrations } = fakeCtx();
  react.apply(ctx);
  for (const entry of localeRegistrations) {
    for (const mode of ['read', 'exec', 'full']) {
      assert.equal(typeof entry.dict[`mode.${mode}`], 'string', `${entry.id} lacks mode.${mode}`);
    }
  }
});

test('every scope source has a sentence in both languages', () => {
  const { react } = load();
  const { ctx, localeRegistrations } = fakeCtx();
  react.apply(ctx);
  for (const entry of localeRegistrations) {
    for (const source of ['session', 'workspace', 'global', 'default']) {
      assert.equal(typeof entry.dict[`scope.source.${source}`], 'string', `${entry.id} lacks scope.source.${source}`);
    }
  }
});

test('the composer switch goes into the tool row, right of the others', () => {
  const { react } = load();
  const { ctx, slots } = fakeCtx();
  react.apply(ctx);
  const registration = registrationsOf(slots).find((entry) => entry.name === 'conversation.input.left');
  assert.ok(registration, 'the switch must be registered');
  assert.equal(registration.id, 'turnguard/mode');
  assert.equal(registration.locale, 'dsh-turnguard');
  assert.ok(registration.order > 85, 'other plugins on this row sit at 20, 84 and 85');
  assert.equal(typeof registration.component, 'function');
});

test('the panel is one id in two places, so the icon opens it', () => {
  const { react } = load();
  const { ctx, slots } = fakeCtx();
  react.apply(ctx);
  const registered = registrationsOf(slots);
  const icon = registered.find((entry) => entry.name === 'sidebar.panellist');
  const page = registered.find((entry) => entry.name === 'main');
  assert.ok(icon && page, 'both halves must be registered');
  assert.equal(icon.id, 'dsh-turnguard');
  assert.equal(page.key, 'dsh-turnguard', 'the main slot key must equal the panel id');
  assert.equal(typeof icon.label, 'function');
});

test('each slot is registered through inject, so a missing one is survivable', () => {
  const { react } = load();
  const { ctx, slots } = fakeCtx();
  react.apply(ctx);
  const wrapped = slots.filter((entry) => entry.deferred === true).map((entry) => entry.name);
  assert.deepEqual(wrapped, [
    'conversation.input.left', 'sidebar.panellist', 'main',
    'conversation.session.header.utilities', 'conversation.chat.turnTail',
  ]);
});

test('every registration carries the locale namespace', () => {
  const { react } = load();
  const { ctx, slots } = fakeCtx();
  react.apply(ctx);
  for (const entry of slots) {
    if (entry.deferred === true) continue;
    assert.equal(entry.locale, 'dsh-turnguard', `${entry.name} lost its locale`);
  }
});

test('apply leaves one cleanup per registered dictionary', () => {
  const { react } = load();
  const { ctx, effects } = fakeCtx();
  react.apply(ctx);
  assert.equal(effects.length, 2, 'two dictionaries, one cleanup each');
  for (const effect of effects) {
    assert.equal(typeof effect.dispose, 'function', `${effect.label} must return a disposer`);
  }
});

test('the tool page grows from the host list, so it cannot miss a plugin', () => {
  // The whole reason this page exists: the tables in `classify.mjs` are a snapshot of
  // one machine's plugins. The page must therefore read the Host's own tool list and
  // offer a decision per row, not render a baked-in list.
  assert.ok(SOURCE.includes("getJson(`${API}/tools`)"), 'the page must ask the host for its tools');
  assert.ok(SOURCE.includes('setOneTool'), 'a single row must be changeable');
  assert.ok(SOURCE.includes('applyProposals'), 'every proposal must be applicable at once');
  // Every proposal is opt-in: nothing writes `tools.readonly` except a click.
  assert.equal(/useEffect\([^)]*tools\.readonly/.test(SOURCE), false, 'classifying must never happen on open');
});

test('changing a tool classification refreshes the list in place without unmounting it', () => {
  // Regression: `setTools(null)` used to run right after saving a row's dropdown.
  // That unmounted the whole list, so the browser scroll position jumped back to the
  // top. The row change must refresh the data in place instead.
  assert.equal(SOURCE.includes('setTools(null)'), false, 'the tool list must never be cleared to reload it');
  assert.ok(SOURCE.includes('await readTools();'), 'the row change must refresh the list in place');
});

test('the panel builds no absolute api urls', () => {
  // The panel is served from the same origin as the api; an absolute url would break
  // behind a reverse proxy and would also be the one place a wrong host could leak in.
  assert.equal(/https?:\/\/(?!127\.0\.0\.1)[a-z0-9.-]+/i.test(SOURCE), false);
  assert.equal(SOURCE.includes('http://localhost'), false);
});

test('the panel switches between panes instead of stacking every card', () => {
  // The three sections used to be one column. With a dozen providers answering, the
  // model tree alone ran past the fold, so reaching the domain list meant scrolling
  // past a list you were not reading. The fix is structural, and it is the sort of
  // thing that quietly reverts the next time someone adds a card.
  assert.ok(SOURCE.includes("useState('scope')"), 'the pane selection must start on the mode pane');
  assert.ok(SOURCE.includes('const pane = (key, node) =>'), 'each card must be gated by the pane helper');
  for (const key of ['scope', 'models', 'todo', 'hosts', 'tools', 'ledger']) {
    assert.ok(SOURCE.includes(`pane(\n            '${key}',`), `the ${key} card must be inside pane()`);
  }
  assert.equal(/\n\s{10}h\(\s*\n\s*'div',\s*\n\s*\{ className: 'tgCard' \}/.test(SOURCE), false, 'no card may sit outside a pane');
});

test('providers are a chip strip, not a vertical tree', () => {
  // A chip per provider costs one line no matter how many providers exist; the old
  // caret-per-provider tree cost one row each and pushed the models down.
  assert.ok(SOURCE.includes("className: 'tgProvStrip'"), 'providers must render as a strip');
  assert.ok(SOURCE.includes("className: 'tgProvChip'"), 'each provider must be a chip');
  assert.equal(SOURCE.includes("className: 'tgTree'"), false, 'the vertical tree container is gone');
  assert.equal(SOURCE.includes("className: 'tgCaret'"), false, 'the per-row caret is gone');
  assert.ok(SOURCE.includes("className: 'tgModelGrid'"), 'models must lay out in a grid');
});

test('no css class is declared and left unused', () => {
  // Dead rules are how a stylesheet rots: the next reader cannot tell whether a class
  // is unused or merely hard to find. The check is cheap and it caught four.
  const styleStart = SOURCE.indexOf('const CSS');
  const body = SOURCE.slice(styleStart, SOURCE.indexOf('function ', styleStart));
  const declared = new Set([...body.matchAll(/\.(tg[A-Za-z0-9]+)/g)].map((match) => match[1]));
  const used = new Set();
  for (const match of SOURCE.matchAll(/className: '([^']+)'/g)) {
    for (const name of match[1].split(/\s+/)) used.add(name);
  }
  const unused = [...declared].filter((name) => !used.has(name));
  assert.deepEqual(unused, [], `declared but never rendered: ${unused.join(', ')}`);
});

test('a mode change queues only while a turn is actually running', () => {
  // Both switches used to queue unconditionally at session level, so clicking on an
  // idle conversation answered "takes effect next turn" — which reads as "the click
  // did nothing". Queueing is only honest while something runs, because that turn
  // froze its mode at `turn/start` and cannot be moved under its own feet.
  assert.equal(/inTurn:\s*true/.test(SOURCE), false, 'nothing may hard-code inTurn: true');
  assert.ok(SOURCE.includes('inTurn: running'), 'the composer must follow the session state');
  assert.ok(SOURCE.includes("inTurn: scope === 'session' ? running : false"), 'the panel must follow it too');
});

test('the composer learns whether its session is running before deciding', () => {
  // The composer is injected per session, so `sessionId` is known but the run state is
  // not: it has to come from the same session list the panel reads, or the two
  // switches will disagree about the same click.
  const start = SOURCE.indexOf('function ModeSwitch(props)');
  const body = SOURCE.slice(start, SOURCE.indexOf('function ScopeRow', start));
  assert.ok(body.includes("typeof props.useSessions === 'function'"), 'must tolerate a slot without useSessions');
  assert.ok(/byId\?\.\[sessionId\]\?\.running === true/.test(body), 'must read the running flag for its own session');
});

test('the panel has a todo tab and keeps its nudge live while the pane is open', () => {
  // The nudge is opt-in: opening the panel to flip a mode never pays for the read.
  // While the todo pane is open it polls, because the old on-demand read went stale
  // as soon as the turn kept running. A session change drops the old count.
  assert.ok(SOURCE.includes("['todo', t('tabs.todo')"), 'the todo tab must be registered');
  assert.ok(SOURCE.includes('getJson(`${API}/todo${query}`)'), 'the card must read the host todo view');
  assert.ok(SOURCE.includes("if (tab !== 'todo') return undefined"), 'polling only while the todo pane is open');
  assert.ok(SOURCE.includes('setInterval(readTodo, 2000)'), 'the open pane refreshes on a timer');
  assert.ok(SOURCE.includes('setTodo(null)'), 'a session change must drop the previous todo');
});

test('the todo card folds into a pill that turns red and expands into detail', () => {
  const start = SOURCE.indexOf('function TodoCard(props)');
  const body = SOURCE.slice(start, SOURCE.indexOf('function PanelPage', start));
  assert.ok(body.includes("'data-alert': stale ? '1' : '0'"), 'the pill turns red when stale');
  assert.ok(body.includes("className: 'tgTodoBar'"), 'a thin progress bar shows steps toward the interval');
  assert.ok(body.includes("className: 'tgTodoDetail'"), 'the expanded view shows the detail');
  assert.ok(body.includes("if (!open) return h('div', null, pill, bar)"), 'the folded state is a pill + bar');
  assert.ok(SOURCE.includes('onToggle: () => setTodoOpen'), 'the pill must toggle open');
});

test('both dictionaries describe the todo card in full', () => {
  const { react } = load();
  const { ctx, localeRegistrations } = fakeCtx();
  react.apply(ctx);
  for (const entry of localeRegistrations) {
    for (const key of ['tabs.todo', 'todo.heading', 'todo.steps', 'todo.interval', 'todo.readOnly']) {
      assert.equal(typeof entry.dict[key], 'string', `${entry.id} lacks ${key}`);
    }
  }
});

test('the workspace row says the folder is shared, not the conversation', () => {
  // A workspace is keyed by folder, so two conversations open there are one entry in
  // the config. Without the note the panel invites the reading that the row is about
  // the tab you are looking at, and the second tab appears to have been changed too.
  const start = SOURCE.indexOf("pane(\n            'scope',");
  const body = SOURCE.slice(start, SOURCE.indexOf("pane(\n            'models',", start));
  assert.ok(body.includes("fill(t('scope.workspaceNote')"), 'the workspace row must name the folder');
  assert.ok(body.includes("title: t('scope.workspace')"), 'and still be labelled as the workspace level');
});

test('clearing the tool table takes two clicks and says how much it deletes', () => {
  // The tool table had no clear button at all, and the api answered `{}` by wiping
  // every entry — 159 of them, on 2026-12-07, from one request I thought was a probe.
  // The button exists so the action is reachable without curling the api, and it is
  // two clicks for the same reason a delete dialog asks twice: the table is an
  // afternoon of decisions and a stray tap must not be enough.
  assert.ok(SOURCE.includes("const clearTools = useCallback("), 'the clear action must exist');
  assert.ok(SOURCE.includes('clearArmed'), 'the first click must only arm the button');
  assert.ok(SOURCE.includes("saveConfig({ tools: { readonly: {} } })"), 'the second click sends the empty table');
  assert.ok(SOURCE.includes('setTimeout(() => setClearArmed(false), 4000)'), 'an armed button must disarm itself');
  // The label carries the count, so the button never deletes an unknown quantity.
  assert.ok(/statedCount === 0 \? '' : ` \(\$\{statedCount\}\)`/.test(SOURCE), 'the label must show how many entries go');
  assert.ok(SOURCE.includes("'data-armed': clearArmed ? '1' : '0'"), 'the armed state must be visible');
});

test('the tool page folds by group, default collapsed, with per-group counts', () => {
  // A plugin with 40 tools used to cost 40 rows and bury the rest of the page. The
  // redesigned page folds by plugin group, built-in first, each head carrying the
  // total and the decided/undecided split so a person can see the shape of a group
  // without opening it.
  assert.ok(SOURCE.includes("className: 'tgToolGroup'"), 'each group must be a foldable card');
  assert.ok(SOURCE.includes("className: 'tgToolGroupHead'"), 'the group head must be a button');
  assert.ok(SOURCE.includes("'data-open': open ? '1' : '0'"), 'the fold state must be visible');
  assert.ok(SOURCE.includes("useState(() => new Set(['builtin']))"), 'built-in starts open, plugins collapsed');
  assert.ok(SOURCE.includes("const groupNames = [...new Set(visibleRows.map((row) => row.group))]"), 'groups come from the rows');
  assert.ok(SOURCE.includes("if (a === 'builtin') return -1"), 'built-in sorts first');
  assert.ok(SOURCE.includes("fill(t('tools.undecided')"), 'the head shows the undecided count');
  assert.ok(SOURCE.includes("fill(t('tools.decided')"), 'the head shows the decided count');
});

test('each tool row shows the shipped Chinese, the disk nature and the basis', () => {
  // The row is a renderer of facts computed in toolcatalog.mjs. It must never invent
  // a Chinese description (missing => an explicit label) and must show the disk
  // nature so someone can tell a "reading" tick from a tool that writes to disk.
  assert.ok(SOURCE.includes("className: 'tgToolZh'"), 'the Chinese description column exists');
  assert.ok(SOURCE.includes("row.zh ?? t('tools.zhMissing')"), 'missing Chinese is labelled, not invented');
  assert.ok(SOURCE.includes("className: 'tgDisk'"), 'the disk-nature chip exists');
  assert.ok(SOURCE.includes("'data-disk': row.disk ?? 'unknown'"), 'unknown fails closed to acting');
  assert.ok(SOURCE.includes("t(`tools.disk.${row.disk ?? 'unknown'}`)"), 'the chip has a label per disk nature');
  assert.ok(SOURCE.includes("title: `${t('tools.basis')}: ${row.evidence ?? ''}`"), 'the basis is on hover');
});

test('applying proposals is scoped to one group as well as all of them', () => {
  assert.ok(SOURCE.includes('const applyGroupProposals = useCallback('), 'a per-group apply exists');
  assert.ok(SOURCE.includes("(tools?.rows ?? []).filter((row) => row.group === group)"), 'the per-group apply only touches that group');
  assert.ok(SOURCE.includes('onClick: () => applyGroupProposals(group)'), 'the group head exposes it');
  assert.ok(SOURCE.includes('const applyProposals = useCallback('), 'the apply-all still exists');
  // Neither path may write on load: both are click callbacks only.
  assert.equal(/useEffect\([^)]*applyGroupProposals/.test(SOURCE), false, 'group apply must never run on open');
});

test('both dictionaries describe the grouped tool page in full', () => {
  const { react } = load();
  const { ctx, localeRegistrations } = fakeCtx();
  react.apply(ctx);
  for (const entry of localeRegistrations) {
    for (const key of ['tools.group.builtin', 'tools.decided', 'tools.undecided',
      'tools.disk.write', 'tools.disk.readonly', 'tools.disk.unknown',
      'tools.zhMissing', 'tools.basis', 'tools.applyGroup']) {
      assert.equal(typeof entry.dict[key], 'string', `${entry.id} lacks ${key}`);
    }
  }
});

test('the header ops slot lives in the session utilities, at the right end', () => {
  // Refresh / restart / shutdown must be reachable without opening the panel. The
  // utilities slot is right-aligned and ascending, so a high order is the top-right.
  const { react } = load();
  const { ctx, slots } = fakeCtx();
  react.apply(ctx);
  const ops = registrationsOf(slots).find(
    (entry) => entry.name === 'conversation.session.header.utilities',
  );
  assert.ok(ops, 'the header ops slot must be registered');
  assert.equal(ops.id, 'turnguard/ops');
  assert.ok(ops.order > -5, 'the ops must sit to the right of the schedule/session entries');
});

test('the header ops are one component reused in the panel and the slot', () => {
  // A single component means the two-click arm and the control header cannot drift.
  const { react } = load();
  const { ctx, slots } = fakeCtx();
  react.apply(ctx);
  const slotOps = registrationsOf(slots).find(
    (entry) => entry.name === 'conversation.session.header.utilities',
  ).component;
  assert.ok(SOURCE.includes('function HeaderOps(props)'), 'the shared header component must exist');
  assert.ok(SOURCE.includes('h(HeaderOps, { t })'), 'the panel header must mount it too');
  // The slot passes no props, so the component must tolerate an absent `t`.
  assert.ok(/const t = typeof props\.t === 'function'/.test(SOURCE), 'slot mount must fall back for t');
  assert.equal(typeof slotOps, 'function');
});

test('refresh reloads the document while restart/shutdown carry the control header', () => {
  const start = SOURCE.indexOf('function HeaderOps(props)');
  const body = SOURCE.slice(start, SOURCE.indexOf('// The side panel.', start));
  assert.ok(body.includes('window.location.reload()'), 'refresh must reload the client');
  assert.ok(body.includes("postOps(`${API}/ops/${which}`)"), 'restart/shutdown go through the control-header helper');
  assert.ok(body.includes('setTimeout(() => {') && body.includes('}, 4000)'), 'the two-step arm disarms itself');
});

test('both cleanup lists have a select-all that respects deletable rows', () => {
  // The temporary-file and archived lists can run to dozens of rows; without a
  // select-all the only way to clear them was to tick each one by hand.
  assert.ok(SOURCE.includes('const toggleAllCleanup = (rows) =>'), 'cleanup select-all must exist');
  assert.ok(SOURCE.includes('const toggleAllArchive = (rows) =>'), 'archive select-all must exist');
  assert.ok(SOURCE.includes('rows.filter((row) => row.deletable)'), 'cleanup select-all must skip non-deletable rows');
  assert.equal(SOURCE.match(/onChange: \(\) => toggleAllCleanup\(cleanupRows\)/g)?.length, 1);
  assert.equal(SOURCE.match(/onChange: \(\) => toggleAllArchive\(archiveItems\)/g)?.length, 1);
  assert.ok(SOURCE.includes("className: 'tgOpsAll'"), 'the select-all control must render');
});

test('both dictionaries describe the header ops and select-all', () => {
  const { react } = load();
  const { ctx, localeRegistrations } = fakeCtx();
  react.apply(ctx);
  for (const entry of localeRegistrations) {
    for (const key of ['ops.refresh', 'ops.refresh.title', 'ops.restart.short',
      'ops.restart.armed', 'ops.shutdown.short', 'ops.shutdown.armed',
      'ops.selectAll', 'ops.restart.done']) {
      assert.equal(typeof entry.dict[key], 'string', `${entry.id} lacks ${key}`);
    }
  }
});
