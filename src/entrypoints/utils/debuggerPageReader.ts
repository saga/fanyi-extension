/**
 * Chrome Debugger API 的页面 HTML 兜底读取器。
 *
 * 仅在 Content Script 与 scripting.executeScript 都无法提供正文时使用。
 * 先尝试 Runtime.evaluate；浏览器内部页（chrome:// WebUI）可能拒绝脚本求值，
 * 再退回 CDP DOM.getOuterHTML。若该 tab 已被本扩展的网络捕获占用调试会话，
 * 直接复用会话，避免 attach 报 "Already attached" 后放弃整页读取。
 */

type Debuggee = { tabId: number };

interface TargetInfo {
  tabId?: number;
  attached?: boolean;
}

interface ChromeDebuggerApi {
  attach(target: Debuggee, requiredVersion: string): Promise<void>;
  sendCommand(target: Debuggee, method: string, commandParams?: Record<string, unknown>): Promise<unknown>;
  detach(target: Debuggee): Promise<void>;
  getTargets?(): Promise<TargetInfo[]>;
}

/** chrome 命名空间里只有 debugger 子 API 会被这里使用。 */
interface ChromeApiWithDebugger {
  debugger?: ChromeDebuggerApi;
}

interface RuntimeEvaluateResponse {
  result?: { type?: string; value?: unknown };
  exceptionDetails?: { text?: string; exception?: { description?: string } };
}

export interface DebuggerPageReadResult {
  html: string | null;
  /** 最后一条 CDP 错误，供 background 日志诊断；不返回给用户。 */
  error?: string;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readViaRuntime(api: ChromeDebuggerApi, target: Debuggee): Promise<string | null> {
  const response = await api.sendCommand(target, 'Runtime.evaluate', {
    expression: 'document.documentElement ? document.documentElement.outerHTML : ""',
    returnByValue: true,
    awaitPromise: true,
  }) as RuntimeEvaluateResponse | undefined;
  if (response?.exceptionDetails) {
    const detail = response.exceptionDetails.exception?.description || response.exceptionDetails.text;
    throw new Error(detail || 'Runtime.evaluate failed');
  }
  const html = response?.result?.value;
  return typeof html === 'string' && html.length > 0 ? html : null;
}

async function readViaDom(api: ChromeDebuggerApi, target: Debuggee): Promise<string | null> {
  const document = await api.sendCommand(target, 'DOM.getDocument', { depth: -1, pierce: true }) as
    | { root?: { nodeId?: number } }
    | undefined;
  const nodeId = document?.root?.nodeId;
  if (!nodeId) return null;
  const outer = await api.sendCommand(target, 'DOM.getOuterHTML', { nodeId }) as
    | { outerHTML?: string }
    | undefined;
  return typeof outer?.outerHTML === 'string' && outer.outerHTML.length > 0 ? outer.outerHTML : null;
}

/** 接受 API 对象作为参数，便于在不启动真实 Chrome 的情况下测试 attach/evaluate/detach 生命周期。 */
export async function readPageHtmlWithDebuggerDetailed(
  api: ChromeDebuggerApi | undefined,
  tabId: number,
): Promise<DebuggerPageReadResult> {
  if (!api || !Number.isInteger(tabId) || tabId < 0) return { html: null };

  const target: Debuggee = { tabId };
  let attachedByUs = false;
  let lastError: string | undefined;

  try {
    const targets = await api.getTargets?.().catch(() => []);
    const alreadyAttached = targets?.some((item) => item.tabId === tabId && item.attached) === true;
    if (!alreadyAttached) {
      await api.attach(target, '1.3');
      attachedByUs = true;
    }

    for (const strategy of [readViaRuntime, readViaDom]) {
      try {
        const html = await strategy(api, target);
        if (html) return { html };
      } catch (error) {
        lastError = messageOf(error);
      }
    }
    return { html: null, error: lastError };
  } catch (error) {
    return { html: null, error: messageOf(error) };
  } finally {
    if (attachedByUs) {
      try {
        await api.detach(target);
      } catch {
        // Detach is best-effort; never mask the extraction result.
      }
    }
  }
}

/** Thin wrapper kept for tests and callers that only need HTML. */
export async function readPageHtmlWithDebugger(
  api: ChromeDebuggerApi | undefined,
  tabId: number,
): Promise<string | null> {
  return (await readPageHtmlWithDebuggerDetailed(api, tabId)).html;
}

/** Chrome-only API; Firefox has no chrome.debugger implementation. */
export async function getPageHtmlViaDebugger(tabId: number): Promise<string | null> {
  const chromeApi = (globalThis as typeof globalThis & {
    chrome?: ChromeApiWithDebugger;
  }).chrome;
  return (await readPageHtmlWithDebuggerDetailed(chromeApi?.debugger, tabId)).html;
}
