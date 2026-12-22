/**
 * What a refusal says.
 *
 * A refusal is read by a model that is in the middle of trying to get something
 * done, and the model will try again unless the sentence tells it three things:
 * which mode it is in, what specifically it hit, and that repeating the call will
 * not help. Leaving out the last one is how a gate turns into a retry loop; leaving
 * out the second is how a model "fixes" the wrong thing for six steps.
 *
 * The wording is also the only place the mode is explained to the model at all, so
 * it carries the switch instruction — "ask the person to change it" — rather than
 * inviting the model to solve it.
 */
import { excerpt } from './audit.mjs';

/** The three modes, as the model should hear them. */
const MODE_LABEL = {
  read: '只读',
  exec: '执行',
  full: '全权',
};

/** Why each rule fired, in one clause. */
const RULE_REASON = {
  'mode:read': '当前是只读档，这个动作会改变磁盘、配置或账户状态',
  'path:switchGuard': '这是闸门自己的开关文件，任何档位都不允许改',
  'path:vault': '这属于插件安装树（.dsh\\profiles），要改请切到全权档',
  'path:protectedRoots': '这在 .dsh 目录里，只读档不允许写',
  'path:secret': '这个文件的内容不能读出去（凭据或闸门自己的配置）',
  'host:blocked': '这是付费供应商的接口，任何档位都不允许',
  'host:repeat': '同一个地址短时间内重复请求，已经拦下',
  'script:unreadable': '这条命令要跑的脚本读不到，没法判定它会不会外发',
  'plugin_manager:disable-self': '这是闸门自己，停用它等于拆锁',
  'plugin_manager:remove-self': '这是闸门自己，卸载它等于拆锁',
  'call:unnamed': '没法判定这个调用',
  // The three below are *allow* rules. They never reach `refusalText`, but the ledger
  // prints a rule name for every line it keeps, and a name with no sentence in this
  // table is how a reader ends up guessing. An allow rule with a reason also makes the
  // ledger auditable in the other direction: "why did this get through" is a question
  // someone will eventually ask.
  'mode:exec': '执行档放行',
  'mode:full': '全权档放行',
  'model:listed': '模型在白名单里',
  'model:unlisted': '这个模型不在白名单里，可能按量计费',
  'model:housekeeping': '后台调用（标题、压缩、自动复核）不占白名单',
  'tool:read-safe': '只读工具',
  'tool:read-family': '只读工具族（按后缀放行）',
  // Hard-gate slice (§8.4 / §8.4.1). Unlike the rules above these are budget /
  // authorisation decisions, not permission-level decisions, so their sentence
  // says which grant or which line was hit — never "切档位" when a budget is the
  // thing that ran out.
  'gate:install': '安装类动作需要本轮明确授权点名，或面板允许',
  'gate:mode-read': '当前是只读档，安装需要人把档位切到执行或全权',
  'gate:first-draft': '已到首版线，先汇报或先交一个可看版本',
  'gate:readonly-cap': '只读勘察次数已到上限仍没有产出，先给结论或先交首版',
  'gate:hard-cap': '本轮预算到顶，停手汇报，让人发「继续」开新预算',
  'gate:first-response': '咨询态到首响线还没有第一句结论，先收口再查',
  'gate:autonomous': '自主运行工具，跳过对话预算闸',
  'gate:allow': '硬闸放行',
};

/**
 * Build the refusal string.
 *
 * @param decision - `{ rule, detail }` from {@link decide}.
 * @param mode - the mode that was in force.
 * @returns one short paragraph, plain text.
 */
export function refusalText(decision, mode) {
  const label = MODE_LABEL[mode] ?? mode ?? '未知';
  const reason = RULE_REASON[decision?.rule] ?? '这个动作被闸门拦下了';
  const detail = decision?.detail === null || decision?.detail === undefined ? '' : excerpt(decision.detail, 120);
  const lines = [`【执行闸门】当前档位：${label}。${reason}。`];
  if (detail !== '') lines.push(`命中：${detail}`);
  lines.push('这是硬拦截，本轮内重复这一调用不会成功。');
  lines.push(
    mode === 'read'
      ? '如果确实需要执行，请让人在对话框把档位切到「执行」或「全权」，然后下一轮再做。'
      : '如果确实需要，请让人调整档位或放行清单后再试。',
  );
  return lines.join('\n');
}

/**
 * The sentence that accompanies a dry run: the call was allowed, but the ledger
 * has a note saying what would have happened.
 * @param decision - `{ rule, detail }` from {@link decide}.
 */
export function dryRunNote(decision) {
  const detail = decision?.detail === null || decision?.detail === undefined ? '' : excerpt(decision.detail, 120);
  return `[dryRun] 本应拦截：${decision?.rule ?? ''}${detail === '' ? '' : ` ${detail}`}`;
}

export { MODE_LABEL, RULE_REASON };
