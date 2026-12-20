/**
 * Which tools may run when the gate is set to `read`.
 *
 * The list is deliberately a *positive* one. A tool this file has never heard of
 * is treated as `exec`, so a plugin installed tomorrow is refused in `read` mode
 * without anyone editing this file. Getting that direction wrong is how a gate
 * becomes decorative.
 *
 * Four kinds of entry:
 *
 *   READ_SAFE        exact names that only read something
 *   READ_PREFIXES    name families whose read members share a prefix
 *   EXEC_FAMILIES    prefixes where *every* member acts, and the read-looking
 *                    ones are excluded by name in EXEC_EXCEPTIONS
 *   everything else  exec
 */

/**
 * Tools that cannot change the disk, spend money, or move a pointer.
 *
 * Judgement calls worth knowing about:
 *   - `todo_write`, `compress`, `create_goal` change session bookkeeping, not the
 *     world. They stay here so that planning still works in `read`.
 *   - `web_search` / `web_fetch` / `research` reach the network through DSH's own
 *     providers and never touch a paid account of ours, so they stay here.
 *   - `vision_*` analysers read a picture and write nothing. `vision_present` and
 *     `vision_html_screenshot` do act (they open a window / launch Chrome) and are
 *     therefore not on this list.
 *   - `ops_result` pages an existing reference; `ops_stat`/`ops_diff`/`ops_*read*`
 *     only inspect.
 */
export const READ_SAFE = new Set([
  // Filesystem and search
  'read',
  'read_image',
  'glob',
  'grep',
  'ops_glob',
  'ops_grep',
  'ops_inspect_local_file',
  'ops_read_docx',
  'ops_read_files',
  'ops_read_pdf',
  'ops_read_table',
  'ops_diff',
  'ops_stat',
  'ops_status',
  'ops_result',
  'ops_discover_tools',

  // Web and lookups
  'web_search',
  'web_fetch',
  'advanced_search',
  'multi_search',
  'platform_search',
  'video_search',
  'domain_search',
  'research',
  'cache_search',
  'free_search_test',
  'weather',

  // Session bookkeeping (no disk, no money, no pointer)
  'todo_write',
  'compress',
  'decompress',
  'search_context',
  'acp_status',
  'acp_cache',
  'acp_read_original_image',
  'get_goal',
  'create_goal',
  'job_list',
  'job_output',
  'list_agents',
  'list_subagent_models',
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
  // Querying the session log. These read transcripts that already exist on disk and
  // return text; nothing is executed and nothing is written. They were missing from
  // the tables until 2026-12-07, which meant read mode refused the one kind of tool
  // whose entire purpose is looking things up.
  'session_search',
  'session_trace',
  'session_event_read',
  'session_event_search',
  'session_event_trace',
  'skill',
  'load_workspace_dependencies',
  'ask_user_question',
  'suggest_next_steps',
  // `propose_action` describes a change and stops. Refusing it in read mode was the
  // strangest refusal the gate produced on 2026-12-06: the one tool that asks before
  // acting was the one being blocked, so a read-mode turn could not even queue up
  // what it wanted permission to do.
  'propose_action',
  'wait_agent',

  // Reading other hosts or their sessions. None of these sends anything.
  'remote_list_hosts',
  'remote_list_workspaces',
  'remote_list_presets',
  'remote_list_sessions',
  'remote_read_session',
  'remote_get_operation',
  'cordis_inspect_list',
  'cordis_inspect_query',
  'deck_context',
  'deck_probe',
  'deck_work_route',
  'deck_issue_get',
  'deck_issue_list',
  'deck_map_snapshot',
  'purge_status',
  'craft_status',

  // Memory reads
  'memory_search',
  'memory_read',
  'memory_project',
  'memory_find_similar',
  'memory_home',
  // dsh-mnemon 0.5.x read-only surface. Write tools stay `exec` by default,
  // so this only opens the lookups a read-mode turn legitimately needs.
  'mnemon_recall',
  'mnemon_document_search',
  'mnemon_memory_bodies',
  'mnemon_related',
  'mnemon_status',

  // Schedules (reading them)
  'schedule_list',
  'schedule_view',

  // Team (reading)
  'team_task_get',
  'team_task_list',

  // Office / slides (reading and checking)
  'ppt_check',
  'ppt_cite',
  'ppt_data',
  'ppt_templates',
  'ppt_themes',

  // Persistent-terminal reading. `terminal_list` and `terminal_read` drain a buffer;
  // `terminal_send`/`terminal_open`/`terminal_signal`/`terminal_close` are below.
  'terminal_list',
  'terminal_read',

  // Vision analysis
  'vision_bootstrap',
  'vision_colors',
  'vision_crop',
  'vision_describe',
  'vision_detect',
  'vision_extract_foreground',
  'vision_ground',
  'vision_long_screenshot_ocr',
  'vision_materialize',
  'vision_ocr',
  'vision_pixel_diff',
  'vision_trace',
]);

/**
 * Name families where membership is decided by suffix rather than by an exact
 * entry. Kept short: a prefix rule is a claim about tools nobody has written yet.
 */
const READ_SUFFIXES = new Map([
  // wincu: looking at a window is read, touching it is not.
  [
    'mcp__wincu__windows_computer_use_',
    new Set([
      'screenshot',
      'snapshot',
      'list_windows',
      'ocr',
      'accessibility_tree',
      'element_info',
      'find',
      'health',
      'tools',
      'wait',
    ]),
  ],
  // craft: inspection and reading, never recording or running.
  [
    'mcp__craft__',
    new Set([
      'core_session_show',
      'core_investigation_show',
      'core_evidence_show',
      'core_evidence_browse',
      'core_unknowns_show',
      'core_unknown_verify',
      'core_targets_list',
      'core_overview_show',
      'core_text_read',
      'core_journal_read',
      'core_archive_show',
      'core_archives_compare',
      'core_feature_find',
    ]),
  ],
  // rea: asking what is open, not opening anything.
  [
    'mcp__rea__',
    new Set(['binary_session', 'discover_tools', 'get_evidence_bundle']),
  ],
]);

/**
 * The tools the Host ships with, listed by name.
 *
 * `tools.schemas()` answers "what can this Agent call" for the *plugin* layer only:
 * measured on 2026-12-07 it returned 160 names and not one of `read`, `pwsh`,
 * `write`, `glob`, `subagent`, `job_list` — the built-ins are registered outside
 * the layer chain that call walks. The gate never had that blind spot (these names
 * fall through to `exec` by default), but the panel did: it showed 160 rows and
 * silently omitted half the surface, which reads as "the other tools are fine".
 *
 * This list closes the display gap. It is not a security boundary — a name absent
 * here still classifies as `exec` — so it may lag behind a Host upgrade without
 * weakening anything.
 */
export const BUILTIN_TOOLS = [
  'apply_patch',
  'ask_user_question',
  'bash',
  'cordis_inspect_list',
  'cordis_inspect_query',
  'create_goal',
  'edit',
  'get_goal',
  'glob',
  'grep',
  'interrupt_agent',
  'job_kill',
  'job_list',
  'job_output',
  'list_agents',
  'list_subagent_models',
  'load_workspace_dependencies',
  'office_convert',
  'office_recalculate',
  'office_render',
  'present',
  'pwsh',
  'ralph',
  'read',
  'read_image',
  'schedule_create',
  'schedule_edit',
  'schedule_list',
  'schedule_view',
  'send_message',
  'session_event_read',
  'session_event_search',
  'session_event_trace',
  'session_search',
  'session_trace',
  'skill',
  'str_replace_editor',
  'team_task_create',
  'team_task_get',
  'team_task_list',
  'team_task_update',
  'terminal_close',
  'terminal_list',
  'terminal_open',
  'terminal_read',
  'terminal_send',
  'terminal_signal',
  'todo_write',
  'update_goal',
  'wait_agent',
  'web_fetch',
  'web_search',
  'working_directory',
  'write',
  // Registered by the PTC / workflow bundles and by the profile's own plugins, so they
  // carry no `dsh-tool-*` name literal and `tools.schemas()` does not list them either.
  // They still reach the gate — `subagent` alone can spend money and move a pointer —
  // so the pane must not be silent about them.
  'subagent',
  'subagent_fork',
  'subagent_codex',
  'workflow',
  'run_code',
  'task',
  'plugin_manager',
];

/**
 * Explicit `exec` tools whose names would otherwise look harmless. Mostly this is
 * documentation of the near misses, so the next reader does not "fix" them.
 */
export const EXEC_NAMED = new Set([
  'vision_present', // opens a viewer
  'vision_html_screenshot', // launches Chrome
  'present',
  'sidebar_open',
  'working_directory', // `cd` decides where later writes land
  'craft_mode', // restarts the MCP bridge
  'craft_bridge', // adds or removes tools
  'craft_cli', // runs an external CLI
  'craft_install', // downloads and unpacks
  'memory_remember',
  'memory_update',
  'memory_dream',

  // Built-ins whose names read like bookkeeping but which rewrite files, run a shell,
  // or start something. They already fell through to `exec` by default, so this is
  // documentation — but it is documentation the panel shows: without it the tool page
  // printed "未分类" beside `pwsh` and `write`, which is true and useless.
  'apply_patch', // rewrites files in place
  'str_replace_editor', // rewrites files in place
  'write',
  'edit',
  'pwsh',
  'bash',
  'ralph', // runs a loop of tool calls
  'office_convert',
  'office_recalculate',
  'office_render',
  'terminal_open',
  'terminal_send',
  'terminal_signal',
  'terminal_close',
  'team_task_create',
  'team_task_update',
  'send_message',
  'interrupt_agent',
  'schedule_create',
  'schedule_edit',
  'job_kill',
  'update_goal',
  // Not in any `dsh-tool-*` name literal, and also absent from `tools.schemas()`:
  // these six are registered by the PTC/workflow bundles that build their names at
  // runtime, or arrive with the profile's own plugins. They still reach the gate, so
  // the pane has to be able to say what they are. All six act.
  'subagent',
  'subagent_fork',
  'subagent_codex',
  'workflow',
  'run_code',
  'task',
  'plugin_manager',
]);

/**
 * Classify one tool name.
 * @param name - the tool about to run.
 * @param overrides - names the owner classified by hand in the panel.
 * @returns `read` when the tool is provably read-only, else `exec`.
 */
export function classifyTool(name, overrides = null) {
  if (typeof name !== 'string' || name === '') return 'exec';
  // A hand-made classification wins over every table below, in both directions. It
  // exists because the tables cannot know about a plugin installed after this file was
  // written, and the owner reading that plugin's tools is better evidence than a
  // guess. It is also the only thing in this plugin that widens `read`, so it is kept
  // to a per-name list a person typed — never a prefix, never a wildcard.
  if (overrides !== null && overrides !== undefined) {
    const stated = overrides[name];
    if (stated === 'read' || stated === 'exec') return stated;
  }
  if (EXEC_NAMED.has(name)) return 'exec';
  if (READ_SAFE.has(name)) return 'read';
  for (const [prefix, members] of READ_SUFFIXES) {
    if (!name.startsWith(prefix)) continue;
    return members.has(name.slice(prefix.length)) ? 'read' : 'exec';
  }
  return 'exec';
}

/**
 * @param name - a tool name.
 * @param overrides - names the owner classified by hand in the panel.
 * @returns why it landed where it did, for the ledger and for debugging a surprise.
 */
export function classifyReason(name, overrides = null) {
  if (typeof name !== 'string' || name === '') return 'unnamed';
  if (overrides !== null && overrides !== undefined && overrides[name] !== undefined) return 'stated';
  if (EXEC_NAMED.has(name)) return 'named-exec';
  if (READ_SAFE.has(name)) return 'read-safe';
  for (const [prefix, members] of READ_SUFFIXES) {
    if (!name.startsWith(prefix)) continue;
    return members.has(name.slice(prefix.length)) ? 'read-family' : 'exec-family';
  }
  return 'unclassified';
}
