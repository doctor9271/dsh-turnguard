/**
 * Which models may answer a request.
 *
 * The tool gate protects behaviour. This file protects the account. They are not the
 * same thing and neither substitutes for the other: a free model allowed to run
 * commands can still `curl` a paid endpoint, and this file cannot stop it — the host
 * list does. Conversely a paid model does no harm to the disk at all; it just spends
 * money, which no path rule can see.
 *
 * Matches are literal. `provider/model` is the whole key; `provider/*` covers a
 * provider's whole line-up. Case is significant, because provider ids are: a list
 * that folded case would be one that could be widened by mistyping it.
 *
 * Empty means nothing, not everything. A list that starts empty and admits
 * everything protects nobody on the first run, which is precisely when nobody is
 * watching.
 *
 * One exemption, and it is not a loophole: the Host's own housekeeping — the title
 * above a conversation, the compaction that keeps a long one alive, the review of a
 * finished turn — is admitted without being listed. It has to be, because those
 * requests run on the route the conversation is already using, and a session that
 * could not compact would die of its own history a few hours into a long job. The
 * exemption is safe because no tool exposes `purpose`: a model cannot ask for it.
 * The three values are hard-coded literal strings read out of the Host's own
 * packages, so nothing a model writes can become one of them.
 */

/** Requests the Host makes on its own behalf, never on an instruction. */
const BACKGROUND_PURPOSES = new Set(['session-title', 'compaction', 'auto-review']);

/**
 * Is this request housekeeping rather than the conversation itself?
 *
 * A title costs a few hundred tokens and a compaction costs real money, so neither
 * is exempt on principle. What they are exempt from is the *second* question: a
 * background call is allowed to use the model the session is already running on even
 * when the caller names it explicitly, because that model has already been admitted
 * for this conversation. It is never allowed to reach a different model — otherwise
 * "generate a title" becomes a way to call anything.
 *
 * @param purpose - `GenerateOptions.purpose`, when the caller set one.
 */
export function isBackgroundPurpose(purpose) {
  return typeof purpose === 'string' && BACKGROUND_PURPOSES.has(purpose);
}

/**
 * Normalise one allow-list entry.
 * @param entry - as typed in the panel.
 * @returns `provider/model` or `provider/*`, trimmed; or null when unusable.
 */
export function normaliseEntry(entry) {
  const text = String(entry ?? '').trim();
  if (text === '') return null;
  const cut = text.indexOf('/');
  if (cut <= 0 || cut === text.length - 1) return null;
  const provider = text.slice(0, cut).trim();
  const model = text.slice(cut + 1).trim();
  if (provider === '' || model === '') return null;
  return `${provider}/${model}`;
}

/**
 * Is this provider/model pair allowed by the list?
 *
 * @param allowed - `config.models.allowed` as stored.
 * @param provider - `GenerateOptions.provider`.
 * @param model - `GenerateOptions.model`.
 * @returns the entry that matched, or null.
 */
export function matchModel(allowed, provider, model) {
  const name = String(provider ?? '');
  const key = String(model ?? '');
  if (name === '' || key === '') return null;
  const wanted = `${name}/${key}`;
  for (const raw of Array.isArray(allowed) ? allowed : []) {
    const entry = normaliseEntry(raw);
    if (entry === null) continue;
    if (entry === wanted) return entry;
    if (entry === `${name}/*`) return entry;
  }
  return null;
}

/**
 * @typedef {object} CallDecision
 * @property allow - whether the request may go out.
 * @property rule - which rule spoke.
 * @property detail - the concrete model, or the reason a background call was let by.
 */

/**
 * Decide one model call.
 *
 * @param input - `{ config, provider, model, purpose }`.
 * @returns a {@link CallDecision}.
 */
export function decideCall(input) {
  const { config, provider, model, purpose } = input ?? {};
  const name = String(provider ?? '');
  const key = String(model ?? '');
  const wanted = `${name}/${key}`;
  const allowed = config?.models?.allowed ?? [];

  const listed = matchModel(allowed, name, key);
  if (listed !== null) {
    return { allow: true, rule: 'model:listed', detail: wanted };
  }

  // Housekeeping on a route the Host chose for itself rather than one a caller
  // asked for. It still spends money, so it is not free — it is exempt from the
  // *list*, not from being seen: the ledger records every one of these.
  if (isBackgroundPurpose(purpose)) {
    return { allow: true, rule: 'model:housekeeping', detail: wanted, background: true };
  }

  return { allow: false, rule: 'model:unlisted', detail: wanted, background: false };
}

/**
 * The message a refused model call carries.
 *
 * This one is read by the person at the panel more often than by the model, because
 * the model cannot fix it: the fix is a tick in a list. So it names the model, says
 * what to do, and does not invite a retry.
 *
 * @param decision - from {@link decideCall}.
 * @param isEmpty - whether the allow-list has no usable entries at all.
 */
export function callRefusalText(decision, isEmpty) {
  const head = `【执行闸门】模型 ${String(decision?.detail ?? '')} 不在白名单里。`;
  const next = isEmpty
    ? '白名单现在是空的，所有模型调用都会被拒。请让人打开「执行闸门」面板，点「读取模型」并勾选要用的模型。'
    : '要用它请让人在「执行闸门」面板里勾上这个模型。';
  return [head, '这是硬拦截：换个说法重试同一次调用不会成功。', next].join('\n');
}

/**
 * @param allowed - the allow-list as stored.
 * @returns whether it holds at least one usable entry.
 */
export function hasAnyEntry(allowed) {
  return (Array.isArray(allowed) ? allowed : []).some((entry) => normaliseEntry(entry) !== null);
}
