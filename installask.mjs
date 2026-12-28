/**
 * 安装闸的「轮尾选择卡」数据：被安装闸拦下的、执行档但未点名的安装调用，
 * 记在 state.json 的 `installAsks` 里，由 `conversation.chat.turnTail` 的
 * 卡片读取，用户点「允许 / 不允许」后清掉。
 *
 * Pure data helpers — no disk and no Host. `state` is the shared state object
 * (the same one `scope.mjs` reads for modes); unknown top-level keys survive
 * pruning because every helper spreads the input.
 */

/** Stable key for one turn's pending install asks. */
export function installAskKey(sessionId, turn) {
  return `${String(sessionId ?? '')}\u0000${String(Number(turn) || 0)}`;
}

/** The pending ask for one turn, or null. */
export function installAskOf(state, sessionId, turn) {
  const entry = state?.installAsks?.[installAskKey(sessionId, turn)];
  if (entry === null || typeof entry !== 'object') return null;
  const items = Array.isArray(entry.items) ? entry.items.filter((item) => item && typeof item.target === 'string' && item.target !== '') : [];
  if (items.length === 0) return null;
  return { ...entry, items };
}

/** Add one denied install to this turn's pending card (copy-on-write). */
export function addInstallAsk(state, input, now = Date.now()) {
  const sessionId = String(input?.sessionId ?? '');
  const turn = Number(input?.turn ?? 0) || 0;
  const target = String(input?.target ?? '').trim();
  if (sessionId === '' || target === '') return state ?? {};
  const key = installAskKey(sessionId, turn);
  const asks = state?.installAsks !== null && typeof state?.installAsks === 'object' ? { ...state.installAsks } : {};
  const prev = asks[key];
  const items = Array.isArray(prev?.items) ? prev.items.map((item) => ({ ...item })) : [];
  if (!items.some((item) => item.target === target)) items.push({ target, tool: String(input?.tool ?? ''), at: now });
  asks[key] = { sessionId, turn, items, updatedAt: now };
  return { ...(state ?? {}), installAsks: asks };
}

/** Drop the pending card for one turn (after 允许 or 不允许). */
export function clearInstallAsk(state, sessionId, turn) {
  const asks = state?.installAsks;
  if (asks === null || typeof asks !== 'object') return state;
  const key = installAskKey(sessionId, turn);
  if (!Object.hasOwn(asks, key)) return state;
  const next = { ...asks };
  delete next[key];
  return { ...state, installAsks: next };
}
