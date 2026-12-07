/**
 * Reading the Host's own tool list, so the tables do not have to be right up front.
 *
 * `classify.mjs` is a list of names written by hand, and a hand-written list is out
 * of date the day somebody installs a plugin. The panel used to show only models and
 * domains; the tools a plugin brings were invisible until one of them was refused in
 * `read` mode and the ledger said "unclassified".
 *
 * What this file does is propose. It never decides on its own: every proposal is
 * marked with how sure it is, the panel shows the reasoning, and the owner's tick
 * wins over both this file and `classify.mjs` (see `tools.readonly` in the config).
 *
 * The direction of the guess is not symmetric, and that is the design. Saying `read`
 * about something that writes is a hole; saying `exec` about something that only
 * reads is an annoyance. So a name is only proposed as `read` when the evidence is
 * positive — it is already in the tables, or its description opens with a verb that
 * cannot write and its arguments name no place to write to.
 */

/** Verbs that open a description and cannot change anything on their own. */
const READ_VERBS = [
  'read',
  'list',
  'get',
  'show',
  'inspect',
  'search',
  'find',
  'report',
  'describe',
  'check',
  'query',
  'look',
  'count',
  'resolve',
  'return',
  'discover',
  'summarise',
  'summarize',
];

/** Verbs that open a description and do something. */
const WRITE_VERBS = [
  'create',
  'write',
  'edit',
  'delete',
  'remove',
  'run',
  'execute',
  'launch',
  'install',
  'uninstall',
  'send',
  'post',
  'update',
  'set',
  'upload',
  'download',
  'move',
  'copy',
  'apply',
  'revert',
  'rebuild',
  'restart',
  'present',
  'open',
  'close',
  'start',
  'stop',
  'kill',
  'attach',
  'detach',
  'register',
  'enable',
  'disable',
  'clear',
  'reset',
  'import',
  'export',
  'render',
  'convert',
  'merge',
  'split',
  'record',
  'capture',
];

/**
 * Argument names that mean "this tool acts".
 *
 * Not the same list as `rules.mjs`'s write-target tables: those say where a write
 * lands, these say whether one is possible. `command` and `script` are here because a
 * tool that takes a command line can do anything the shell can.
 */
const ACTING_ARGS = new Set([
  'command',
  'cmd',
  'script',
  'content',
  'body',
  'text',
  'to',
  'saveAs',
  'saveTasteAs',
  'saveExemplarAs',
  'saveBrandKit',
  'outputDir',
  'output',
  'target',
  'destination',
]);

/**
 * The first word of a description, lower-cased, with any backticks trimmed.
 * @param text - a tool description.
 */
function openingVerb(text) {
  const clean = String(text ?? '').trim().replace(/^[`*]+/u, '');
  const word = clean.split(/[\s,:;(]/u)[0] ?? '';
  return word.toLowerCase().replace(/[^a-z]/gu, '');
}

/**
 * Name fragments that rule out a `read` proposal no matter what the description says.
 *
 * This list exists because of one measurement: `subagent` was proposed as `read`. Its
 * description says "Delegate a self-contained task to a subagent", which contains no
 * verb from either list, and its arguments are `prompt`/`provider`/`model`/`cwd` — no
 * path, no command. Every signal said "nothing to write", and the tool starts another
 * agent that can do anything.
 *
 * So a name in this family is never proposed as `read`. It is not refused either — it
 * simply gets no proposal, which leaves it falling through to `exec` like any other
 * unknown, and leaves the decision with the person reading the panel.
 */
const NEVER_READ = [
  'subagent',
  'delegate',
  'workflow',
  'agent',
  'fork',
  'spawn',
  'run',
  'exec',
  'shell',
  'cmd',
  'pwsh',
  'bash',
  'powershell',
  'terminal',
  'command',
  'script',
  'task',
  'schedule',
  'send',
  'message',
  'write',
  'edit',
  'delete',
  'remove',
  'move',
  'copy',
  'install',
  'plugin',
  'purge',
  'restart',
  'kill',
  'interrupt',
  'cancel',
  'prompt',
  'model',
  'goal',
];

/**
 * Words that mean "this acts", anywhere near the front of a description.
 *
 * The opening verb alone was not enough: half the tools on this Host describe
 * themselves in Chinese, and `应用 dsh 指令权威性清洗…` has no Latin verb at all. A
 * substring scan of the first stretch of text catches both languages, and the
 * direction stays fail-closed — acting wins over reading when both appear.
 */
const ACTING_WORDS = [
  'write', 'writ', 'creat', 'edit', 'delet', 'remov', 'unlink', 'run ', 'execut',
  'launch', 'install', 'uninstall', 'send', 'upload', 'download', 'move', 'copy',
  'apply', 'revert', 'rebuild', 'restart', 'present', 'open', 'close', 'start',
  'stop', 'kill', 'attach', 'detach', 'regist', 'enabl', 'disabl', 'clear',
  'reset', 'import', 'export', 'render', 'convert', 'merge', 'split', 'record',
  'captur', 'updat', 'set ', 'post ', 'modif', 'publish', 'deploy', 'spawn',
  'cancel', 'interrupt', 'propose', 'approve', 'deny',
  '应用', '回滚', '创建', '删除', '写入', '执行', '安装', '卸载', '上传', '下载',
  '修改', '启动', '停止', '重启', '运行', '保存', '生成', '发送', '渲染', '取消',
];

/** Words that mean "this only looks". Same scan, opposite meaning. */
const READING_WORDS = [
  'read', 'list', 'get ', 'gets ', 'show', 'inspect', 'search', 'find', 'report',
  'describ', 'check', 'quer', 'look', 'count', 'resolv', 'discover', 'summaris',
  'summariz', 'report', 'observ', 'monitor', 'stat', 'view ', 'peek', 'fetch',
  '读取', '列出', '查看', '查询', '检查', '搜索', '获取', '报告', '统计', '观察',
];

/**
 * @param text - a description.
 * @returns which side the wording leans to, or null.
 */
function wordingOf(text) {
  const head = String(text ?? '').slice(0, 160).toLowerCase();
  if (head === '') return null;
  const acting = ACTING_WORDS.some((word) => head.includes(word));
  const reading = READING_WORDS.some((word) => head.includes(word));
  if (acting) return 'exec';
  if (reading) return 'read';
  return null;
}

/**
 * Propose a classification for one tool, with the reason.
 *
 * @param tool - `{ name, description, parameters }` as the Host reports it.
 * @param tables - `{ classifyTool, classifyReason }`, or null when unavailable.
 * @returns `{ name, suggestion, reason, evidence }`; `suggestion` is `read` | `exec` | null
 *          where `null` means "the tables already know, no proposal needed".
 */
export function proposeFor(tool, tables) {
  const name = String(tool?.name ?? '');
  if (name === '') return { name, suggestion: null, reason: 'unnamed', evidence: '' };

  const known = tables === null ? 'unclassified' : tables.classifyReason(name);
  if (known !== 'unclassified') {
    return {
      name,
      suggestion: tables.classifyTool(name),
      reason: known,
      evidence: '已在分类表里',
    };
  }

  const verb = openingVerb(tool?.description);
  const properties = tool?.parameters?.properties ?? {};
  const acting = Object.keys(properties).filter((key) => ACTING_ARGS.has(key));
  const nameSaysAct = NEVER_READ.some((fragment) => name.toLowerCase().includes(fragment));

  if (acting.length > 0) {
    return {
      name,
      suggestion: 'exec',
      reason: 'acting-args',
      evidence: `参数含 ${acting.join('、')}`,
    };
  }
  if (WRITE_VERBS.includes(verb)) {
    return { name, suggestion: 'exec', reason: 'verb', evidence: `描述以「${verb}」开头` };
  }
  const wording = wordingOf(tool?.description);
  if (wording === 'exec' || nameSaysAct) {
    return {
      name,
      suggestion: 'exec',
      reason: nameSaysAct && wording !== 'exec' ? 'name' : 'wording',
      evidence: nameSaysAct && wording !== 'exec' ? '工具名里有动手的词' : '描述里有动手的词',
    };
  }
  if (READ_VERBS.includes(verb) || wording === 'read') {
    return {
      name,
      suggestion: 'read',
      reason: 'wording',
      evidence: READ_VERBS.includes(verb) ? `描述以「${verb}」开头，且无可写参数` : '描述里只有只读的词',
    };
  }
  // No verb we know and no acting argument. Neither answer is evidenced, so propose
  // nothing: an unproposed tool keeps falling through to `exec` by default, which is
  // the safe half of the doubt.
  return { name, suggestion: null, reason: 'no-evidence', evidence: '描述与参数都没有给出线索' };
}

/**
 * Turn the Host's tool schemas into the rows the panel draws.
 *
 * @param schemas - `ToolSchema[]` from the Host.
 * @param config - the live config, for the owner's own ticks.
 * @param tables - `{ classifyTool, classifyReason }` or null.
 * @returns one row per tool, in name order.
 */
export function catalogOf(schemas, config, tables) {
  const stated = config?.tools?.readonly ?? {};
  const rows = [];
  for (const schema of Array.isArray(schemas) ? schemas : []) {
    const name = String(schema?.name ?? '');
    if (name === '') continue;
    const proposal = proposeFor(schema, tables);
    const statedValue = stated[name];
    const effective = statedValue === 'read' || statedValue === 'exec'
      ? statedValue
      : tables === null ? 'exec' : tables.classifyTool(name);
    rows.push({
      name,
      description: String(schema?.description ?? '').slice(0, 240),
      stated: statedValue === 'read' || statedValue === 'exec' ? statedValue : null,
      proposal: proposal.suggestion,
      evidence: proposal.evidence,
      effective,
      source: statedValue !== undefined
        ? 'stated'
        : tables === null ? 'default' : tables.classifyReason(name),
    });
  }
  rows.sort((left, right) => left.name.localeCompare(right.name));
  return rows;
}

/**
 * The ticks that would turn every confident proposal into a stated one.
 *
 * Only proposals are applied, never the `no-evidence` rows: an empty suggestion is
 * the file saying it does not know, and writing that down as `exec` would hide it
 * from the next reading of the list.
 *
 * @param rows - from {@link catalogOf}.
 * @returns name -> `read` | `exec`, merged with what was already stated.
 */
export function ticksFromProposals(rows) {
  const out = {};
  for (const row of rows) {
    if (row.stated !== null) {
      out[row.name] = row.stated;
      continue;
    }
    if (row.proposal === 'read' || row.proposal === 'exec') out[row.name] = row.proposal;
  }
  return out;
}
