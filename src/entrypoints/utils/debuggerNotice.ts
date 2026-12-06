/**
 * 让 Chrome 在页面工具执行期间显示浏览器原生的"正在调试此浏览器"提示条。
 *
 * Chrome 在 chrome.debugger.attach() 成功时会自动弹一条浏览器层提示条，告知用户
 * 当前页面正被扩展调试（见 chrome-extensions-samples/api-samples/debugger）。
 * page.* 工具本身通过 scripting 执行、不需要 CDP，但读取/操作页面属于敏感能力，
 * 借这条原生提示提供可见性：随用随现，执行结束立即 detach。
 *
 * 约束：
 * - 同一标签页同时只能有一个 debugger client。若网络捕获已用 CDP attach 到同一
 *   标签页，提示条已在显示，跳过重复 attach（重复 attach 会失败）。
 * - attach 失败（Firefox 无此 API、策略限制、DevTools 占用）不影响工具执行。
 * - minVisibleMs 保证提示条至少可见一段时间，避免瞬时工具让 bar 一闪而过。
 */

export interface DebuggerNoticeApi {
  attach(target: { tabId: number }, version: string): Promise<void>;
  detach(target: { tabId: number }): Promise<void>;
}

export interface DebuggerNoticeOptions {
  tabId: number | undefined;
  api: DebuggerNoticeApi | undefined;
  /** 网络捕获已用 CDP attach 到同一标签页时为 true，此时跳过。 */
  cdpAlreadyAttached: boolean;
  /** attach 后至少保持多久再 detach（毫秒）；默认 0。 */
  minVisibleMs?: number;
  /** 可注入的计时器，便于测试。 */
  sleep?: (ms: number) => Promise<void>;
}

function isAttachable(tabId: number | undefined): tabId is number {
  return Number.isInteger(tabId) && (tabId as number) >= 0;
}

export async function withDebuggerNotice<T>(
  run: () => Promise<T>,
  options: DebuggerNoticeOptions,
): Promise<T> {
  const { tabId, api, cdpAlreadyAttached, minVisibleMs = 0 } = options;
  if (!api || !isAttachable(tabId) || cdpAlreadyAttached) return run();

  const target = { tabId };
  const startedAt = Date.now();
  try {
    await api.attach(target, '1.3');
  } catch {
    // 提示条是 best-effort；任何 attach 失败都直接执行工具，不改变行为。
    return run();
  }

  try {
    return await run();
  } finally {
    const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const remaining = minVisibleMs - (Date.now() - startedAt);
    if (remaining > 0) {
      try { await sleep(remaining); } catch { /* 计时失败也不阻塞 detach */ }
    }
    try { await api.detach(target); } catch { /* 页面关闭或已被 DevTools 接管 */ }
  }
}

/** 从扩展全局读取 chrome.debugger；Firefox 与无权限场景返回 undefined。 */
export function getChromeDebuggerApi(): DebuggerNoticeApi | undefined {
  const chromeApi = (globalThis as typeof globalThis & {
    chrome?: { debugger?: DebuggerNoticeApi };
  }).chrome;
  const api = chromeApi?.debugger;
  return api && typeof api.attach === 'function' && typeof api.detach === 'function' ? api : undefined;
}
