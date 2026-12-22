import { readFileSync } from 'node:fs';

const src = readFileSync('C:/AgentWork/DS_harness/workplace03/dafeiyu-panel/index.js', 'utf8');
const start = src.indexOf('function classifyProbeFailure');
const end = src.indexOf("return 'unknown';", start);
const fnText = src.slice(start, end + 20);
const classifyProbeFailure = new Function(`${fnText}; return classifyProbeFailure;`)();

/** Real upstream messages captured during the 2026-12-04 sweep. */
const CASES = [
  ['quota, opencode egress wrapper', 'UNKNOWN', 'the OpenCode free quota window is open on this egress: Free usage limit reached. Free models work in OpenCode (https://opencode.ai); subscribe to OpenCode Go to keep going: https://opencode.ai/go — retry after 2026-12-04T00:00:00.526Z, or switch the lane\'s exit proxy; Kilo and extension channels are', 'quota'],
  ['quota, bare message', 'RATE_LIMIT', 'Free usage limit reached. Free models work in OpenCode (https://opencode.ai); subscribe to OpenCode Go to keep going: https://opencode.ai/go', 'quota'],
  ['quota, openrouter upstream', 'RATE_LIMIT', 'Provider returned error: baidu/ernie-5.5-flash-preview:free is temporarily rate-limited upstream. Please retry shortly, or add your own provider key to use your own limits: https://openrouter.ai/workspaces/default/byok (Baidu)', 'quota'],
  ['region, genuine country ban', 'REGION_BLOCKED', 'This model is not available in your country', 'region'],
  ['region, chinese wording', 'X', '该模型在你的地区不可用', 'region'],
  ['auth, EAC github', 'AUTHORIZATION_REQUIRED', '需要 GitHub 授权并 star 仓库后使用 EAC 模型', 'auth'],
  ['auth, 401', 'X', 'HTTP 401 invalid api key', 'auth'],
  ['transport, 502', 'EAC_UPSTREAM_FAILED', 'HTTP 502', 'transport'],
  ['runtime, bun', 'X', 'spawn bun ENOENT: runtime missing', 'runtime'],
  ['config, disabled', 'X', 'provider is disabled in this profile', 'config'],
  ['empty', 'X', 'empty response from upstream', 'empty'],
  ['truncated', 'X', 'the stream closed the stream before finishing', 'truncated'],
  ['timeout, abort', 'X', 'The operation was aborted', 'timeout'],
  ['cooldown', 'X', 'model is cooling down for 30s', 'cooldown'],
  ['chain', 'X', 'exhausted every candidate for provider our-free-model', 'chain'],
  ['unknown, toolcall', 'CLIENT_ERROR', "The toolcall model requires a non-empty 'tools' array; it can only respond with a tool choice", 'toolonly'],
];

let pass = 0;
let fail = 0;
for (const [name, code, message, expected] of CASES) {
  const got = classifyProbeFailure(code, message);
  const ok = got === expected;
  if (ok) pass += 1;
  else fail += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  -> ${got}${ok ? '' : ` (expected ${expected})`}`);
}
console.log(`\n${String(pass)}/${String(pass + fail)} passed`);
process.exitCode = fail === 0 ? 0 : 1;
