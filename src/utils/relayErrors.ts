/**
 * 把浏览器转发消息失败的原始异常翻译成人话。
 *
 * `tabs.sendMessage` 在目标页没有 content script 时会抛出Chrome 的固定英文串，
 * 直接展示给用户既不可读也无法指导下一步操作。这里按页面类型给出可执行的提示。
 */

const CONNECTION_LOST_PATTERN = /could not establish connection|receiving end does not exist/i;
const INTERNAL_PAGE_PATTERN = /^(chrome|edge|about|view-source|chrome-extension|moz-extension|devtools):/i;

export function isConnectionLostError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return CONNECTION_LOST_PATTERN.test(message);
}

/** 浏览器内部页面、扩展页面等无法注入 content script 的地址。 */
export function isInternalPageUrl(url: string | undefined): boolean {
  return !!url && INTERNAL_PAGE_PATTERN.test(url);
}

export type RelayFailure = {
  kind: 'missing-tab' | 'internal-page' | 'pdf-viewer' | 'stale-content-script' | 'unreachable' | 'other';
  message: string;
};

/**
 * @param error tabs.sendMessage 抛出的原始异常
 * @param tabUrl 目标标签页地址，用于区分「内部页面」与「扩展更新后旧页面」
 */
export function describeRelayFailure(error: unknown, tabUrl?: string | null): RelayFailure {
  if (!isConnectionLostError(error)) {
    return {
      kind: 'other',
      message: error instanceof Error ? error.message : '与页面通信失败，请稍后重试',
    };
  }
  if (!tabUrl) {
    return { kind: 'missing-tab', message: '目标标签页已关闭，请重新打开后再试' };
  }
  if (isInternalPageUrl(tabUrl)) {
    return { kind: 'internal-page', message: '浏览器内部页面不支持高亮，请在普通网页上使用' };
  }
  if (/\.pdf($|[?#])/i.test(tabUrl)) {
    return { kind: 'pdf-viewer', message: '请先打开扩展内的 PDF 阅读器，再管理本页高亮' };
  }
  if (/^https?:\/\//i.test(tabUrl) || /^file:\/\//i.test(tabUrl)) {
    return {
      kind: 'stale-content-script',
      message: '无法连接页面，请刷新后重试（扩展刚更新时旧页面需要刷新）',
    };
  }
  return { kind: 'unreachable', message: '当前页面无法读取高亮，请刷新后重试' };
}
