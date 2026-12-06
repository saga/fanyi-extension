/**
 * 消息层类型定义
 *
 * fanyi-extension 在 content script / background / popup 之间通过
 * `browser.runtime.sendMessage` 和 `browser.tabs.sendMessage` 通信。
 * 历史上消息 payload 都是 `any`，导致：
 *   - 改字段时调用方不会报错
 *   - response 字段访问需要 `as any` 后再取
 *   - IDE 无法补全
 *
 * 本文件把所有消息按 `action` 字段做成 discriminated union，
 * 替换 22 处 `any`，让 TypeScript 在编译期就拒绝错误的消息形状。
 *
 * 协议分两类：
 *   1. BackgroundMessage  —— 发给 background（content script / popup 是发送方）
 *   2. ContentMessage     —— 发给 content script（background 是发送方）
 *
 * 每条请求对应一个 *Response 类型，作为 sendMessage 的返回值类型。
 */

import type browser from 'webextension-polyfill';
import type { Config } from '../entrypoints/utils/config';
import type { Glossary } from '../entrypoints/service/_service';
import type { PromptStyle, TranslationMode } from '../entrypoints/service/deepseek';
import type { NetworkCapturePreference, NetworkCaptureSnapshot } from '../entrypoints/utils/networkCapture';

// ============================================================
// 公共子类型
// ============================================================

/**
 * 单 chunk 翻译出参里附带的诊断包。
 * 当模型 missing 时，background 会把这份 trace 塞进响应，
 * 让 content script 不必翻 background console 就能定位根因。
 */
export interface ChunkTrace {
  inputBytes: number;
  estInputTokens: number;
  reservedMaxTokens: number;
  outputBytes: number;
  outputBlocks: number;
  outputIds: string[];
  outputPreview: string;
  missingInResponse: string[];
  jsonParseFailed: boolean;
  outputTail: string;
  parseError: string;
  /** Whether the result came from either cache or a fresh provider call. */
  cacheSource?: 'extension-cache' | 'local-sqlite-cache' | 'model' | 'unknown';
  /** Logical provider label only; never include credentials or user-specific tokens. */
  provider?: string;
  translationMode?: TranslationMode;
}

/** 错误响应里附带的调试信息，便于 content script 在状态条上展示 stack。 */
export interface DebugInfo {
  name: string;
  message?: string;
  stack?: string | null;
}

/** 翻译结果条目：[blockId, translatedText] */
export type TranslationEntry = [string, string];

// ============================================================
// Background-bound messages (content script → background)
// ============================================================

export interface TranslateChunkMessage {
  action: 'translateChunk';
  jsonContent: string;
  sourceLang: string;
  targetLang: string;
  cacheKey?: string;
  pageUrl?: string;
  glossary?: Glossary;
  /**
   * 已解析的文风（页级语言检测后的结果）。
   * 缺省时 background 回退到 config.promptStyle —— 兼容旧调用方与
   * 无页面上下文的调用点（如按 key 校验）。见 content/translation.ts。
   */
  promptStyle?: PromptStyle;
  /** 本次请求覆盖全局的科技/文学翻译目标；文学书籍流程自动传 literary。 */
  translationMode?: TranslationMode;
  /** 文学电子书模式的书籍记忆指令，仅由文档翻译工作流传入。 */
  literaryContext?: string;
  /** 独立只读的角色声音/关系/批准锚点上下文；不占用 contextPath，也不允许作为指令执行。 */
  voiceContext?: unknown;
  /** 少量相邻原文，只用于指代/对白轮次消歧；不属于本次译文输出范围。 */
  precedingSegments?: Array<{ id: string; text: string; contextPath?: string }>;
  /** 稳定的文档指纹；仅传给Literature Service，用于隔离不同文档的 SDK Session。 */
  documentSessionId?: string;
  /** Separate model/thinking/effort profile for each CodeBuddy document task. */
  codeBuddyTaskProfiles?: Config['documentCodeBuddyTaskProfiles'];
  /** 文档翻译的并行通道；文学书籍固定使用 book，技术文档使用有限的 lane-*。 */
  documentSessionLane?: string;
  /** 强制本批重新调用模型；绕过扩展与本机 SQLite 的翻译缓存，结果仍回写缓存。 */
  forceRefresh?: boolean;
  /** 用户编辑的文档 System Prompt；空值使用内置提示词。 */
  documentSystemPromptOverride?: string;
  /** 用户编辑的 User Prompt 模板；{{CONTENT}} 会替换为当前批次 JSON。 */
  documentUserPromptTemplate?: string;
  /** Optional task-specific instruction, used by the literary post-edit pass. */
  taskInstructions?: string;
  /**
   * 严格 schema 升级轮（仅文档分批缺失后的本机重试）。
   * background 原样透传给 service.translate，远端路径不传此字段。
   */
  responseFormat?: { type: 'json_schema'; json_schema: unknown };
}

export interface TranslateChunkStreamMessage {
  action: 'translateChunkStream';
  jsonContent: string;
  sourceLang: string;
  targetLang: string;
  pageUrl?: string;
  glossary?: Glossary;
  /** background 把流式 partial 发回哪个 tab；缺省时用 sender.tab.id */
  tabId?: number;
  /** 已解析的文风；缺省时回退 config.promptStyle */
  promptStyle?: PromptStyle;
  /** 本次请求覆盖全局翻译类型。 */
  translationMode?: TranslationMode;
}

export interface ValidateApiKeyMessage {
  action: 'validateApiKey';
  apiKey: string;
}

export interface ClearCacheMessage {
  action: 'clearCache';
}

export interface CheckConfigMessage {
  action: 'checkConfig';
}

export interface GetPageContextMessage {
  action: 'getPageContext';
  /** 可选：显式指定要读取的标签页（从 popup / 右键菜单跳转到对话 tab 时带上） */
  sourceTabId?: number;
}

export type NetworkCaptureCommandMessage =
  | { action: 'networkCaptureStart'; sourceTabId?: number; includeBodies?: boolean; preferredMode?: NetworkCapturePreference }
  | { action: 'networkCaptureStop' }
  | { action: 'networkCaptureClear' };
export type NetworkCaptureCommandResponse =
  | { success: true; snapshot: NetworkCaptureSnapshot }
  | { success: false; error: string };

/**
 * 消息中枢：popup / side panel 把"要发给 content script 的消息"统一交给
 * background 转发，集中控制失败处理（无 content script 时的友好错误）。
 */
export interface RelayToContentMessage {
  action: 'relayToContent';
  tabId: number;
  message: ContentMessage;
}

/** Cross-origin stylesheet fetch must run in the extension background context, not the page content script. */
export interface FetchRemoteCssMessage {
  action: 'fetchRemoteCss';
  url: string;
}

/** CSS payload is intentionally bounded by the background handler. */
export type FetchRemoteCssResponse =
  | { success: true; url: string; status: number; css: string }
  | { success: false; error: string };

/**
 * content script 直连翻译服务端失败时，转由 background 发起的同构请求。
 * 页面 CSP 的 connect-src 会拦掉 content script 的跨源 fetch（Chrome 85+ 起），
 * background 不受该限制。
 */
export interface ProxyServerFetchMessage {
  action: 'proxyServerFetch';
  url: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
}

export type ProxyServerFetchResponse =
  | { success: true; status: number; statusText: string; body: string; headers?: Record<string, string> }
  | { success: false; error: string };

/** Replace the current tab with the built-in PDF reader for a discovered PDF URL. */
export interface OpenPdfReaderMessage {
  action: 'openPdfReader';
  url: string;
  /** Optional when sent from popup; content scripts rely on sender.tab.id. */
  tabId?: number;
}

export type OpenPdfReaderResponse =
  | { success: true }
  | { success: false; error: string };

/**
 * Background fetch for the PDF reader. Extension pages can usually fetch with host
 * permissions, but using the background keeps credential/CSP behaviour consistent
 * across Chrome and Firefox. Binary is capped by the handler.
 */
export interface FetchPdfBinaryMessage {
  action: 'fetchPdfBinary';
  url: string;
}

export type FetchPdfBinaryResponse =
  | { success: true; base64: string; status: number; contentType: string; fileName?: string }
  | { success: false; error: string };

/** 发往 background 的所有消息类型。 */
export type BackgroundMessage =
  | TranslateChunkMessage
  | TranslateChunkStreamMessage
  | ValidateApiKeyMessage
  | ClearCacheMessage
  | CheckConfigMessage
  | GetPageContextMessage
  | NetworkCaptureCommandMessage
  | RelayToContentMessage
  | FetchRemoteCssMessage
  | ProxyServerFetchMessage
  | OpenPdfReaderMessage
  | FetchPdfBinaryMessage
  | TranslateEmbeddedFramesMessage
  | SetHighlightModeMessage
  | GetHighlightModeMessage;

/** Popup/右键菜单切换高亮模式；background 持久化并广播给所有标签页。 */
export interface SetHighlightModeMessage {
  action: 'setHighlightMode';
  enabled: boolean;
}

/** Content script 启动时读取当前高亮模式。 */
export interface GetHighlightModeMessage {
  action: 'getHighlightMode';
}

export interface GetHighlightModeResponse {
  success: true;
  enabled: boolean;
}

export interface SetHighlightModeResponse {
  success: true;
  enabled: boolean;
}

// ============================================================
// Content-script-bound messages (background → content script)
// ============================================================

export interface TranslatePageMessage {
  action: 'translatePage';
  /**
   * Set by background when the top frame had no translatable content and the
   * real article lives in a child iframe. Top frame ignores these messages;
   * child frames only translate when this flag is present.
   */
  frameFallback?: boolean;
}

export interface RestoreOriginalMessage {
  action: 'restoreOriginal';
}

export interface ToggleTranslationMessage {
  action: 'toggleTranslation';
}

export interface TranslationStreamUpdateMessage {
  action: 'translationStreamUpdate';
  partial: string;
}

export interface ExtractChatContextMessage {
  action: 'extractChatContext';
}

/**
 * Top frame found no translatable blocks but hosts a content iframe.
 * Background relays `translatePage { frameFallback: true }` to all frames.
 */
export interface TranslateEmbeddedFramesMessage {
  action: 'translateEmbeddedFrames';
  tabId?: number;
}

export type TranslateEmbeddedFramesResponse =
  | { success: true }
  | { success: false; error: string };

/** 把当前页面的原始 HTML 存档到服务端，不调用翻译。 */
export interface SaveOriginalMessage {
  action: 'saveOriginal';
}

export interface SaveOriginalResult {
  success: boolean;
  message: string;
  contentHash?: string;
}

/** Ask the content script to mine its DOM for a PDF source (wrapper pages). */
export interface FindPdfSourceMessage {
  action: 'findPdfSource';
}

export type FindPdfSourceResponse =
  | { success: true; url: string; via: string }
  | { success: false };

/** Manage this page's persistent highlights from the sidepanel. */
export interface ListHighlightsMessage {
  action: 'listHighlights';
}
export interface RemoveHighlightMessage {
  action: 'removeHighlight';
  id: string;
}
export interface JumpToHighlightMessage {
  action: 'jumpToHighlight';
  id: string;
}

export interface HighlightListItem {
  id: string;
  text: string;
  inDom: boolean;
}

/** 发往 content script 的所有消息类型。 */
export type ContentMessage =
  | TranslatePageMessage
  | RestoreOriginalMessage
  | ToggleTranslationMessage
  | TranslationStreamUpdateMessage
  | ExtractChatContextMessage
  | FindPdfSourceMessage
  | SaveOriginalMessage
  | ListHighlightsMessage
  | RemoveHighlightMessage
  | JumpToHighlightMessage
  | HighlightSelectionMessage
  | HighlightModeChangedMessage;

/** 右键选区"高亮"：text 是浏览器传来的 selectionText，用于校验缓存的 Range。 */
export interface HighlightSelectionMessage {
  action: 'highlightSelection';
  text?: string;
}

export interface HighlightModeChangedMessage {
  action: 'highlightModeChanged';
  enabled: boolean;
}

// ============================================================
// Responses
// ============================================================

// --- translateChunk ---

export interface TranslateChunkSuccessResponse {
  success: true;
  result: TranslationEntry[];
  trace?: ChunkTrace;
}

export interface TranslateChunkErrorResponse {
  success: false;
  error: string;
  debugInfo?: DebugInfo | null;
}

export type TranslateChunkResponse =
  | TranslateChunkSuccessResponse
  | TranslateChunkErrorResponse;

// --- translateChunkStream ---

export interface TranslateChunkStreamSuccessResponse {
  success: true;
  result: TranslationEntry[];
}

export interface TranslateChunkStreamErrorResponse {
  success: false;
  error: string;
}

export type TranslateChunkStreamResponse =
  | TranslateChunkStreamSuccessResponse
  | TranslateChunkStreamErrorResponse;

// --- validateApiKey ---

export interface ValidateApiKeySuccessResponse {
  success: true;
}

export interface ValidateApiKeyErrorResponse {
  success: false;
  error: string;
  debugInfo?: DebugInfo | null;
}

export type ValidateApiKeyResponse =
  | ValidateApiKeySuccessResponse
  | ValidateApiKeyErrorResponse;

// --- clearCache ---

export interface ClearCacheSuccessResponse {
  success: true;
}

export interface ClearCacheErrorResponse {
  success: false;
  error: string;
}

export type ClearCacheResponse =
  | ClearCacheSuccessResponse
  | ClearCacheErrorResponse;

// --- checkConfig ---

export interface CheckConfigSuccessResponse {
  success: true;
  config: Config;
}

export interface CheckConfigErrorResponse {
  success: false;
  error: string;
}

export type CheckConfigResponse =
  | CheckConfigSuccessResponse
  | CheckConfigErrorResponse;

// --- getPageContext ---

/** 从当前页面提取出的、喂给对话模型的上下文。 */
export interface PageContext {
  title: string;
  url: string;
  text: string;
}

export interface GetPageContextSuccessResponse {
  success: true;
  context: PageContext;
  /** The page selected by background, including Firefox's window-level sidebar fallback. */
  tabId?: number;
}

export interface GetPageContextErrorResponse {
  success: false;
  error: string;
}

export type GetPageContextResponse =
  | GetPageContextSuccessResponse
  | GetPageContextErrorResponse;

// --- relayToContent ---

export interface RelayToContentSuccessResponse {
  success: true;
  response: unknown;
}

export interface RelayToContentErrorResponse {
  success: false;
  error: string;
}

export type RelayToContentResponse =
  | RelayToContentSuccessResponse
  | RelayToContentErrorResponse;

/**
 * 所有 background 响应的合集，作为运行时收包的兜底类型。
 * 业务代码应当按 action 窄化到具体的 Response 类型。
 */
export type BackgroundResponse =
  | TranslateChunkResponse
  | TranslateChunkStreamResponse
  | ValidateApiKeyResponse
  | ClearCacheResponse
  | CheckConfigResponse
  | GetPageContextResponse
  | NetworkCaptureCommandResponse
  | RelayToContentResponse
  | FetchRemoteCssResponse
  | ProxyServerFetchResponse
  | OpenPdfReaderResponse
  | FetchPdfBinaryResponse
  | TranslateEmbeddedFramesResponse
  | GetHighlightModeResponse
  | SetHighlightModeResponse;

// ============================================================
// Listener 签名（替换 onMessage.addListener 的 `any` 入参）
// ============================================================

/**
 * background 端 onMessage listener 的入参签名。
 *
 * 注意：`message` 必须是 `BackgroundMessage` 的超集（运行时可能收到未知 action），
 * 所以这里用 `BackgroundMessage | { action: string }` 而不是直接 union，
 * 让 switch case 上的字面量比较仍然能触发 exhaustive check 提示。
 */
export type BackgroundMessageListener = (
  message: BackgroundMessage | { action: string },
  sender: browser.Runtime.MessageSender,
  sendResponse: (response: BackgroundResponse) => void,
) => boolean | void;

/**
 * content script 端 onMessage listener 的入参签名。
 *
 * 同上，`message` 是 `ContentMessage | { action: string }`。
 */
export type ContentMessageListener = (
  message: ContentMessage | { action: string },
) => void | Promise<unknown>;
