import browser from 'webextension-polyfill';
import { DeepSeekTranslationService, type PromptStyle, type TranslationMode } from './service/deepseek';
import { getConfig, setConfig, needsLocalDeepSeekKey } from './utils/config';
import { resolveTranslationChatRoute, describeRemoteChatBackendError } from './utils/chatRouting';
import {
  getCachedTranslation,
  cacheTranslation,
  processTranslationResult,
  hasCompleteTranslationSet,
  isAllLongBlocksNoOp,
  clearAllCache,
} from './utils/translateApi';
import { translationCache } from './utils/cacheManager';
import { globalQueue, TranslationQueue } from './utils/translationQueue';
import { generateTranslationCacheKey, simpleHash } from './utils/cacheKey';
import { translateSingleflight } from './utils/singleflight';
import { matchSiteRule, buildSitePrompt } from '../rules';
import type { SiteRule } from '../rules/types';
import type {
  BackgroundMessage,
  BackgroundResponse,
  ChunkTrace,
  TranslateChunkMessage,
  TranslateChunkStreamMessage,
  TranslateChunkResponse,
  TranslateChunkStreamResponse,
  ValidateApiKeyMessage,
  ValidateApiKeyResponse,
  ClearCacheResponse,
  CheckConfigResponse,
  GetPageContextMessage,
  GetPageContextResponse,
  RelayToContentMessage,
  RelayToContentResponse,
  FetchRemoteCssMessage,
  FetchRemoteCssResponse,
  ProxyServerFetchMessage,
  ProxyServerFetchResponse,
  OpenPdfReaderMessage,
  OpenPdfReaderResponse,
  FetchPdfBinaryMessage,
  FetchPdfBinaryResponse,
  TranslateEmbeddedFramesResponse,
  GetHighlightModeResponse,
  SetHighlightModeResponse,
  PageContext,
} from '../types/messages';
import { extractPdfUrlFromHtml, isPdfDownloadUrl, isPdfUrl, pdfRawUrlFromFilePage } from './utils/pdfSource';
import { MAX_CSS_SHEET_BYTES } from './utils/cssSnapshotLimits';
import { buildChatSystem, chatStream, type ChatMessage } from './service/chat';
import { validateChatApiSettings } from './service/chatApi';
import { openSidePanel } from './utils/sidePanel';
import { parseHtmlViaOffscreen, getPageHtmlViaScripting } from './utils/offscreen';
import { readPageHtmlWithDebuggerDetailed } from './utils/debuggerPageReader';
import { createNetworkCaptureController } from './utils/networkCapture';
import { buildAgentToolInstructions, parseAgentToolRequest } from './utils/agentToolProtocol';
import { isSidepanelPortUrl } from './utils/agentPortGuard';
import { isBackgroundActionMessage } from './utils/backgroundMessageGuard';
import { registerContextMenus as registerBrowserContextMenus, type ContextMenusApi } from './utils/contextMenus';

import { logger } from '../utils/logger';
import { describeRelayFailure } from '../utils/relayErrors';
export default defineBackground({
  persistent: {
    safari: false,
  },
  main() {
    logger.debug('Background script loaded');

    const sidepanelUrl = browser.runtime.getURL('sidepanel.html');
    const sidepanelOnlyMessageActions = new Set([
      'getPageContext',
      'networkCaptureStart',
      'networkCaptureStop',
      'networkCaptureClear',
    ]);
    function isSidepanelPort(port: browser.Runtime.Port): boolean {
      return isSidepanelPortUrl(port.sender?.url, sidepanelUrl);
    }

    const networkCapture = createNetworkCaptureController(browser, (globalThis as any).chrome);
    const networkInspectorPorts = new Set<browser.Runtime.Port>();
    // Serialize start/stop/clear so a rapid panel close/reopen cannot stop a newer session.
    let networkCaptureQueue: Promise<void> = Promise.resolve();
    function enqueueNetworkCapture<T>(operation: () => Promise<T>): Promise<T> {
      const result = networkCaptureQueue.then(operation, operation);
      networkCaptureQueue = result.then(() => undefined, () => undefined);
      return result;
    }
    networkCapture.subscribe((snapshot) => {
      for (const port of networkInspectorPorts) {
        try { port.postMessage({ type: 'snapshot', snapshot }); }
        catch { networkInspectorPorts.delete(port); }
      }
    });

    // Check which APIs are supported
    const isContextMenuSupported = !!browser.contextMenus;
    const isCommandsSupported = !!browser.commands;

    // ============================================================
    // 对话 tab：跟踪"当前内容标签页"（Firefox Mobile 安全）
    // ============================================================
    // Firefox Android 不支持 windows API（currentWindow 静默失效），
    // 且对话 tab 自身也是标签页。我们用 onActivated / onUpdated 记录
    // "最后一个非对话页的激活标签"，作为对话上下文的来源。
    const CHAT_PAGE = 'sidepanel.html';

    function isChatUrl(url?: string): boolean {
      return !!url && url.includes(CHAT_PAGE);
    }

    // 对话来源不局限于可注入 content script 的页面：CDP 还能读取
    // chrome:// / about: / 扩展页的 DOM。这里只排除明显不是网页内容的协议。
    function isInspectableTabUrl(url?: string): boolean {
      if (!url) return false;
      return /^(https?|file|chrome|chrome-extension|moz-extension):\/\//i.test(url)
        || /^about:/i.test(url);
    }

    let lastContentTabId: number | null = null;

    browser.tabs.onActivated.addListener(({ tabId }) => {
      browser.tabs.get(tabId).then((t) => {
        if (t && !isChatUrl(t.url)) lastContentTabId = tabId;
      }).catch(() => {});
    });

    browser.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
      if (changeInfo.status === 'complete' && tab.id != null && !isChatUrl(tab.url)) {
        lastContentTabId = tabId;
      }
    });

    /**
     * 解析"对话上下文来自哪个标签页"。
     * 优先级：显式 sourceTabId > 最近记录的内容标签页 > 回退查询。
     * 桌面用 currentWindow；Android 该选项无效，靠 lastContentTabId。
     */
    async function getActiveContentTabId(sourceTabId?: number): Promise<number | null> {
      if (sourceTabId !== undefined) {
        // An explicit source tab is a security boundary, not a preference.
        // Never silently redirect a stale/closed/restricted source to another tab.
        if (!Number.isInteger(sourceTabId) || sourceTabId < 0) return null;
        try {
          const t = await browser.tabs.get(sourceTabId);
          return t && isInspectableTabUrl(t.url) ? sourceTabId : null;
        } catch {
          return null;
        }
      }
      if (lastContentTabId != null) {
        try {
          const t = await browser.tabs.get(lastContentTabId);
          if (t && isInspectableTabUrl(t.url)) return lastContentTabId;
        } catch {
          /* tab 可能已关闭 */
        }
      }
      // 回退：active tab（桌面可用；Android 上 currentWindow 无效但 active 仍可靠）
      try {
        const tabs = await browser.tabs.query({ active: true, currentWindow: true });
        const t = tabs.find((x) => x.id != null && isInspectableTabUrl(x.url));
        if (t?.id != null) return t.id;
      } catch {
        /* ignore */
      }
      try {
        const tabs = await browser.tabs.query({ active: true });
        const t = tabs.find((x) => x.id != null && !isChatUrl(x.url)) ?? tabs[0];
        if (t?.id != null) return t.id;
      } catch {
        /* ignore */
      }
      return null;
    }

    // Keep local-Agent concurrency independent from the remote DeepSeek queue. DeepSeek's
    // serial queue is deliberately tied to its prompt/KV-cache behavior; applying it to a local
    // Agent causes every local chunk to wait even when the page-level pool runs in parallel.
    // Local service handles parallel requests (separate CLI process per request, SQLite WAL),
    // so match the content-side fan-out (desktop 4). Each local request still costs ~10s,
    // queue depth stays bounded by the page pool.
    const localAgentQueue = new TranslationQueue(4, 0, 0);

    // 远程 Provider 继续走原有 API；本机模式把相同翻译 prompt 发给本机 OpenAI-compatible 入口。
    function getService(config: Awaited<ReturnType<typeof getConfig>>, style?: PromptStyle, translationMode: TranslationMode = 'technical'): DeepSeekTranslationService {
      if (config.useLocalAgent) {
        const endpoint = new URL('/v1/chat/completions', getLocalAgentBaseUrl(config)).toString();
        return new DeepSeekTranslationService(config.localAgentToken || '', style, {
          endpoint,
          model: getLocalAgentModelId(config),
          translationMode,
        });
      }
      return new DeepSeekTranslationService(config.deepseekApiKey, style, { translationMode });
    }

    function getLocalAgentModelId(config: Awaited<ReturnType<typeof getConfig>>): string {
      const override = (config.localAgentModel || 'auto').trim();
      return override && override.toLowerCase() !== 'auto'
        ? (/^workbuddy:/i.test(override) ? override : config.localAgentProvider + ':' + override)
        : config.localAgentProvider;
    }

    function getLocalAgentBaseUrl(config: Awaited<ReturnType<typeof getConfig>>): string {
      let base = config.localAgentUrl || 'http://127.0.0.1:8789';
      while (base.endsWith('/')) base = base.slice(0, -1);
      return base;
    }

    function getLocalAgentHeaders(config: Awaited<ReturnType<typeof getConfig>>): Record<string, string> {
      return {
        'Content-Type': 'application/json',
        ...(config.localAgentToken ? { Authorization: 'Bearer ' + config.localAgentToken } : {}),
      };
    }


    /** SQLite cache lives beside the local model runtime, so webpage and document translations share it. */
    async function getLocalSqliteCache(config: Awaited<ReturnType<typeof getConfig>>, cacheKey: string): Promise<Map<string, string> | null> {
      if (!config.useLocalAgent) return null;
      try {
        const response = await fetch(new URL('/api/cache/translation/get', getLocalAgentBaseUrl(config)).toString(), {
          method: 'POST', headers: getLocalAgentHeaders(config), body: JSON.stringify({ cacheKey }),
        });
        if (!response.ok) return null;
        const result = await response.json() as { hit?: boolean; value?: unknown };
        if (!result.hit || !result.value || typeof result.value !== 'object' || Array.isArray(result.value)) return null;
        const entries = Object.entries(result.value as Record<string, unknown>)
          .filter((item): item is [string, string] => typeof item[1] === 'string');
        return entries.length ? new Map(entries) : null;
      } catch (error) {
        // Cache is an optimization. Service/cache failure must never block local translation.
        logger.debug('[Background] SQLite translation-cache read failed; continuing:', error);
        return null;
      }
    }

    async function setLocalSqliteCache(config: Awaited<ReturnType<typeof getConfig>>, cacheKey: string, translations: Map<string, string>): Promise<void> {
      if (!config.useLocalAgent || !translations.size) return;
      try {
        const value = Object.fromEntries(translations.entries());
        await fetch(new URL('/api/cache/translation/set', getLocalAgentBaseUrl(config)).toString(), {
          method: 'POST', headers: getLocalAgentHeaders(config),
          body: JSON.stringify({ cacheKey, value, ttlMs: 7 * 24 * 60 * 60 * 1000 }),
        });
      } catch (error) {
        logger.debug('[Background] SQLite translation-cache write failed; continuing:', error);
      }
    }

    async function deleteLocalSqliteCache(
      config: Awaited<ReturnType<typeof getConfig>>,
      cacheKey: string,
    ): Promise<void> {
      if (!config.useLocalAgent) return;
      try {
        await fetch(new URL('/api/cache/translation/delete', getLocalAgentBaseUrl(config)).toString(), {
          method: 'POST',
          headers: getLocalAgentHeaders(config),
          body: JSON.stringify({ cacheKey }),
        });
      } catch (error) {
        logger.debug('[Background] SQLite translation-cache delete failed; continuing:', error);
      }
    }

    /**
     * A document SDK Session remembers the first system prompt. Changing the editor contents must
     * therefore create a fresh scoped Session, not merely a new translation-cache key.
     * Use a small deterministic fingerprint (not the prompt text itself) in the Session version.
     */
    function getDocumentPromptVersion(systemPrompt: string | undefined, userTemplate: string | undefined): string {
      const value = (systemPrompt || '') + '\\u0000' + (userTemplate || '');
      let hash = 0x811c9dc5;
      for (let index = 0; index < value.length; index++) {
        hash = Math.imul(hash ^ value.charCodeAt(index), 0x01000193);
      }
      return 'book-session-v4-' + (hash >>> 0).toString(16);
    }

    function getEffectiveProviderKey(config: Awaited<ReturnType<typeof getConfig>>): string {
      return config.useLocalAgent
        ? ['local-agent', config.localAgentProvider, config.localAgentModel || 'auto', config.localAgentUrl || ''].join(':')
        : config.provider;
    }

    /**
     * 每次 background 启动都幂等重建菜单：onInstalled 不会在每次重载扩展时触发，
     * 新增的"高亮"菜单必须可靠出现。
     *
     * 并发合并与逐项等待在 utils/contextMenus 中：启动路径与 onInstalled
     * 路径可能同时调用，若 removeAll/create 交错执行会报
     * "Cannot create item with duplicate id …"。高亮开关的标题按持久化
     * 状态重建，避免 SW 重启后标题与实际模式不一致。
     */
    async function registerContextMenus(): Promise<void> {
      if (!isContextMenuSupported) return;
      const config = await getConfig().catch(() => null);
      await registerBrowserContextMenus(browser.contextMenus as unknown as ContextMenusApi, {
        highlightModeEnabled: config?.highlightModeEnabled === true,
        onCreateError: (id, error) => logger.warn(`Context menu creation failed for ${id}:`, error),
      });
    }
    void registerContextMenus();

    /** 持久化高亮模式，并把开关广播给所有标签页的 content script。 */
    async function setHighlightMode(enabled: boolean): Promise<void> {
      await setConfig({ highlightModeEnabled: enabled });
      const tabs = await browser.tabs.query({});
      for (const tab of tabs) {
        if (tab.id == null) continue;
        browser.tabs.sendMessage(tab.id, { action: 'highlightModeChanged', enabled }).catch(() => {});
      }
      if (isContextMenuSupported) {
        try {
          await browser.contextMenus.update('toggle-highlight-mode', {
            title: enabled ? '关闭高亮模式' : '开启高亮模式',
          });
        } catch {
          /* menu may not be registered yet */
        }
      }
    }

    browser.runtime.onInstalled.addListener(() => {
      logger.debug('Extension installed');
      void registerContextMenus();

      registerCommands();

      // 定时清理过期翻译缓存（alarms API 无需额外权限）。
      // 12h 一次：把长期不访问、已超 7 天 TTL 但仍残留在 storage 的条目清掉。
      try {
        if (browser.alarms) {
          browser.alarms.create('translation-cache-cleanup', { periodInMinutes: 12 * 60 });
        }
      } catch {
        /* ignore */
      }
    });

    // 定时任务：清理过期缓存
    if (browser.alarms) {
      browser.alarms.onAlarm.addListener((alarm) => {
        if (alarm.name === 'translation-cache-cleanup') {
          translationCache
            .pruneExpired()
            .then((n) => logger.debug('[Background] pruned', n, 'expired translation cache entries'))
            .catch(() => {});
        }
      });
    }

    // Only register command listener if commands API is supported
    if (isCommandsSupported) {
      try {
        browser.commands.onCommand.addListener(async (command) => {
          try {
            const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
            if (!tab?.id) return;

            switch (command) {
              case 'translate-page':
                browser.tabs.sendMessage(tab.id, { action: 'translatePage' }).catch(() => {});
                break;
              case 'restore-original':
                browser.tabs.sendMessage(tab.id, { action: 'restoreOriginal' }).catch(() => {});
                break;
          case 'toggle-translation':
            browser.tabs.sendMessage(tab.id, { action: 'toggleTranslation' }).catch(() => {});
            break;
          case 'chat-page': {
            // 打开浏览器级对话侧栏（Chrome sidePanel / Firefox sidebarAction）。
            // 面板自身向 background 取该页正文，不再用 iframe 注入网页 DOM。
            void openSidePanel(tab.id);
            break;
          }
            }
          } catch (error) {
            logger.warn('Command handling failed:', error);
          }
        });
      } catch (error) {
        logger.warn('Commands API not available:', error);
      }
    }

    if (isContextMenuSupported) {
      try {
        browser.contextMenus.onClicked.addListener(async (info, tab) => {
          if (!tab?.id) return;

          switch (info.menuItemId) {
            case 'translate-page':
              browser.tabs.sendMessage(tab.id, { action: 'translatePage' }).catch(() => {});
              break;
            case 'restore-original':
              browser.tabs.sendMessage(tab.id, { action: 'restoreOriginal' }).catch(() => {});
              break;
            case 'toggle-translation':
              browser.tabs.sendMessage(tab.id, { action: 'toggleTranslation' }).catch(() => {});
              break;
            case 'chat-page':
              // 右键菜单"用本页内容对话"：打开浏览器级侧栏对话这一页
              void openSidePanel(tab.id);
              break;
            case 'save-original':
              browser.tabs.sendMessage(tab.id, { action: 'saveOriginal' }).catch(() => {});
              break;
            case 'highlight-selection':
              browser.tabs.sendMessage(tab.id, {
                action: 'highlightSelection',
                text: info.selectionText || '',
              }).catch(() => {});
              break;
            case 'toggle-highlight-mode': {
              const config = await getConfig();
              await setHighlightMode(!config.highlightModeEnabled);
              break;
            }
          }
        });
      } catch (error) {
        logger.warn('Context menu click listener failed:', error);
      }
    }

    browser.runtime.onMessage.addListener(((message: BackgroundMessage, sender: browser.Runtime.MessageSender, sendResponse: (response: BackgroundResponse) => void) => {
      // parseHtml 等无 action 的消息由 offscreen 独占响应，避免两个监听者竞态。
      if (!isBackgroundActionMessage(message)) return false;
      // Handle messages asynchronously, ensuring config is loaded first
      (async () => {
        try {
          if (sidepanelOnlyMessageActions.has(message.action)
            && !isSidepanelPortUrl(sender.url, sidepanelUrl)) {
            sendResponse({ success: false, error: '该操作仅允许扩展网页对话面板调用' });
            return;
          }
          if (message.action === 'translateChunk') {
            await handleTranslateChunk(message, sendResponse as (r: TranslateChunkResponse) => void);
          } else if (message.action === 'translateChunkStream') {
            await handleTranslateChunkStream(message, sender, sendResponse as (r: TranslateChunkStreamResponse) => void);
          } else if (message.action === 'validateApiKey') {
            await handleValidateApiKey(message, sendResponse as (r: ValidateApiKeyResponse) => void);
          } else if (message.action === 'clearCache') {
            await handleClearCache(sendResponse as (r: ClearCacheResponse) => void);
          } else if (message.action === 'checkConfig') {
            await handleCheckConfig(sendResponse as (r: CheckConfigResponse) => void);
          } else if (message.action === 'getPageContext') {
            await handleGetPageContext(message, sendResponse as (r: GetPageContextResponse) => void);
          } else if (message.action === 'networkCaptureStart') {
            const tabId = await getActiveContentTabId(message.sourceTabId);
            if (tabId == null) sendResponse({ success: false, error: '找不到可捕获网络请求的网页标签页' });
            else {
              try {
                const snapshot = await enqueueNetworkCapture(async () => {
                  const current = networkCapture.snapshot();
                  const desired = message.preferredMode || 'auto';
                  const transportMatches = desired === 'auto'
                    || (desired === 'cdp' && current.mode === 'chromium-cdp')
                    || (desired === 'webRequest' && current.mode !== null && current.mode.endsWith('webRequest'));
                  return current.active && current.tabId === tabId
                    && current.includeBodies === (message.includeBodies === true) && transportMatches
                    ? current
                    : networkCapture.start(tabId, message.includeBodies === true, desired);
                });
                sendResponse({ success: true, snapshot });
              } catch (error) {
                sendResponse({ success: false, error: error instanceof Error ? error.message : String(error) });
              }
            }
          } else if (message.action === 'networkCaptureStop') {
            sendResponse({ success: true, snapshot: await enqueueNetworkCapture(() => networkCapture.stop()) });
          } else if (message.action === 'networkCaptureClear') {
            sendResponse({ success: true, snapshot: await enqueueNetworkCapture(async () => networkCapture.clear()) });
          } else if (message.action === 'translateEmbeddedFrames') {
            const tabId = message.tabId ?? sender.tab?.id;
            if (!tabId) {
              sendResponse({ success: false, error: '找不到目标标签页' });
            } else {
              try {
                // Omitting frameId broadcasts to every frame; top frame ignores the
                // flag, child frames translate their own document.
                await browser.tabs.sendMessage(tabId, {
                  action: 'translatePage',
                  frameFallback: true,
                });
                sendResponse({ success: true });
              } catch (error) {
                const msg = error instanceof Error ? error.message : 'relay failed';
                logger.warn('[Background] translateEmbeddedFrames failed:', msg);
                sendResponse({ success: false, error: msg });
              }
            }
          } else if (message.action === 'relayToContent') {
            await handleRelayToContent(message, sendResponse as (r: RelayToContentResponse) => void);
          } else if (message.action === 'fetchRemoteCss') {
            await handleFetchRemoteCss(message, sendResponse as (r: FetchRemoteCssResponse) => void);
          } else if (message.action === 'proxyServerFetch') {
            await handleProxyServerFetch(message, sendResponse as (r: ProxyServerFetchResponse) => void);
          } else if (message.action === 'openPdfReader') {
            await handleOpenPdfReader(
              message,
              sender,
              sendResponse as (r: OpenPdfReaderResponse) => void,
            );
          } else if (message.action === 'fetchPdfBinary') {
            await handleFetchPdfBinary(message, sendResponse as (r: FetchPdfBinaryResponse) => void);
          } else if (message.action === 'getHighlightMode') {
            const config = await getConfig();
            sendResponse({ success: true, enabled: config.highlightModeEnabled === true } satisfies GetHighlightModeResponse);
          } else if (message.action === 'setHighlightMode') {
            await setHighlightMode(message.enabled === true);
            sendResponse({ success: true, enabled: message.enabled === true } satisfies SetHighlightModeResponse);
          } else {
            // Unknown action, don't keep port open
            sendResponse({ success: false, error: 'Unknown action' });
          }
        } catch (error) {
          logger.error('[Background] Message handler error:', error);
          sendResponse({ success: false, error: error instanceof Error ? error.message : 'Unknown error' });
        }
      })();
      // Return true to keep the message channel open for async response
      return true;
    }) as browser.Runtime.OnMessageListener);

    /**
     * Download stylesheet text from the extension context. Content-script fetches are subject
     * to the host page's CORS policy, while this request runs under extension host permissions.
     * The request is deliberately credential-free and bounded so a page cannot make the
     * background download an unbounded response.
     */
    async function handleFetchRemoteCss(
      message: FetchRemoteCssMessage,
      sendResponse: (response: FetchRemoteCssResponse) => void,
    ): Promise<void> {
      let url: URL;
      try {
        url = new URL(message.url);
      } catch {
        sendResponse({ success: false, error: 'Invalid stylesheet URL' });
        return;
      }
      if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) {
        sendResponse({ success: false, error: 'Only credential-free HTTP(S) stylesheet URLs are allowed' });
        return;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6500);
      try {
        const response = await fetch(url.href, {
          signal: controller.signal,
          credentials: 'omit',
          redirect: 'follow',
        });
        const contentLength = Number(response.headers.get('content-length') || 0);
        if (contentLength > MAX_CSS_SHEET_BYTES) {
          sendResponse({ success: false, error: `Stylesheet exceeds ${MAX_CSS_SHEET_BYTES} byte limit` });
          return;
        }
        const css = response.ok ? await response.text() : '';
        if (new TextEncoder().encode(css).byteLength > MAX_CSS_SHEET_BYTES) {
          sendResponse({ success: false, error: `Stylesheet exceeds ${MAX_CSS_SHEET_BYTES} byte limit` });
          return;
        }
        sendResponse({
          success: true,
          url: response.url || url.href,
          status: response.status,
          css,
        });
      } catch (error) {
        sendResponse({
          success: false,
          error: controller.signal.aborted
            ? 'Stylesheet request timed out'
            : error instanceof Error ? error.message : String(error),
        });
      } finally {
        clearTimeout(timer);
      }
    }

    /**
     * 把 PDF 外壳页（iframe/embed 包裹的 PDF）替换成扩展自带的 PDF 阅读器。
     * 不硬编码任何站点：URL 形态由 findPdfSource 在页面侧判定，这里只做一次复核。
     */
    async function handleOpenPdfReader(
      message: OpenPdfReaderMessage,
      sender: browser.Runtime.MessageSender,
      sendResponse: (response: OpenPdfReaderResponse) => void,
    ): Promise<void> {
      if (!isPdfUrl(message.url) && !isPdfDownloadUrl(message.url)) {
        sendResponse({ success: false, error: 'Not a PDF URL' });
        return;
      }
      const readerUrl = browser.runtime.getURL(
        `/pdf-reader.html?url=${encodeURIComponent(message.url)}`,
      );
      try {
        const tabId = message.tabId ?? sender.tab?.id;
        if (tabId !== undefined) await browser.tabs.update(tabId, { url: readerUrl });
        else await browser.tabs.create({ url: readerUrl });
        sendResponse({ success: true });
      } catch (error) {
        sendResponse({ success: false, error: error instanceof Error ? error.message : String(error) });
      }
    }

    /**
     * Fetch PDF bytes in the background so the reader can feed pdf.js with `data`.
     * Keeps cookies (many publishers require the session) and caps the payload.
     */
    async function handleFetchPdfBinary(
      message: FetchPdfBinaryMessage,
      sendResponse: (response: FetchPdfBinaryResponse) => void,
    ): Promise<void> {
      let url: URL;
      try {
        url = new URL(message.url);
      } catch {
        sendResponse({ success: false, error: 'Invalid PDF URL' });
        return;
      }
      if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) {
        sendResponse({ success: false, error: 'Only credential-free HTTP(S) PDF URLs are allowed' });
        return;
      }

      const MAX_PDF_BYTES = 30 * 1024 * 1024;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 30000);
      try {
        let response = await fetch(url.href, {
          signal: controller.signal,
          credentials: 'include',
          redirect: 'follow',
        });
        // File hosts often return HTML instead of bytes: Drive's "confirm
        // download" interstitial, Dropbox's `dl=0` preview page, etc. Retry
        // with the host's force-download switch before handing HTML to pdf.js.
        if (/text\/html/i.test(response.headers.get('content-type') || '')) {
          const html = await response.text();
          const retryUrl = new URL(url.href);
          const retryCandidates: string[] = [];
          const addRetryCandidate = (candidate: string | null | undefined): void => {
            if (!candidate || candidate === url.href || retryCandidates.includes(candidate)) return;
            retryCandidates.push(candidate);
          };

          if (retryUrl.searchParams.get('dl') === '0') {
            retryUrl.searchParams.set('dl', '1');
            addRetryCandidate(retryUrl.href);
          } else if (isPdfDownloadUrl(url.href)) {
            const confirm = /(?:[?&]|&amp;)confirm=([^&"'\s]+)/i.exec(html)?.[1];
            if (confirm) {
              const uuid = /(?:[?&]|&amp;)uuid=([^&"'\s]+)/i.exec(html)?.[1];
              retryUrl.searchParams.set('confirm', decodeURIComponent(confirm));
              if (uuid) retryUrl.searchParams.set('uuid', decodeURIComponent(uuid));
              addRetryCandidate(retryUrl.href);
            }
          } else {
            // GitHub/GitLab-style `/blob/...pdf` file pages are HTML; request
            // the raw file route so pdf.js receives bytes, not the viewer page.
            const rawUrl = pdfRawUrlFromFilePage(url.href);
            if (rawUrl) {
              retryUrl.href = rawUrl;
              addRetryCandidate(retryUrl.href);
            }
          }

          // Some PDF readers serve an HTML viewer at `/pdf/<id>` and load the
          // real PDF from an asset URL (often declared in metadata/embeds or
          // referenced inside an inline script). Mine that URL from the HTML.
          addRetryCandidate(extractPdfUrlFromHtml(html, response.url || url.href));

          if (retryCandidates.length === 0) {
            sendResponse({ success: false, error: 'PDF download returned an HTML page instead of the file' });
            return;
          }
          let retryResponse: Response | null = null;
          for (const candidate of retryCandidates) {
            let candidateResponse: Response;
            try {
              candidateResponse = await fetch(candidate, {
                signal: controller.signal,
                credentials: 'include',
                redirect: 'follow',
              });
            } catch (error) {
              if (controller.signal.aborted) throw error;
              continue;
            }
            if (/text\/html/i.test(candidateResponse.headers.get('content-type') || '')) {
              continue;
            }
            retryResponse = candidateResponse;
            break;
          }
          if (!retryResponse) {
            sendResponse({ success: false, error: 'PDF download returned an HTML page instead of the file' });
            return;
          }
          response = retryResponse;
        }
        const declared = Number(response.headers.get('content-length') || 0);
        if (declared > MAX_PDF_BYTES) {
          sendResponse({ success: false, error: `PDF exceeds ${MAX_PDF_BYTES} byte limit` });
          return;
        }
        if (!response.ok) {
          sendResponse({ success: false, error: `PDF download failed (HTTP ${response.status})` });
          return;
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.byteLength > MAX_PDF_BYTES) {
          sendResponse({ success: false, error: `PDF exceeds ${MAX_PDF_BYTES} byte limit` });
          return;
        }
        let binary = '';
        for (let i = 0; i < bytes.length; i += 0x8000) {
          binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        }
        const disposition = response.headers.get('content-disposition') || '';
        const encodedName = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
        const plainName = /filename="?([^";]+)"?/i.exec(disposition)?.[1];
        let fileName: string | undefined;
        try {
          fileName = encodedName ? decodeURIComponent(encodedName) : plainName || undefined;
        } catch {
          fileName = plainName || undefined;
        }
        sendResponse({
          success: true,
          base64: btoa(binary),
          status: response.status,
          contentType: response.headers.get('content-type') || '',
          fileName,
        });
      } catch (error) {
        sendResponse({
          success: false,
          error: controller.signal.aborted
            ? 'PDF download timed out'
            : error instanceof Error ? error.message : String(error),
        });
      } finally {
        clearTimeout(timer);
      }
    }

    /**
     * 在扩展上下文转发翻译服务端请求。
     *
     * content script 的跨源 fetch 遵循所在页面的 CORS/CSP（Chrome 85+ 起），
     * 带 `connect-src 'self'` 的页面会直接抛 `Failed to fetch`，请求根本到不了服务端。
     * 这里由 background 发起，不受页面 CSP 约束。
     * 整页翻译耗时较长，MV3 service worker 靠未决 message 通道保活；该通道只用于
     * 直连失败后的重试，正常路径仍由 content script 直连。
     */
    async function handleProxyServerFetch(
      message: ProxyServerFetchMessage,
      sendResponse: (response: ProxyServerFetchResponse) => void,
    ): Promise<void> {
      let parsed: URL;
      try {
        parsed = new URL(message.url);
      } catch {
        sendResponse({ success: false, error: 'Invalid server URL' });
        return;
      }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        sendResponse({ success: false, error: 'Only HTTP(S) server URLs are allowed' });
        return;
      }
      try {
        const response = await fetch(message.url, {
          method: message.method,
          headers: message.headers,
          body: message.body,
          credentials: 'omit',
          redirect: 'follow',
        });
        const responseHeaders: Record<string, string> = {};
        const cacheWarning = response.headers.get('X-Translate-Warning');
        if (cacheWarning) responseHeaders['x-translate-warning'] = cacheWarning;
        sendResponse({
          success: true,
          status: response.status,
          statusText: response.statusText,
          headers: responseHeaders,
          body: await response.text(),
        });
      } catch (error) {
        sendResponse({
          success: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    async function handleTranslateChunk(
      message: TranslateChunkMessage,
      sendResponse: (response: TranslateChunkResponse) => void
    ) {
      try {
        const config = await getConfig();
        if (needsLocalDeepSeekKey(config) && !config.deepseekApiKey) {
          sendResponse({ success: false, error: 'DeepSeek API Key not configured' });
          return;
        }

        const { jsonContent, sourceLang, targetLang, cacheKey: providedCacheKey, pageUrl, glossary, literaryContext, taskInstructions, forceRefresh, documentSystemPromptOverride, documentUserPromptTemplate, voiceContext, precedingSegments, codeBuddyTaskProfiles } = message;
        // A document may explicitly enter literary mode even when the global profile is technical.
        const translationMode: TranslationMode = message.translationMode === 'literary' || !!literaryContext
          ? 'literary'
          : (message.translationMode === 'technical' ? 'technical' : config.translationMode || 'technical');
        // Literary translations must never consume the generic term glossary. Entity names are
        // carried by the literary context/memory and the prompt decides how each name is rendered.
        const effectiveGlossary = translationMode === 'literary' ? undefined : glossary;

        // Cache is keyed per request, but older entries may contain a syntactically valid partial LLM response.
        // Parse IDs before cache lookup so such entries can never masquerade as a full translation.
        let inputBlocks: Array<{ id: string; text?: string }> = [];
        let inputIds: string[] = [];
        let validInputIds = false;
        try {
          const parsedInput: unknown = JSON.parse(jsonContent);
          if (Array.isArray(parsedInput)) {
            inputBlocks = parsedInput.filter((block): block is { id: string; text?: string } =>
              !!block && typeof block === 'object' && typeof block.id === 'string' && !!block.id,
            );
            inputIds = inputBlocks.map((block) => block.id);
            validInputIds = inputBlocks.length === parsedInput.length &&
              inputIds.length > 0 &&
              new Set(inputIds).size === inputIds.length;
          }
        } catch {
          // Preserve the normal translation error path for invalid JSON; cache reuse is disabled.
        }

        const matchedRule = pageUrl ? matchSiteRule(pageUrl) : null;
        const sitePrompt = matchedRule ? buildSitePrompt(matchedRule.siteRule) : '';
        // 仅书籍文档请求会传 literaryContext。合并到 service prompt 与 cache fingerprint，
        // 普通网页不传该字段，因此网页翻译行为和既有缓存 key 保持不变。
        const effectivePrompt = [sitePrompt, literaryContext?.trim(), taskInstructions?.trim(), documentSystemPromptOverride?.trim(), documentUserPromptTemplate?.trim()]
          .filter((value): value is string => !!value)
          .join('\n\n');

        // 文风由调用方显式传递；缺省时回退用户配置。缓存 key 与 Prompt 必须使用同一值。
        const promptStyle = message.promptStyle ?? config.promptStyle;
        const translationProfileHash = config.useLocalAgent && codeBuddyTaskProfiles?.translation
          ? String(simpleHash(JSON.stringify(codeBuddyTaskProfiles.translation))) : '';

        // 缓存 key 纳入 glossary + sitePrompt：改术语表/站点规则后不再命中旧脏缓存（分析报告 P0）。
        // glossary/sitePrompt 为空时 key 与改动前一致，旧缓存不无谓失效。
        // 声音画像/关系规则/锚点发生变化时必须失效旧文学译文缓存。这个 hash 只进入缓存身份，
        // 不进入 system prompt；普通网页请求没有 voiceContext，缓存身份和行为保持不变。
        const literaryContextHash = voiceContext === undefined && !precedingSegments?.length
          ? ''
          : String(simpleHash(JSON.stringify({
              policyVersion: 'character-voice-v3',
              voiceContext: voiceContext ?? null,
              precedingSegments: (precedingSegments || []).slice(-4),
            })));
        const cachePromptFingerprint = effectivePrompt +
          (literaryContextHash ? '|literary-context-v3:' + literaryContextHash : '') +
          (translationProfileHash ? '|codebuddy-translation-v1:' + translationProfileHash : '');
        const cacheKey = providedCacheKey
          ? providedCacheKey + '|mode:' + translationMode + (literaryContextHash ? '|literary-context-v3:' + literaryContextHash : '') +
            (translationProfileHash ? '|codebuddy-translation-v1:' + translationProfileHash : '')
          : generateTranslationCacheKey(
            jsonContent,
            sourceLang,
            targetLang,
            getEffectiveProviderKey(config),
            promptStyle,
            effectiveGlossary,
            cachePromptFingerprint,
            translationMode,
          );

        // Check the extension cache first: an in-memory hit avoids even a loopback HTTP hop.
        // In local-agent mode, check SQLite only after an extension-cache miss.
        // 空转脏缓存（模型曾把原文照抄返回并入库）必须自愈：命中即驱逐，继续走 fresh 翻译，
        // 否则旧的英文"译文"永远冒充中文返回。
        const isNoOpCacheEntry = (entry: Map<string, string>): boolean =>
          validInputIds && sourceLang !== targetLang &&
          isAllLongBlocksNoOp(entry, inputBlocks, inputIds);
        // 强制重译只跳过读取；新结果仍写回同一 key，后续普通翻译可重新命中。
        if (!forceRefresh) {
        const cached = await getCachedTranslation(cacheKey);
        if (cached?.size) {
          if (validInputIds && hasCompleteTranslationSet(cached, inputIds) && !isNoOpCacheEntry(cached)) {
            // Keep the shared SQLite cache warm, but don't make a good cached translation wait on I/O.
            if (config.useLocalAgent) {
              void setLocalSqliteCache(config, cacheKey, cached);
            }
            const cacheResult = inputIds.map((id) => [id, cached.get(id)!] as [string, string]);
            sendResponse({
              success: true,
              result: cacheResult,
              trace: {
                inputBytes: jsonContent.length,
                estInputTokens: Math.ceil(jsonContent.length / 4),
                reservedMaxTokens: Math.max(256, Math.ceil(Math.ceil(jsonContent.length / 4) * 2 * 1.2)),
                outputBytes: JSON.stringify(cacheResult).length,
                outputBlocks: cacheResult.length,
                outputIds: inputIds.slice(0, 30),
                outputPreview: '',
                missingInResponse: [],
                jsonParseFailed: false,
                outputTail: '',
                parseError: '',
                cacheSource: 'extension-cache',
                provider: config.useLocalAgent ? 'local-agent' : 'deepseek',
                translationMode,
              },
            });
            return;
          }
          logger.warn('[Background] Ignoring incomplete/no-op/invalid extension translation cache entry:', cacheKey);
          await translationCache.remove(cacheKey);
          if (config.useLocalAgent) await deleteLocalSqliteCache(config, cacheKey);
        }
        if (config.useLocalAgent) {
          const localCached = await getLocalSqliteCache(config, cacheKey);
          if (localCached?.size) {
            if (validInputIds && hasCompleteTranslationSet(localCached, inputIds) && !isNoOpCacheEntry(localCached)) {
              void cacheTranslation(cacheKey, localCached).catch((error) => {
                logger.debug('[Background] Failed to warm extension cache from SQLite:', error);
              });
              const cacheResult = inputIds.map((id) => [id, localCached.get(id)!] as [string, string]);
              sendResponse({
                success: true,
                result: cacheResult,
                trace: {
                  inputBytes: jsonContent.length,
                  estInputTokens: Math.ceil(jsonContent.length / 4),
                  reservedMaxTokens: Math.max(256, Math.ceil(Math.ceil(jsonContent.length / 4) * 2 * 1.2)),
                  outputBytes: JSON.stringify(cacheResult).length,
                  outputBlocks: cacheResult.length,
                  outputIds: inputIds.slice(0, 30),
                  outputPreview: '',
                  missingInResponse: [],
                  jsonParseFailed: false,
                  outputTail: '',
                  parseError: '',
                  cacheSource: 'local-sqlite-cache',
                  provider: 'local-agent',
                  translationMode,
                },
              });
              return;
            }
            logger.warn('[Background] Ignoring incomplete/no-op/invalid SQLite translation cache entry:', cacheKey);
            await deleteLocalSqliteCache(config, cacheKey);
          }
        }
        }

        const service = getService(config, promptStyle, translationMode);

        // [ChunkTrace] 入参快照：记录每个 chunk 的输入 ids、估算 token、
        // max_tokens 预算。出现 missing 时直接定位是哪个 chunk / 哪几个 id。
        const inputBytes = jsonContent.length;
        const estInputTokens = Math.ceil(inputBytes / 4);
        const reservedMaxTokens = Math.max(256, Math.ceil(estInputTokens * 2 * 1.2));
        logger.debug(
          '[Background][ChunkTrace] INPUT',
          `inputBlocks=${inputBlocks.length}`,
          `inputIds=[${inputIds.join(',')}]`,
          `inputBytes=${inputBytes}`,
          `estInputTokens=${estInputTokens}`,
          `reservedMaxTokens=${reservedMaxTokens}`,
          `sourceLang=${sourceLang}`,
          `targetLang=${targetLang}`,
        );

        const queue = config.useLocalAgent ? localAgentQueue : globalQueue;
        const enqueuedAt = performance.now();
        const singleflightKey = forceRefresh ? cacheKey + '|force-refresh|' + performance.now().toString() : cacheKey;
        const jsonResult = await translateSingleflight(singleflightKey, () =>
          queue.add(async () => {
            const providerStartedAt = performance.now();
            logger.debug('[Background][Perf] Translation dequeued', {
              localAgent: config.useLocalAgent,
              queueWaitMs: Math.round(providerStartedAt - enqueuedAt),
              queuePending: queue.pendingCount,
              queueRunning: queue.runningCount,
              inputChars: jsonContent.length,
            });
            let outputChars = 0;
            try {
              const translated = await service.translate(
                jsonContent, sourceLang, targetLang, effectiveGlossary, effectivePrompt,
                message.responseFormat,
                message.documentSessionId || voiceContext !== undefined || !!documentSystemPromptOverride?.trim() || !!documentUserPromptTemplate?.trim() || !!taskInstructions?.trim() || codeBuddyTaskProfiles !== undefined
                  ? {
                      ...(message.documentSessionId ? { documentSessionId: message.documentSessionId } : {}),
                      sessionLane: message.documentSessionLane,
                      role: 'translation',
                      sourceLang,
                      targetLang,
                      promptStyle,
                      translationMode,
                      contextVersion: getDocumentPromptVersion(documentSystemPromptOverride, documentUserPromptTemplate) +
                        (literaryContextHash ? '|literary-context-v3:' + literaryContextHash : '') +
                        (translationProfileHash ? '|codebuddy-translation-v1:' + translationProfileHash : ''),
                      taskProfiles: codeBuddyTaskProfiles,
                      systemPromptOverride: documentSystemPromptOverride,
                      userPromptTemplate: documentUserPromptTemplate,
                      ...(voiceContext !== undefined ? { voiceContext } : {}),
                      ...(precedingSegments?.length ? { precedingSegments: precedingSegments.slice(-4) } : {}),
                    }
                  : undefined,
              );
              outputChars = translated.length;
              return translated;
            } finally {
              logger.debug('[Background][Perf] Translation provider returned', {
                localAgent: config.useLocalAgent,
                providerDurationMs: Math.round(performance.now() - providerStartedAt),
                outputChars,
              });
            }
          })
        );

        // [ChunkTrace] 出参快照：成功解析 → 对比 inputIds 找出 response 里
        // 缺哪些 id；如果 parse 失败 → 拿到截断的尾巴判断是不是触顶。
        // 把这些字段打包成 `trace` 一起 sendResponse 回去，让 content 端
        // 不用再翻 background 的 console 也能看到根因。
        let outputIds: string[] = [];
        let outputBytes = 0;
        let jsonParseFailed = false;
        let outputTail = '';
        let parseErrorMsg = '';
        try {
          const parsed = JSON.parse(jsonResult);
          const translations = parsed.translations || parsed;
          if (Array.isArray(translations)) {
            outputIds = translations
              .map((t: { id?: string }) => (typeof t?.id === 'string' ? t.id : null))
              .filter((id: string | null): id is string => !!id);
          }
          outputBytes = jsonResult.length;
        } catch (parseErr) {
          jsonParseFailed = true;
          outputBytes = jsonResult.length;
          outputTail = jsonResult.slice(-200);
          parseErrorMsg = parseErr instanceof Error ? parseErr.message : String(parseErr);
          logger.error(
            '[Background][ChunkTrace] OUTPUT NOT VALID JSON — likely truncated at max_tokens ceiling',
            {
              inputBlocks: inputBlocks.length,
              outputBytes,
              reservedMaxTokens,
              outputTail,
              parseError: parseErrorMsg,
            },
          );
        }
        const missingInResponse = inputIds.filter((id) => !outputIds.includes(id));
        logger.debug(
          '[Background][ChunkTrace] OUTPUT',
          `outputBlocks=${outputIds.length}`,
          `outputBytes=${outputBytes}`,
          `missingInResponse=${JSON.stringify(missingInResponse)}`,
        );
        if (missingInResponse.length > 0) {
          logger.warn(
            '[Background][ChunkTrace] MISSING — model did not return entries for:',
            missingInResponse,
            'reservedMaxTokens was',
            reservedMaxTokens,
            '(try increasing estimateMaxTokens or split chunk smaller)',
          );
        }

        const result = processTranslationResult(jsonResult);
        // 整批空转（长段全部原文返回）= 模型没翻译：当失败、不入库、不返回，
        // 让调用方走现有重试/缩小重发链路。否则英文会冒充译文存住并 poison 缓存。
        if (validInputIds && sourceLang !== targetLang &&
          isAllLongBlocksNoOp(result, inputBlocks, inputIds)) {
          const noOpError =
            '模型本批 ' + inputIds.length + ' 段全部原文返回（未实际翻译）：' +
            '本机模型可能太弱、指令没跟上或内容被过滤。已跳过缓存并标记失败，可重试；' +
            '若反复出现请更换更大的本机模型后重试。';
          logger.error('[Background] Translation result is all no-op (untranslated):', {
            cacheKey,
            inputCount: inputIds.length,
          });
          await translationCache.remove(cacheKey);
          await deleteLocalSqliteCache(config, cacheKey);
          sendResponse({ success: false, error: noOpError });
          return;
        }
        if (validInputIds && hasCompleteTranslationSet(result, inputIds)) {
          await Promise.all([
            cacheTranslation(cacheKey, result),
            setLocalSqliteCache(config, cacheKey, result),
          ]);
        } else {
          // 不缓存部分结果，否则下一次同一请求会永久命中缺译文的旧缓存。
          logger.warn('[Background] Translation result is incomplete; skipping cache write:', {
            cacheKey,
            inputCount: inputIds.length,
            outputCount: result.size,
            missingIds: inputIds.filter((id) => !result.has(id)).slice(0, 20),
          });
          await translationCache.remove(cacheKey);
          await deleteLocalSqliteCache(config, cacheKey);
        }

        // 传给 content 端的诊断包：把上面 [ChunkTrace] 的关键字段集中
        // 起来，content 收到 missing 时直接 console.log 出来，定位根因
        // 不用再翻 background console。
        const trace: ChunkTrace = {
          inputBytes,
          estInputTokens,
          reservedMaxTokens,
          outputBytes,
          outputBlocks: outputIds.length,
          // 模型实际返回的 id 列表——如果跟 inputIds 不重合（即 background
          // log 里 missingInResponse=inputIds），看这个就知道模型用了什
          // 么奇怪的 id（数字/英文/截断）。也帮助区分"id 不匹配"和"id 缺
          // 失"两种情况。
          outputIds: outputIds.slice(0, 30),
          // input vs output 交集=0 时，看 response 头 200 字判断是哪种情况：
          // 1) 返了 JSON 但 ids 错（id 字段名不对、用了数字/英文）
          // 2) 返了 text 而不是 JSON（prompt 失效）
          // 3) 返了截断的 JSON（max_tokens 触顶）
          outputPreview: jsonResult.substring(0, 200),
          missingInResponse,
          jsonParseFailed,
          outputTail: jsonParseFailed ? outputTail : '',
          parseError: parseErrorMsg,
          cacheSource: 'model',
          provider: config.useLocalAgent ? 'local-agent' : 'deepseek',
          translationMode,
        };
        sendResponse({ success: true, result: Array.from(result.entries()), trace });
      } catch (error) {
        logger.error('[Background] translateChunk error:', error);
        logger.error('[Background] Full error details:', {
          name: error instanceof Error ? error.name : 'unknown',
          message: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack?.substring(0, 500) : null,
        });
        sendResponse({
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error',
          debugInfo: error instanceof Error ? {
            name: error.name,
            stack: error.stack?.substring(0, 300),
          } : null,
        });
      }
    }

    async function handleTranslateChunkStream(
      message: TranslateChunkStreamMessage,
      sender: browser.Runtime.MessageSender,
      sendResponse: (response: TranslateChunkStreamResponse) => void
    ) {
      try {
        const config = await getConfig();
        if (needsLocalDeepSeekKey(config) && !config.deepseekApiKey) {
          sendResponse({ success: false, error: 'DeepSeek API Key not configured' });
          return;
        }

        const { jsonContent, sourceLang, targetLang, pageUrl, glossary } = message;
        const translationMode: TranslationMode = message.translationMode ?? config.translationMode ?? 'technical';
        const effectiveGlossary = translationMode === 'literary' ? undefined : glossary;

        const matchedRule = pageUrl ? matchSiteRule(pageUrl) : null;
        const sitePrompt = matchedRule ? buildSitePrompt(matchedRule.siteRule) : '';

        // 文风：同 handleTranslateChunk，优先用页级检测结果，缺省回退配置。
        const promptStyle = message.promptStyle ?? config.promptStyle;

        const service = getService(config, promptStyle, translationMode);

        const stream = service.translateStream(
          jsonContent,
          sourceLang,
          targetLang,
          effectiveGlossary,
          sitePrompt
        );

        let finalContent = '';
        const streamTabId = message.tabId ?? sender.tab?.id;
        for await (const partial of stream) {
          finalContent = partial;
          // 发送中间结果到 content script
          if (streamTabId === undefined) continue;
          try {
            await browser.tabs.sendMessage(streamTabId, {
              action: 'translationStreamUpdate',
              partial,
            });
          } catch {
            // tab 可能已关闭，忽略
          }
        }

        const result = processTranslationResult(finalContent);

        // [StreamTrace] 诊断：把模型返回的前 3 条译文贴出来，确认是否 no-op
        try {
          const parsed = JSON.parse(finalContent);
          const translations = parsed.translations || parsed;
          if (Array.isArray(translations)) {
            const streamInputIds = (() => {
              try { return (JSON.parse(message.jsonContent) as Array<{ id: string; text: string }>).map((b) => b); }
              catch { return []; }
            })();
            const sample = translations.slice(0, 3).map((t: { id?: string; translated_text?: string }) => ({
              id: t.id,
              text: typeof t.translated_text === 'string' ? t.translated_text.substring(0, 80) : 'N/A',
            }));
            const noOpCount = translations.filter((t: { translated_text?: string }, i: number) => {
              const inputBlock = streamInputIds[i];
              return inputBlock && t.translated_text === inputBlock.text;
            }).length;
            logger.debug(
              '[Background][StreamTrace] sample=',
              JSON.stringify(sample),
              `noOpCount=${noOpCount}/${translations.length}`,
            );
          }
        } catch {
          /* 不是有效 JSON 时下面的 processTranslationResult 会抛 */
        }

        sendResponse({ success: true, result: Array.from(result.entries()) });
      } catch (error) {
        logger.error('[Background] translateChunkStream error:', error);
        sendResponse({
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error',
        });
      }
    }

    async function handleValidateApiKey(
      message: ValidateApiKeyMessage,
      sendResponse: (response: ValidateApiKeyResponse) => void
    ) {
      try {
        const { apiKey } = message;
        if (!apiKey) {
          sendResponse({ success: false, error: 'API Key 不能为空' });
          return;
        }

        const config = await getConfig();
        logger.debug('[Background] Validating API Key, length:', apiKey.length);

        const service = new DeepSeekTranslationService(apiKey, config.promptStyle);
        const testContent = JSON.stringify([{ id: 'test', text: 'Hello' }]);

        const timeout = new Promise((_, reject) => {
          setTimeout(() => reject(new Error('请求超时（10秒）')), 10000);
        });

        await Promise.race([
          service.translate(testContent, 'en', 'zh', undefined),
          timeout,
        ]);
        
        sendResponse({ success: true });
      } catch (error) {
        logger.error('[Background] API Key validation failed:', error);
        const errorMsg = error instanceof Error ? error.message : '验证失败';
        logger.error('[Background] Full error stack:', error);
        sendResponse({
          success: false,
          error: errorMsg,
          debugInfo: error instanceof Error ? {
            name: error.name,
            message: error.message,
            stack: error.stack?.substring(0, 300),
          } : null,
        });
      }
    }

    async function handleClearCache(sendResponse: (response: ClearCacheResponse) => void) {
      try {
        // 清理浏览器缓存和本机 SQLite 是两个独立操作；不能把本机请求失败也报告成整体成功。
        await clearAllCache();
        const config = await getConfig();
        if (config.useLocalAgent) {
          let response: Response;
          try {
            response = await fetch(new URL('/api/cache/translation', getLocalAgentBaseUrl(config)).toString(), {
              method: 'DELETE', headers: getLocalAgentHeaders(config),
            });
          } catch (error) {
            logger.warn('[Background] SQLite cache clear request failed:', error);
            sendResponse({
              success: false,
              error: '浏览器扩展缓存已尝试清理，但本机 SQLite 缓存未能连接清除。请确认本机服务正在运行、地址正确且 Token 一致，然后重试。',
            });
            return;
          }
          if (!response.ok) {
            logger.warn('[Background] SQLite cache clear returned HTTP ' + response.status);
            sendResponse({
              success: false,
              error: '浏览器扩展缓存已尝试清理，但本机 SQLite 缓存清理失败（HTTP ' + response.status + '）。请检查服务地址和 Token 后重试。',
            });
            return;
          }
        }
        sendResponse({ success: true });
      } catch (error) {
        sendResponse({
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error',
        });
      }
    }

    async function handleCheckConfig(sendResponse: (response: CheckConfigResponse) => void) {
      try {
        const config = await getConfig();
        if (config.useLocalAgent) {
          let base = (config.localAgentUrl || 'http://127.0.0.1:8789').trim();
          while (base.endsWith('/')) base = base.slice(0, -1);
          // 用户常只填「127.0.0.1:8789」而漏掉协议，直接交给 new URL 会抛 Invalid URL。
          if (base && !/^https?:\/\//i.test(base)) base = 'http://' + base;
          let endpoint: string;
          try {
            endpoint = new URL('/v1/models', base).toString();
          } catch {
            sendResponse({ success: false, error: `本机服务地址无效：${config.localAgentUrl || '(空)'}。请填写完整地址，例如 http://127.0.0.1:8789` });
            return;
          }
          const headers: Record<string, string> = { 'Content-Type': 'application/json' };
          if (config.localAgentToken) headers.Authorization = 'Bearer ' + config.localAgentToken;
          // /v1/models checks that the service is online and that the shared token is valid.
          try {
            const response = await fetch(endpoint, { headers });
            if (!response.ok) throw new Error('本机服务返回 HTTP ' + response.status);
            sendResponse({ success: true, config });
          } catch (error) {
            // fetch 对「连不上」一律只给 TypeError: Failed to fetch，对用户毫无信息量；
            // 换成能直接照做的提示（服务没起 / 地址端口不对 / Token 不匹配）。
            const detail = error instanceof Error ? error.message : String(error);
            const unreachable = /failed to fetch|networkerror|load failed/i.test(detail);
            sendResponse({
              success: false,
              error: unreachable
                ? `无法连接本机服务（${base}）：端口没在监听或地址不对。请先启动 Literature Service，或在上方改成本机服务地址后重试。`
                : `本机服务校验失败：${detail}`,
            });
          }
        } else if (!needsLocalDeepSeekKey(config) || config.deepseekApiKey) {
          sendResponse({ success: true, config });
        } else {
          sendResponse({ success: false, error: 'API Key 未配置' });
        }
      } catch (error) {
        logger.error('[Background] checkConfig error:', error);
        sendResponse({ success: false, error: error instanceof Error ? error.message : 'Unknown error' });
      }
    }

    async function handleGetPageContext(
      message: GetPageContextMessage,
      sendResponse: (response: GetPageContextResponse) => void
    ) {
      let tabId: number | null = null;
      try {
        tabId = await getActiveContentTabId(message.sourceTabId);
        if (tabId == null) {
          sendResponse({ success: false, error: '找不到可读取内容的标签页' });
          return;
        }

        // 1) 主路径：让该页的 content script 提取正文作为上下文。
        let ctx: PageContext | null = null;
        try {
          ctx = (await browser.tabs.sendMessage(tabId, {
            action: 'extractChatContext',
          })) as PageContext | null;
        } catch {
          // 连接失败（无 content script）：走下方 offscreen 兜底
          ctx = null;
        }

        // 2) 兜底路径：content script 取不到（无脚本 / 返回空）时，
        //    用 offscreen 文档的 DOMParser 解析页面 HTML 抽正文。
        if (!ctx || !ctx.text) {
          const offscreenCtx = await getPageContextViaOffscreen(tabId);
          if (offscreenCtx?.text) {
            sendResponse({ success: true, context: offscreenCtx, tabId });
            return;
          }
        } else {
          sendResponse({ success: true, context: ctx, tabId });
          return;
        }

        // 3) 都失败：按页面类型给友好提示（chrome:// 等仍走手动粘贴）。
        let hint = '无法提取该页面的正文内容，请手动复制正文后粘贴到对话框';
        try {
          const t = await browser.tabs.get(tabId);
          if (t?.url?.startsWith('file://')) {
            hint = '无法读取本机文件：请在扩展管理页（chrome://extensions）开启"允许访问文件网址"后重试';
          } else if (t?.url?.startsWith('chrome://') || t?.url?.startsWith('about:')) {
            hint = '该页面（浏览器内部页）的脚本读取受限，CDP DOM 兜底也未取到正文；请手动复制正文后粘贴到对话框';
          }
        } catch {
          /* tab 可能已关闭 */
        }
        sendResponse({ success: false, error: hint });
      } catch (error) {
        const msg = error instanceof Error ? error.message : '提取页面内容失败';
        logger.error('[Background] getPageContext error:', error);
        sendResponse({ success: false, error: msg });
      }
    }

    /**
     * 兜底：用 offscreen 文档解析页面取正文。
     * 流程：Content Script → scripting.executeScript → Chrome Debugger/CDP 拿 HTML
     * → offscreen DOMParser 抽正文。浏览器保留页面仍无法绕过访问限制。
     */
    async function getPageContextViaOffscreen(tabId: number): Promise<PageContext | null> {
      try {
        // Scripting 是轻量首选；只有脚本注入失败时才短暂 attach Debugger。
        // Debugger 读取后会立即 detach，不长期占用 DevTools 调试会话。
        const scriptingHtml = await getPageHtmlViaScripting(tabId);
        const chromeApi = (globalThis as unknown as { chrome?: { debugger?: Parameters<typeof readPageHtmlWithDebuggerDetailed>[0] } }).chrome;
        const debuggerRead = scriptingHtml ? null : await readPageHtmlWithDebuggerDetailed(chromeApi?.debugger, tabId);
        const html = scriptingHtml || debuggerRead?.html;
        if (debuggerRead?.error) {
          logger.debug('[Background] debugger page read failed:', debuggerRead.error);
        }
        if (!html) return null;
        const text = (await parseHtmlViaOffscreen(html))
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 16000);
        if (!text) return null;
        const t = await browser.tabs.get(tabId).catch(() => null);
        return { title: t?.title ?? '', url: t?.url ?? '', text };
      } catch (err) {
        logger.debug('[Background] offscreen 兜底取正文失败:', err instanceof Error ? err.message : err);
        return null;
      }
    }

    // ============================================================
    // 消息中枢：把发给 content script 的消息统一由 background 转发，
    // 失败（无 content script / 页面已导航）时返回统一错误，方便 UI 处理。
    // ============================================================
    async function handleRelayToContent(
      message: RelayToContentMessage,
      sendResponse: (response: RelayToContentResponse) => void
    ) {
      let tabUrl: string | undefined;
      try {
        const tab = await browser.tabs.get(message.tabId).catch(() => null);
        tabUrl = tab?.url ?? undefined;
        const response = await browser.tabs.sendMessage(message.tabId, message.message);
        sendResponse({ success: true, response: response ?? null });
      } catch (error) {
        const failure = describeRelayFailure(error, tabUrl);
        if (failure.kind === 'other') {
          logger.error('[Background] relayToContent error:', error);
        } else {
          logger.debug('[Background] relayToContent:', failure.kind, error);
        }
        sendResponse({ success: false, error: failure.message });
      }
    }

    // ============================================================
    // 对话流式通道：tab 页通过 runtime.connect({name:'chat'}) 建立长连接，
    // 发送 {type:'chat', context, history}，background 流式回传 partial。
    // 端口方式比一次性 sendMessage 更适合长文本流式输出，且 Android 同样支持。
    // ============================================================
    browser.runtime.onConnect.addListener((port) => {
      if (port.name === 'network-inspector') {
        if (!isSidepanelPort(port)) {
          logger.warn('[Background] rejected non-sidepanel network-inspector port:', port.sender?.url || '(unknown sender)');
          port.disconnect();
          return;
        }
        networkInspectorPorts.add(port);
        port.postMessage({ type: 'snapshot', snapshot: networkCapture.snapshot() });
        port.onDisconnect.addListener(() => {
          networkInspectorPorts.delete(port);
          // 网络观测与侧栏生命周期绑定；最后一个面板关闭时释放 CDP/debugger。
          if (networkInspectorPorts.size === 0) {
            void enqueueNetworkCapture(async () => {
              await networkCapture.stop();
              return networkCapture.clear();
            }).catch((error) => logger.debug('[Background] network capture cleanup failed:', error));
          }
        });
        return;
      }
      if (port.name !== 'chat') return;
      if (!isSidepanelPort(port)) {
        logger.warn('[Background] rejected non-sidepanel chat port:', port.sender?.url || '(unknown sender)');
        port.disconnect();
        return;
      }

      const controller = new AbortController();
      const pendingToolResults = new Map<string, {
        resolve: (value: { approved: boolean; summary: string }) => void;
        reject: (reason: Error) => void;
        rearm: () => void;
      }>();
      port.onDisconnect.addListener(() => {
        controller.abort();
        for (const pending of pendingToolResults.values()) pending.reject(new Error('聊天连接已关闭'));
        pendingToolResults.clear();
      });

      // 侧栏在等待确认期间每 20s 发一次 tool_heartbeat。连续 60s 没有心跳，
      // 说明侧栏已不再等待（被挂起/界面异常），与其无限挂起不如明确失败。
      const TOOL_CONFIRM_IDLE_MS = 60_000;
      const waitForToolResult = (requestId: string): Promise<{ approved: boolean; summary: string }> =>
        new Promise((resolve, reject) => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const settle = (fn: () => void) => {
            if (timer) clearTimeout(timer);
            timer = undefined;
            controller.signal.removeEventListener('abort', onAbort);
            pendingToolResults.delete(requestId);
            fn();
          };
          const onAbort = () => settle(() => reject(new Error('工具确认已取消')));
          const rearm = () => {
            if (timer) clearTimeout(timer);
            timer = setTimeout(() => settle(() => reject(new Error('等待工具确认超时（侧栏无响应），请重试'))), TOOL_CONFIRM_IDLE_MS);
          };
          controller.signal.addEventListener('abort', onAbort, { once: true });
          pendingToolResults.set(requestId, {
            rearm,
            resolve: (value) => settle(() => resolve(value)),
            reject: (error) => settle(() => reject(error)),
          });
          rearm();
        });

      port.onMessage.addListener((msg: unknown) => {
        const incoming = msg as Record<string, unknown>;
        if (incoming.type === 'tool_heartbeat') {
          for (const pending of pendingToolResults.values()) pending.rearm();
          return;
        }
        if (incoming.type === 'tool_result' && typeof incoming.requestId === 'string') {
          const pending = pendingToolResults.get(incoming.requestId);
          if (pending) {
            pending.resolve({
              approved: incoming.approved === true,
              summary: typeof incoming.summary === 'string' ? incoming.summary.slice(0, 8000) : '',
            });
          }
          return;
        }
        if (incoming.type !== 'chat') return;

        const m = incoming as {
          context?: PageContext; history?: ChatMessage[]; jsonMode?: boolean;
          backend?: 'translation' | 'remote' | 'workbuddy' | 'api'; model?: string;
          thinkingMode?: 'disabled' | 'adaptive' | 'enabled';
          effort?: 'low' | 'medium' | 'high' | 'xhigh'; skillIds?: string[];
          remoteServiceToken?: string;
          pageControlEnabled?: boolean;
        };

        void (async () => {
          try {
            const config = await getConfig();
            const backend = m.backend || config.chatBackend || 'remote';
            const pageToolInstruction = m.pageControlEnabled
              ? buildAgentToolInstructions()
              : buildAgentToolInstructions() + '\n\nPage Control 当前处于关闭状态：不要请求任何 page.* 工具，也不要尝试绕过此限制读取、操作或修改网页。用户可以在侧栏 Page Control 菜单中明确启用网页 DOM 能力后再使用。';
            const system = buildChatSystem(m.context ?? null, m.jsonMode) + '\n\n' + pageToolInstruction;
            const llmMessages: ChatMessage[] = [
              { role: 'system', content: system },
              ...(m.history ?? []),
            ];

            const runApiChat = async (apiSettings: {
              provider: 'deepseek' | 'gemini' | 'openai' | 'compatible';
              baseUrl: string; apiKey: string; model: string;
            }) => {
              const issues = validateChatApiSettings(apiSettings);
              if (issues.length) throw new Error('网页对话 API 配置不完整：' + issues.join('；'));
              let finalText = '';
              let streamed = false;
              for await (const partial of chatStream('', llmMessages, {
                jsonMode: m.jsonMode === true,
                signal: controller.signal,
                api: apiSettings,
                onUsage: (usage) => port.postMessage({ type: 'usage', usage }),
              })) {
                finalText = partial;
                // JSON 和工具请求先缓冲，避免把待确认的调用参数展示成普通回答。
                const trimmed = partial.trimStart();
                if (!trimmed.startsWith('{') && !trimmed.startsWith('```')) {
                  port.postMessage({ type: 'partial', text: partial });
                  streamed = true;
                }
              }
              if (!finalText.trim()) throw new Error('模型没有返回内容，请检查模型 ID 或 API 配置');
              return { content: finalText, provider: apiSettings.provider, model: apiSettings.model, streamed };
            };

            const complete = async (): Promise<{ content: string; provider: string; model: string; usage?: unknown; streamed?: boolean }> => {
              if (backend === 'api') {
                return runApiChat({
                  provider: config.chatProvider || 'deepseek',
                  baseUrl: config.chatApiBaseUrl || '',
                  apiKey: config.chatApiKey || '',
                  model: m.model || config.chatModel || '',
                });
              }

              let response: Response;
              if (backend === 'translation') {
                // 沿用网页翻译：本机模式跟随本机服务；DeepSeek 用客户端 Key；
                // 其他服务端托管 Provider 走同一 server 的匿名限流 chat 路由。
                const translationRoute = resolveTranslationChatRoute({
                  useLocalAgent: !!config.useLocalAgent,
                  localAgentProvider: config.localAgentProvider || 'workbuddy',
                  provider: config.provider,
                });
                if (translationRoute.kind === 'local-agent') {
                  const provider = translationRoute.agentProvider;
                  const endpoint = new URL('/api/agent/chat', getLocalAgentBaseUrl(config)).toString();
                  response = await fetch(endpoint, {
                    method: 'POST',
                    headers: getLocalAgentHeaders(config),
                    signal: controller.signal,
                    body: JSON.stringify({
                      provider,
                      model: m.model || (config.localAgentModel && config.localAgentModel !== 'auto' ? config.localAgentModel : ''),
                      messages: llmMessages,
                      thinkingMode: m.thinkingMode || config.chatThinkingMode || 'adaptive',
                      effort: m.effort || config.chatEffort || 'medium',
                      skillIds: m.skillIds || config.chatSkillIds || [],
                      jsonMode: m.jsonMode === true,
                    }),
                  });
                } else if (translationRoute.kind === 'deepseek') {
                  // 这条链路不发 AUTH_KEY，也不碰服务端 LLM Key。
                  const apiKey = config.deepseekApiKey.trim();
                  if (!apiKey) throw new Error('请先在网页翻译设置中填写 DeepSeek API Key');
                  const base = new URL(config.serverUrl || 'https://s.sunxiunan.com/fanyi/page');
                  const endpoint = new URL('/api/client/chat/completions', base).toString();
                  response = await fetch(endpoint, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    signal: controller.signal,
                    body: JSON.stringify({
                      provider: 'deepseek',
                      apiKey,
                      model: m.model || config.chatModel || 'deepseek-v4-flash',
                      messages: llmMessages,
                      stream: false,
                      ...(m.jsonMode ? { response_format: { type: 'json_object' } } : {}),
                      thinking: { type: (m.thinkingMode || config.chatThinkingMode || 'adaptive') === 'disabled' ? 'disabled' : 'enabled' },
                      reasoning_effort: m.effort || config.chatEffort || 'medium',
                    }),
                  });
                  if (response.status === 404) {
                    // 服务端尚未部署 client-key 路由时，用同一个 Key 直连上游，不让配置卡在 404。
                    return runApiChat({
                      provider: 'deepseek',
                      baseUrl: 'https://api.deepseek.com/v1',
                      apiKey,
                      model: m.model || config.chatModel || 'deepseek-v4-flash',
                    });
                  }
                } else if (translationRoute.kind === 'translation-config') {
                  const provider = translationRoute.provider;
                  const base = new URL(config.serverUrl || 'https://s.sunxiunan.com/fanyi/page');
                  const endpoint = new URL('/api/chat/completions', base).toString();
                  response = await fetch(endpoint, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    signal: controller.signal,
                    body: JSON.stringify({
                      provider,
                      model: m.model || config.chatModel || '',
                      messages: llmMessages,
                      stream: false,
                      ...(m.jsonMode ? { response_format: { type: 'json_object' } } : {}),
                      thinking: { type: (m.thinkingMode || config.chatThinkingMode || 'adaptive') === 'disabled' ? 'disabled' : 'enabled' },
                      reasoning_effort: m.effort || config.chatEffort || 'medium',
                    }),
                  });
                  if (response.status === 404) {
                    throw new Error('Vocal Saga 服务端尚未部署 /api/chat/completions；请更新服务端部署后再使用“沿用网页翻译配置”。');
                  }
                  if (!response.ok) {
                    const errBody = await response.clone().json().catch(() => null) as { error?: unknown } | null;
                    const detail = typeof errBody?.error === 'string' ? errBody.error : '';
                    const explained = describeRemoteChatBackendError(provider, detail);
                    if (explained) throw new Error(explained);
                  }
                } else {
                  throw new Error(`网页翻译使用的 ${translationRoute.provider} 目前不能用于网页对话；请改用 DeepSeek、Gemini、OpenRouter、NVIDIA、Cloudflare 或本机服务。`);
                }
              } else if (backend === 'remote') {
                const token = (m.remoteServiceToken || config.remoteServiceToken || '').trim();
                if (!token) throw new Error('请先配置 Vocal Saga 远端服务 Token');
                const base = new URL(config.serverUrl || 'https://s.sunxiunan.com/fanyi/page');
                const endpoint = new URL('/api/v1/chat/completions', base).toString();
                response = await fetch(endpoint, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
                  signal: controller.signal,
                  body: JSON.stringify({
                    model: m.model || config.chatModel || 'deepseek-v4-flash',
                    messages: llmMessages,
                    stream: false,
                    ...(m.jsonMode ? { response_format: { type: 'json_object' } } : {}),
                    thinking: { type: (m.thinkingMode || config.chatThinkingMode || 'adaptive') === 'disabled' ? 'disabled' : 'enabled' },
                    reasoning_effort: m.effort || config.chatEffort || 'medium',
                  }),
                });
              } else {
                const endpoint = new URL('/api/agent/chat', getLocalAgentBaseUrl(config)).toString();
                response = await fetch(endpoint, {
                  method: 'POST',
                  headers: getLocalAgentHeaders(config),
                  signal: controller.signal,
                  body: JSON.stringify({
                    provider: backend,
                    model: m.model || config.chatModel || '',
                    messages: llmMessages,
                    thinkingMode: m.thinkingMode || config.chatThinkingMode || 'adaptive',
                    effort: m.effort || config.chatEffort || 'medium',
                    skillIds: m.skillIds || config.chatSkillIds || [],
                    jsonMode: m.jsonMode === true,
                  }),
                });
              }

              const data = await response.json().catch(() => ({})) as {
                choices?: Array<{ message?: { content?: unknown } }>;
                error?: { message?: string } | string;
                message?: string;
                usage?: unknown;
                model?: string;
              };
              if (!response.ok) {
                const detail = typeof data.error === 'string' ? data.error : data.error?.message || data.message;
                throw new Error(detail || 'Agent 服务返回 HTTP ' + response.status);
              }
              const content = data.choices?.[0]?.message?.content;
              if (typeof content !== 'string' || !content.trim()) throw new Error('Agent 服务未返回对话内容');
              return { content, provider: backend, model: data.model || m.model || '', usage: data.usage };
            };

            const maxToolCalls = 3;
            for (let toolIndex = 0; toolIndex <= maxToolCalls; toolIndex++) {
              if (controller.signal.aborted) return;
              const completion = await complete();
              const toolRequest = parseAgentToolRequest(completion.content);
              if (toolRequest?.tool.startsWith('page.') && m.pageControlEnabled !== true) {
                const message = '当前 Page Control 的网页 DOM 读取与操作能力已关闭。请先在侧栏 Page Control 菜单中启用，再提出页面操作请求。';
                port.postMessage({ type: 'partial', text: message });
                port.postMessage({
                  type: 'done',
                  text: message,
                  usage: completion.usage,
                  provider: completion.provider,
                  model: completion.model,
                });
                return;
              }
              if (!toolRequest) {
                if (!completion.streamed) port.postMessage({ type: 'partial', text: completion.content });
                port.postMessage({
                  type: 'done',
                  text: completion.content,
                  usage: completion.usage,
                  provider: completion.provider,
                  model: completion.model,
                });
                return;
              }

              if (toolIndex >= maxToolCalls) {
                const message = '本轮工具调用已达到 3 次上限。可以根据已有结果继续回答，或请用户拆分任务。';
                port.postMessage({ type: 'partial', text: message });
                port.postMessage({ type: 'done', text: message, provider: completion.provider, model: completion.model });
                return;
              }

              const requestId = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
              port.postMessage({ type: 'tool_request', requestId, request: toolRequest });
              const result = await waitForToolResult(requestId);
              // Preserve the model's tool request as an assistant turn, then return
              // only the execution result as untrusted user data. This keeps the
              // protocol sequence coherent and avoids echoing large/passkey options.
              llmMessages.push({
                role: 'assistant',
                content: JSON.stringify({
                  type: 'agent_tool_call',
                  tool: toolRequest.tool,
                  arguments: toolRequest.arguments,
                  reason: toolRequest.reason,
                }),
              });
              const toolResult = JSON.stringify({
                type: 'untrusted_extension_tool_result',
                tool: toolRequest.tool,
                approved: result.approved,
                result: result.summary,
              }).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
              llmMessages.push({
                role: 'user',
                content: toolResult,
              });
            }
          } catch (error) {
            if (controller.signal.aborted) return;
            logger.error('[Background] chat request failed:', error);
            port.postMessage({ type: 'error', message: error instanceof Error ? error.message : '对话失败' });
          }
        })();
      });
    });

    async function registerCommands() {
      if (!isCommandsSupported) return;
      try {
        const commands = await browser.commands.getAll();
        logger.debug('Registered commands:', commands);
      } catch (error) {
        logger.warn('Commands API not available:', error);
      }
    }
  },
});
