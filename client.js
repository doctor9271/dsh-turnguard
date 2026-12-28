/**
 * dsh-turnguard — Client half.
 *
 * Two pieces of UI, one story:
 *
 *   the composer switch   three buttons in the tool row, for the session you are
 *                         typing in — the thing you touch ten times a day;
 *   the side panel        the settings that decide what those buttons mean:
 *                         three levels of scope, the model allow-list, the paid
 *                         domains, and the way out of dry-run.
 *
 * Everything here is a renderer. No rule lives in this file: the mode is decided by
 * the Host, and every screen below asks the Host what the answer was. That split is
 * deliberate — a client that "knew" the mode could show one thing while another was
 * enforced, which is the exact failure this plugin exists to stop.
 *
 * Two conventions worth keeping:
 *
 *   - every click reports what the Host said (`applied: 'next-turn'` is shown as
 *     "下一轮生效" rather than painted over), so the switch never lies about when it
 *     takes effect;
 *   - all colours come from `--dsw-alias-*` tokens, so the panel survives a theme
 *     change without a second stylesheet.
 */

window.__ModuleLoader__.load({
  id: 'dsh-turnguard',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useMemo, useRef, useState } = React;

    /** Locale namespace; also the panel id and the key of the `main` slot. */
    const NS = 'dsh-turnguard';
    const PANEL_ID = 'dsh-turnguard';
    /** The Host route prefix, see `http.mjs`. */
    const API = '/dsh-turnguard/api';

    /** The three positions, in the order they are shown. */
    const MODES = ['read', 'exec', 'full'];

    /** How long a transient confirmation stays on screen. */
    const TOAST_MS = 4000;

    // ---------------------------------------------------------------------------
    // Copy. Kept inline because the browser bundle cannot read `locale/*.json`: those
    // files describe the package to the Host, these describe the screen to a person.
    // ---------------------------------------------------------------------------

    const zh = {
      'panel.title': '执行闸门',
      'panel.subtitle': '三档只能由人来切，模型切不了',

      'mode.read': '只读',
      'mode.exec': '执行',
      'mode.full': '全权',

      'composer.label': '本轮档位',
      'composer.pending': '下一轮生效：{mode}',
      'composer.noSession': '这个对话还没就绪，等一会儿再点。',
      'composer.refused': '没能切换：{message}',
      'installAsk.title': '安装被安装闸拦下了',
      'installAsk.body': '本轮授权没有点名「{target}」。允许安装吗？允许后 24 小时内有效，过期需再授权。',
      'installAsk.allow': '允许',
      'installAsk.deny': '不允许',
      'installAsk.done': '已处理。',
      'installAsk.error': '提交失败：{message}',
      'allow.heading': '面板允许（安装）',
      'allow.hint': '这里允许一次，24 小时内该安装对象直接放行；过期需再授权。只读档仍不可安装。',
      'allow.placeholder': '要允许的安装对象（包名 / 目标）',
      'allow.add': '添加允许',
      'allow.none': '还没有面板允许记录。',
      'allow.remove': '删除',
      'allow.expired': '已过期',
      'allow.until': '至 {time}',

      'tabs.scope': '档位 · 限额 · 允许',
      'tabs.models': '模型',
      'tabs.todo': '清单提醒',
      'tabs.hosts': '域名与限额',
      'tabs.ledger': '账本',
      'tabs.ops': '运维',

      // --- Desktop operations (folded in from dafeiyu-panel) ---------------
      'ops.heading': '桌面运维',
      'ops.hint': '重启、Cookie、临时文件、归档对话——这些操作只对本机生效，破坏性的都要二次确认。',
      'ops.section.restart': '重启 / 关机',
      'ops.restart.hint': '重启会断开当前页面；重新打开应用后回到对话即可。关机只退出，不重启。',
      'ops.restart': '↻ 重启应用',
      'ops.shutdown': '⏻ 完全退出',
      'ops.restart.unavailable': '当前不是可重启的桌面版：{message}',
      'ops.restart.armed': '再点一次确认重启',
      'ops.shutdown.armed': '再点一次确认退出',
      'ops.restart.done': '已提交，页面即将断开。',
      'ops.log': '日志：{path}',

      'ops.refresh': '刷新',
      'ops.refresh.title': '重载页面（应用不退出）',
      'ops.restart.short': '重启',
      'ops.shutdown.short': '退出',
      'ops.selectAll': '全选',

      'ops.section.cookies': 'Cookie 健康',
      'ops.cookies.hint': '启动一次就多一条 dsh-auth-*，攒到约 {crash} 条就会握手失败、反复崩溃。为防忘记，到 {limit} 条就提前清理。装了 dsh-purge 后 cookie 名不再随端口变化，恒为 1 条、不会增长——那是正常现象，重启次数看「已启动」。运行中的库被 Chromium 独占，只在重启的关机窗口才读得到、清得掉。',
      'ops.cookies.launches': '已启动 {n} 次',
      'ops.cookies.count': '上次启动实测 {n} 条',
      'ops.cookies.unknown': '还没测量过',
      'ops.cookies.level.ok': '健康',
      'ops.cookies.level.warn': '该清了',
      'ops.cookies.level.unknown': '未知',
      'ops.cookies.stale': '非本次启动的数据',
      'ops.cookies.measure': '尝试测量',
      'ops.cookies.clear': '清空并重启',
      'ops.cookies.clearArmed': '再点一次确认清空',
      'ops.cookies.measured': '实测成功',
      'ops.cookies.locked': '运行中读不到库，会在下次重启的关机窗口测量。',
      'ops.cookies.purgeNote': '装了 dsh-purge 后恒为 1 条，无需维护。',

      'ops.section.cleanup': '临时文件清理',
      'ops.cleanup.hint': '临时目录会堆积子进程、中转文件、编译缓存等残留。分三档：普通项可随时清，谨慎项重建要花时间，危险项是运行器自己的工作目录——删了正在用的那个会让终端失效，默认不勾选。',
      'ops.cleanup.scan': '↻ 扫描',
      'ops.cleanup.scanning': '扫描中…',
      'ops.cleanup.empty': '没有可清理的残留。',
      'ops.cleanup.tier.safe': '普通',
      'ops.cleanup.tier.caution': '谨慎',
      'ops.cleanup.tier.danger': '危险',
      'ops.cleanup.total': '共 {count} 项 · {size}',
      'ops.cleanup.delete': '删除勾选（{count} 项）',
      'ops.cleanup.deleted': '已删除 {count} 项，释放 {size}',
      'ops.cleanup.reason': '最近 {n} 分钟内还在用',

      'ops.section.archived': '归档对话清理',
      'ops.archived.hint': '归档只是打个标记，数据一字节没删，仍占空间。这里列出每个归档对话的实际占用，可以恢复（可逆）或彻底删除（不可恢复）。',
      'ops.archived.scan': '↻ 读取归档',
      'ops.archived.scanning': '读取中…',
      'ops.archived.empty': '没有归档对话。',
      'ops.archived.orphan': '数据已不在磁盘上',
      'ops.archived.total': '共 {count} 项 · {size} · {orphans} 个残留',
      'ops.archived.unarchive': '恢复',
      'ops.archived.delete': '删除数据',
      'ops.archived.deleteArmed': '再点一次确认删除',
      'ops.archived.deleted': '已删除 {count} 个对话，释放 {size}',
      'ops.archived.restored': '已恢复 {count} 个对话',
      'ops.archived.select': '勾选要处理的对话',
      'ops.archived.unreadable': '工作区服务未就绪。',
      'ops.common.selected': '已选 {n} 项',
      'ops.common.busy': '处理中…',

      'ledger.heading': '拦截账本',
      'ledger.hint': '只记被拦下的调用。观察模式下这些都没有真的执行——这一页就是「要是当时真拦，会拦掉什么」。',
      'ledger.refresh': '↻ 刷新',
      'ledger.refreshing': '读取中…',
      'ledger.count': '最近 {n} 条',
      'ledger.empty': '还没有记录。',
      'ledger.unreadable': '读不到账本文件。',
      'ledger.wouldBlock': '未真拦',
      'ledger.blocked': '已拦',
      'ledger.more': '只显示最近 {n} 条，更早的在 audit.jsonl 里。',

      'scope.heading': '档位',
      'scope.global': '全局',
      'scope.workspace': '当前工作区',
      'scope.session': '当前对话',
      'scope.workspaceNote': '{key} · 这个目录下的所有对话共用这一档',
      'scope.unset': '未设置，跟随上一级',
      'scope.pending': '下一轮生效',
      'scope.sourceLabel': '当前生效来自哪一级',
      'scope.source.session': '当前对话（{key}）',
      'scope.source.workspace': '当前工作区（{key}）',
      'scope.source.global': '全局',
      'scope.source.default': '没有设置，按最严的「只读」',
      'scope.hint': '没在跑的时候改，立刻生效；正在跑的那一轮不受影响，要等下一轮。',

      'models.heading': '模型白名单',
      'models.hint': '空着就是全拒，不是不限制。勾中的才能用；付费供应商另外按域名拦，这里管不到。',
      'models.refresh': '↻ 读取模型',
      'models.refreshing': '读取中…',
      'models.whole': '整家',
      'models.gone': '已下线',
      'models.goneHint': '这些名字勾着，但供应商现在没有，留着不删。',
      'models.empty': '还没读过模型列表，点右上角「读取模型」。',
      'models.unreachable': '读不到：{message}',
      'models.count': '已勾 {n} 项',
      'models.chipTitle': '这个供应商有 {n} 个模型，点一下展开',

      'hosts.heading': '付费域名',
      'hosts.hint': '每行一个。这些域名在任何档位都不放行，包括全权档。',
      'hosts.placeholder': 'example.com',

      'tabs.tools': '工具',
      'tools.heading': '工具分类',
      'tools.hint': '没在这里定过的工具一律按「执行」算，所以只读档拦得住它。给真正只读的工具点上「只读」，只读档才放它过去。这个表是给闸门用的，装新插件后点一下「读取工具」就能看见新面孔。',
      'tools.refresh': '↻ 读取工具',
      'tools.refreshing': '读取中…',
      'tools.applyAll': '全部采用建议',
      'tools.count': '共 {n} 个 · 只读 {read} · 执行 {exec}',
      'tools.stated': '已定',
      'tools.proposed': '建议',
      'tools.noEvidence': '没建议',
      'tools.unknown': '未分类',
      'tools.empty': '还没读工具列表，点右上角「读取工具」。',
      'tools.unreadable': '读不到：{message}',
      'tools.read': '只读',
      'tools.exec': '执行',
      'tools.onlyUnknown': '只看没定的',
      'tools.applied': '已采用 {n} 条建议',
      'tools.noProposals': '没有可采用的建议',
      'tools.clear': '清空',
      'tools.clearArmed': '再点一次清空',
      'tools.clearHint': '把所有手定的分类删掉，回到上面两张表的判断。这不碰锁、不碰白名单。',
      'tools.cleared': '已清空 {n} 条手定分类',
      'tools.clearNone': '没有手定的分类',
      'tools.preset': '内置 {n} 个',
      'tools.group.builtin': '内置工具',
      'tools.decided': '已定 {n}',
      'tools.undecided': '未定 {n}',
      'tools.disk.write': '改磁盘',
      'tools.disk.readonly': '不改磁盘',
      'tools.disk.unknown': '不确定按执行',
      'tools.zhMissing': '插件未提供中文说明',
      'tools.basis': '依据',
      'tools.applyGroup': '本组采用建议',

      'limits.heading': '限速与扫描',
      'limits.cooldown': '同一地址冷却（秒）',
      'limits.scanlines': '只扫脚本前 N 行',
      'limits.timeHeading': '档位时长上限',
      'limits.timeHint': '按当前档位限制每轮工具调用的总时长；出现问句就进入咨询态，按咨询时长计时（默认 3 分钟，执行档下可读写）；「执行 / 动手」即使带问号也按执行授权算。到点后停手汇报，发「继续」重新计时。全权档不受限制。',
      'limits.consultSec': '咨询态上限（秒，默认 180）',
      'limits.readSec': '只读档上限（秒，默认 300）',
      'limits.execSec': '执行档上限（秒，默认 900）',
      'limits.fullUnlimited': '全权档：不限制时长',
      'limits.autonomous': '自主运行工具（前缀，每行一个）',
      'limits.autonomousHint': '这些工具是后台自主任务（如记忆整理），不计入本轮时长上限；路径与安装闸仍拦。',
      'limits.save': '保存',

      'dryrun.title': '观察模式',
      'dryrun.body': '只把「本应拦截」记进账本，不真的拦。看几天账本没问题，再点右边正式启用。启用前必须至少勾一个模型，否则会连标题和压缩一起拒掉。',
      'dryrun.enable': '正式启用',
      'dryrun.on': '观察中',
      'dryrun.off': '已启用',
      'dryrun.liveBody': '现在是真拦：命中规则的调用直接拒绝，不写盘、不发请求。想先看几天账本再收，就点右边退回观察。',
      'dryrun.pause': '退回观察',

      'todo.heading': '清单提醒',
      'todo.hint': '这里只数「距上次更新清单过了几步」，不会替你推进任何待办。清单该不该更新，还是你说了算。',
      'todo.noSession': '这个对话还没就绪，等一会儿再看。',
      'todo.steps': '已 {n} 步未更新',
      'todo.fresh': '清单是新的',
      'todo.interval': '提醒阈值：每 {n} 步',
      'todo.updatedAt': '上次更新：{t}',
      'todo.readOnly': '只观察，不推进；验收仍看文件、测试、账本。',

      'toast.saved': '已保存',
      'toast.ignored': '这些字段没写进去：{fields}',
      'toast.failed': '失败：{message}',
      'toast.nextTurn': '已记下，下一轮生效',
      'toast.now': '已切换',

      'common.loading': '读取中…',
      'common.retry': '重试',
      'common.empty': '没有',
      'common.noSession': '先打开一个对话，这个面板才知道该显示哪一级。',
    };

    const en = {
      'panel.title': 'Turn Guard',
      'panel.subtitle': 'Three positions only a person can move',

      'mode.read': 'Read',
      'mode.exec': 'Execute',
      'mode.full': 'Full',

      'composer.label': 'Mode',
      'composer.pending': 'Takes effect next turn: {mode}',
      'composer.noSession': 'This session is not ready yet.',
      'composer.refused': 'Could not switch: {message}',
      'installAsk.title': 'Install blocked by turnguard',
      'installAsk.body': 'This turn did not name 「{target}」. Allow this install? Allowed for 24 hours, then ask again.',
      'installAsk.allow': 'Allow',
      'installAsk.deny': 'Don\'t allow',
      'installAsk.done': 'Done.',
      'installAsk.error': 'Failed: {message}',
      'allow.heading': 'Panel allow (install)',
      'allow.hint': 'One allow covers this install target for 24 hours; after that ask again. Read mode still cannot install.',
      'allow.placeholder': 'Install target to allow (package name / target)',
      'allow.add': 'Add allow',
      'allow.none': 'No panel allow entries yet.',
      'allow.remove': 'Remove',
      'allow.expired': 'expired',
      'allow.until': 'until {time}',

      'tabs.scope': 'Mode · Limits · Allow',
      'tabs.models': 'Models',
      'tabs.todo': 'Todo nudge',
      'tabs.hosts': 'Domains & limits',
      'tabs.ledger': 'Ledger',
      'tabs.ops': 'Desktop ops',

      // --- Desktop operations ----------------------------------------------
      'ops.heading': 'Desktop operations',
      'ops.hint': 'Restart, cookies, temp files, archived conversations — local only, and every destructive step asks twice.',
      'ops.section.restart': 'Restart / shutdown',
      'ops.restart.hint': 'Restart drops this page; reopen the app and return to the conversation. Shutdown only exits, no relaunch.',
      'ops.restart': '↻ Restart app',
      'ops.shutdown': '⏻ Quit entirely',
      'ops.restart.unavailable': 'Not a restartable desktop build: {message}',
      'ops.restart.armed': 'Click again to confirm restart',
      'ops.shutdown.armed': 'Click again to confirm quit',
      'ops.restart.done': 'Submitted — this page will disconnect.',
      'ops.log': 'Log: {path}',

      'ops.refresh': 'Refresh',
      'ops.refresh.title': 'Reload page (app stays up)',
      'ops.restart.short': 'Restart',
      'ops.shutdown.short': 'Quit',
      'ops.selectAll': 'Select all',

      'ops.section.cookies': 'Cookie health',
      'ops.cookies.hint': 'Each launch adds one dsh-auth-*; around {crash} the handshake fails and the app loops. To be safe it clears at {limit}, half that. With dsh-purge the name no longer tracks the port, so the count stays at 1 and never grows — that is healthy; use "launches" as the restart counter. The live jar is locked by Chromium, so it is only read and cleared in the shutdown window of a restart.',
      'ops.cookies.launches': 'Launched {n} times',
      'ops.cookies.count': 'Last measured {n} cookies',
      'ops.cookies.unknown': 'Not measured yet',
      'ops.cookies.level.ok': 'Healthy',
      'ops.cookies.level.warn': 'Time to clear',
      'ops.cookies.level.unknown': 'Unknown',
      'ops.cookies.stale': 'Not from this launch',
      'ops.cookies.measure': 'Try to measure',
      'ops.cookies.clear': 'Clear & restart',
      'ops.cookies.clearArmed': 'Click again to confirm clear',
      'ops.cookies.measured': 'Measured OK',
      'ops.cookies.locked': 'Cannot read the jar while running; it will be measured at the next restart.',
      'ops.cookies.purgeNote': 'With dsh-purge it stays at 1 — no maintenance needed.',

      'ops.section.cleanup': 'Temp-file cleanup',
      'ops.cleanup.hint': 'The temp dir piles up subprocess dirs, spill files and compile caches. Three tiers: safe entries clear anytime, caution entries cost time to rebuild, danger entries are the runner\'s own working dirs — deleting one in use breaks the terminal, so they are off by default.',
      'ops.cleanup.scan': '↻ Scan',
      'ops.cleanup.scanning': 'Scanning…',
      'ops.cleanup.empty': 'Nothing to clean.',
      'ops.cleanup.tier.safe': 'Safe',
      'ops.cleanup.tier.caution': 'Caution',
      'ops.cleanup.tier.danger': 'Danger',
      'ops.cleanup.total': '{count} items · {size}',
      'ops.cleanup.delete': 'Delete selected ({count})',
      'ops.cleanup.deleted': 'Deleted {count} items, freed {size}',
      'ops.cleanup.reason': 'Still in use in the last {n} min',

      'ops.section.archived': 'Archived-conversation cleanup',
      'ops.archived.hint': 'Archiving only marks a session; not one byte is removed, so it still costs space. This lists what each archived conversation really costs. Restore (reversible) or delete permanently (irreversible).',
      'ops.archived.scan': '↻ Read archive',
      'ops.archived.scanning': 'Reading…',
      'ops.archived.empty': 'No archived conversations.',
      'ops.archived.orphan': 'Data no longer on disk',
      'ops.archived.total': '{count} items · {size} · {orphans} leftovers',
      'ops.archived.unarchive': 'Restore',
      'ops.archived.delete': 'Delete data',
      'ops.archived.deleteArmed': 'Click again to confirm delete',
      'ops.archived.deleted': 'Deleted {count} conversations, freed {size}',
      'ops.archived.restored': 'Restored {count} conversations',
      'ops.archived.select': 'Select conversations to act on',
      'ops.archived.unreadable': 'Workspace service not ready.',
      'ops.common.selected': '{n} selected',
      'ops.common.busy': 'Working…',

      'ledger.heading': 'Refusal ledger',
      'ledger.hint': 'Only refusals are recorded. In observation mode none of these actually ran — this page is the answer to "what would have been stopped".',
      'ledger.refresh': '↻ Refresh',
      'ledger.refreshing': 'Reading…',
      'ledger.count': 'last {n}',
      'ledger.empty': 'Nothing recorded yet.',
      'ledger.unreadable': 'The ledger file could not be read.',
      'ledger.wouldBlock': 'observed',
      'ledger.blocked': 'denied',
      'ledger.more': 'Showing the last {n}; older lines are in audit.jsonl.',

      'scope.heading': 'Mode',
      'scope.global': 'Global',
      'scope.workspace': 'This workspace',
      'scope.session': 'This session',
      'scope.workspaceNote': '{key} · every session in this folder shares this level',
      'scope.unset': 'Not set — follows the level above',
      'scope.pending': 'next turn',
      'scope.sourceLabel': 'Which level is in force',
      'scope.source.session': 'This session ({key})',
      'scope.source.workspace': 'This workspace ({key})',
      'scope.source.global': 'Global',
      'scope.source.default': 'Nothing set — the strictest position, read',
      'scope.hint': 'Changed while idle it takes effect at once; a turn already running keeps its mode until the next turn.',

      'models.heading': 'Model allow-list',
      'models.hint': 'Empty refuses everything — it does not mean "no restriction". Only ticked models may answer. Paid providers are blocked by domain instead.',
      'models.refresh': '↻ Read models',
      'models.refreshing': 'Reading…',
      'models.whole': 'whole provider',
      'models.gone': 'Gone',
      'models.goneHint': 'Still ticked, no longer offered by the provider. Kept, not deleted.',
      'models.empty': 'No catalogue yet — press "Read models".',
      'models.unreachable': 'Unreadable: {message}',
      'models.count': '{n} ticked',
      'models.chipTitle': '{n} models — click to open',

      'hosts.heading': 'Paid domains',
      'hosts.hint': 'One per line. Never allowed in any position, full included.',
      'hosts.placeholder': 'example.com',

      'tabs.tools': 'Tools',
      'tools.heading': 'Tool classification',
      'tools.hint': 'Anything not decided here counts as acting, so read mode already refuses it. Tick the genuinely read-only tools and read mode lets them through. The table is what the gate uses — after installing a plugin, press "Read tools" to see the new faces.',
      'tools.refresh': '↻ Read tools',
      'tools.refreshing': 'Reading…',
      'tools.applyAll': 'Apply every proposal',
      'tools.count': '{n} tools · {read} reading · {exec} acting',
      'tools.stated': 'set',
      'tools.proposed': 'suggested',
      'tools.noEvidence': 'no suggestion',
      'tools.unknown': 'unclassified',
      'tools.empty': 'The tool list has not been read yet — press "Read tools".',
      'tools.unreadable': 'Could not read it: {message}',
      'tools.read': 'reading',
      'tools.exec': 'acting',
      'tools.onlyUnknown': 'Only the undecided',
      'tools.applied': 'Applied {n} proposals',
      'tools.noProposals': 'Nothing to apply',
      'tools.clear': 'Clear',
      'tools.clearArmed': 'Click again to clear',
      'tools.clearHint': 'Deletes every hand-made classification and goes back to the two tables. It touches neither the lock nor the model list.',
      'tools.cleared': 'Cleared {n} hand-made entries',
      'tools.clearNone': 'Nothing was set by hand',
      'tools.preset': '{n} built in',
      'tools.group.builtin': 'Built-in tools',
      'tools.decided': '{n} decided',
      'tools.undecided': '{n} undecided',
      'tools.disk.write': 'writes disk',
      'tools.disk.readonly': 'read-only',
      'tools.disk.unknown': 'unknown — treated as acting',
      'tools.zhMissing': 'No Chinese description provided',
      'tools.basis': 'basis',
      'tools.applyGroup': 'Apply group proposals',

      'limits.heading': 'Rate and scanning',
      'limits.cooldown': 'Per-host cooldown (s)',
      'limits.scanlines': 'Scan first N lines of a script',
      'limits.timeHeading': 'Per-mode time limit',
      'limits.timeHint': 'Caps the wall-clock time of tool calls per turn for the mode in force; a question drops the turn into consult and uses the consult limit (default 3 minutes; exec mode may still read and write). 执行 / 动手 override a question mark and stay in exec. When time is up the turn stops and "继续" restarts the clock. Full mode is unlimited.',
      'limits.consultSec': 'Consult limit (s, default 180)',
      'limits.readSec': 'Read mode limit (s, default 300)',
      'limits.execSec': 'Exec mode limit (s, default 900)',
      'limits.fullUnlimited': 'Full mode: no time limit',
      'limits.autonomous': 'Autonomous tools (prefix, one per line)',
      'limits.autonomousHint': 'These are background chores (e.g. memory upkeep): they skip the per-turn time limit. Path and install gates still apply.',
      'limits.save': 'Save',

      'dryrun.title': 'Observation mode',
      'dryrun.body': 'Refusals are only written to the ledger. Watch it for a few days, then switch on. At least one model must be ticked first, or titles and compaction get refused too.',
      'dryrun.enable': 'Switch on',
      'dryrun.on': 'Watching',
      'dryrun.off': 'On',
      'dryrun.liveBody': 'Refusals are real now: a call that trips a rule is denied, nothing is written or sent. Step back to watching if you want a few more days of ledger first.',
      'dryrun.pause': 'Back to watching',

      'todo.heading': 'Todo nudge',
      'todo.hint': 'This only counts "how many steps since the list was last updated". It never advances a todo for you. Whether the list needs updating is still your call.',
      'todo.noSession': 'This conversation is not ready yet. Check back shortly.',
      'todo.steps': '{n} steps without an update',
      'todo.fresh': 'List is fresh',
      'todo.interval': 'Nudge every {n} steps',
      'todo.updatedAt': 'Last updated: {t}',
      'todo.readOnly': 'Observe only, never advance; acceptance still rests on files, tests and the ledger.',

      'toast.saved': 'Saved',
      'toast.ignored': 'Not written: {fields}',
      'toast.failed': 'Failed: {message}',
      'toast.nextTurn': 'Queued for the next turn',
      'toast.now': 'Switched',

      'common.loading': 'Loading…',
      'common.retry': 'Retry',
      'common.empty': 'None',
      'common.noSession': 'Open a session first so the panel knows which level to show.',
    };

    // ---------------------------------------------------------------------------
    // HTTP. Same origin, no credentials, and an error is always an error: a panel
    // that treated a 500 as "fine" would show settings that were never stored.
    // ---------------------------------------------------------------------------

    async function getJson(path) {
      const response = await fetch(path, { credentials: 'same-origin', cache: 'no-store' });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.message ?? `HTTP ${response.status}`);
      return body;
    }

    async function postJson(path, payload) {
      const response = await fetch(path, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload ?? {}),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.message ?? `HTTP ${response.status}`);
      return body;
    }

    /**
     * State-changing ops call: every POST carries the custom control header the
     * Host requires. A cross-site form cannot set it, which is the whole point.
     */
    async function postOps(path, payload) {
      const response = await fetch(path, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'content-type': 'application/json', 'x-dsh-turnguard-control': '1' },
        body: JSON.stringify(payload ?? {}),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.message ?? `HTTP ${response.status}`);
      return body;
    }

    /** Fill `{name}` slots without depending on the locale service's own syntax. */
    function fill(text, vars) {
      if (vars === undefined || vars === null) return String(text ?? '');
      let out = String(text ?? '');
      for (const key of Object.keys(vars)) {
        out = out.split(`{${key}}`).join(String(vars[key]));
      }
      return out;
    }

    /**
     * A ledger timestamp as wall-clock time.
     *
     * The ledger stores ISO strings in UTC; a person reading "what happened at
     * midnight" wants their own clock, and `toLocaleTimeString` is the only thing that
     * knows what that is. A stamp that will not parse is shown verbatim rather than
     * replaced with "Invalid Date".
     */
    function shortTime(stamp) {
      const when = new Date(String(stamp ?? ''));
      if (Number.isNaN(when.getTime())) return String(stamp ?? '');
      return when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
    }

    /** Human-readable byte count. */
    function formatBytes(value) {
      let bytes = Number(value ?? 0);
      if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
      const units = ['B', 'KB', 'MB', 'GB', 'TB'];
      let index = 0;
      while (bytes >= 1024 && index < units.length - 1) {
        bytes /= 1024;
        index += 1;
      }
      return `${bytes.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
    }

    /**
     * The session the panel should speak for.
     *
     * The client keeps a list of retained sessions and marks the one the main view is
     * showing with `retainedBy.mainView`; that is the same signal the window title
     * uses, so the panel and the title can never disagree about "current".
     *
     * Three primitive selectors rather than one object: a selector returning a fresh
     * object on every store change would re-render the panel on every token of every
     * session, and the panel only needs three facts. Always called in the same order,
     * with a stub when the Host did not hand this slot `useSessions`.
     */
    function useCurrentSession(useList) {
      const id = useList((state) => {
        const byId = state?.byId ?? {};
        for (const key of Object.keys(byId)) {
          if ((byId[key]?.retainedBy?.mainView ?? 0) > 0) return key;
        }
        return '';
      });
      const cwd = useList((state) => (id === '' ? '' : String(state?.byId?.[id]?.cwd ?? '')));
      const running = useList((state) => (id === '' ? false : state?.byId?.[id]?.running === true));
      return { id: String(id ?? ''), cwd: String(cwd ?? ''), running: running === true };
    }

    /** Stand-in for `useSessions` in a slot that does not provide one. */
    function useNothing(selector) {
      return selector(undefined);
    }

    /**
     * Hand a component the translator.
     *
     * The slot props are not guaranteed to carry `t`; `locale: NS` on the registration
     * is what tells the Host which namespace the screen speaks, but the dictionary
     * itself is reachable through the service we already hold. Passing it explicitly
     * means a screen never falls back to printing raw keys.
     *
     * @param Component - the component to wrap.
     * @param t - `(key) => string`.
     */
    function withTranslator(Component, t) {
      return function Translated(props) {
        return h(Component, { ...props, t });
      };
    }

    // ---------------------------------------------------------------------------
    // Styles. One string, rendered as an element inside each root so it disappears
    // with the component.
    // ---------------------------------------------------------------------------

    const CSS = `
.tgSwitch { display: inline-flex; align-items: center; gap: 2px; padding: 2px; border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l1); }
.tgSwitchBtn { appearance: none; border: 0; background: transparent; cursor: pointer;
  font: inherit; font-size: 11px; line-height: 1; padding: 4px 7px; border-radius: 6px;
  color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.tgSwitchBtn:hover { background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); }
.tgSwitchBtn[data-on='1'] { background: var(--dsw-alias-bg-base); font-weight: 600; }
.tgSwitchBtn[data-on='1'][data-mode='read'] { color: var(--dsw-alias-label-primary); }
.tgSwitchBtn[data-on='1'][data-mode='exec'] { color: var(--dsw-alias-state-success-primary); }
.tgSwitchBtn[data-on='1'][data-mode='full'] { color: var(--dsw-alias-state-warn-primary); }
.tgSwitchBtn:disabled { opacity: 0.5; cursor: default; }
.tgSwitchNote { font-size: 11px; color: var(--dsw-alias-label-secondary); margin-left: 6px; white-space: nowrap; }
.tgSwitchErr { font-size: 11px; color: var(--dsw-alias-state-error-primary); margin-left: 6px; }

.tgPage { box-sizing: border-box; height: 100%; min-height: 0; overflow-y: auto;
  padding: calc(28px + var(--dsh-frame-top-clearance, 0px)) 24px 40px;
  color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 1.5; }
.tgInner { width: 100%; max-width: 900px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; }
.tgHead { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }
.tgTitle { font-size: 16px; font-weight: 600; margin: 0; }
.tgSub { font-size: 12px; color: var(--dsw-alias-label-secondary); }
/* Refresh / restart / shutdown, pinned to the right of the panel header and reused
   as the Session header utility. Compact enough that three keys fit in both places. */
.tgHeadOps { display: flex; align-items: center; gap: 6px; margin-left: auto; flex-wrap: wrap; }
.tgHeadOpsBtn { appearance: none; border: 1px solid var(--dsw-alias-border-l1);
  background: transparent; color: var(--dsw-alias-label-primary); cursor: pointer;
  font: inherit; font-size: 11.5px; line-height: 1.2; padding: 4px 9px; border-radius: 6px;
  white-space: nowrap; }
.tgHeadOpsBtn:hover:not(:disabled) { border-color: var(--dsw-alias-brand-primary); }
.tgHeadOpsBtn:disabled { cursor: not-allowed; opacity: 0.55; }
.tgHeadOpsBtn[data-armed='1'] { color: var(--dsw-alias-state-warning-primary);
  border-color: var(--dsw-alias-state-warning-primary); }
.tgHeadOpsBtn[data-danger='1'] { color: var(--dsw-alias-state-error-primary); }
.tgHeadOpsNote { flex: 1 1 100%; text-align: right; font-size: 11px;
  color: var(--dsw-alias-label-secondary); }

/* Tabs. The panel had three stacked cards, and the model tree alone runs past the
   fold once a few providers answer — you scrolled to reach a section you were not
   looking for. One row of tabs keeps every section one click away regardless of how
   many models exist. */
.tgTabs { display: flex; align-items: stretch; gap: 2px; flex-wrap: wrap;
  border-bottom: 1px solid var(--dsw-alias-border-l1); }
.tgTab { appearance: none; border: 0; background: transparent; cursor: pointer;
  font: inherit; font-size: 12.5px; line-height: 1.2; padding: 7px 11px 8px;
  color: var(--dsw-alias-label-secondary); border-bottom: 2px solid transparent;
  margin-bottom: -1px; white-space: nowrap; }
.tgTab:hover { color: var(--dsw-alias-label-primary); }
.tgTab[data-on='1'] { color: var(--dsw-alias-label-primary); font-weight: 600;
  border-bottom-color: var(--dsw-alias-brand-primary); }
.tgTabCount { font-size: 10.5px; opacity: 0.75; margin-left: 5px; font-weight: 400; }

.tgCard { border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px;
  background: var(--dsw-alias-bg-layer-1); padding: 14px 16px; }
.tgCardHead { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.tgH { font-size: 12px; font-weight: 600; letter-spacing: 0.02em; }
.tgHint { font-size: 11.5px; color: var(--dsw-alias-label-secondary); margin-top: 4px; }
.tgRow { display: flex; align-items: center; gap: 10px; padding: 7px 0; }
.tgRow + .tgRow { border-top: 1px solid var(--dsw-alias-border-l1); }
.tgLabel { flex: 1 1 auto; min-width: 0; }
.tgLabelSub { font-size: 11px; color: var(--dsw-alias-label-secondary); }
.tgBadge { font-size: 10.5px; padding: 1px 6px; border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2); color: var(--dsw-alias-label-secondary); }
.tgSource { font-size: 11px; color: var(--dsw-alias-label-secondary); cursor: help;
  text-decoration: underline dotted; text-underline-offset: 2px; }

.tgBtn { appearance: none; font: inherit; font-size: 12px; padding: 4px 10px; border-radius: 7px;
  border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary); cursor: pointer; }
.tgBtn:hover { background: var(--dsw-alias-bg-layer-2); }
.tgBtn:disabled { opacity: 0.5; cursor: default; }
.tgBtn[data-armed='1'] { border-color: var(--dsw-alias-state-error-primary);
  color: var(--dsw-alias-state-error-primary); font-weight: 600; }
.tgBtnPrimary { border-color: var(--dsw-alias-state-warn-primary); color: var(--dsw-alias-state-warn-primary); }

.tgMono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; }
.tgTextarea, .tgInput { width: 100%; box-sizing: border-box; font: inherit; font-size: 12px;
  padding: 6px 8px; border-radius: 7px; border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); }
.tgTextarea { min-height: 92px; resize: vertical; }
.tgInputNum { width: 84px; }

/* Providers run horizontally: one chip per provider, wrapping. Vertically they cost
   a row each and the list scrolls for no reason — the reason to scroll should be a
   long model list, not the provider names. */
.tgProvStrip { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
.tgProvChip { appearance: none; font: inherit; font-size: 11.5px; cursor: pointer;
  display: inline-flex; align-items: center; gap: 6px; padding: 4px 9px; border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.tgProvChip:hover { border-color: var(--dsw-alias-border-l2); color: var(--dsw-alias-label-primary); }
.tgProvChip[data-on='1'] { border-color: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-label-primary); font-weight: 600; }
.tgProvChip[data-picked='1'] { border-color: var(--dsw-alias-state-success-primary); }
.tgProvDot { width: 5px; height: 5px; border-radius: 50%; background: var(--dsw-alias-state-success-primary); }
.tgProvChipErr { width: 5px; height: 5px; border-radius: 50%; background: var(--dsw-alias-state-error-primary); }
/* Model tick boxes lay out as a grid, so a provider with thirty models costs four
   short rows instead of thirty and the panel stops being a scrolling exercise. */
.tgModelGrid { display: grid; grid-template-columns: repeat(auto-fill, minmax(190px, 1fr));
  gap: 1px 14px; margin-top: 10px; }
.tgLedger { margin-top: 8px; border-top: 1px solid var(--dsw-alias-border-l1); }
.tgLedgerRow { display: grid; grid-template-columns: 8px 62px minmax(70px, auto) minmax(90px, auto) 1fr;
  gap: 2px 9px; align-items: baseline; padding: 5px 0;
  border-bottom: 1px solid var(--dsw-alias-border-l1); font-size: 11.5px; }
.tgLedgerRow:hover { background: var(--dsw-alias-bg-layer-1); }
.tgLedgerDot { width: 6px; height: 6px; border-radius: 50%; align-self: center;
  background: var(--dsw-alias-state-error-primary); }
.tgLedgerDot[data-would='1'] { background: var(--dsw-alias-state-warn-primary); }
.tgLedgerTime { color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }
.tgLedgerTool { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tgLedgerRule { color: var(--dsw-alias-state-warn-primary); font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px; }
.tgLedgerDetail { color: var(--dsw-alias-label-secondary); min-width: 0;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* A tool row is read left to right: what it is called, whether a person set this,
   what it is, and then the two answers. The name column is the only one that grows,
   because tool names are the only unbounded thing on the line. */
.tgToolRow { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 8px; padding: 4px 0;
  border-bottom: 1px solid var(--dsw-alias-border-l1); font-size: 11.5px; }
.tgToolRow:hover { background: var(--dsw-alias-bg-layer-1); }
.tgToolName { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1 1 130px; min-width: 110px; }
.tgToolWhy { color: var(--dsw-alias-label-secondary); }
.tgToolGroup { border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px;
  margin: 8px 0; overflow: hidden; }
.tgToolGroupHead { display: flex; align-items: center; gap: 8px; width: 100%;
  appearance: none; border: 0; cursor: pointer; padding: 6px 10px; font: inherit;
  background: var(--dsw-alias-bg-layer-1); text-align: left; }
.tgToolGroupName { font-weight: 600; }
.tgToolGroupCount { color: var(--dsw-alias-label-secondary); font-size: 11px; }
.tgToolGroupBody { padding: 4px 10px; }
.tgToolZh { color: var(--dsw-alias-label-secondary); font-size: 11px; flex: 1 1 150px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tgDisk { font-size: 10px; padding: 1px 6px; border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l1); white-space: nowrap; }
.tgDisk[data-disk='write'] { color: var(--dsw-alias-state-warn-primary); }
.tgDisk[data-disk='unknown'] { color: var(--dsw-alias-state-warn-primary); }
.tgSeg { display: inline-flex; border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 7px; overflow: hidden; }
.tgSegBtn { appearance: none; font: inherit; font-size: 11px; padding: 2px 8px; cursor: pointer;
  border: 0; background: transparent; color: var(--dsw-alias-label-secondary); }
.tgSegBtn[data-on='1'] { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary);
  font-weight: 600; }
.tgSegBtn:disabled { opacity: 0.5; cursor: default; }
.tgProv { border-top: 1px solid var(--dsw-alias-border-l1); padding-top: 6px; margin-top: 4px; }
.tgProv:first-child { border-top: 0; padding-top: 0; margin-top: 0; }
.tgProvHead { display: flex; align-items: center; gap: 8px; }
.tgProvName { flex: 1 1 auto; font-size: 12px; font-weight: 600; min-width: 0;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tgCheck { display: flex; align-items: center; gap: 7px; font-size: 12px; padding: 2px 0; cursor: pointer; }
.tgCheck input { margin: 0; }
.tgCheckName { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tgGone { color: var(--dsw-alias-label-secondary); }
.tgGone .tgCheckName { text-decoration: line-through; }
.tgEmpty { font-size: 12px; color: var(--dsw-alias-label-secondary); padding: 6px 0; }

.tgWarn { border: 1px solid var(--dsw-alias-state-warn-primary); border-radius: 10px;
  background: var(--dsw-alias-bg-layer-1); padding: 12px 16px; display: flex; gap: 14px; align-items: center; }
.tgWarnBody { flex: 1 1 auto; min-width: 0; }
.tgWarnTitle { font-size: 12px; font-weight: 600; color: var(--dsw-alias-state-warn-primary); }
.tgLive { border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px;
  background: var(--dsw-alias-bg-layer-1); padding: 12px 16px; display: flex; gap: 14px; align-items: center; }
.tgLiveTitle { font-size: 12px; font-weight: 600; color: var(--dsw-alias-state-success-primary); }
.tgErr { font-size: 12px; color: var(--dsw-alias-state-error-primary); }
.tgToast { font-size: 11.5px; color: var(--dsw-alias-label-secondary); }

.tgBudgetAlert { margin-top: 8px; padding: 8px 10px; border-radius: 8px;
  border: 1px solid var(--dsw-alias-state-error-primary); color: var(--dsw-alias-state-error-primary); font-size: 12px; }

/* Todo nudge: a short folded label that turns red once the list is stale, with a
   thin progress bar towards the interval and an expanded detail. The card only
   observes tool calls — it never advances a todo. */
.tgTodoPill { appearance: none; font: inherit; font-size: 11.5px; cursor: pointer;
  display: inline-flex; align-items: center; gap: 8px; padding: 5px 10px;
  border-radius: 8px; border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-secondary); }
.tgTodoPill:hover { border-color: var(--dsw-alias-border-l2); }
.tgTodoPill[data-alert='1'] { border-color: var(--dsw-alias-state-error-primary);
  color: var(--dsw-alias-state-error-primary); font-weight: 600; }
.tgTodoBar { height: 6px; border-radius: 3px; background: var(--dsw-alias-bg-layer-2);
  overflow: hidden; margin-top: 8px; }
.tgTodoFill { height: 100%; background: var(--dsw-alias-state-success-primary); }
.tgTodoFill[data-alert='1'] { background: var(--dsw-alias-state-error-primary); }
.tgTodoDetail { margin-top: 8px; padding: 8px 10px; border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2);
  font-size: 11.5px; color: var(--dsw-alias-label-secondary);
  display: flex; flex-direction: column; gap: 4px; }

/* Desktop operations ---------------------------------------------------- */
.tgOpsSection { border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px;
  padding: 10px 12px; display: flex; flex-direction: column; gap: 6px; }
.tgOpsSecHead { font-size: 12px; font-weight: 600; }
.tgOpsLine { font-size: 11.5px; color: var(--dsw-alias-label-secondary); }
.tgOpsGrid { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 8px; margin-top: 4px; }
.tgOpsStat { border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px;
  padding: 8px 10px; display: flex; flex-direction: column; gap: 2px; }
.tgOpsStatNum { font-size: 18px; font-weight: 600; font-variant-numeric: tabular-nums; }
.tgOpsStatNum[data-level='warn'] { color: var(--dsw-alias-state-warn-primary); }
.tgOpsStatNum[data-level='ok'] { color: var(--dsw-alias-state-success-primary); }
.tgOpsStatLabel { font-size: 11px; color: var(--dsw-alias-label-secondary); }
.tgOpsActions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 4px; }
.tgOpsBtn { appearance: none; font: inherit; font-size: 11.5px; cursor: pointer;
  padding: 4px 10px; border-radius: 7px; border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); }
.tgOpsBtn:hover { background: var(--dsw-alias-bg-layer-2); }
.tgOpsBtn:disabled { opacity: 0.5; cursor: default; }
.tgOpsBtn[data-danger='1'] { border-color: var(--dsw-alias-state-error-primary);
  color: var(--dsw-alias-state-error-primary); }
.tgOpsBtn[data-armed='1'] { background: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-bg-base); }
.tgOpsList { margin-top: 6px; border-top: 1px solid var(--dsw-alias-border-l1);
  max-height: 260px; overflow-y: auto; }
.tgOpsRow { display: flex; align-items: center; gap: 8px; padding: 5px 2px;
  border-bottom: 1px solid var(--dsw-alias-border-l1); font-size: 11.5px; }
.tgOpsRowName { flex: 1 1 auto; min-width: 0; overflow: hidden;
  text-overflow: ellipsis; white-space: nowrap; }
.tgOpsRowMeta { color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums;
  white-space: nowrap; }
.tgOpsRow[data-toggled='off'] { opacity: 0.5; }
.tgOpsTier { font-size: 10.5px; padding: 1px 6px; border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l1); }
.tgOpsTier[data-tier='danger'] { color: var(--dsw-alias-state-error-primary); }
.tgOpsTier[data-tier='caution'] { color: var(--dsw-alias-state-warn-primary); }
.tgOpsCheck { width: 14px; height: 14px; cursor: pointer; }
.tgOpsAll { display: inline-flex; align-items: center; gap: 4px; cursor: pointer;
  user-select: none; }
.tgOpsHeadRow { display: flex; align-items: center; gap: 8px; font-size: 11.5px;
  color: var(--dsw-alias-label-secondary); padding: 4px 2px; }
`;

    // ---------------------------------------------------------------------------
    // The composer switch.
    //
    // A click means "from now on". Whether that is this turn or the next one depends
    // on one fact: is a turn running? If one is, its mode was frozen at `turn/start`
    // and a new value can only apply afterwards, so the click queues and the label
    // says so. If nothing is running, queueing would be a lie — the panel would show
    // a pending mode for a session that is not going to consume it on its own.
    // ---------------------------------------------------------------------------

    function ModeSwitch(props) {
      const t = typeof props.t === 'function' ? props.t : (key) => key;
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : '';
      // The composer knows which session it belongs to but not whether that session is
      // busy, and the answer decides whether a click lands now or next turn. Asking the
      // same store the panel asks keeps the two switches telling the same story.
      const useList = typeof props.useSessions === 'function' ? props.useSessions : useNothing;
      const running = useList((state) => (sessionId === '' ? false : state?.byId?.[sessionId]?.running === true));
      const [view, setView] = useState(null);
      const [busy, setBusy] = useState(false);
      const [note, setNote] = useState('');
      const [error, setError] = useState('');
      const timer = useRef(null);

      const say = useCallback((text) => {
        setNote(text);
        if (timer.current !== null) clearTimeout(timer.current);
        timer.current = setTimeout(() => setNote(''), TOAST_MS);
      }, []);

      const load = useCallback(async () => {
        if (sessionId === '') return;
        try {
          const query = `session=${encodeURIComponent(sessionId)}`;
          setView(await getJson(`${API}/state?${query}`));
        } catch (problem) {
          setError(String(problem?.message ?? problem));
        }
      }, [sessionId]);

      useEffect(() => {
        load();
      }, [load]);

      useEffect(() => {
        const onFocus = () => {
          load();
        };
        window.addEventListener('focus', onFocus);
        return () => window.removeEventListener('focus', onFocus);
      }, [load]);

      useEffect(
        () => () => {
          if (timer.current !== null) clearTimeout(timer.current);
        },
        [],
      );

      const choose = useCallback(
        async (mode) => {
          if (sessionId === '') {
            setError(t('composer.noSession'));
            return;
          }
          setBusy(true);
          setError('');
          try {
            // Same rule as the panel: an idle session switches at once, a running one
            // queues. The composer used to always queue and then showed "next turn" on a
            // session that was doing nothing, which reads as "the click failed".
            const body = await postJson(`${API}/mode`, { scope: 'session', key: sessionId, mode, inTurn: running });
            say(body.applied === 'now' ? t('toast.now') : t('toast.nextTurn'));
            await load();
          } catch (problem) {
            setError(fill(t('composer.refused'), { message: String(problem?.message ?? problem) }));
          } finally {
            setBusy(false);
          }
        },
        [sessionId, running, load, say, t],
      );

      // Read the current mode from the same store the panel asks. Declaring this before
      // the first render that reads it matters: leaving a `const` below its use is a
      // temporal dead zone that crashes the switch and makes it vanish from the composer.
      const current = view?.session?.mode ?? view?.effective ?? '';
      const pending = view?.session?.pending ?? null;

      return h(
        'div',
        { className: 'tgSwitchWrap', style: { display: 'inline-flex', alignItems: 'center' } },
        h('style', null, CSS),
        h(
          'div',
          { className: 'tgSwitch', role: 'group', 'aria-label': t('composer.label'), title: t('panel.subtitle') },
          MODES.map((mode) =>
            h(
              'button',
              {
                key: mode,
                type: 'button',
                className: 'tgSwitchBtn',
                'data-mode': mode,
                'data-on': mode === current ? '1' : '0',
                disabled: busy,
                onClick: () => choose(mode),
                title: t(`mode.${mode}`),
              },
              t(`mode.${mode}`),
            ),
          ),
        ),
        pending !== null && pending !== undefined && pending !== current
          ? h('span', { className: 'tgSwitchNote' }, fill(t('composer.pending'), { mode: t(`mode.${pending}`) }))
          : null,
        note === '' ? null : h('span', { className: 'tgSwitchNote' }, note),
        error === '' ? null : h('span', { className: 'tgSwitchErr' }, error),
      );
    }

    // ---------------------------------------------------------------------------
    // Desktop ops in the header. The ops card in the panel is only reachable after
    // you open the plugin; a restart is something you want from the conversation
    // itself. This one component is mounted twice — in the panel header and in the
    // Session header utilities slot — so it owns its own state and talks straight to
    // the Host. Refresh is a plain document reload (the Host stays up, so a new
    // client bundle is picked up without a restart); restart and shutdown are
    // two-step and carry the control header, exactly like the ops card. `t` may be
    // injected by the locale service (slot) or handed down by the page (panel).
    // ---------------------------------------------------------------------------

    function HeaderOps(props) {
      const t = typeof props.t === 'function' ? props.t : (key) => key;
      const [ok, setOk] = useState(false);
      const [restartArmed, setRestartArmed] = useState(false);
      const [shutdownArmed, setShutdownArmed] = useState(false);
      const [busy, setBusy] = useState(false);
      const [note, setNote] = useState('');
      const armTimer = useRef(null);
      const noteTimer = useRef(null);

      useEffect(() => {
        getJson(`${API}/ops/restart`)
          .then((body) => setOk(body?.ok === true))
          .catch(() => setOk(false));
        return () => {
          if (armTimer.current !== null) clearTimeout(armTimer.current);
          if (noteTimer.current !== null) clearTimeout(noteTimer.current);
        };
      }, []);

      const flash = useCallback((text) => {
        setNote(text);
        if (noteTimer.current !== null) clearTimeout(noteTimer.current);
        noteTimer.current = setTimeout(() => setNote(''), TOAST_MS);
      }, []);

      const arm = (setter) => {
        setter(true);
        if (armTimer.current !== null) clearTimeout(armTimer.current);
        armTimer.current = setTimeout(() => {
          setRestartArmed(false);
          setShutdownArmed(false);
        }, 4000);
      };

      const fire = async (which, armed, disarm) => {
        if (!armed) return arm(disarm);
        disarm(false);
        if (armTimer.current !== null) clearTimeout(armTimer.current);
        setBusy(true);
        try {
          const body = await postOps(`${API}/ops/${which}`);
          flash(body.message ?? t('ops.restart.done'));
        } catch (problem) {
          flash(fill(t('toast.failed'), { message: String(problem?.message ?? problem) }));
        } finally {
          setBusy(false);
        }
      };

      return h(
        'div',
        { className: 'tgHeadOps' },
        h('button', {
          className: 'tgHeadOpsBtn', type: 'button', disabled: busy,
          title: t('ops.refresh.title'), onClick: () => window.location.reload(),
        }, t('ops.refresh')),
        h('button', {
          className: 'tgHeadOpsBtn', type: 'button', disabled: busy || !ok,
          'data-armed': restartArmed ? '1' : '0',
          onClick: () => fire('restart', restartArmed, setRestartArmed),
        }, restartArmed ? t('ops.restart.armed') : t('ops.restart.short')),
        h('button', {
          className: 'tgHeadOpsBtn', type: 'button', disabled: busy || !ok,
          'data-danger': '1', 'data-armed': shutdownArmed ? '1' : '0',
          onClick: () => fire('shutdown', shutdownArmed, setShutdownArmed),
        }, shutdownArmed ? t('ops.shutdown.armed') : t('ops.shutdown.short')),
        note === '' ? null : h('span', { className: 'tgHeadOpsNote', role: 'status' }, note),
      );
    }

    // ---------------------------------------------------------------------------
    // The side panel.
    // ---------------------------------------------------------------------------

    /**
     * Desktop operations pane: restart/shutdown, cookie health, temp cleanup and
     * archived conversations. Self-contained — it owns its own reads and writes so
     * the already-large panel page does not grow another six states. Every `postOps`
     * call carries the control header; destructive ones also carry the literal word.
     */
    function OpsPane(props) {
      const t = props.t;
      const say = props.say;

      const [restart, setRestart] = useState(null);
      const [cookies, setCookies] = useState(null);
      const [cleanup, setCleanup] = useState(null);
      const [archived, setArchived] = useState(null);
      const [busy, setBusy] = useState(false);
      const [restartArmed, setRestartArmed] = useState(false);
      const [shutdownArmed, setShutdownArmed] = useState(false);
      const [clearArmed, setClearArmed] = useState(false);
      const [cleanupSel, setCleanupSel] = useState(() => new Set());
      const [archiveSel, setArchiveSel] = useState(() => new Set());
      const [archiveDeleteArmed, setArchiveDeleteArmed] = useState(false);
      const armTimer = useRef(null);

      const loadAll = useCallback(async () => {
        setBusy(true);
        try {
          const [r, c] = await Promise.all([
            getJson(`${API}/ops/restart`).catch((e) => ({ ok: false, message: String(e?.message ?? e) })),
            getJson(`${API}/ops/cookies`).catch(() => null),
          ]);
          setRestart(r);
          setCookies(c);
        } finally {
          setBusy(false);
        }
      }, []);

      useEffect(() => {
        loadAll();
        return () => {
          if (armTimer.current !== null) clearTimeout(armTimer.current);
        };
      }, [loadAll]);

      const arm = (setter) => {
        setter(true);
        if (armTimer.current !== null) clearTimeout(armTimer.current);
        armTimer.current = setTimeout(() => {
          setRestartArmed(false);
          setShutdownArmed(false);
          setClearArmed(false);
          setArchiveDeleteArmed(false);
        }, 4000);
      };

      const doRestart = async () => {
        if (!restartArmed) return arm(setRestartArmed);
        setRestartArmed(false);
        setBusy(true);
        try {
          const body = await postOps(`${API}/ops/restart`);
          say(body.message ?? t('ops.restart.done'));
        } catch (problem) {
          say(fill(t('toast.failed'), { message: String(problem?.message ?? problem) }));
        } finally {
          setBusy(false);
        }
      };

      const doShutdown = async () => {
        if (!shutdownArmed) return arm(setShutdownArmed);
        setShutdownArmed(false);
        setBusy(true);
        try {
          const body = await postOps(`${API}/ops/shutdown`);
          say(body.message ?? t('ops.restart.done'));
        } catch (problem) {
          say(fill(t('toast.failed'), { message: String(problem?.message ?? problem) }));
        } finally {
          setBusy(false);
        }
      };

      const measureCookies = async () => {
        setBusy(true);
        try {
          const body = await postOps(`${API}/ops/cookies`, { action: 'measure' });
          setCookies(body);
          say(body.measured ? t('ops.cookies.measured') : t('ops.cookies.locked'));
        } catch (problem) {
          say(fill(t('toast.failed'), { message: String(problem?.message ?? problem) }));
        } finally {
          setBusy(false);
        }
      };

      const clearCookies = async () => {
        if (!clearArmed) return arm(setClearArmed);
        setClearArmed(false);
        setBusy(true);
        try {
          const body = await postOps(`${API}/ops/cookies`, { action: 'clear' });
          say(body.message ?? t('ops.restart.done'));
        } catch (problem) {
          say(fill(t('toast.failed'), { message: String(problem?.message ?? problem) }));
        } finally {
          setBusy(false);
        }
      };

      const scanCleanup = async () => {
        setBusy(true);
        try {
          const body = await getJson(`${API}/ops/cleanup`);
          setCleanup(body);
          setCleanupSel(new Set());
        } catch (problem) {
          say(fill(t('toast.failed'), { message: String(problem?.message ?? problem) }));
        } finally {
          setBusy(false);
        }
      };

      const toggleCleanup = (name) => {
        setCleanupSel((prev) => {
          const next = new Set(prev);
          if (next.has(name)) next.delete(name);
          else next.add(name);
          return next;
        });
      };

      const deleteCleanup = async () => {
        const names = Array.from(cleanupSel);
        if (names.length === 0) return;
        setBusy(true);
        try {
          const body = await postOps(`${API}/ops/cleanup`, { confirm: '确认清理', names, tiers: TIER_ALL });
          setCleanup(body);
          setCleanupSel(new Set());
          say(fill(t('ops.cleanup.deleted'), { count: body.freed?.count ?? 0, size: formatBytes(body.freed?.bytes) }));
        } catch (problem) {
          say(fill(t('toast.failed'), { message: String(problem?.message ?? problem) }));
        } finally {
          setBusy(false);
        }
      };

      const scanArchived = async () => {
        setBusy(true);
        try {
          const body = await getJson(`${API}/ops/archived`);
          setArchived(body);
          setArchiveSel(new Set());
        } catch (problem) {
          say(fill(t('toast.failed'), { message: String(problem?.message ?? problem) }));
        } finally {
          setBusy(false);
        }
      };

      const toggleArchive = (id) => {
        setArchiveSel((prev) => {
          const next = new Set(prev);
          if (next.has(id)) next.delete(id);
          else next.add(id);
          return next;
        });
      };

      const toggleAllCleanup = (rows) => {
        const names = rows.filter((row) => row.deletable).map((row) => row.name);
        setCleanupSel((prev) => {
          const allOn = names.length > 0 && names.every((name) => prev.has(name));
          return allOn ? new Set() : new Set(names);
        });
      };

      const toggleAllArchive = (rows) => {
        const ids = rows.map((row) => row.sessionId);
        setArchiveSel((prev) => {
          const allOn = ids.length > 0 && ids.every((id) => prev.has(id));
          return allOn ? new Set() : new Set(ids);
        });
      };

      const unarchive = async () => {
        const ids = Array.from(archiveSel);
        if (ids.length === 0) return;
        setBusy(true);
        try {
          const body = await postOps(`${API}/ops/archived`, { action: 'unarchive', ids });
          say(fill(t('ops.archived.restored'), { count: body.restored?.length ?? 0 }));
          await scanArchived();
        } catch (problem) {
          say(fill(t('toast.failed'), { message: String(problem?.message ?? problem) }));
        } finally {
          setBusy(false);
        }
      };

      const deleteArchived = async () => {
        if (!archiveDeleteArmed) return arm(setArchiveDeleteArmed);
        setArchiveDeleteArmed(false);
        const ids = Array.from(archiveSel);
        if (ids.length === 0) return;
        setBusy(true);
        try {
          const body = await postOps(`${API}/ops/archived`, { action: 'delete', confirm: '确认删除', ids });
          say(fill(t('ops.archived.deleted'), { count: body.freed?.count ?? 0, size: formatBytes(body.freed?.bytes) }));
          await scanArchived();
        } catch (problem) {
          say(fill(t('toast.failed'), { message: String(problem?.message ?? problem) }));
        } finally {
          setBusy(false);
        }
      };

      // Cookie card ------------------------------------------------------------
      const cookieLevel = cookies?.level ?? 'unknown';
      const cookieCount = Number.isInteger(cookies?.cookies) ? cookies.cookies : null;
      const cookieCard = h(
        'div',
        { className: 'tgOpsSection' },
        h('div', { className: 'tgOpsSecHead' }, t('ops.section.cookies')),
        h('div', { className: 'tgOpsLine' }, fill(t('ops.cookies.hint'), { crash: cookies?.crashAt ?? 70, limit: cookies?.limit ?? 35 })),
        h(
          'div',
          { className: 'tgOpsGrid' },
          h(
            'div',
            { className: 'tgOpsStat' },
            h('div', { className: 'tgOpsStatNum', 'data-level': cookieLevel },
              cookieCount === null ? '—' : String(cookieCount)),
            h('div', { className: 'tgOpsStatLabel' },
              cookieCount === null ? t('ops.cookies.unknown') : t('ops.cookies.level.' + cookieLevel)),
          ),
          h(
            'div',
            { className: 'tgOpsStat' },
            h('div', { className: 'tgOpsStatNum' }, String(cookies?.launches ?? 0)),
            h('div', { className: 'tgOpsStatLabel' }, fill(t('ops.cookies.launches'), { n: '' })),
          ),
        ),
        cookies?.stale === true ? h('div', { className: 'tgOpsLine' }, t('ops.cookies.stale')) : null,
        h(
          'div',
          { className: 'tgOpsActions' },
          h('button', { className: 'tgOpsBtn', type: 'button', disabled: busy, onClick: measureCookies }, t('ops.cookies.measure')),
          h('button', {
            className: 'tgOpsBtn', type: 'button', disabled: busy,
            'data-danger': '1', 'data-armed': clearArmed ? '1' : '0', onClick: clearCookies,
          }, clearArmed ? t('ops.cookies.clearArmed') : t('ops.cookies.clear')),
        ),
      );

      // Restart card -----------------------------------------------------------
      const restartOk = restart?.ok === true;
      const restartCard = h(
        'div',
        { className: 'tgOpsSection' },
        h('div', { className: 'tgOpsSecHead' }, t('ops.section.restart')),
        h('div', { className: 'tgOpsLine' },
          restartOk ? t('ops.restart.hint') : fill(t('ops.restart.unavailable'), {
            message: String(restart?.message ?? (restart === null ? '' : '—')),
          })),
        restart?.logPath ? h('div', { className: 'tgOpsLine' }, fill(t('ops.log'), { path: restart.logPath })) : null,
        h(
          'div',
          { className: 'tgOpsActions' },
          h('button', {
            className: 'tgOpsBtn', type: 'button', disabled: busy || !restartOk,
            'data-armed': restartArmed ? '1' : '0', onClick: doRestart,
          }, restartArmed ? t('ops.restart.armed') : t('ops.restart')),
          h('button', {
            className: 'tgOpsBtn', type: 'button', disabled: busy || !restartOk,
            'data-danger': '1', 'data-armed': shutdownArmed ? '1' : '0', onClick: doShutdown,
          }, shutdownArmed ? t('ops.shutdown.armed') : t('ops.shutdown')),
        ),
      );

      // Cleanup card -----------------------------------------------------------
      const cleanupGroups = Array.isArray(cleanup?.groups) ? cleanup.groups : [];
      const cleanupRows = [];
      for (const group of cleanupGroups) {
        for (const rule of Array.isArray(group.rules) ? group.rules : []) {
          for (const item of Array.isArray(rule.items) ? rule.items : []) {
            cleanupRows.push({ ...item, tier: group.tier, label: rule.label });
          }
        }
      }
      const cleanupCard = h(
        'div',
        { className: 'tgOpsSection' },
        h('div', { className: 'tgOpsSecHead' }, t('ops.section.cleanup')),
        h('div', { className: 'tgOpsLine' }, t('ops.cleanup.hint')),
        h(
          'div',
          { className: 'tgOpsActions' },
          h('button', { className: 'tgOpsBtn', type: 'button', disabled: busy, onClick: scanCleanup },
            busy ? t('ops.cleanup.scanning') : t('ops.cleanup.scan')),
        ),
        cleanup !== null && cleanupRows.length === 0 ? h('div', { className: 'tgEmpty' }, t('ops.cleanup.empty')) : null,
        cleanupRows.length > 0
          ? h(
              'div',
              null,
              h('div', { className: 'tgOpsHeadRow' },
                h('label', { className: 'tgOpsAll' },
                  h('input', {
                    className: 'tgOpsCheck', type: 'checkbox',
                    checked: cleanupRows.some((row) => row.deletable) &&
                      cleanupRows.filter((row) => row.deletable).every((row) => cleanupSel.has(row.name)),
                    onChange: () => toggleAllCleanup(cleanupRows),
                  }),
                  t('ops.selectAll'),
                ),
                fill(t('ops.cleanup.total'), {
                  count: cleanup?.totals?.count ?? 0,
                  size: formatBytes(cleanup?.totals?.bytes),
                }),
              ),
              h(
                'div',
                { className: 'tgOpsList' },
                cleanupRows.map((row) =>
                  h(
                    'label',
                    { className: 'tgOpsRow', key: row.name, 'data-toggled': row.deletable ? 'on' : 'off' },
                    h('input', {
                      className: 'tgOpsCheck', type: 'checkbox', checked: cleanupSel.has(row.name),
                      disabled: !row.deletable, onChange: () => toggleCleanup(row.name),
                    }),
                    h('span', { className: 'tgOpsTier', 'data-tier': row.tier }, t('ops.cleanup.tier.' + row.tier)),
                    h('span', { className: 'tgOpsRowName', title: row.label ?? '' }, row.name),
                    h('span', { className: 'tgOpsRowMeta' }, formatBytes(row.bytes)),
                  ),
                ),
              ),
              h(
                'div',
                { className: 'tgOpsActions' },
                h('button', {
                  className: 'tgOpsBtn', type: 'button', disabled: busy || cleanupSel.size === 0,
                  onClick: deleteCleanup,
                }, fill(t('ops.cleanup.delete'), { count: cleanupSel.size })),
              ),
            )
          : null,
      );

      // Archived card ----------------------------------------------------------
      const archiveItems = Array.isArray(archived?.items) ? archived.items : [];
      const archivedCard = h(
        'div',
        { className: 'tgOpsSection' },
        h('div', { className: 'tgOpsSecHead' }, t('ops.section.archived')),
        h('div', { className: 'tgOpsLine' }, t('ops.archived.hint')),
        h(
          'div',
          { className: 'tgOpsActions' },
          h('button', { className: 'tgOpsBtn', type: 'button', disabled: busy, onClick: scanArchived },
            busy ? t('ops.archived.scanning') : t('ops.archived.scan')),
        ),
        archived?.ok === false ? h('div', { className: 'tgOpsLine' }, t('ops.archived.unreadable')) : null,
        archived?.ok !== false && archiveItems.length === 0 && archived !== null
          ? h('div', { className: 'tgEmpty' }, t('ops.archived.empty'))
          : null,
        archiveItems.length > 0
          ? h(
              'div',
              null,
              h('div', { className: 'tgOpsHeadRow' },
                h('label', { className: 'tgOpsAll' },
                  h('input', {
                    className: 'tgOpsCheck', type: 'checkbox',
                    checked: archiveItems.length > 0 &&
                      archiveItems.every((row) => archiveSel.has(row.sessionId)),
                    onChange: () => toggleAllArchive(archiveItems),
                  }),
                  t('ops.selectAll'),
                ),
                fill(t('ops.archived.total'), {
                  count: archived?.totals?.count ?? 0,
                  size: formatBytes(archived?.totals?.bytes),
                  orphans: archived?.totals?.orphans ?? 0,
                }),
              ),
              h(
                'div',
                { className: 'tgOpsList' },
                archiveItems.map((row) =>
                  h(
                    'label',
                    { className: 'tgOpsRow', key: row.sessionId },
                    h('input', {
                      className: 'tgOpsCheck', type: 'checkbox', checked: archiveSel.has(row.sessionId),
                      onChange: () => toggleArchive(row.sessionId),
                    }),
                    h('span', { className: 'tgOpsRowName', title: row.sessionId },
                      row.title ?? (row.workspace ? `${row.workspace} · ${row.sessionId}` : row.sessionId)),
                    row.orphan ? h('span', { className: 'tgOpsTier', 'data-tier': 'danger' }, t('ops.archived.orphan')) : null,
                    h('span', { className: 'tgOpsRowMeta' }, formatBytes(row.bytes)),
                  ),
                ),
              ),
              h(
                'div',
                { className: 'tgOpsActions' },
                h('button', {
                  className: 'tgOpsBtn', type: 'button', disabled: busy || archiveSel.size === 0,
                  onClick: unarchive,
                }, t('ops.archived.unarchive')),
                h('button', {
                  className: 'tgOpsBtn', type: 'button', disabled: busy || archiveSel.size === 0,
                  'data-danger': '1', 'data-armed': archiveDeleteArmed ? '1' : '0', onClick: deleteArchived,
                }, archiveDeleteArmed ? t('ops.archived.deleteArmed') : t('ops.archived.delete')),
              ),
            )
          : null,
      );

      return h(
        'div',
        { className: 'tgCard' },
        h('div', { className: 'tgCardHead' }, h('div', { className: 'tgH' }, t('ops.heading'))),
        h('div', { className: 'tgHint', style: { marginTop: '2px', marginBottom: '6px' } }, t('ops.hint')),
        restartCard,
        cookieCard,
        cleanupCard,
        archivedCard,
      );
    }

    /** All three tiers, in the order the cleanup module owns them. */
    const TIER_ALL = ['safe', 'caution', 'danger'];

    /** One level of scope: a label, an optional note, and three buttons. */
    function ScopeRow(props) {
      const { t, title, subtitle, value, badge, busy, onPick } = props;
      return h(
        'div',
        { className: 'tgRow' },
        h(
          'div',
          { className: 'tgLabel' },
          h('div', null, title),
          subtitle === '' || subtitle === undefined ? null : h('div', { className: 'tgLabelSub' }, subtitle),
        ),
        badge === null || badge === undefined ? null : h('span', { className: 'tgBadge' }, badge),
        h(
          'div',
          { className: 'tgSwitch', role: 'group', 'aria-label': title },
          MODES.map((mode) =>
            h(
              'button',
              {
                key: mode,
                type: 'button',
                className: 'tgSwitchBtn',
                'data-mode': mode,
                'data-on': mode === value ? '1' : '0',
                disabled: busy,
                onClick: () => onPick(mode),
                title: t(`mode.${mode}`),
              },
              t(`mode.${mode}`),
            ),
          ),
        ),
      );
    }

    function TodoCard(props) {
      const { t, todo, open, onToggle } = props;
      if (todo === null) return h('div', { className: 'tgEmpty' }, t('common.loading'));

      const steps = Number(todo.steps ?? 0);
      const interval = Number(todo.interval ?? 0);
      const stale = todo.stale === true;
      const fraction = interval > 0 ? Math.max(0, Math.min(1, steps / interval)) : 0;
      const stamp = Number.isFinite(todo.updatedAt) && todo.updatedAt > 0
        ? new Date(todo.updatedAt).toLocaleString()
        : '';

      const pill = h(
        'button',
        {
          className: 'tgTodoPill',
          type: 'button',
          'data-alert': stale ? '1' : '0',
          onClick: onToggle,
          title: t('todo.heading'),
        },
        stale ? h('b', null, fill(t('todo.steps'), { n: String(steps) })) : h('span', null, t('todo.fresh')),
        h('span', null, fill(t('todo.interval'), { n: String(interval) })),
        h('span', null, open ? '▲' : '▼'),
      );

      const bar = h(
        'div',
        { className: 'tgTodoBar' },
        h('div', { className: 'tgTodoFill', 'data-alert': stale ? '1' : '0', style: { width: `${fraction * 100}%` } }),
      );

      if (!open) return h('div', null, pill, bar);

      return h(
        'div',
        null,
        pill,
        stale ? h('div', { className: 'tgBudgetAlert' }, fill(t('todo.steps'), { n: String(steps) })) : null,
        bar,
        h(
          'div',
          { className: 'tgTodoDetail' },
          h('div', null, stale ? fill(t('todo.steps'), { n: String(steps) }) : t('todo.fresh')),
          h('div', null, fill(t('todo.interval'), { n: String(interval) })),
          stamp === '' ? null : h('div', null, fill(t('todo.updatedAt'), { t: stamp })),
          h('div', null, t('todo.readOnly')),
        ),
      );
    }

    function PanelPage(props) {
      const t = typeof props.t === 'function' ? props.t : (key) => key;
      const useList = typeof props.useSessions === 'function' ? props.useSessions : useNothing;
      const session = useCurrentSession(useList);
      const sessionId = session.id;
      const cwd = session.cwd;
      const running = session.running;

      const [view, setView] = useState(null);
      const [config, setConfig] = useState(null);
      const [catalog, setCatalog] = useState(null);
      const [catalogBusy, setCatalogBusy] = useState(false);
      const [error, setError] = useState('');
      const [busy, setBusy] = useState(false);
      const [toast, setToast] = useState('');
      const [hostsText, setHostsText] = useState('');
      const [cooldown, setCooldown] = useState('');
      const [scanLines, setScanLines] = useState('');
      const [consultSec, setConsultSec] = useState('');
      const [readSec, setReadSec] = useState('');
      const [execSec, setExecSec] = useState('');
      const [autonomousTools, setAutonomousTools] = useState('');
      const [allowName, setAllowName] = useState('');
      // Which provider's models are showing. One at a time: the strip answers "which
      // providers exist", and the grid answers "what is in this one". Keeping every
      // provider open is what made the list long in the first place.
      const [openProvider, setOpenProvider] = useState('');
      // Which pane is showing. The three sections are independent, so a tab is
      // honest: nothing above it changes depending on the answer.
      const [tab, setTab] = useState('scope');
      // The ledger is fetched on demand rather than with `load()`: it is the biggest
      // response the panel has, and someone opening the panel to change a mode should
      // not pay for it.
      const [ledger, setLedger] = useState(null);
      const [ledgerBusy, setLedgerBusy] = useState(false);
      // The tool list is the second on-demand read, and for the same reason: it is the
      // one response that grows with every plugin installed, and opening the panel to
      // change a mode should not pay for it.
      const [tools, setTools] = useState(null);
      const [toolsBusy, setToolsBusy] = useState(false);
      const [onlyUnknown, setOnlyUnknown] = useState(false);
      // Which groups are open in the redesigned tool page. Default collapsed: a
      // plugin with 40 tools costs one row until a person opens it. The built-in
      // group starts open because those are the ones a person asks about first.
      const [openGroups, setOpenGroups] = useState(() => new Set(['builtin']));
      // The todo nudge is an on-demand read: it answers a question you only ask
      // while looking at its pane. The counter is in-memory on the host, so this
      // read is cheap and never advances a todo.
      const [todo, setTodo] = useState(null);
      const [todoOpen, setTodoOpen] = useState(false);
      // Clearing is a two-click action, and the second click has to happen soon
      // enough that the first one still means what it meant. A single-click clear on
      // a table of 200 rows is one stray tap away from deleting an afternoon of
      // decisions — which is exactly what happened to me through the API on
      // 2026-12-07, when `{}` wiped 159 entries and nothing asked twice.
      const [clearArmed, setClearArmed] = useState(false);
      const clearTimer = useRef(null);
      const timer = useRef(null);

      const say = useCallback((text) => {
        setToast(text);
        if (timer.current !== null) clearTimeout(timer.current);
        timer.current = setTimeout(() => setToast(''), TOAST_MS);
      }, []);

      const load = useCallback(async () => {
        const query = new URLSearchParams();
        if (sessionId !== '') query.set('session', sessionId);
        if (cwd !== '') query.set('cwd', cwd);
        try {
          const [stateBody, configBody] = await Promise.all([
            getJson(`${API}/state?${query.toString()}`),
            getJson(`${API}/config`),
          ]);
          setView(stateBody);
          const next = configBody?.config ?? null;
          setConfig(next);
          setHostsText(Array.isArray(next?.hosts?.blocked) ? next.hosts.blocked.join('\n') : '');
          setCooldown(String(next?.limits?.sameHostCooldownSec ?? ''));
          setScanLines(String(next?.limits?.scriptScanLines ?? ''));
          setConsultSec(String(next?.timeLimit?.consultSec ?? 180));
          setReadSec(String(next?.timeLimit?.readSec ?? 300));
          setExecSec(String(next?.timeLimit?.execSec ?? 900));
          setAutonomousTools(Array.isArray(next?.timeLimit?.autonomousTools) ? next.timeLimit.autonomousTools.join('\n') : '');
          setError('');
        } catch (problem) {
          setError(String(problem?.message ?? problem));
        }
      }, [sessionId, cwd]);

      useEffect(() => {
        load();
      }, [load]);

      useEffect(
        () => () => {
          if (timer.current !== null) clearTimeout(timer.current);
          if (clearTimer.current !== null) clearTimeout(clearTimer.current);
        },
        [],
      );

      const readCatalog = useCallback(async () => {
        setCatalogBusy(true);
        try {
          const body = await getJson(`${API}/catalog`);
          setCatalog(body);
          // Open the first provider that actually answers, so the pane is not a strip
          // of chips with nothing underneath. Never reopen anything on a refresh: the
          // user's choice of which provider they were reading should survive it.
          setOpenProvider((previous) => {
            if (previous !== '') return previous;
            const list = Array.isArray(body?.providers) ? body.providers : [];
            const first = list.find((provider) => provider.error === undefined) ?? list[0];
            return first === undefined ? '' : String(first.id);
          });
        } catch (problem) {
          setCatalog({ providers: [], error: String(problem?.message ?? problem) });
        } finally {
          setCatalogBusy(false);
        }
      }, []);

      // Read the catalogue once, when the panel first opens. Without this the ticked
      // names sit there looking retired, because "gone" can only be judged against a
      // list that has actually been read — and nobody presses a button that says
      // nothing is wrong yet.
      useEffect(() => {
        readCatalog();
      }, [readCatalog]);

      const readLedger = useCallback(async () => {
        setLedgerBusy(true);
        try {
          setLedger(await getJson(`${API}/ledger?limit=200`));
        } catch (problem) {
          setLedger({ entries: [], readable: false, error: String(problem?.message ?? problem) });
        } finally {
          setLedgerBusy(false);
        }
      }, []);

      // Fetch on first visit to the tab, not on panel open: the ledger answers a
      // question you only ask once you are looking at it.
      useEffect(() => {
        if (tab === 'ledger' && ledger === null) readLedger();
      }, [tab, ledger, readLedger]);

      const readTools = useCallback(async () => {
        setToolsBusy(true);
        try {
          setTools(await getJson(`${API}/tools`));
        } catch (problem) {
          setTools({ rows: [], error: String(problem?.message ?? problem) });
        } finally {
          setToolsBusy(false);
        }
      }, []);

      useEffect(() => {
        if (tab === 'tools' && tools === null) readTools();
      }, [tab, tools, readTools]);

      const readTodo = useCallback(async () => {
        try {
          const query = sessionId === '' ? '' : `?session=${encodeURIComponent(sessionId)}`;
          setTodo(await getJson(`${API}/todo${query}`));
        } catch (problem) {
          setTodo({ steps: 0, interval: 0, stale: false, error: String(problem?.message ?? problem) });
        }
      }, [sessionId]);

      // While the todo pane is open, poll the live counter. The host's tally only
      // changes when tools run, so an on-demand read went stale the moment the turn
      // kept going ("已 26 步" while the count had long reset on a new turn).
      // The read is cheap and read-only, and it stops when the pane is left.
      useEffect(() => {
        if (tab !== 'todo') return undefined;
        readTodo();
        const id = setInterval(readTodo, 2000);
        return () => clearInterval(id);
      }, [tab, readTodo]);

      useEffect(() => {
        setTodo(null);
      }, [sessionId]);

      // One tool, one answer. The whole point of storing a name rather than a prefix is
      // that a person can say "this one reads" about one thing and mean it.
      //
      // Both this and `applyProposals` are declared below `saveConfig`: they name it in
      // their dependency arrays, and a `const` read before its initialiser is a
      // ReferenceError, not a stale closure. React would have shown the panel blank with
      // nothing in the console that pointed here.

      const setMode = useCallback(
        async (scope, key, mode) => {
          setBusy(true);
          try {
            const body = await postJson(`${API}/mode`, {
              scope,
              key,
              mode,
              // Queue only when something is actually running. An idle session has no
              // turn to protect, and telling it "takes effect next turn" left the owner
              // clicking twice and wondering whether the first click registered.
              //
              // While a turn does run, the queue is not politeness: `snapshot.mjs`
              // froze this turn's mode at `turn/start`, so writing a new one now would
              // show a mode in the panel that the running turn is not using.
              inTurn: scope === 'session' ? running : false,
            });
            say(body.applied === 'now' ? t('toast.now') : t('toast.nextTurn'));
            await load();
          } catch (problem) {
            say(fill(t('toast.failed'), { message: String(problem?.message ?? problem) }));
          } finally {
            setBusy(false);
          }
        },
        [load, running, say, t],
      );

      const saveConfig = useCallback(
        async (patch) => {
          setBusy(true);
          try {
            const body = await postJson(`${API}/config`, patch);
            const ignored = Array.isArray(body?.ignored) ? body.ignored : [];
            say(ignored.length === 0 ? t('toast.saved') : fill(t('toast.ignored'), { fields: ignored.join(', ') }));
            await load();
          } catch (problem) {
            say(fill(t('toast.failed'), { message: String(problem?.message ?? problem) }));
          } finally {
            setBusy(false);
          }
        },
        [load, say, t],
      );

      const allowed = useMemo(
        () => (Array.isArray(config?.models?.allowed) ? config.models.allowed.map(String) : []),
        [config],
      );

      const setOneTool = useCallback(
        async (name, answer) => {
          const readonly = { ...(config?.tools?.readonly ?? {}), [name]: answer };
          await saveConfig({ tools: { readonly } });
          // 原地刷新，不把列表清空重挂载——否则每一行都会重新挂载、滚动条跳回顶部。
          await readTools();
        },
        [config, readTools, saveConfig],
      );

      // Every proposal at once. The proposals are a starting point, not an authority:
      // they are built from descriptions and argument names, both of which lie
      // occasionally — so this button exists to save a hundred clicks, and the reason
      // beside each row is there for whoever wants to check one of them.
      const applyProposals = useCallback(async () => {
        const rows = tools?.rows ?? [];
        const readonly = { ...(config?.tools?.readonly ?? {}) };
        let added = 0;
        for (const row of rows) {
          if (row.proposal === null || row.stated !== null) continue;
          readonly[row.name] = row.proposal;
          added += 1;
        }
        if (added === 0) {
          say(t('tools.noProposals'));
          return;
        }
        await saveConfig({ tools: { readonly } });
        say(fill(t('tools.applied'), { n: added }));
        await readTools();
      }, [config, readTools, saveConfig, say, t, tools]);

      // One group at a time. Same rule as apply-all — proposals are a starting
      // point, only confident ones, and a person's existing ticks always win —
      // but scoped to the group a person just opened so the blast radius is clear.
      const applyGroupProposals = useCallback(async (group) => {
        const rows = (tools?.rows ?? []).filter((row) => row.group === group);
        const readonly = { ...(config?.tools?.readonly ?? {}) };
        let added = 0;
        for (const row of rows) {
          if (row.proposal === null || row.stated !== null) continue;
          readonly[row.name] = row.proposal;
          added += 1;
        }
        if (added === 0) {
          say(t('tools.noProposals'));
          return;
        }
        await saveConfig({ tools: { readonly } });
        say(fill(t('tools.applied'), { n: added }));
        await readTools();
      }, [config, readTools, saveConfig, say, t, tools]);

      // Clearing, in two clicks. The first click only arms the button (and disarms
      // itself after a few seconds); the second one, while armed, sends the empty
      // object the Host reads as "forget every exception".
      //
      // The count comes from the config the panel already holds, so the button can say
      // how much it is about to delete. A button that says "clear" without saying how
      // much is how 159 entries disappeared without anyone meaning to.
      const statedCount = config?.tools?.readonly === undefined ? 0 : Object.keys(config.tools.readonly).length;

      const clearTools = useCallback(async () => {
        if (clearTimer.current !== null) clearTimeout(clearTimer.current);
        if (!clearArmed) {
          if (statedCount === 0) {
            say(t('tools.clearNone'));
            return;
          }
          setClearArmed(true);
          clearTimer.current = setTimeout(() => setClearArmed(false), 4000);
          return;
        }
        setClearArmed(false);
        await saveConfig({ tools: { readonly: {} } });
        say(fill(t('tools.cleared'), { n: statedCount }));
        await readTools();
      }, [clearArmed, readTools, saveConfig, say, statedCount, t]);

      const toggleModel = useCallback(
        (entry) => {
          const next = allowed.includes(entry) ? allowed.filter((item) => item !== entry) : allowed.concat([entry]);
          saveConfig({ models: { allowed: next } });
        },
        [allowed, saveConfig],
      );

      const installAllowList = Array.isArray(config?.timeLimit?.installAllow) ? config.timeLimit.installAllow : [];
      const addInstallAllow = useCallback(async () => {
        const name = allowName.trim();
        if (name === '') return;
        const list = [...installAllowList, { name, expiresAt: Date.now() + 24 * 60 * 60 * 1000 }];
        await saveConfig({ timeLimit: { installAllow: list } });
        setAllowName('');
      }, [allowName, installAllowList, saveConfig]);
      const removeInstallAllow = useCallback(
        async (name, expiresAt) => {
          const list = installAllowList.filter((item) => !(item.name === name && item.expiresAt === expiresAt));
          await saveConfig({ timeLimit: { installAllow: list } });
        },
        [installAllowList, saveConfig],
      );

      const providers = Array.isArray(catalog?.providers) ? catalog.providers : [];
      const known = new Set();
      for (const provider of providers) {
        known.add(`${provider.id}/*`);
        for (const model of Array.isArray(provider.models) ? provider.models : []) known.add(`${provider.id}/${model.id}`);
      }
      // Nothing can be known to be gone until the catalogue has been read. Before
      // that the set is empty, so every ticked name would look retired — which is
      // what the panel said on its very first open.
      const catalogLoaded = providers.length > 0;
      const gone = catalogLoaded ? allowed.filter((entry) => !known.has(entry)) : [];

      const source = view?.source ?? 'default';
      const sourceDetail = fill(t(`scope.source.${source}`), { key: String(view?.key ?? '') });

      // One pane at a time. The three sections are independent of each other, so
      // a tab costs nothing: switching it never changes what the other two would
      // have said. The reason to do it at all is length — a provider with thirty
      // models used to push the host list a screen and a half down.
      // 档位、限额、面板允许是同一件事的三个面，合在一个页签里；其它页签保持独立。
      const pane = (key, node) => (tab === key || (tab === 'scope' && key === 'hosts') ? node : null);

      const tabs = [
        ['scope', t('tabs.scope'), ''],
        ['models', t('tabs.models'), allowed.length === 0 ? '' : String(allowed.length)],
        ['todo', t('tabs.todo'), todo?.stale === true ? '!' : ''],
        ['tools', t('tabs.tools'), ''],
        ['ledger', t('tabs.ledger'), ''],
        ['ops', t('tabs.ops'), ''],
      ];

      return h(
        'div',
        { className: 'tgPage' },
        h('style', null, CSS),
        h(
          'div',
          { className: 'tgInner' },

          // Header ------------------------------------------------------------
          h(
            'div',
            { className: 'tgHead' },
            h('h2', { className: 'tgTitle' }, t('panel.title')),
            h('span', { className: 'tgSub' }, t('panel.subtitle')),
            h(HeaderOps, { t }),
          ),

          error === ''
            ? null
            : h(
                'div',
                { className: 'tgWarn' },
                h('div', { className: 'tgWarnBody' }, h('div', { className: 'tgErr' }, error)),
                h('button', { className: 'tgBtn', type: 'button', onClick: load }, t('common.retry')),
              ),

          // Dry run -----------------------------------------------------------
          // Always rendered, in both states. A banner that disappears once it is
          // dismissed leaves no way to tell "the gate is on" from "the gate is
          // watching" — and no way to go back to watching.
          view !== null && view.dryRun === true
            ? h(
                'div',
                { className: 'tgWarn' },
                h(
                  'div',
                  { className: 'tgWarnBody' },
                  h('div', { className: 'tgWarnTitle' }, `${t('dryrun.title')} · ${t('dryrun.on')}`),
                  h('div', { className: 'tgHint' }, t('dryrun.body')),
                ),
                h(
                  'button',
                  {
                    className: 'tgBtn tgBtnPrimary',
                    type: 'button',
                    disabled: busy,
                    onClick: () => saveConfig({ dryRun: false }),
                  },
                  t('dryrun.enable'),
                ),
              )
            : view === null
              ? null
              : h(
                  'div',
                  { className: 'tgLive' },
                  h(
                    'div',
                    { className: 'tgWarnBody' },
                    h('div', { className: 'tgLiveTitle' }, `${t('dryrun.title')} · ${t('dryrun.off')}`),
                    h('div', { className: 'tgHint' }, t('dryrun.liveBody')),
                  ),
                  h(
                    'button',
                    {
                      className: 'tgBtn',
                      type: 'button',
                      disabled: busy,
                      onClick: () => saveConfig({ dryRun: true }),
                    },
                    t('dryrun.pause'),
                  ),
                ),

          // Tabs --------------------------------------------------------------
          h(
            'div',
            { className: 'tgTabs', role: 'tablist' },
            tabs.map(([key, label, count]) =>
              h(
                'button',
                {
                  className: 'tgTab',
                  key,
                  type: 'button',
                  role: 'tab',
                  'aria-selected': tab === key ? 'true' : 'false',
                  'data-on': tab === key ? '1' : '0',
                  onClick: () => setTab(key),
                },
                label,
                count === '' ? null : h('span', { className: 'tgTabCount' }, count),
              ),
            ),
          ),

          // Scope -------------------------------------------------------------
          pane(
            'scope',
            h(
              'div',
              { className: 'tgCard' },
            h('div', { className: 'tgCardHead' }, h('div', { className: 'tgH' }, t('scope.heading'))),
            h('div', { className: 'tgHint', style: { marginTop: '2px', marginBottom: '6px' } }, t('scope.hint')),

            h(ScopeRow, {
              t,
              title: t('scope.global'),
              subtitle: '',
              value: view?.global ?? '',
              pending: null,
              busy,
              onPick: (mode) => setMode('global', '', mode),
            }),

            h(ScopeRow, {
              t,
              title: t('scope.workspace'),
              // The key is the folder, so the note says "folder" out loud: two
              // conversations open in the same workspace are one entry in the config,
              // and changing it here changes both. That is the level's point, and it is
              // also the one place this panel can surprise someone with a second tab.
              subtitle:
                view?.workspace === undefined
                  ? ''
                  : fill(t('scope.workspaceNote'), { key: String(view.workspace) }),
              value: (view?.workspaces ?? {})[view?.workspace] ?? '',
              badge: null,
              busy,
              onPick: (mode) => {
                const key = String(view?.workspace ?? '');
                if (key === '') {
                  say(t('common.noSession'));
                  return;
                }
                setMode('workspace', key, mode);
              },
            }),

            h(ScopeRow, {
              t,
              title: t('scope.session'),
              subtitle: sessionId === '' ? t('common.noSession') : sessionId,
              value: view?.session?.mode ?? '',
              badge:
                view?.session?.pending === null || view?.session?.pending === undefined
                  ? null
                  : `${t('scope.pending')}：${t(`mode.${view.session.pending}`)}`,
              busy,
              onPick: (mode) => {
                if (sessionId === '') {
                  say(t('common.noSession'));
                  return;
                }
                setMode('session', sessionId, mode);
              },
            }),

            h('div', { className: 'tgH', style: { marginTop: '14px' } }, t('allow.heading')),
            h('div', { className: 'tgHint' }, t('allow.hint')),
            installAllowList.length === 0
              ? h('div', { className: 'tgEmpty' }, t('allow.none'))
              : installAllowList.map((item) =>
                  h(
                    'div',
                    { className: 'tgRow', key: `${item.name}|${item.expiresAt}` },
                    h(
                      'div',
                      { className: 'tgLabel' },
                      `${item.name} · ${item.expiresAt <= Date.now()
                        ? t('allow.expired')
                        : fill(t('allow.until'), { time: new Date(item.expiresAt).toLocaleString() })}`,
                    ),
                    h(
                      'button',
                      {
                        className: 'tgBtn',
                        type: 'button',
                        disabled: busy,
                        onClick: () => removeInstallAllow(item.name, item.expiresAt),
                      },
                      t('allow.remove'),
                    ),
                  ),
                ),
            h(
              'div',
              { className: 'tgRow' },
              h('input', {
                className: 'tgInput',
                type: 'text',
                value: allowName,
                placeholder: t('allow.placeholder'),
                onChange: (event) => setAllowName(event.target.value),
              }),
              h(
                'button',
                { className: 'tgBtn', type: 'button', disabled: busy, onClick: addInstallAllow },
                t('allow.add'),
              ),
            ),

            h(
              'div',
              { style: { marginTop: '8px' } },
              h(
                'span',
                { className: 'tgSource', title: sourceDetail },
                `ⓘ ${t('scope.sourceLabel')}`,
              ),
            ),
          ),
          ),

          // Models ------------------------------------------------------------
          // Providers are a horizontal strip of chips: picking which provider to
          // inspect is the first decision, and it should cost one glance, not a
          // scroll. Only the chosen provider's models are listed, in a grid, so a
          // thirty-model provider costs four rows rather than thirty.
          pane(
            'models',
            h(
              'div',
              { className: 'tgCard' },
            h(
              'div',
              { className: 'tgCardHead' },
              h('div', { className: 'tgH' }, `${t('models.heading')} · ${fill(t('models.count'), { n: allowed.length })}`),
              h(
                'button',
                { className: 'tgBtn', type: 'button', disabled: catalogBusy, onClick: readCatalog },
                catalogBusy ? t('models.refreshing') : t('models.refresh'),
              ),
            ),
            h('div', { className: 'tgHint' }, t('models.hint')),

            providers.length === 0
              ? h('div', { className: 'tgEmpty' }, t('models.empty'))
              : h(
                  'div',
                  null,
                  h(
                    'div',
                    { className: 'tgProvStrip' },
                    providers.map((provider) => {
                      const whole = allowed.includes(`${provider.id}/*`);
                      const picked = (Array.isArray(provider.models) ? provider.models : []).some((model) =>
                        allowed.includes(`${provider.id}/${model.id}`),
                      );
                      const chosen = String(provider.id);
                      const isOpen = openProvider === chosen;
                      return h(
                        'button',
                        {
                          className: 'tgProvChip',
                          key: provider.id,
                          type: 'button',
                          'data-on': isOpen ? '1' : '0',
                          'data-picked': whole || picked ? '1' : '0',
                          onClick: () => setOpenProvider(isOpen ? '' : chosen),
                          title: fill(t('models.chipTitle'), { n: String((provider.models ?? []).length) }),
                        },
                        provider.error === undefined
                          ? whole || picked
                            ? h('span', { className: 'tgProvDot' })
                            : null
                          : h('span', { className: 'tgProvChipErr' }),
                        provider.name ?? provider.id,
                      );
                    }),
                  ),

                  providers
                    .filter((provider) => String(provider.id) === openProvider)
                    .map((provider) => {                      const whole = allowed.includes(`${provider.id}/*`);
                      const models = Array.isArray(provider.models) ? provider.models : [];
                      return h(
                        'div',
                        { className: 'tgProv', key: provider.id },
                        h(
                          'div',
                          { className: 'tgProvHead' },
                          h('span', { className: 'tgProvName' }, provider.name ?? provider.id),
                          h(
                            'label',
                            { className: 'tgCheck' },
                            h('input', {
                              type: 'checkbox',
                              checked: whole,
                              disabled: busy,
                              onChange: () => toggleModel(`${provider.id}/*`),
                            }),
                            h('span', { className: 'tgBadge' }, t('models.whole')),
                          ),
                        ),
                        provider.error === undefined
                          ? null
                          : h('div', { className: 'tgErr' }, fill(t('models.unreachable'), { message: String(provider.error) })),
                        models.length === 0
                          ? h('div', { className: 'tgEmpty' }, t('common.empty'))
                          : h(
                              'div',
                              { className: 'tgModelGrid' },
                              models.map((model) => {
                                const entry = `${provider.id}/${model.id}`;
                                return h(
                                  'label',
                                  { className: 'tgCheck', key: entry },
                                  h('input', {
                                    type: 'checkbox',
                                    checked: allowed.includes(entry),
                                    disabled: busy,
                                    onChange: () => toggleModel(entry),
                                  }),
                                  h('span', { className: 'tgCheckName' }, model.name ?? model.id),
                                );
                              }),
                            ),
                      );
                    }),
                ),

            gone.length === 0
              ? null
              : h(
                  'div',
                  null,
                  h('div', { className: 'tgHint', style: { marginTop: '10px' } }, t('models.goneHint')),
                  h(
                    'div',
                    { className: 'tgModelGrid', style: { marginTop: '4px' } },
                    gone.map((entry) =>
                      h(
                        'label',
                        { className: 'tgCheck tgGone', key: entry },
                        h('input', {
                          type: 'checkbox',
                          checked: true,
                          disabled: busy,
                          onChange: () => toggleModel(entry),
                        }),
                        h('span', { className: 'tgCheckName' }, entry),
                        h('span', { className: 'tgBadge' }, t('models.gone')),
                      ),
                    ),
                  ),
                ),

            catalog?.error === undefined
              ? null
              : h('div', { className: 'tgErr', style: { marginTop: '8px' } }, String(catalog.error)),
            ),
          ),

          // Todo nudge --------------------------------------------------------
          pane(
            'todo',
            h(
              'div',
              { className: 'tgCard' },
              h('div', { className: 'tgCardHead' }, h('div', { className: 'tgH' }, t('todo.heading'))),
              h('div', { className: 'tgHint', style: { marginBottom: '6px' } }, t('todo.hint')),
              sessionId === ''
                ? h('div', { className: 'tgEmpty' }, t('todo.noSession'))
                : typeof todo?.error === 'string'
                  ? h('div', { className: 'tgErr' }, todo.error)
                  : h(TodoCard, {
                      t,
                      todo,
                      open: todoOpen,
                      onToggle: () => setTodoOpen((previous) => !previous),
                    }),
            ),
          ),

          // Hosts -------------------------------------------------------------
          pane(
            'hosts',
            h(
              'div',
              { className: 'tgCard' },
            h('div', { className: 'tgCardHead' }, h('div', { className: 'tgH' }, t('hosts.heading'))),
            h('div', { className: 'tgHint', style: { marginBottom: '8px' } }, t('hosts.hint')),
            h('textarea', {
              className: 'tgTextarea tgMono',
              value: hostsText,
              spellCheck: false,
              placeholder: t('hosts.placeholder'),
              onChange: (event) => setHostsText(event.target.value),
            }),

            h('div', { className: 'tgH', style: { marginTop: '14px' } }, t('limits.heading')),
            h(
              'div',
              { className: 'tgRow' },
              h('div', { className: 'tgLabel' }, t('limits.cooldown')),
              h('input', {
                className: 'tgInput tgInputNum',
                type: 'number',
                min: 0,
                value: cooldown,
                onChange: (event) => setCooldown(event.target.value),
              }),
            ),
            h(
              'div',
              { className: 'tgRow' },
              h('div', { className: 'tgLabel' }, t('limits.scanlines')),
              h('input', {
                className: 'tgInput tgInputNum',
                type: 'number',
                min: 0,
                value: scanLines,
                onChange: (event) => setScanLines(event.target.value),
              }),
            ),

            h('div', { className: 'tgH', style: { marginTop: '14px' } }, t('limits.timeHeading')),
            h('div', { className: 'tgHint' }, t('limits.timeHint')),
            h(
              'div',
              { className: 'tgRow' },
              h('div', { className: 'tgLabel' }, t('limits.consultSec')),
              h('input', {
                className: 'tgInput tgInputNum',
                type: 'number',
                min: 1,
                value: consultSec,
                disabled: busy,
                onChange: (event) => setConsultSec(event.target.value),
              }),
            ),
            h(
              'div',
              { className: 'tgRow' },
              h('div', { className: 'tgLabel' }, t('limits.readSec')),
              h('input', {
                className: 'tgInput tgInputNum',
                type: 'number',
                min: 1,
                value: readSec,
                disabled: busy,
                onChange: (event) => setReadSec(event.target.value),
              }),
            ),
            h(
              'div',
              { className: 'tgRow' },
              h('div', { className: 'tgLabel' }, t('limits.execSec')),
              h('input', {
                className: 'tgInput tgInputNum',
                type: 'number',
                min: 1,
                value: execSec,
                disabled: busy,
                onChange: (event) => setExecSec(event.target.value),
              }),
            ),
            h('div', { className: 'tgHint', style: { marginTop: '6px' } }, t('limits.fullUnlimited')),

            h('div', { className: 'tgHint', style: { marginTop: '12px' } }, t('limits.autonomousHint')),
            h('textarea', {
              className: 'tgTextarea tgMono',
              value: autonomousTools,
              spellCheck: false,
              placeholder: 'memory_',
              onChange: (event) => setAutonomousTools(event.target.value),
            }),

            h(
              'div',
              { style: { display: 'flex', justifyContent: 'flex-end', marginTop: '10px' } },
              h(
                'button',
                {
                  className: 'tgBtn',
                  type: 'button',
                  disabled: busy,
                  onClick: () =>
                    saveConfig({
                      hosts: {
                        blocked: hostsText
                          .split('\n')
                          .map((line) => line.trim())
                          .filter((line) => line !== ''),
                      },
                      limits: {
                        sameHostCooldownSec: Number(cooldown === '' ? 0 : cooldown),
                        scriptScanLines: Number(scanLines === '' ? 0 : scanLines),
                      },
                      timeLimit: {
                        consultSec: Number(consultSec === '' ? 180 : consultSec),
                        readSec: Number(readSec === '' ? 300 : readSec),
                        execSec: Number(execSec === '' ? 900 : execSec),
                        autonomousTools: autonomousTools
                          .split('\n')
                          .map((line) => line.trim())
                          .filter((line) => line !== ''),
                      },
                    }),
                },
                t('limits.save'),
              ),
            ),
            ),
          ),

          // Tools -------------------------------------------------------------
          // The only page that answers "what can this Agent actually call". Every
          // tool named here is one the tables in classify.mjs already decided, one a
          // person ticked, or one this page is proposing — and the proposal carries
          // its reason, so a wrong guess can be argued with instead of obeyed.
          pane(
            'tools',
            h(
              'div',
              { className: 'tgCard' },
              h(
                'div',
                { className: 'tgCardHead' },
                h(
                  'div',
                  { className: 'tgH' },
                  tools === null || tools.rows === undefined
                    ? t('tools.heading')
                    : `${t('tools.heading')} · ${fill(t('tools.count'), {
                        n: tools.rows.length,
                        read: tools.counts?.read ?? 0,
                        exec: tools.counts?.exec ?? 0,
                      })} · ${fill(t('tools.preset'), { n: tools.counts?.builtin ?? 0 })}`,
                ),
                h(
                  'button',
                  { className: 'tgBtn', type: 'button', disabled: toolsBusy, onClick: readTools },
                  toolsBusy ? t('tools.refreshing') : t('tools.refresh'),
                ),
              ),
              h('div', { className: 'tgHint' }, t('tools.hint')),

              tools === null
                ? h('div', { className: 'tgEmpty' }, t('common.loading'))
                : typeof tools.error === 'string'
                  ? h('div', { className: 'tgErr' }, fill(t('tools.unreadable'), { message: tools.error }))
                  : h(
                      'div',
                      null,
                      h(
                        'div',
                        { style: { display: 'flex', alignItems: 'center', gap: '12px', margin: '10px 0 4px' } },
                        h(
                          'label',
                          { className: 'tgCheck' },
                          h('input', {
                            type: 'checkbox',
                            checked: onlyUnknown,
                            onChange: () => setOnlyUnknown((previous) => !previous),
                          }),
                          h('span', { className: 'tgCheckName' }, t('tools.onlyUnknown')),
                        ),
                        h('div', { style: { flex: '1' } }),
                        h(
                          'button',
                          {
                            className: 'tgBtn',
                            type: 'button',
                            disabled: busy || statedCount === 0,
                            'data-armed': clearArmed ? '1' : '0',
                            title: t('tools.clearHint'),
                            onClick: clearTools,
                          },
                          clearArmed ? t('tools.clearArmed') : `${t('tools.clear')}${statedCount === 0 ? '' : ` (${statedCount})`}`,
                        ),
                        h(
                          'button',
                          {
                            className: 'tgBtn',
                            type: 'button',
                            disabled: busy,
                            onClick: applyProposals,
                          },
                          t('tools.applyAll'),
                        ),
                      ),
                      h(
                        'div',
                        { className: 'tgLedger' },
                        (() => {
                          const visibleRows = onlyUnknown ? tools.rows.filter((row) => row.stated === null) : tools.rows;
                          const groupNames = [...new Set(visibleRows.map((row) => row.group))];
                          // Built-in first, then plugin groups by name.
                          groupNames.sort((a, b) => {
                            if (a === 'builtin') return -1;
                            if (b === 'builtin') return 1;
                            return a.localeCompare(b);
                          });
                          if (groupNames.length === 0) return h('div', { className: 'tgEmpty' }, t('tools.empty'));
                          return groupNames.map((group) => {
                            const rows = visibleRows.filter((row) => row.group === group);
                            const stats = tools.groups?.[group] ?? {
                              total: rows.length,
                              stated: rows.filter((row) => row.stated !== null).length,
                            };
                            const open = openGroups.has(group);
                            const label = group === 'builtin' ? t('tools.group.builtin') : group;
                            return h(
                              'div',
                              { className: 'tgToolGroup', key: group },
                              h(
                                'button',
                                {
                                  className: 'tgToolGroupHead',
                                  type: 'button',
                                  'data-open': open ? '1' : '0',
                                  onClick: () => setOpenGroups((previous) => {
                                    const next = new Set(previous);
                                    if (next.has(group)) next.delete(group);
                                    else next.add(group);
                                    return next;
                                  }),
                                },
                                h('span', { className: 'tgToolGroupName' }, `${open ? '▾' : '▸'} ${label}`),
                                h('span', { className: 'tgToolGroupCount' },
                                  `${fill(t('tools.count'), { n: stats.total ?? rows.length,
                                    read: stats.read ?? rows.filter((row) => row.effective === 'read').length,
                                    exec: stats.exec ?? rows.filter((row) => row.effective === 'exec').length })} · ` +
                                  `${fill(t('tools.decided'), { n: stats.stated ?? 0 })} · ` +
                                  `${fill(t('tools.undecided'), { n: (stats.total ?? rows.length) - (stats.stated ?? 0) })}`),
                              ),
                              open
                                ? h(
                                    'div',
                                    { className: 'tgToolGroupBody' },
                                    h(
                                      'button',
                                      {
                                        className: 'tgBtn',
                                        type: 'button',
                                        disabled: busy,
                                        style: { marginBottom: '6px' },
                                        onClick: () => applyGroupProposals(group),
                                      },
                                      t('tools.applyGroup'),
                                    ),
                                    rows.map((row) => h(
                                      'div',
                                      { className: 'tgToolRow', key: row.name },
                                      h('span', { className: 'tgToolName', title: row.description }, row.name),
                                      h('span', { className: 'tgToolZh', title: row.description },
                                        row.zh ?? t('tools.zhMissing')),
                                      h('span', {
                                        className: 'tgDisk',
                                        'data-disk': row.disk ?? 'unknown',
                                        title: `${t('tools.basis')}: ${row.evidence ?? ''}`,
                                      }, t(`tools.disk.${row.disk ?? 'unknown'}`)),
                                      h(
                                        'span',
                                        { className: 'tgBadge', title: row.evidence },
                                        row.stated !== null ? t('tools.stated') : row.proposal === null ? t('tools.noEvidence') : t('tools.proposed'),
                                      ),
                                      h(
                                        'span',
                                        { className: 'tgToolWhy' },
                                        row.stated !== null ? `${row.stated}` : row.proposal === null ? t('tools.unknown') : String(row.proposal),
                                      ),
                                      h(
                                        'span',
                                        { className: 'tgSeg' },
                                        h(
                                          'button',
                                          {
                                            className: 'tgSegBtn',
                                            type: 'button',
                                            disabled: busy,
                                            'data-on': row.effective === 'read' ? '1' : '0',
                                            onClick: () => setOneTool(row.name, 'read'),
                                          },
                                          t('tools.read'),
                                        ),
                                        h(
                                          'button',
                                          {
                                            className: 'tgSegBtn',
                                            type: 'button',
                                            disabled: busy,
                                            'data-on': row.effective === 'exec' ? '1' : '0',
                                            onClick: () => setOneTool(row.name, 'exec'),
                                          },
                                          t('tools.exec'),
                                        ),
                                      ),
                                    )),
                                  )
                                : null,
                            );
                          });
                        })(),
                      ),
                    ),
            ),
          ),

          // Ledger ------------------------------------------------------------
          // Everything on this page is a line the gate already wrote. It is the one
          // place the person can check the gate's work without opening a file, which
          // is the difference between "I trust it" and "I have looked".
          pane(
            'ledger',
            h(
              'div',
              { className: 'tgCard' },
              h(
                'div',
                { className: 'tgCardHead' },
                h(
                  'div',
                  { className: 'tgH' },
                  ledger?.readable === true && ledger.entries.length > 0
                    ? `${t('ledger.heading')} · ${fill(t('ledger.count'), { n: ledger.entries.length })}`
                    : t('ledger.heading'),
                ),
                h(
                  'button',
                  { className: 'tgBtn', type: 'button', disabled: ledgerBusy, onClick: readLedger },
                  ledgerBusy ? t('ledger.refreshing') : t('ledger.refresh'),
                ),
              ),
              h('div', { className: 'tgHint' }, t('ledger.hint')),

              ledger === null
                ? h('div', { className: 'tgEmpty' }, t('common.loading'))
                : ledger.readable !== true
                  ? h('div', { className: 'tgEmpty' }, t('ledger.unreadable'))
                  : ledger.entries.length === 0
                    ? h('div', { className: 'tgEmpty' }, t('ledger.empty'))
                    : h(
                        'div',
                        { className: 'tgLedger' },
                        // Newest first on screen: the question is almost always "what
                        // just happened", and the file stores oldest first.
                        ledger.entries
                          .slice()
                          .reverse()
                          .map((entry, index) =>
                            h(
                              'div',
                              { className: 'tgLedgerRow', key: `${String(entry.ts)}-${String(index)}` },
                              h('span', {
                                className: 'tgLedgerDot',
                                'data-would': entry.wouldBlock === true ? '1' : '0',
                                title: entry.wouldBlock === true ? t('ledger.wouldBlock') : t('ledger.blocked'),
                              }),
                              h('span', { className: 'tgLedgerTime' }, shortTime(entry.ts)),
                              h('span', { className: 'tgLedgerTool' }, String(entry.tool ?? '')),
                              h('span', { className: 'tgLedgerRule' }, String(entry.rule ?? '')),
                              h('span', { className: 'tgLedgerDetail', title: String(entry.detail ?? '') }, String(entry.detail ?? '')),
                            ),
                          ),
                      ),

              ledger !== null && ledger.readable === true && ledger.entries.length > 0
                ? h('div', { className: 'tgHint', style: { marginTop: '10px' } }, fill(t('ledger.more'), { n: ledger.entries.length }))
                : null,
            ),
          ),

          // Desktop operations ------------------------------------------------
          pane('ops', h(OpsPane, { t, say })),

          toast === '' ? null : h('div', { className: 'tgToast' }, toast),
        ),
      );
    }

    /**
     * 轮尾「安装被拦下」的选择卡：只在该轮被安装闸以「执行档但未点名」拦下时
     * 出现，两个按钮：允许 / 不允许。允许后写入 24 小时的面板允许记录。
     */
    function InstallAskCard(props) {
      const t = typeof props.t === 'function' ? props.t : (key) => key;
      const sessionId = String(props.sessionId ?? '');
      const turnNo = Number(props.turn?.turn ?? 0);
      const [ask, setAsk] = useState(null);
      const [busy, setBusy] = useState(false);
      const [note, setNote] = useState('');

      useEffect(() => {
        let live = true;
        let id = null;
        let ticks = 0;
        if (sessionId === '') return undefined;
        (async () => {
          try {
            const query = new URLSearchParams({ session: sessionId, turn: String(turnNo) });
            const body = await getJson(`${API}/install-ask?${query.toString()}`);
            if (!live) return;
            if (body?.ask !== null && body?.ask !== undefined) {
              setAsk(body.ask);
              if (id !== null) clearInterval(id);
            }
          } catch {
            if (live) setAsk(null);
          }
        })();
        // The card can mount before the last install denial of this turn has been
        // written to state.json, so keep reading briefly until one appears.
        id = setInterval(() => {
          ticks += 1;
          if (ticks > 20) {
            clearInterval(id);
            return;
          }
          (async () => {
            try {
              const query = new URLSearchParams({ session: sessionId, turn: String(turnNo) });
              const body = await getJson(`${API}/install-ask?${query.toString()}`);
              if (live && body?.ask !== null && body?.ask !== undefined) {
                setAsk(body.ask);
                clearInterval(id);
              }
            } catch {
              // keep trying until the short window ends
            }
          })();
        }, 1500);
        return () => {
          live = false;
          if (id !== null) clearInterval(id);
        };
      }, [sessionId, turnNo]);

      if (ask === null || !Array.isArray(ask.items) || ask.items.length === 0) return null;
      const targets = ask.items.map((item) => item.target).join('、');
      const answer = async (action) => {
        setBusy(true);
        try {
          await postJson(`${API}/install-ask`, { session: sessionId, turn: turnNo, action });
          setAsk(null);
          setNote(t('installAsk.done'));
        } catch (problem) {
          setNote(fill(t('installAsk.error'), { message: String(problem?.message ?? problem) }));
        } finally {
          setBusy(false);
        }
      };
      return h(
        'div',
        { className: 'tgCard', style: { marginTop: '10px' } },
        h('div', { className: 'tgH' }, t('installAsk.title')),
        h('div', { className: 'tgHint' }, fill(t('installAsk.body'), { target: targets })),
        h(
          'div',
          { style: { display: 'flex', gap: '8px', marginTop: '8px' } },
          h('button', { className: 'tgBtn tgBtnPrimary', type: 'button', disabled: busy, onClick: () => answer('allow') }, t('installAsk.allow')),
          h('button', { className: 'tgBtn', type: 'button', disabled: busy, onClick: () => answer('deny') }, t('installAsk.deny')),
        ),
        note === '' ? null : h('div', { className: 'tgHint' }, note),
      );
    }

    /** The icon in the sidebar list. Drawn in `currentColor` so the theme owns it. */
    function PanelGlyph(props) {
      const size = typeof props.size === 'number' ? props.size : 18;
      return h(
        'svg',
        {
          viewBox: '0 0 36 36',
          width: size,
          height: size,
          'aria-hidden': true,
          style: { display: 'block', pointerEvents: 'none', color: 'currentColor' },
        },
        h('path', {
          fill: 'currentColor',
          fillRule: 'evenodd',
          d: 'M18 3.5 L28.5 7.8 V17.2 C28.5 24.6 23.7 30.3 18 32.9 C12.3 30.3 7.5 24.6 7.5 17.2 V7.8 Z M13 14.6 H23 V17.8 H13 Z',
        }),
        h('circle', { cx: 18, cy: 24.2, r: 1.9, fill: 'currentColor', fillOpacity: props.active === false ? 0.45 : 0.92 }),
      );
    }

    // ---------------------------------------------------------------------------
    // Wiring.
    // ---------------------------------------------------------------------------

    const inject = ['slots', 'locale'];

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, 'zh', zh), 'dsh-turnguard: zh');
      ctx.effect(() => ctx.locale.register(NS, 'en', en), 'dsh-turnguard: en');

      const t = ctx.locale.bind(NS);

      // Order 86 puts the switch to the right of the tools other plugins added; the
      // tool row is read left to right, and this is the last thing you touch before
      // sending.
      ctx.slots.inject('conversation.input.left', () =>
        ctx.slots.register(
          {
            name: 'conversation.input.left',
            id: 'turnguard/mode',
            order: 86,
            locale: NS,
          },
          ModeSwitch,
        ),
      );

      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register(
          {
            name: 'sidebar.panellist',
            id: PANEL_ID,
            order: 60,
            label: () => t('panel.title'),
            locale: NS,
          },
          PanelGlyph,
        ),
      );

      ctx.slots.inject('main', () =>
        ctx.slots.register(
          {
            name: 'main',
            key: PANEL_ID,
            locale: NS,
          },
          PanelPage,
        ),
      );

      // The ops keys belong where the conversation is, not behind a panel tab.
      // A high order puts them at the right end of the Session utility row, after
      // the schedule catalog (-5) and the session-panel entry (-10). The slot is
      // right-aligned and ascending, so this is the top-right of the main view.
      ctx.slots.inject('conversation.session.header.utilities', () =>
        ctx.slots.register(
          {
            name: 'conversation.session.header.utilities',
            id: 'turnguard/ops',
            order: 90,
            locale: NS,
          },
          HeaderOps,
        ),
      );

      // 轮尾安装授权卡：走 conversation.chat.turnTail（本轮结束处、操作行之前）。
      // inject 给出 sessionId；turn 是 ownerProps。没有待处理项时组件返回 null。
      ctx.slots.inject('conversation.chat.turnTail', () =>
        ctx.slots.register(
          {
            name: 'conversation.chat.turnTail',
            id: 'turnguard/install-ask',
            order: 60,
            locale: NS,
            inject: (sessionId) => ({ sessionId }),
          },
          InstallAskCard,
        ),
      );
    }

    return { inject, apply };
  },
});
