/**
 * Content Script 入口
 *
 * 职责（精简后只做"接线"，业务逻辑已拆分到 ./content/*）：
 *   1. 注入样式（getStyles）
 *   2. 创建翻译控制器（lazily，首次 translate 动作时实例化）
 *   3. 路由来自 background / popup / keyboard shortcut 的消息
 *   4. 维护"是否已翻译"的小型状态（originalTexts / translatedBlocks / isTranslated）
 *
 * 文件结构（见 ./content/）：
 *   styles.ts        CSS 模板字符串
 *   statusOverlay.ts 状态条 + HTML 转义
 *   configPanel.ts   配置面板（API Key / 语言 / 模式 / 手势）
 *   translation.ts   翻译编排（核心：handleFullTranslation / translateChunkPayload / 动态监听）
 */
import browser from 'webextension-polyfill';
import { getConfig } from './utils/config';
import {
  setRestrictedContentReveal,
  isRestrictedContentRevealEnabled,
  revealRestrictedNodes,
  hidePaywallShells,
  clearRestrictedContentReveal,
} from './utils/blockExtractor';
import { prepareDocument } from './utils/contentHelper';
import { getStyles } from './content/styles';
import { createPersistentHighlighter } from './content/persistentHighlighter';
import {
  createTranslationController,
  type TranslationController,
  type TranslationState,
} from './content/translation';
import {
  isYouTubeWatchPage,
  startYouTubeCaptionTranslation,
  stopYouTubeCaptionTranslation,
  YouTubeCaptionManager,
  extractVideoId,
} from './content/youtube';
import { setupTouchEvents } from './content/touchGesture';
import { setupMobileControls } from './content/mobileControls';
import { findPdfSource } from './utils/pdfSource';
import { saveOriginalFromContent } from './content/saveOriginal';
import { showStatus, hideStatus } from './content/statusOverlay';
import type { ContentMessage, FindPdfSourceResponse } from '../types/messages';

import { logger } from '../utils/logger';
// ============================================================
// 设备检测
// ============================================================

/**
 * 仅在 Android 上启用移动端布局（iOS 没浏览器扩展所以不考虑）。
 * iPad 用 desktop UA 也走 desktop 分支。
 */
const isAndroid = /Android/i.test(navigator.userAgent);
const isMobile = isAndroid || /iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
/** Cross-origin iframes get the same content script, but stay dormant unless explicitly targeted. */
const isEmbeddedFrame = window.top !== window;

// ============================================================
// 入口
// ============================================================

export default defineContentScript({
  // *://*/* 覆盖 http/https；file:///* 让本地 HTML 也能翻译/对话
  // （需用户在 chrome://extensions 开启"允许访问文件网址"）。
  matches: ['*://*/*', 'file:///*'],
  // 正文可能整个住在跨域 iframe 里（Hugging Face Spaces / 嵌入文章）。
  // 子 frame 默认闲置，只有顶层翻译失败后 background 发来的 frameFallback
  // 消息才会触发翻译，避免把广告 iframe 也翻了。
  allFrames: true,
  main() {
    logger.debug('[ContentScript] Initializing on:', window.location.href, 'isMobile:', isMobile);

    // === 共享状态 ===
    // - originalTexts: 块 id → 原文（恢复时用）
    // - translatedBlocks: 动态内容已翻译的 block id 集合
    // - translatedTexts: 块 id → 译文（React/Next.js 重新渲染后恢复翻译）
    const state: TranslationState = {
      originalTexts: new Map<string, string>(),
      translatedBlocks: new Set<string>(),
      translatedTexts: new Map<string, string>(),
    };
    // 翻译控制器懒加载：第一次收到翻译消息才创建
    let translation: TranslationController | null = null;
    // 记录整页翻译对应的 videoId，用于 SPA 切换视频时检测是否需要清理
    let translatedVideoId: string | null = null;
    // === 注入样式 ===
    const style = document.createElement('style');
    style.textContent = getStyles(isMobile);
    (document.head || document.documentElement).appendChild(style);

    // 常驻网页高亮与翻译控制器解耦。自动高亮默认关闭，但历史高亮仍恢复、侧栏仍可管理；
    // 右键菜单的显式高亮不受开关影响。数据只写入扩展本地 storage，按页面 URL 隔离。
    // 站点脚本可能在 hydration 时给正文重新加隐藏样式；reveal 开启时持续纠正。
    let revealScheduled = false;
    const scheduleReveal = () => {
      if (revealScheduled || !isRestrictedContentRevealEnabled()) return;
      revealScheduled = true;
      requestAnimationFrame(() => {
        revealScheduled = false;
        if (isRestrictedContentRevealEnabled()) {
          revealRestrictedNodes(document);
          hidePaywallShells(document);
        }
      });
    };
    const revealObserver = new MutationObserver(scheduleReveal);
    revealObserver.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['style', 'hidden', 'class'],
    });

    const persistentHighlighter = createPersistentHighlighter();
    void persistentHighlighter.start();
    const syncHighlightMode = (enabled: boolean | undefined) => {
      persistentHighlighter.setEnabled(enabled === true);
    };
    void getConfig()
      .then((config) => {
        syncHighlightMode(config.highlightModeEnabled);
        const reveal = config.revealRestrictedContent !== false;
        setRestrictedContentReveal(reveal);
        if (reveal) {
          revealRestrictedNodes(document);
          hidePaywallShells(document);
        } else {
          clearRestrictedContentReveal(document);
        }
      })
      .catch(() => undefined);
    // background 的 tabs.sendMessage 在 service worker 休眠/页面刚注入时会丢失。
    // 直接监听 storage 变化，保证 popup 与右键菜单的开关都能同步到本页。
    browser.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local') return;
      const configChange = changes.config ?? changes['local:config'];
      if (!configChange?.newValue || typeof configChange.newValue !== 'object') return;
      const next = configChange.newValue as {
        highlightModeEnabled?: unknown;
        revealRestrictedContent?: unknown;
      };
      if (typeof next.highlightModeEnabled === 'boolean') syncHighlightMode(next.highlightModeEnabled);
      if (typeof next.revealRestrictedContent === 'boolean') {
        const reveal = next.revealRestrictedContent;
        setRestrictedContentReveal(reveal);
        if (reveal) {
          revealRestrictedNodes(document);
          hidePaywallShells(document);
        } else {
          clearRestrictedContentReveal(document);
        }
      }
    });

    // === 移动端入口 ===
    // 悬浮按钮是稳定入口（单击翻译/恢复，长按配置）；三击手势是快捷方式。
    // 桌面端走 popup / 快捷键 / 右键菜单。
    if (isMobile && !isEmbeddedFrame) {
      setupTouchEvents(() => handleAction('translate'));
      setupMobileControls({
        onTranslate: () => handleAction('translate'),
        onRestore: () => handleAction('restore'),
        isTranslated: () => state.translatedBlocks.size > 0,
      });
    }

    // === YouTube 字幕翻译：改为与整页翻译一致，需要点击翻译按钮才启动 ===
    const youTubeStatusCallback = (msg: string, type: string) => {
      if (type === 'error') {
        logger.warn('[YouTubeCaptions]', msg);
        showStatus(msg, 'error');
        setTimeout(hideStatus, 5000);
      } else if (msg === '字幕翻译已启动' || msg === '已命中字幕缓存') {
        showStatus(msg, 'success');
        setTimeout(hideStatus, 2000);
      }
    };

    // YouTube SPA 导航：切视频时停止旧翻译（字幕 + 整页），需要用户重新点击翻译按钮
    document.addEventListener('yt-navigate-finish', () => {
      if (isEmbeddedFrame) return;
      const newVideoId = extractVideoId();
      if (!isYouTubeWatchPage() || !newVideoId) {
        // 离开 watch 页：清理字幕翻译与整页翻译状态
        stopYouTubeCaptionTranslation();
        if (translatedVideoId) {
          translation?.restore();
          translatedVideoId = null;
        }
        return;
      }
      // 检测 videoId 是否变化（字幕翻译或整页翻译任一对应的 videoId）
      const runningVideoId = YouTubeCaptionManager.getInstance().runningVideoId;
      const videoChanged =
        (runningVideoId !== null && newVideoId !== runningVideoId) ||
        (translatedVideoId !== null && newVideoId !== translatedVideoId);
      if (videoChanged) {
        // 清理字幕翻译 + 整页翻译状态，避免新视频复用旧译文缓存
        stopYouTubeCaptionTranslation();
        translation?.restore();
        translatedVideoId = null;
      }
    }, true);

    // === SPA 导航检测：Substack 等站点切换文章后 content script 不会重新注入，
    // 需要主动清理上一个页面的翻译状态，否则新页面会被误判为"已翻译"。
    // 注意：不 monkey patch history.pushState/replaceState（Claude.com 会因此风控），
    // 改用 popstate + 轮询 location.pathname + location.search（忽略 hash，避免目录锚点误判）。
    let lastPageKey = window.location.pathname + window.location.search;
    function onSpaNavigation(): void {
      const currentPageKey = window.location.pathname + window.location.search;
      if (currentPageKey === lastPageKey) return;
      lastPageKey = currentPageKey;

      // 每个 frame 都有自己的 URL 与持久化高亮；子 frame 不参与整页翻译状态切换。
      // 先移除旧路由的高亮 DOM 包装，再为新路由加载对应 URL 的标注。
      void persistentHighlighter.navigate();
      if (isEmbeddedFrame) return;

      // 静默恢复上一个页面的翻译状态（不弹状态条），避免新页面被误判
      translation?.restore(true);
      stopYouTubeCaptionTranslation();
      translatedVideoId = null;
      logger.debug('[ContentScript] SPA navigation detected, translation state reset:', window.location.href);
    }

    window.addEventListener('popstate', onSpaNavigation);
    setInterval(onSpaNavigation, 500);

    // === 消息路由：来自 background、popup、keyboard shortcut ===
    // tabs.sendMessage 会广播给标签页所有 frame。子 frame 只在顶层翻译失败后
    // 才被 background 用 frameFallback 消息唤醒。
    let frameFallbackUsed = false;
    browser.runtime.onMessage.addListener(((message: ContentMessage) => {
      switch (message.action) {
        case 'translatePage':
          if (message.frameFallback === true) {
            if (!isEmbeddedFrame) return undefined;
            frameFallbackUsed = true;
          } else if (isEmbeddedFrame) {
            return undefined;
          }
          void handleAction('translate');
          return undefined;
        case 'restoreOriginal':
          if (isEmbeddedFrame && !frameFallbackUsed) return undefined;
          handleAction('restore');
          return undefined;
        case 'toggleTranslation':
          if (isEmbeddedFrame && !frameFallbackUsed) return undefined;
          handleAction('toggle');
          return undefined;
        case 'saveOriginal':
          if (isEmbeddedFrame && !frameFallbackUsed) return undefined;
          // 返回 Promise：popup 通过 relayToContent 拿到保存结果并显示。
          return saveOriginalFromContent();
        case 'translationStreamUpdate':
          // 预留：流式翻译当前未启用，保留接口以便后续接入
          return undefined;
        case 'extractChatContext':
          if (isEmbeddedFrame) return undefined;
          // 返回当前页面的可翻译正文，作为对话上下文。
          // 侧栏（side panel）通过该消息向 background 取页面正文。
          // 返回 Promise 让 background 的 sendMessage 收到响应。
          return handleExtractChatContext();
        case 'findPdfSource': {
          if (isEmbeddedFrame) return undefined;
          // 外壳页（如 stamp.jsp → iframe PDF）本身没有正文。popup 在启动翻译前
          // 询问内容脚本，挖掘 iframe/embed 找到真正的 PDF 地址。
          const source = findPdfSource(document, window.location.href);
          const response: FindPdfSourceResponse = source
            ? { success: true, url: source.url, via: source.via }
            : { success: false };
          return response;
        }
        // 高亮管理：每个 frame 管理自己的高亮；顶层 frame 响应侧栏请求。
        case 'listHighlights':
          if (isEmbeddedFrame) return undefined;
          return persistentHighlighter.list();
        case 'removeHighlight':
          if (isEmbeddedFrame) return undefined;
          return persistentHighlighter.remove(message.id);
        case 'jumpToHighlight':
          if (isEmbeddedFrame) return undefined;
          return persistentHighlighter.jumpTo(message.id);
        case 'highlightSelection':
          if (isEmbeddedFrame) return undefined;
          return persistentHighlighter.highlightSelection(message.text || '');
        case 'highlightModeChanged':
          persistentHighlighter.setEnabled(message.enabled === true);
          return undefined;
      }
    }) as browser.Runtime.OnMessageListener);

    /**
     * 统一处理三种动作（translate / restore / toggle）。
     *
     * translate 用 start()（异步），restore/toggle 同步即可。
     * 第一次调用会懒加载控制器。
     *
     * 注意：YouTube 字幕翻译也需要用户点击翻译按钮才会启动，
     * 与整页翻译保持一致。
     */
    async function handleAction(action: 'translate' | 'restore' | 'toggle'): Promise<void> {
      // 显式同步 reveal 开关，避免用户快速点击时异步初始化尚未完成。
      try {
        const config = await getConfig();
        const reveal = config.revealRestrictedContent !== false;
        setRestrictedContentReveal(reveal);
        if (reveal) {
          revealRestrictedNodes(document);
          hidePaywallShells(document);
        } else {
          clearRestrictedContentReveal(document);
        }
      } catch {
        // 读取配置失败时沿用当前开关状态，不阻塞翻译。
      }
      const ctrl = await ensureController();
      if (action === 'translate') {
        await ctrl.start();

        if (isYouTubeWatchPage()) {
          // 记录当前整页翻译对应的 videoId，供 SPA 导航时检测是否需要清理
          translatedVideoId = extractVideoId();
          const captionConfig = await getConfig();
          void startYouTubeCaptionTranslation(captionConfig.deepseekApiKey || '', youTubeStatusCallback);
        }
      } else if (action === 'restore') {
        ctrl.restore();
        stopYouTubeCaptionTranslation();
        translatedVideoId = null;
      } else {
        ctrl.toggle();
      }
    }

    /** 懒加载控制器。 */
    async function ensureController(): Promise<TranslationController> {
      if (translation) return translation;
      translation = createTranslationController(isMobile, state, isEmbeddedFrame);
      return translation;
    }

    /**
     * 提取当前页面正文作为对话上下文。
     * 复用翻译管线的正文检测（prepareDocument），失败则退化为 body.innerText。
     * 文本截断到上限，避免单条对话消息过长。
     */
    const MAX_CHAT_CONTEXT_CHARS = 16000;
    async function handleExtractChatContext(): Promise<{
      title: string;
      url: string;
      text: string;
    }> {
      let text = '';
      try {
        const { fullText } = prepareDocument(document);
        text = fullText || '';
      } catch {
        // 翻译管线检测失败（如 0 块）：退化为整页可见文本
        text = document.body?.innerText || '';
      }
      text = text.replace(/\s+/g, ' ').trim().slice(0, MAX_CHAT_CONTEXT_CHARS);
      return {
        title: document.title || '',
        url: window.location.href,
        text,
      };
    }
  },
});
