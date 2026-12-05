/**
 * background 只处理带字符串 action 的消息。
 *
 * `parseHtml` 等无 action 的扩展内部消息由 offscreen 文档独占响应。
 * runtime.sendMessage 会广播给所有扩展页，若 background 也 respond，
 * 它的 `{success:false, Unknown action}` 会与 offscreen 的 `{text}` 竞态，
 * 使正文兜底解析偶发拿到空结果，表现为「无法提取该页面的正文内容」。
 */
export function isBackgroundActionMessage(message: unknown): boolean {
  return !!message && typeof message === 'object'
    && typeof (message as { action?: unknown }).action === 'string';
}
