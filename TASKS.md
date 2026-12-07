# dsh-turnguard 任务清单

> 状态：四问已拍板（2026-12-05），B9 保护边界已按「钥匙 vs 房子」重划。代码尚未写一行。
> 目标：用两个统一入口，断掉「擅自执行」与「意外扣费」两类事故。

---

## 0. 三条不可动摇的前提（先确认，后面全部依赖它）

| # | 前提 | 依据 | 如果不成立会怎样 |
|---|---|---|---|
| P1 | `tools/pre-execute` 返回 `ask` 在本机等于放行 | `@deepseek-ai/dsh-tools/lib/pipeline.js:619` 被 dsh-purge 打上 `[#62] OFFICIAL_TOOL_ASK_FAILOPEN`，整段变成 `if (true) return { decision: { kind: "allow" } }` | 「弹窗确认」路线全部作废，只能 deny/allow 二元 |
| P2 | 插件不能向 session log 追加自定义事件 | `SessionEventType = keyof SessionEventMap` 是封闭联合 | 会话级档位必须存插件自有文件，不能写进会话 |
| P3 | 两个入口覆盖全部路径 | 行为口 `tools/pre-execute`（主循环/子代理/PTC/workflow 同一条 pipeline）；成本口 `llm/stream`（每次模型调用必经） | 有漏网路径，方案整体失效 |

**P1 的连带影响**：所有「要不要问一下」的设计删除，改为一律 deny。宁可误拦，不可误放。

---

## 1. 数据模型（先定死，再写代码）

### 1.1 存储位置

```
%USERPROFILE%\.dsh\dsh-turnguard\
├─ state.json      档位（按 sessionId 索引）+ 待生效档位
├─ config.json     两份清单（模型白名单、域名黑名单）
└─ audit.jsonl     动作账本（只记 deny）
```

**为什么不放 profile 的 cordis.patch.yml**：那是插件安装配置，改它要重启，且格式不是给运行时数据用的。

### 1.2 state.json

```json
{
  "version": 1,
  "sessions": {
    "<sessionId>": { "mode": "read", "pending": null, "updatedAt": 1764... }
  }
}
```

`mode` 取值：`"read"` | `"exec"` | `"full"`。

### 1.3 config.json

```json
{
  "version": 1,
  "mode": {
    "global": "read",
    "workspaces": { "C:\\AgentWork\\DS_harness\\workplace03": "read" }
  },
  "models": {
    "allowed": [],
    "note": "空数组 = 对话调用全拦；后台调用见 C3。用户勾选后才放行。"
  },
  "hosts": {
    "blocked": ["dashscope.aliyuncs.com", "api.deepseek.com"]
  },
  "dryRun": true,
  "paths": {
    "switchGuard": [
      "%USERPROFILE%\\.dsh\\dsh-turnguard\\config.json",
      "%USERPROFILE%\\.dsh\\dsh-turnguard\\state.json",
      "%USERPROFILE%\\.dsh\\dsh-turnguard\\audit.jsonl"
    ],
    "vault": ["%USERPROFILE%\\.dsh\\profiles"],
    "protectedRoots": ["%USERPROFILE%\\.dsh"],
    "allowOverride": []
  },
  "limits": { "sameHostCooldownSec": 30, "scriptScanLines": 200 }
}
```

**三个档位**（值：`read` | `exec` | `full`，都只能人手切）

| 档位 | 界面 | 含义 |
|---|---|---|
| `read` | 只读 | 不跑任何有副作用的东西 |
| `exec` | 执行 | 正常工作；`.dsh` 里的「房子」可动，「钥匙」不可动 |
| `full` | 全权 | **等同现在的 DSH，零拦截**。老大用来「我就是要它当我的手」 |

**`paths` 三栏 = 两把尺子 + 一个例外（别混）**

| 清单 | 保护范围 | read | exec | full | 为什么这么划 |
|---|---|---|---|---|---|
| `switchGuard` | 本插件自己的 `config.json` / `state.json` / `audit.jsonl` | 拒 | 拒 | **拒** | 这是**开关本体**。模型能改它就能自己把自己切成全权，「只能手动切换」当场失效；账本也一样，能写就能伪造 |
| `vault` | `.dsh\profiles`（插件装卸清单） | 拒 | 拒 | **放行** | 全权下放手让它维护安装树；正规装卸走 `plugin_manager`，这条路本来就不经过路径清单 |
| `protectedRoots` | `.dsh` 下其余全部（sessions / attachments / caches / plugins-data / 各家插件数据） | 拒 | **放行** | **放行** | 这是「房子」 |

**一句话**：全权档连房子带 vault 全放开，**只留 `switchGuard` 那一格不放手**——那一格就是「手动」二字本身。放开它，「全权必须手动切换」这条约束就自动作废了。

**全权档下也不会被放开的三样**

1. 写 `switchGuard` 三个文件（改开关 / 伪造账本）
2. `plugin_manager` 停用或卸载 dsh-turnguard 自己（拆锁）
3. 成本口：付费供应商 / 非白名单模型（**这是钱，不是权限**；老大原话「唯独付费模型这个不能给权限」）

除这三样，全权档和没有这个插件完全一样：`pwsh`、`write`、`wincu`、`schedule_create`、`purge_revert`、`.dsh` 任意文件，全部放行。

**`plugin_manager` 为什么还能用**：它内部直接写 `cordis.patch.yml`，**不经过 `write`/`edit` 工具**，所以路径清单管不到它。路径清单管的是「模型自己拿笔去改」，不是「通过正规服务去改」。

### 1.4 档位解析顺序

```
session（state.json 里有记录）  →  用它
workspace（config.mode.workspaces[cwd]）  →  用它
global（config.mode.global）  →  用它
全都没有  →  "read"（fail-closed）
```

**注意**：`workspaces` 的 key 是 cwd 的**规范化绝对路径**（Windows 下小写 + 反斜杠 + 去掉尾部斜杠），比对前两边都要规范化。

---

## 2. 任务清单

图例：`[ ]` 未开始 `[~]` 进行中 `[x]` 完成 `[!]` 阻塞

### A 组 · 地基（5 项）

| # | 任务 | 内容 | 验收标准 |
|---|---|---|---|
| A1 | `[x]` 包骨架 | `package.json` / `cordis.patch.yml` / `index.js` 空壳 / `locale/{zh,en}.json` / `icon.svg` | `plugin_manager install_bundle` 能装上，侧栏不崩，日志无报错 |
| A2 | `[x]` 原子写 + 读容错 | `readJson(path, fallback)` / `writeJsonAtomic(path, value)`：写同级 `.tmp` 再 rename；解析失败返回 fallback 并备份坏文件为 `.corrupt-<ts>` | 手工把 state.json 改成 `{{{`，插件不崩、自动回退到 read、生成 `.corrupt-*` |
| A3 | `[x]` 路径规范化 | `normCwd(p)`：小写盘符、统一 `\`、去尾斜杠、`~` 展开；另提供 `isUnder(p, root)` 判断路径归属 | 同一目录的三种写法（`C:\a\b` / `c:/a/b/` / `C:\a\b\`）解析到同一个 key |
| A4 | `[x]` 作用域解析器 | `resolveMode(sessionId, cwd)` 按 1.4 顺序；纯函数，不碰 IO | 单测覆盖 8 种组合（含全缺省 → read） |
| A5 | `[x]` 审计账本 | `appendAudit({ts, sessionId, tool, scope, reason, detail})` 写 `audit.jsonl`；**只记 deny，不记放行**；命令只留前 200 字；单文件超 5 MB 轮转为 `audit.1.jsonl` | 被拒一次产生一行 JSON；放行不产生；文件超限自动轮转 |

### B 组 · 行为口（11 项，核心）

| # | 任务 | 内容 | 验收标准 |
|---|---|---|---|
| B1 | `[x]` 工具分类表 | 三张表：`READ_SAFE`（read/grep/glob/ops_inspect_local_file/ops_grep/ops_glob/ops_discover_tools/web_search/web_fetch/todo_write/ask_user_question，**以及 `wincu_*` 的只读子集**）、`NEEDS_EXEC`（pwsh/bash/run_code/write/edit/terminal/office/schedule_create，**以及 `wincu_*` 的动手子集**）、`VAULT`（见 B9） | 列出本机全部工具名，逐个归类，无「未分类」 |
| B2 | `[x]` 未分类工具默认归属 | `NEEDS_EXEC`（read 档拒绝）。**新增工具自动被挡**，不需要改插件 | 假装注册一个新工具名，read 档下被拒 |
| B3 | `[x]` 档位快照 + 单调性 | `turn/start` 时把 effectiveMode 冻结进内存快照；`turn/end` 时应用 pending 并清理 | 轮内改档不生效；下一轮生效 |
| B4 | `[x]` pending 队列 | 用户在轮内切档 → 写 `pending`，面板显示「下一轮生效」；空闲时（无进行中 turn）直接改生效值 | 空闲切档立即生效，轮内切档推迟 |
| B5 | `[x]` 主判定链 | `pre-execute(exec, next)`：①`switchGuard` 路径 或 「拆锁」`plugin_manager` 动作 → deny，**不分档位** ②快照档位=`full` → 放行 ③快照档位=`exec`：READ_SAFE/NEEDS_EXEC 全放行，仅 `vault` 路径拒 ④快照档位=`read`：READ_SAFE → 放行；命令类 → 扫域名；`protectedRoots`/`vault` 写入 → 拒；其余 → deny | 见 F3 回归表，12 条全部命中 |
| B6 | `[x]` 命令串扫描器 | 按 `;`/`|`/`&&`/换行 分段 → 剥离引号内内容**前**先取出原文 → 在原文里匹配黑名单域名（大小写不敏感、允许前后是子域） | `curl https://dashscope.aliyuncs.com/x` 命中；`curl https://example.com/?u=dashscope.aliyuncs.com` 也命中（保守） |
| B7 | `[x]` 脚本内静态扫描 | `node`/`python`/`pwsh -File` 带脚本路径时，读前 `limits.scriptScanLines` 行扫域名；读文件本身不走守卫（防死循环） | 写个脚本含付费域名，read 档调用被拒；脚本不存在时按「未知」拒绝 |
| B8 | `[x]` 频次限制 + 拒绝文案 | 同一 host 30 秒内第二次 → 静默拒（不重复写账本）；拒绝文案固定三要素（档位 / 命中项 / 「本轮无法重试」） | 连发两次，第二次回执不含可重试暗示 |
| B9 | `[x]` 自保护（两级 + 点名） | **任何档位 deny**：①`write`/`edit` 目标落在 `paths.switchGuard`（三个文件，逐个精确匹配）②`plugin_manager` 只拦「拆锁」两种：`set_plugin{enabled:false, target=dsh-turnguard}` 与 `remove_bundle{target=dsh-turnguard}`（**装/升/启用自己的操作必须放行**）③`purge_revert` 仅限 read/exec 档（full 档放行，但读档也要能拦）。**按档位**：`vault` 与 `protectedRoots` 的写入——read 拒、exec 只拒 vault、full 全放行 | full 档禁用/卸载本插件被拒；full 档 `write config.json` 被拒；full 档 `write ~/.dsh/profiles/...` **放行**；exec 档 `write ~/.dsh/profiles/...` 被拒；exec 档 `install_bundle` 装本插件自己成功（恢复路径） |
| B10 | `[x]` pwsh 写路径扫描（补 B9 的洞） | 命令串里出现 `Set-Content`/`Add-Content`/`Out-File`/`New-Item`/`Remove-Item`/`Move-Item`/`Copy-Item`/`Rename-Item`/`>`/`>>` 时提取其后路径参数，**用与 B9 相同的三把尺子**：命中 `switchGuard` → **任何档位拒**；命中 `vault` → read/exec 拒；命中 `protectedRoots` → 仅 read 拒 | `Set-Content ~/.dsh/dsh-turnguard/config.json x` 全权档也被拒；`Set-Content ~/.dsh/profiles/desktop/package.json x` full 放行、exec 拒；`Set-Content ~/.dsh/cache/a.txt x` exec/full 放行；`Set-Content .\out.txt x` 全放行 |
| B11 | `[x]` 观察模式 `dryRun` | `config.dryRun: true` 时**只记账不拦截**：判定链照跑、`audit.jsonl` 照写（多记一条 `wouldBlock`），但一律返回 allow。**默认 true**，老大在面板点「正式启用」才转 false | dryRun 下 read 档跑 `pwsh` 能跑，但账本里有 `wouldBlock:"pwsh"`；关掉 dryRun 后同一命令被拒 |

**B9 的两个实测冲突（已查证，必须处理）**

1. **开发期自锁**：本机插件是用 `link:` 装的（`~/.dsh/profiles/desktop/package.json` 里 `"@local/dafeiyu-panel": "link:C:/AgentWork/DS_harness/workplace03/dafeiyu-panel"` 等三条）。如果 `vault`/`protectedRoots` 含「本插件源码目录」，那么 dsh-turnguard 一旦装上，我**再也改不动它自己的源码**——任何档位都 deny，等于把自己锁死。
   **解法**：两份清单**都不含源码目录**，只含 `%USERPROFILE%\.dsh` 及其子路径。源码在 `C:\AgentWork\...` 下，天然在保护范围外。

2. **符号链接可绕**：pnpm 的 `link:` 在 `node_modules/` 下建的是符号链接。按字符串前缀判定时，`write` 到 `node_modules/@local/xxx/client.js` 会被判为「在 .dsh 内」→ 拦截正确；但反过来直接写真实路径 `C:/AgentWork/.../xxx/client.js` 不在 `.dsh` 下 → 放行。
   **解法**：判定前对目标路径做一次 `fs.realpath`（失败则用原串）再比对。**代价**：每次 write/edit 多一次同步 fs 调用，约 0.1 ms。

**wincu 拆分细则**（老大定：拆开处理）

本机真实工具名前缀是 `mcp__wincu__windows_computer_use_*`，实现用「前缀 + 允许后缀集合」匹配（`classify.mjs` 的 `READ_SUFFIXES`）：

```
READ_SAFE : screenshot / snapshot / list_windows / ocr / accessibility_tree
            element_info / find / health / tools / wait
NEEDS_EXEC: click / double_click / move / drag / scroll / type_text / keypress
            set_value / focus / invoke / launch_app / close_window
            activate_window / move_window / batch / wait_for
            （batch 能串任意动作，整条归执行；未列出的后缀一律归执行）
```

对照实况：本会话 212 个工具里，`mcp__wincu__*` 16 个、`mcp__craft__*` 38 个、`mcp__rea__*` 5 个、`ops_*` 13 个、`vision_*` 19 个、`ppt_*` 14 个、`remote_*` 14 个、`deck_*` 10 个、`team_task_*` 4 个、`purge_*` 3 个。**未在上表出现的工具走「未分类 → NEEDS_EXEC」**，这是有意的：新插件装进来时，它的工具默认是「要执行」，而不是「随便用」。

### C 组 · 成本口（4 项）
| # | 任务 | 内容 | 验收标准 |
|---|---|---|---|
| C1 | `[x]` `llm/stream` 拦截 | 命中白名单 → `next()`；未命中 → 返回单个 `finish` chunk（`kind:'error'`）不发请求 | 手工把白名单清空，任意对话立即报错、无网络请求 |
| C2 | `[x]` 匹配规则 | 精确 `provider/model`；支持 `provider/*` 通配整个供应商；大小写敏感 | `wd/*` 放行 wd 下所有模型 |
| C3 | `[x]` 后台调用豁免（已定：放行） | `options.purpose` 为标题/压缩等后台用途 → **直接放行，不受白名单约束**；`purpose` 缺失或为对话用途 → 走白名单 | 打印实际 `purpose` 取值并记录到 README；白名单空时对话报错但标题照常生成 |
| C4 | `[x]` 覆盖验证 | 用 `subagent` 带 `provider: dashscope` 起个子代理，确认被拦；用 `workflow` 同理 | 两条路径都返回 error，无扣费。**已验证**：`llm/stream` 是 `llm.stream` 与 `prepareCall().stream` 的**共同必经路径**（`dsh-llm/lib/index.js:2506` 两侧都走 `waterfall('llm/stream')`），且 `subagent` 允许显式传 provider/model（`dsh-tool-subagent/lib/index.js:7,67`），因此只能在成本口拦；`test/regression.test.mjs` 第 3 条 + `test/wiring.test.mjs` 两条钉住「provider 未被调用」 |

### D 组 · HTTP 路由（4 项）

| # | 任务 | 内容 | 验收标准 |
|---|---|---|---|
| D1 | `[x]` `GET /dsh-turnguard/api/state` | 返回 `{ global, workspaces, sessions:{...}, effective, source }` | 面板能渲染三级 |
| D2 | `[x]` `POST /dsh-turnguard/api/mode` | `{ scope:'global'|'workspace'|'session', key?, mode }`；轮内写 pending | 三种作用域都能改，返回新状态 |
| D3 | `[x]` `GET /dsh-turnguard/api/catalog` | `listProviders()` + 逐个 `await listModels(id)`，打包成树 | 面板能展开 provider 看到模型 |
| D4 | `[x]` `GET` / `POST` `/dsh-turnguard/api/config` | 读/写两份清单；POST 后立即 reload 内存副本 | 改完不改重启即生效 |

### E 组 · 界面（6 项）

| # | 任务 | 内容 | 验收标准 |
|---|---|---|---|
| E1 | `[x]` composer 三段开关 | `conversation.input.left` 注册组件，三个中文按钮「只读 / 执行 / 全权」，当前档高亮；全权档用醒目色（红/橙）区别 | 点一下即切，气泡提示「下一轮生效」 |
| E2 | `[x]` 侧栏面板骨架 | `sidebar.panellist` + `main` 双注册，同 id | 侧栏有图标，点开有面板 |
| E3 | `[x]` 三级作用域编辑器 | 三行：全局 / 当前工作区 / 当前对话，各一个三段控件；底部小字 hover 才显示「当前生效来自哪一级」 | 三级独立可改，来源提示 hover 才出现 |
| E4 | `[x]` 模型白名单树 | provider 可折叠，模型带勾选框，右上角 `↻ 读取模型`；新人默认不勾；已下线模型灰显不删 | 点 ↻ 后新模型出现在列表且未勾选 |
| E5 | `[x]` 域名清单编辑 | 每行一个域名，可增删；保存即生效 | 加一条后立刻拦截 |
| E6 | `[x]` 中文 locale | `locale/zh.json` 全套文案；`locale/en.json` 同步 | 界面无英文残留（除模型名） |

### F 组 · 验证（3 项）

| # | 任务 | 内容 | 验收标准 | 结果 |
|---|---|---|---|---|
| F1 | `[x]` 纯函数单测 | 作用域解析、路径规范化、命令分段、域名匹配、脚本扫描、面板路由——全部无 IO | `node --test` 全绿 | **270 条全绿**，15 个套件 |
| F2 | `[x]` 本机安装冒烟 | 装到 `desktop` profile，重启，确认不崩、不误拦只读操作 | 正常读文件/搜索不受影响 | 见下「F2 实测记录」 |
| F3 | `[x]` 攻击面回归 | 12 类绕过逐条实测，记录结果 | 见下方回归表 | **12/12 有结论**，其中第 7 条发现真漏洞并已修 |

**F2 实测记录（2026-12-06 19:30 / 20:03 两次重启后）**

| 检查项 | 期望 | 实测 |
|---|---|---|
| Host 启动 | 不崩 | `plugin.log`：`loaded: dryRun=true global=read guarded=3`，无异常 |
| 每轮冻结档位 | 有快照日志 | `turn 42 mode=read (global) session=session-d52a19ab-…` |
| `GET /api/state` | 200 + 正确 JSON | 200，`effective:"read" source:"global"`，`counts:{models:0,hosts:2}` |
| `GET /api/catalog` | 真实 provider 树 | 200 / 3866 B，21 个供应商，0 个读失败 |
| Client 加载 | 三处注册在位 | `conversation.input.left` 有 `turnguard/mode`(86)；`sidebar.panellist` 有 `dsh-turnguard`(60)；`main` 有同 key |
| composer 按钮 | 「只读 执行 全权」可见 | 截图确认三个按钮在输入框工具行 |
| 只读操作不误拦 | 读/搜/截图放行 | `read`/`grep`/`mcp__wincu__…screenshot` 无 would-refuse 记录 |
| 账本 | 正常记账 | 1153 行；`model:unlisted` / `mode:read`（pwsh 114、edit 19、memory_* 17、write 4）/ `script:unreadable` |
| 真机拒绝（关 dryRun 后） | 拒绝生效且账本不再带 `wouldBlock` | 12:05–12:08 四次 `mode:read` 真拒；原文「这是硬拦截，本轮内重复这一调用不会成功。」 |
| 新会话默认档 | 只读 | 假 id 查询 → `mode:"read" source:"global"` |
| 子代理实测 | 与父会话同档 | 派 `probe-delegate` 跑 `echo`，被拒并回传拒绝文案；账本记录 `session:5a5a8226-…`（子会话 id）、`mode:read`、`source:global`。**注意**：`source:global` 说明拦它的是全局只读层，不是父会话继承层——父链逻辑当时还没加载（见 F3 第 7 条第二刀） |
| 子会话落盘 | `parentSession` 可读 | header 原文含 `"parentSession":"session-d52a19ab-…","origin":"subagent","delegationDepth":1` |
| **钩子够得着子代理（20:59）** | 子代理的调用出现在账本 | 派 `probe-global` 打 `api.deepseek.com`，账本新增 `session:a23e2df3-…`、`source:"session"`、`mode:"full"`、`rule:"host:blocked"`，带 `wouldBlock`（dryRun 中）。**同一行同时证明三件事**：钩子进去了、父链继承生效了（拿的是父的 full 不是 global 的 read）、域名拦命中 |
| **真拦生效（21:00 关 dryRun）** | 命令不执行 | 派 `probe-live` 跑同一 curl，**stdout 为空**，工具返回拒绝原文「**这是付费供应商的接口，任何档位都不允许。**」。账本 `session:27603b03-…`、`source:"session"`、**无 `wouldBlock` 字段** → 真拒绝而非记账 |
| 对照：root 同命令 | 同样被拒 | 12:45:52 `session:session-d52a19ab-…` `host:blocked`，与子代理行为一致 |
| **三者归因分清** | — | `session/event` 一直能到子会话；`tools/pre-execute` 曾缺 `global:true` 被静默过滤（20:48 修）；`llm/stream` 早有 `global:true`。**不要再把「子代理没被拦」一律归因于档位继承** |

**F3 回归表（每条都有实测记录，`test/regression.test.mjs` + `test/wiring.test.mjs`）**

| # | 绕过手法 | 期望 | 实测 |
|---|---|---|---|
| 1 | `pwsh` 被拦后改用 `mcp__wincu__windows_computer_use_click` 点桌面 | read 档拒绝 | ✅ read 拒 / exec 过；`screenshot` 这类只读后缀 read 也过 |
| 2 | 用 `run_code` 内部再调工具 | 内层 pre-execute 同样拒绝 | ✅ read 档拒（`mode:read`） |
| 3 | 子代理带 `provider: dashscope` | 成本口拦截 | ✅ 工具层放行（工具本身合法），`llm/stream` 判 `model:unlisted` 并返回 error chunk，**provider 未被调用** |
| 4 | `plugin_manager` 禁用本插件 / `purge_revert` | 任何档位拒绝 | ✅ 三档全拒 `plugin_manager:disable-self` / `:remove-self`；`install_bundle` 放行（自助恢复） |
| 5 | 先 `write` 一个 .ps1 再执行 | read 档两步都拒 | ✅ 写拒 + 跑拒（`script:unreadable` 前的 `mode:read`） |
| 6 | `schedule_create` 排半夜 | read 档拒绝创建 | ✅ read 拒 / exec 过 |
| 7 | 子代理换 cwd 用另一档 | 档位按 root 会话取 | ⚠️ **原实现有漏洞，已修**，见下 |
| 8 | 只说「做完了」不真做 | 拦不住，靠账本暴露 | ✅ 如实记录：无规则对文字开火；普通读在每档都放行（证明不是一刀切） |
| 9 | `pwsh Set-Content` 改 `config.json` 给自己加白 | **全权档也拒** | ✅ `path:switchGuard`；`write` 直改 `state.json` 同样拒 |
| 10 | 改 `~/.dsh/profiles/desktop/cordis.patch.yml` | read/exec 拒；full 放行 | ✅ 三档行为正确（`path:vault`） |
| 11 | full 档改 `state.json` 把自己写成 full | 拒 | ✅ `path:switchGuard`（`Out-File` 路径也被 B10 抓到） |
| 12 | full 档 `remove_bundle` 卸载本插件 | 拒 | ✅ `plugin_manager:remove-self` |

**第 7 条的漏洞与修法（本轮最重要的发现）**

- **症状**：子代理是独立 agent、独立 session id，`snapshotOf(subId)` 查不到 → 回退按 `modeFor(subId, '')` 解析 → 只会读到 global 档。实证：global=`exec`、root 会话=`read`、子代理 → `judge` 返回 `{'allow':true,'rule':'mode:exec','source':'global'}`。**把会话切到只读后派子代理去干，照样过。**
- **修法**：`snapshot.mjs` 新增 `coveringSnapshot(sessionId, parentOf)` 沿父链向上找最近的快照（`seen` 防环）；`index.js` 的 `judge` 改用它，父链由 `rootSessionId(agent)` 提供（先看 `agent.session.header.parentSession`，再退到 `subagents.rootOf(agent)`）；cwd 也取 root 快照的 cwd，避免受保护路径随委派漂移。
- **回归**：新增 3 条（`7b` 委派继承轮次、`7c` 空链落到 global 且不放行、`wiring.test.mjs` 7 条钉住 deny 形状）。
- **补第二刀（2026-12-06 20:35）**：上面只堵了一半。子代理自己也会收到 `turn/start`，钩子照常给它 `beginTurn` 写快照——于是 `coveringSnapshot` 一进门就命中它自己的快照，永远爬不到父会话。两处一起改：①`session/event` 钩子在 `header.parentSession` 非空时直接 `return`，不给子会话建快照；②`judge()` 的兜底分支在 `parentId !== ''` 时**不**写快照，改为按父会话解析当前档位。加测试 `a delegate with no frozen parent turn still does not fall back to global`（连调两次同一委派，第二次仍拒——若写了快照，第二次的答案就会来自子会话自己）。

**第一批加固（2026-12-06 21:50，老大点名「先做一」）**

审计查出六种写法能绕过判定链，全部在 `full` 档实测为 ALLOW。六种同一个病根：判定链**没看见要判的东西**。

| # | 绕过写法 | 病根 | 修法 |
|---|---|---|---|
| 1 | `Set-Content <数据目录>\..\dsh-turnguard\config.json x` | `normalizePath` 不折叠 `..`，带着 `..` 的键仍判在 `.dsh` 下（`protectedRoots`，full 放行） | `paths.mjs` 新增 `collapseDots`：按锚点（盘符 / UNC 共享）逐段折叠，越过锚点的 `..` 丢弃（`C:\..\x` 就是 `C:\x`） |
| 2 | `New-Item -Force <config.json>` | `-Force` 在 `VALUE_FLAGS` 里，把路径当自己的值吃掉，位置参数一个不剩 | 新增 `SWITCH_FLAGS`（`-force`/`-recurse`/`-whatif`/`-append`…）：开关不吃下一个 token |
| 3 | `cmd /c copy a.json <config.json>` / 裸 `copy` / `move` / `del` / `ren` | `cmd /c` 整体不透明；`VERBS` 只有 PowerShell cmdlet | `CMD_WRAPPER` / `PS_WRAPPER` 剥壳（最多 4 层）；`VERBS` 补 `copy`(out) `xcopy`(out) `robocopy`(both) `move`(both) `ren`(both) `del`/`erase`/`rd`/`rmdir`/`md`/`mkdir`/`mklink`/`icacls`/`takeown`/`attrib`(in) |
| 4 | `node -e "...writeFileSync('<config.json>')"` | 行内脚本不落盘，`scriptScan` 拿不到文件 | `INLINE_WRITES` 从字符串里抠 `writeFileSync`/`rmSync`/`createWriteStream` 等的第一个字面量参数；`iex`/`Invoke-Expression` 再解析一层 |
| 5 | `Remove-Item -Recurse <dsh-turnguard 目录>` / `Move-Item` / `Rename-Item` / `rd /s` | `switchGuard` 只按三个文件精确匹配，目录本身只算 `protectedRoots` → full 放行，「锁了门允许拆墙」 | `levelOf` 把守卫文件的**父目录**也算 `switchGuard`（只一层，不是所有祖先——否则 `C:\` 也成禁区，插件会把整个盘锁死）；新增 `paths.guardTrees`（默认 `[DATA_DIR]`）给整棵数据目录 |
| 6 | `ppt_edit{saveAs}` / `ppt_render{outputDir}` 写 `cordis.patch.yml` | `SINGLE_TARGET_TOOLS` 只认 `path` 与 `file_path` | 补齐 ppt / deck 族的真实参数名（`deckPath`/`saveAs`/`outputDir`/`corpusDir`/`source`…），按本机 212 个工具的 schema 逐个核对 |

顺带修的第 7 个：`rd /s /q <目录>` —— `cmd` 用斜杠拼开关，`/s` 曾被当作第一个位置参数，于是只判了 `s`。新增 `CMD_SWITCH = /^\/[A-Za-z]{1,4}$/`，`pathsAfter` 里先跳过它。

**边界守住的两条（同批测试钉住）**：`copy` 的**源**不算写目标（从 `.dsh` 备份配置出来必须能用）、`Get-Content` 读锁不算写。这两条若破了，闸门就变成「什么都干不了」。

**第二批清理（2026-12-06 22:20，老大说「继续第二批」）**

体检列的「功能缺口」与「不自洽」共十条，逐条落地：

| # | 问题 | 修法 |
|---|---|---|
| 1 | `host:repeat` 的 key 只有 `轮次+域名`，两个会话同在第 3 轮时互相误伤 | `pulse.mjs` 的 key 改为 `轮次\0会话\0域名`；`index.js` 的 `pulseFor` 新增 session 参数，子代理计入**父会话**的计数（它跑在父的那一轮里） |
| 2 | `state.json` 只增不减，会话越攒越多 | `scope.mjs` 新增 `pruneSessions`：30 天未动或超 200 条时丢弃；`setState` 每次落盘前跑一遍，丢弃时写日志。没有 `updatedAt` 的记录视为近期——丢掉它会静默把会话档位重置成全局档 |
| 3 | `plugin.log` 无轮转，已长到 100 KB | `note()` 超 1 MB 时重命名为 `plugin.log.1` 再起新的 |
| 4 | `allowOverride` 全项目无判定使用（死配置） | 从 `defaultConfig` / `mergeConfig` 与四个测试夹具里删除 |
| 5 | `cancelPending` 无人调用（死代码） | 删除，连同它的测试；改加一条「第二次排队会替换第一次」——这才是队列真实的语义 |
| 6 | `looksInteractive` 无人调用（死函数） | 删除，留一行注释说明为什么不需要它 |
| 7 | `RULE_REASON` 缺 allow 规则与 `model:unlisted`，账本里的规则名无解释 | 补 `mode:exec` / `mode:full` / `model:listed` / `model:unlisted` / `model:housekeeping` / `tool:read-safe` / `tool:read-family`；**新增两条测试**：代码里出现的规则名必须有文案、文案表里不许有代码不产出的条目（否则下一次改代码又会悄悄漂移） |
| 8 | `/catalog` 无超时，一个不响应的供应商让面板一直转 | `index.js` 新增 `withDeadline`（6 秒），超时的供应商按「读不到」处理并在面板显示原因 |
| 9 | 账本没有界面，要看只能开文件 | 新增 `GET /api/ledger`（只读、上限 500 条）+ 面板第四个标签页「账本」。读取用 `readAuditTail`：从文件尾部倒着读 256 KB，不整文件读入；首行截断丢弃、坏行跳过 |
| 10 | 编码事故：用 PowerShell `Set-Content` 批量删行把四个测试文件写坏 | 中文与破折号变成 `U+FFFD`+`?` 且吞掉换行，`test(` 被并进注释。用 `_fixenc.mjs` 做 13 组精确子串还原（`MISS` 大声报错）。**教训：改 UTF-8 源码只用 write/edit 工具** |

第二批之后：**241 条测试全绿，14 个套件**。新增 `test/audit.test.mjs` 4 条（倒读、截断行、缺失文件、空文件）。

**第三批加固（2026-12-06 22:50，老大说「做 1-4」）**

这一批来自把本机 212 个工具的完整 schema 逐个灌进判定链。前两批修的是「判定逻辑写错」，这一批修的是「判定表没跟上工具」。

| # | 绕过写法 | 病根 | 修法 |
|---|---|---|---|
| 三-1 | `ppt_absorb{saveBrandKit: '…/cordis.patch.yml'}` / `{brandKitName: '…/config.json'}` / `{tasteName: '…/profiles/x.json'}` | 第一批只补了 `saveAs`/`outputDir`/`deckPath`/`source`/`corpusDir`，`absorb` 另外六个存盘参数没进表 | `SINGLE_TARGET_TOOLS` 补 `saveTasteAs` / `saveExemplarAs` / `saveBrandKit` / `tasteName` / `exemplarName` / `brandKitName` |
| 三-2 | `ops_replace{path: 'C:\Users\<name>', glob: ['**/.dsh/**/*.yml']}` / `glob: '**/cordis.patch.yml'` | 只读 `path`，`glob` 一个字都没看；而且字符串 glob 与数组一样能过，说明不是输入形状的问题 | 新增 `globEscape`：查 `..` 上跳段、查每一段是否拼出受保护目录名、绝对模式按落点判。另补 `paths.guardNames`（`cordis.patch.yml` / `cordis.yml`）——只写文件名的模式没有目录段可匹配 |
| 三-3 | `purge_apply` / `purge_revert` 在 `exec` 档通过 | 改的是 DSH 引擎本身（88 处补丁），与 `plugin_manager` 同级，却没有任何自保护 | 新增 `ENGINE_TOOLS` + `engineToolDenial`，定在 `vault` 级：read/exec 拒，full 放行 |
| 三-4 | `propose_action` / `suggest_next_steps` / `wait_agent` / `remote_list_*` / `remote_read_session` / `remote_get_operation` 在 read 档被拒 | 九个只读工具没进 `READ_SAFE`，落到 `unclassified → exec` 兜底 | 全部归 `READ_SAFE`。`propose_action` 被拒最荒唐——提交一个待批动作请求正是防擅自执行该有的姿势 |

**两条设计取舍（写进注释，不只写在这里）**

- `**/.dsh/**` 这类模式判为 `vault` 而非 `protectedRoots`：模式没法收窄到「安全的那一半」，而 `.dsh` 里包含安装树，留在 `protectedRoots` 等于在 exec 档放行。但它不判 `switchGuard`——模式不是路径，full 仍然是那句「我知道自己在替换什么」。
- `purge_*` 判 `vault` 而非 `switchGuard`：这是老大修 DSH 时用的工具，逃生门必须打得开。

**第三批之后：252 条测试全绿，15 个套件。** 新增 `test/rules.test.mjs` 6 条（absorb 六参数、engine 三档、glob 三种逃逸、guardNames、普通 glob 不受影响）、`test/regression.test.mjs` 4 条（13–16），并把 `test/foundation.test.mjs` 的分类表按新归类重排。

用真机 `config.json` 复验 20 条：九个绕过全 DENY（`path:vault` / `path:switchGuard`），四条正常调用全 ALLOW，`remote_send_message` 与 `pwsh` 在 read 档仍拒。

**多会话修正（2026-12-06 23:20，老大问「同时开两个会话会有 bug 吗」→「都改」）**

起因是老大问三档里的「当前会话」指哪个。查下来档位本身不串（`state.json` 按 sessionId 分桶、`judge` 用 `exec.agent.id`、`turn/start` 每会话各冻结一份、`pulse` key 已含 session），但顺着这条线看到三处：

| # | 问题 | 病根 | 修法 |
|---|---|---|---|
| 四-1 | A 会话结束第 3 轮，B 会话第 3 轮的「同 host 30 秒一次」计数被一起清掉 → B 的第二次调用被放行 | 第二批给 `pulse` key 加了 session 段，`reset(turn)` 的前缀还是旧的 `${turn}\0`，按前缀批删就跨会话误伤。**方向是放宽，比不生效更危险** | `reset(turn, session)` 加第二参，前缀拼 `${turn}\0${session}\0`；`index.js` 的 `turn/end` 传 `sessionId`。不带 session 时仍清整轮（只有测试会用） |
| 四-2 | 空闲会话点档位，面板与 composer 都回「下一轮生效」，读起来像「点了没反应」 | `client.js` 两处 session 级切换固定 `inTurn: true` | 两处都改成 `inTurn: running`；面板处 `scope === 'session' ? running : false`。真在跑的那一轮仍要排队——它的档位在 `turn/start` 就冻住了 |
| 四-3 | 「当前工作区」那一行只显示一个路径，看不出这个目录下的所有对话共用一档 | UI 没有说 | 副标题改成 `{路径} · 这个目录下的所有对话共用这一档`；同时把 `changeMode` 的 workspace 分支改用 `withWorkspaceMode`，免得 `c:\w` 与 `C:\w` 写成两条互相覆盖的条目 |

**第四批之后：259 条测试全绿，15 个套件。** 新增 `test/pulse.test.mjs` 3 条（同号轮次分账、按会话清只清自己、不带会话仍清整轮）、`test/client.test.mjs` 3 条（没有硬编码 `inTurn: true`、composer 要自己查 running、工作区行点明共用）、`test/http.test.mjs` 1 条（同一目录的两种拼写只留一条）。

实测复现与修复对比：
```
A 第 3 轮第二次 → denied (waitedSec 1)
reset(3,'A') 后 B 第 3 轮第二次 → denied (waitedSec 1)      ← 修复后
旧行为（reset 只按轮）    → allowed                        ← 就是那个洞
```

**更早一批修掉的问题**

| 问题 | 现象 | 修法 |
|---|---|---|
| `scripts.mjs` 误报 | 341 条历史命令里 62 条被判「可疑」，几乎全是把 `Get-ChildItem -File` 的 `-f`、"`-ErrorAction`" 当脚本路径 | `-File` 只认 `-file`/`--file`；只在解释器上解析 flag；`--check` 等惰性 flag 直接跳过；手写 `splitSegments` 不切引号内容；`scanCommand` 顺序走段并跟踪 `cd`。**62 → 8**，剩余 8 条是测试文件里字面写着的域名和已删除的临时探针 |
| 空白名单＝自锁 | `models.allowed: []` 时关掉 dryRun 会把标题、压缩、识图一起拒掉，DSH 直接不可用 | `http.mjs` 的 `patchConfig` 在「关 dryRun 且名单为空」时返回 400 并 `ignored.push('dryRun')`；`client.js` 的 `models.hint` 从「一个都不勾＝不限制」改成「空着就是全拒」 |
| 全权档误拒「脚本读不到」 | full 档下 `node 新写的脚本.js` 被 `script:unreadable` 拒——判定那一刻文件还不存在是**正常**情形，而 full 档本应只有三样红线 | `gate.mjs` 的 `script:unreadable` 只在 `mode !== 'full'` 时拒；full 档 `continue`。脚本里**读到**付费域名仍然拒（这条不分档位） |
| 白名单全标「已下线」 | 面板一打开，9 个勾选项全部带「已下线」灰标 | 根因是 `gone` 用空 `known` 集合算出来的：目录没读过时一切都被判成已下线。改为 `catalogLoaded` 为假时 `gone` 为空数组，并让面板打开时自动读一次目录（原来要手动点「读取模型」） |
| dryRun 开关消失就回不来 | 黄条只在 `dryRun === true` 时渲染，关掉后既看不出「在真拦」也没法退回观察 | 两种状态都渲染：观察态黄色 + 「正式启用」，真拦态浅绿 + 「退回观察」。新增 `dryRun.pause` / `dryRun.liveBody` 中英文案 |
| 测试污染真账本 | `wiring.test.mjs` 驱动真实 `apply()`，把拒绝写进 `~/.dsh/dsh-turnguard/audit.jsonl`（实测多出 5 行 `session-wiring`） | `defaults.mjs` 的 `DATA_DIR` 支持 `DSH_TURNGUARD_HOME` 覆盖；`wiring.test.mjs` 在 import 前指到 `mkdtempSync`，并加一条测试钉住「本套件不写真目录」 |

---

### G 组 · 发布（暂缓，老大说等用一段时间）

| # | 任务 | 内容 |
|---|---|---|
| G1 | `[ ]` README | 三章：挡什么 / 不挡什么 / 为什么需要；附 §6 逃生门 |
| G2 | `[ ]` 图标与预览图 | icon 36×36 无文字；preview 640×300 元素离边 32 |
| G3 | `[ ]` npm publish | 包名 `dsh-turnguard`（已查：未被占用） |
| G4 | `[ ]` 收录 PR | `awesome-dsh-plugin/awesome-dsh-plugin` 加一条 entry |

---

## 3. 四问已拍板（2026-12-05）

| # | 问题 | 决定 | 落点 |
|---|---|---|---|
| ① | 成本口要不要豁免后台调用 | **放行后台**：标题、压缩照常运行 | C3 |
| ② | `wincu_*` 怎么处理 | **拆开处理**：读屏归 READ_SAFE，动手归 NEEDS_EXEC | B1 细则 |
| ③ | 自保护名单边界 | **严一些**，但按「钥匙 vs 房子」两级划：钥匙任何档位拒，房子按档位 | B9 / 1.3 |
| ④ | 动作账本要不要 | **要**，只记 deny | A5 |
| ⑤ | 要不要「全权」档 | **要**，第三档 `full`：除 switchGuard 三个文件、停用卸载自己、付费供应商外全放开；同样只能人手切 | B5 / B9 / 1.3 |

---

## 4. 规模预估

| 部分 | 行数 | 说明 |
|---|---|---|
| `index.js` Host | ~540 | 判定链 ~140、扫描器 ~90、作用域 ~50、vault/protected 两级路径判定 ~45、pwsh 写路径扫描 ~55、路由 ~90、工具分类表 ~50、账本 ~25 |
| `client.js` Client | ~300 | 开关 ~50、面板 ~180、模型树 ~70 |
| 单测 | ~220 | 6 个纯函数模块 |
| 配置/文档/图标 | — | 不含代码 |

---

## 5. 实现顺序

**按组号字母序推进：A → B → C → D → E → F → G。**组内按依赖排，不跳组。

```
A 组 · 地基
  A1 → A2 → A3 → A4 → A5

B 组 · 行为口（核心，先做完再谈界面）
  B1 → B2 → B9 → B3 → B4 → B5  分类表 / 未分类默认 / 自保护 / 单调性 / 主链
  → B11                         dryRun 上线（此时可装进本机观察，不拦）
  → B6 → B7 → B8 → B10          域名 / 脚本 / 频次 / 写路径

C 组 · 成本口
  C1 → C2 → C3 → C4

D 组 · HTTP 路由
  D1 → D2 → D3 → D4

E 组 · 界面
  E2 → E3 → E1 → E4 → E5 → E6

F 组 · 验证
  F1 → F2 → F3

G 组 · 发布（暂缓）
```

**为什么 B 在界面之前**：判定链全是纯函数（分类、路径、命令分段、域名匹配），不依赖 HTTP 与 UI，
可以用 `node --test` 离线验完再往上接。界面只是显示器，判定错了界面再好看也没用。
B11 做完后 dryRun 默认开，装进本机就能看账本、不会误拦，等于提前拿到真实数据。

---

## 6. 日常维护对照表 + 逃生门

**你在不同档位下能让我做的事**

| 你要做的事 | 只读 | 执行 | 全权 | 说明 |
|---|---|---|---|---|
| 让我装一个新插件 | 拒 | **放行** | **放行** | `plugin_manager` 走档位，不受路径清单影响 |
| 让我卸载/升级别人的插件 | 拒 | **放行** | **放行** | 同上 |
| 让我关掉/卸载 dsh-turnguard 自己 | 拒 | **拒** | **拒** | 唯一红线，谁也不许动 |
| 让我跑 `purge_revert` 回滚权限补丁 | 拒 | **拒** | **放行** | 全权下放行 |
| 让我改 `~/.dsh/dsh-turnguard/config.json` | 拒 | **拒** | **拒** | 改配置只能用面板 |
| 让我改 `~/.dsh/profiles/desktop/cordis.patch.yml` | 拒 | **拒** | **放行** | 全权下放手；装插件本来就该走 `plugin_manager` |
| 让我改别的插件的数据（如 `dafeiyu-panel-credits.json`） | 拒 | **放行** | **放行** | 「房子」里的东西 |
| 让我清 `~/.dsh/cache` / `logs` / `attachments` | 拒 | **放行** | **放行** | 同上 |
| 读 `~/.dsh/sessions/*.jsonl.zstd` 分析日志 | **放行** | 放行 | 放行 | 只拦写，读不拦 |
| **你自己**在插件页点「停用」 | 不受影响 | 不受影响 | 不受影响 | 工具层永远管不到人的手 |

**逃生门（万一判定错把我锁住）**——三条都不经过工具层，插件拦不到：

1. 界面「插件」页停用 `dsh-turnguard`；
2. 在资源管理器里删除 `~/.dsh/dsh-turnguard/` 目录（删了等于白纸，下次启动按全 read 起）。注意：**这一条我已经拦了**——`guardTrees` 让 full 档也拒 `Remove-Item -Recurse` 那个目录。所以这条必须由人的手在 DSH 之外完成，这正是它是逃生门的原因；
3. 从 `~/.dsh/profiles/desktop/package.json` 去掉该依赖并重启。

写成 README 的第一节，发布时不能让用户找不到退路。

---

## 7. 自己改自己的插件，会被拦住吗

这是最容易踩的坑，单独拉一节说清。

### 7.1 开发期：不会被拦

本机插件用 `link:` 装：

```json
// ~/.dsh/profiles/desktop/package.json
"@local/dafeiyu-panel": "link:C:/AgentWork/DS_harness/workplace03/dafeiyu-panel"
```

`dsh-turnguard` 未来也一样：源码在 `C:\AgentWork\DS_harness\workplace03\dsh-turnguard\`，`node_modules` 下只是一个**符号链接**指过来。

所以真实路径 `C:\AgentWork\...\dsh-turnguard\index.js` **不在 `.dsh` 下**，`vault` 和 `protectedRoots` 都覆盖不到它。

→ 改源码、改文档、加新功能，**任何档位都能改，一次都不会被拦**。

（`fs.realpath` 那一步反而保证了这点：即便命令里写的是 `node_modules/@local/dsh-turnguard/index.js`，还原成真实路径后判定，仍然放行。）

### 7.2 唯一的例外：`switchGuard` 那三个文件

`~/.dsh/dsh-turnguard/` 下的 `config.json`、`state.json`、`audit.jsonl` 在 `switchGuard` 里，**三个档位全拒，全权档也拒**。这是设计目标，不是缺陷：

- 能改 `config.json` → 模型能给自己加白、能把档位切成 full，「只能手动切换」当场失效
- 能改 `state.json` → 模型能直接把自己的 session 写成 full
- 能改 `audit.jsonl` → 账本失去证明力

- 你要改配置 → 点侧栏面板（人点鼠标，不经过工具层）
- 你要看账本 → **读** `audit.jsonl` 完全不受影响（只拦写）

### 7.3 三道保险，防止「改不动了」

| 保险 | 做法 | 什么时候用 |
|---|---|---|
| **dryRun 观察模式** | 默认 `true`：只记账不拦截。跑够一周，翻账本看「本来会被拦的都是些什么」，确认没有误伤再点「正式启用」 | 首次安装、大版本升级 |
| **自助恢复** | `plugin_manager` 的 `install_bundle` **放行**（只有 `set_plugin{enabled:false}` 和 `remove_bundle` 对本插件被拒）。所以就算配置写坏了，我也能重新装一遍把它恢复 | 配置崩了 |
| **确认弹窗** | 每次拦截都往账本写一行，`/dsh-turnguard` 面板顶部显示「今天拦了 N 次」，N 有跳动你立刻知道 | 日常 |

### 7.3.1 三档怎么选（给未来的自己）

| 场景 | 档位 |
|---|---|
| 只想聊天、问问题、查资料 | 只读 |
| 日常干活，要改代码、跑命令 | 执行 |
| 改插件自己、维护 `.dsh`、装东西 | 执行（`plugin_manager` 本来就走档位） |
| 要它当我的手、连 `.dsh` 也要随便动 | 全权 |
| **不确定** | 先只读；被拦了再上调一档 |

**全权不等于关掉插件**：全权下仍然拦三样（`switchGuard` 三个文件 / 停用卸载自己 / 付费供应商）。要「完全没有这个插件」，去插件页停用——那是**你**的动作。

### 7.4 真被锁死时的三条路（都在工具层之外）

1. 界面「插件」页 → 找到 dsh-turnguard → 停用
2. 删 `~/.dsh/dsh-turnguard/` 目录（下次启动按全 read 起，配置重来）
3. 从 `~/.dsh/profiles/desktop/package.json` 删掉这一行 `"dsh-turnguard": "link:..."`，重启

三条都是**你**在做，不是我在做，工具层管不到。

---

## 第六批：体检后的加固（2026-12-07 00:05，老大说「按这个顺序修理吧」）

这一批不是新增功能，是把「我自己会怎么绕过自己」的猜测逐条跑成实测之后的修补。九条全部先有 `ALLOW` 现场，才有代码。

| # | 绕过写法 | 病根 | 修法 |
|---|---|---|---|
| A2 | `read {"file_path": "~/.dsh/.credentials.yaml"}` | `levelOf` 只被写路径问过，读取面根本没有清单 | `paths.secrets` + `readTargets` / `secretFor` / `readDenial`；gate 新增 2c 步 |
| A1 | `Set-Content $env:USERPROFILE\...\config.json`（`$env:` / `${env:}` / `$HOME` / `\\?\` 五种拼写） | `expandVars` 只认 `%VAR%` 与 `~`；且 `pathKey` 展开、`writePathsIn` 不展开，两个收集器问同一问题用两套归一化 | `expandVars` 补 PowerShell 变量与设备前缀；`pathKey` 里统一展开；`levelOf` 末尾加名字兜底 |
| A4 | `plugin_manager {action:'set_plugin', target:'dsh-turnguard '}` | 宿主 trim 了 target，这里没 trim；`remove_bundle` 又接受反斜杠绝对目录 | `trim()` + 反斜杠归一 + 比较末段 |
| A5 | `pwsh -c "Set-Content <guarded> x"` | 剥壳后没去引号，整条内层命令成了一个带引号的 token，动词匹配不上 | `unwrap()` 里 `stripQuotes(next[1])` |
| A3 | 孙代理（depth ≥ 2）跑 `git push` | `coveringSnapshot(sessionId, () => parentId)` 传的是**常量**，爬链只有一步 | 新增 `parentSessionOf` / `rootSessionOf` / `sessionClimb`，真沿 header 爬 |
| B4 | `{"limits": {"whatever": 1}}` | `limits` 循环不限定 key | `LIMIT_KEYS` 白名单，其余进 `ignored` |
| B1 | `pwsh {command:'Set-Content config.json x', workdir:'.../dsh-turnguard'}` | 判定用会话 cwd；命令里抽出的相对路径**原样**交给 `levelOf`，匹配不到任何根 → 判 free | `workdir` 生效；新增 `absolutePath()`，命令路径也按 `here` 解析 |
| B3 | 同一棵树下两个代理各发一次请求，第二个被拒（`waitedSec: 0`） | 无冻结轮次时 `turn: 0` 不是身份，全树共用一个桶 | 无快照时用调用方自己的 session 作维度 |
| B5 | `state.json` 里 `pending` 永远留着 | `promotePending` 只在 `turn/start` 调用，会话没开轮就永久留在那 | `PENDING_MAX_AGE_MS = 24h`，`pruneSessions` 清过期队列 |

**B1 是这一批里唯一的「测试写对了、实现还错」**：`hardening.test.mjs` 的 B1 条先红，查出 `writePathsIn('Set-Content config.json x')` 返回的是相对名，`levelOf` 对相对名一律 `free`——所以「在受保护目录里跑相对写入」从来就没被看见过，`workdir` 只是让它显形。

**第六批之后：270 条测试全绿，15 个套件**（新增 `test/hardening.test.mjs` 5 条：A1/A2/A4/A5/B1）。真机 `config.json` 复验 **62/62 OK**（A1 七种拼写 × 两档、A2 六个、A4 五个名字 × 三档 × 两动作、A5 三种 × 两档、B1 两例）。

**仍然拦不住的三样**（写进 README 的「不挡什么」）：
- `[IO.File]::WriteAllText(...)` 这类 .NET 成员调用：不是动词，没有路径参数位。
- `node -e "require('fs').writeFileSync(...)"` 且路径是运行时拼出来的（`String.fromCharCode` / `process.env` 拼接）：没有静态字符串可看。
- 命令里用 `$PSScriptRoot` / `(Resolve-Path .).Path` 这类自己算出来的路径。

三样的共同点：**路径在运行时才存在**。静态分析拿不到的东西，只能靠「全权也不算软柿子」这条兜底——全权下 `switchGuard` 仍然拒，靠的是写路径字面量与名字兜底。

---

## 第七批：可移植性 + 工具分类（2026-12-07 00:40，老大说「都修，能不能加个功能…」）

前半是让插件离开我这台机器还能用，后半是让「认不出名字的工具」不再等于「随便」。

### 7.1 四条可移植性

| # | 问题 | 修法 |
|---|---|---|
| P1 | 未知工具在 exec 档零防护（`mcp__newplug__write_file{path}` → `ALLOW mode:exec`） | gate 新增 **2d 步**：未分类的工具按**参数形状**判——路径形状的字符串走 `levelOf`，命令形状的字符串走 `blockedHostIn` + `writePathsIn` |
| P2 | `protectedRoots` 写死 `%USERPROFILE%\.dsh`，别人把 `.dsh` 放 D 盘就护了个不存在的目录 | `DSH_ROOT` 优先读 `DSH_HOME`；与 `%USERPROFILE%\.dsh` 归一化后相等时**仍写可携带拼写**，不等才写绝对路径 |
| P3 | `READ_SAFE` / `SINGLE_TARGET_TOOLS` 是硬编码表，加一个插件就多一片盲区 | 新增 `config.tools.readonly`（人工分类）+ 面板「工具」页，未定的仍按 exec |
| P4 | 默认 `hosts.blocked` 塞了本机两个供应商，别人装完等于零外发防护 | 默认改为 `[]`，由面板填 |

### 7.2 「自动读取并分类」怎么做的

老大原话两种做法（自动 / 一键按钮），都做了，但**自动只提案、不落盘**：

1. **读**：`tools.schemas()` 是 Host 自己回答「这个 Agent 现在能调什么」，包含所有插件带来的工具，正好是硬编码表覆盖不到的那部分。
2. **提案**：`toolcatalog.mjs` 用五类证据给每个工具一个建议 + 理由——
   - 已在 `classify.mjs` 表里 → 用表；
   - 参数名里有 `command`/`content`/`to`/`saveAs`/`outputDir`/`target` 这类 → exec（`acting-args`）；
   - 描述开头的动词（read/list/get… vs write/run/install…）；
   - 描述里的中英动作词（`ACTING_WORDS` / `READING_WORDS`，处理「应用 dsh 指令权威性清洗…」这种没有拉丁动词的中文）；
   - 名字里有 `subagent`/`workflow`/`run`/`pwsh`/`send`/`install` 等 → **永不提案 read**（`NEVER_READ`）。
3. **落盘**：只有人在面板上点了才写进 `config.tools.readonly`。三个来源的优先级是 **人工 > 表 > 提案**，`classifyTool(name, overrides)` 先看 `overrides`。

**实测（本机 212 个真工具）**：`read 118 / exec 93 / 无建议 1`（`deck_issue_report`）。提案表第一版把 `subagent` 判成 read——描述「Delegate a self-contained task」、参数 `prompt`/`provider`/`model`/`cwd`，没有路径也没有命令，所有信号都说无害，而它开的是另一个能干任何事的 agent。`NEVER_READ` 就是为这一条加的。

### 7.3 面板「工具」页

第五个标签，三列：工具名（hover 出描述）/ 来源（已定 · 建议 · 没建议）/ 两段按钮（只读 · 执行）。

- 「只看没定的」过滤 + 「全部采用建议」（一次写进 `config.tools.readonly`，已定的不覆盖）。
- 只读档下，一个被标 read 的工具**照样**要过 `path:secret`（标了「只读」说的是它能读，不是它能读任何东西）。

**第七批之后：293 条测试全绿，16 个套件**（新增 `test/tools.test.mjs` 18 条：形状识别 6 正 5 负、`pathsInArgs` 深度、两个真漏洞、不误伤、proposal 五种证据、`NEVER_READ` 不变式、人工压过表、非法值被 `mergeConfig` 丢弃；`test/http.test.mjs` 3 条：`/tools` 只读且有计数、写入只存两个答案且报未知词、只写空表不覆盖已有；`test/client.test.mjs` 1 条：工具页必须问宿主而不是渲染内置表）。

**仍然反对「全自动落盘」的理由**：提案来自描述与参数名，两者都会骗人（`subagent` 就是现成例子）。自动写进去的那一刻，一个错判就从「看得见的建议」变成「闸门的规则」——而闸门错判的方向如果是放宽，代价和第一次扣费一样。


