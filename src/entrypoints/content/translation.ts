import browser from 'webextension-polyfill';
import { prepareDocument, createOverlayHider, type OverlayHider } from '../utils/contentHelper';
import { findPdfSource, isPdfViewerShell, type PdfSource } from '../utils/pdfSource';
import { hasContentIframe, shouldTranslateEmbeddedFrames } from '../utils/embeddedFrame';
import { getDomainParkingPageMessage } from '../utils/domainParkingGuard';
import { buildNodeMap } from '../utils/blockExtractor';
import { buildChunks } from '../utils/chunkBuilder';
import { getConfig } from '../utils/config';
import { DOMObserverManager } from '../utils/domObserver';
import { extractGlossaryLocal } from '../utils/glossaryExtractor';
import { matchSiteRule } from '../../rules';
import { showStatus, hideStatus } from './statusOverlay';
import { translateChunksViaBackground } from './chunkTranslation';
import {
  translateViaServer,
  checkServerCache,
  applyServerTranslatedHtml,
  type ServerApplyResult,
} from './serverTranslation';
import { rotateSessionId } from '../utils/session';
import {
  isPdfJsViewer,
  translatePdfJsViewer,
  restorePdfJsViewer,
  togglePdfJsViewer,
} from './pdfjs';
import {
  retryGlobalMissing,
  markMissingBlocks,
  isPageTranslated,
  warnOnNodeMapMismatch,
  saveOriginalTexts,
  restoreOriginal,
  toggleTranslation,
  setupDynamicContentObserver,
} from './translationUtils';
import type { TranslationState } from './translationTypes';

import { logger } from '../../utils/logger';
import { createTranslationRunId, recordTranslationDiagnostic } from '../../utils/translationDiagnostics';
export type { TranslationState };

/**
 * 翻译流程控制：把页面上所有可翻译文本块 → 调 API → 写回 DOM。
 *
 * 这是 content script 的核心模块，分三层：
 *   1. handleFullTranslation()        — 整页翻译编排（提取→术语→分块→批量翻译→重试→标记）
 *   2. translateChunksViaBackground() — 串行/并行发送 chunk（chunkTranslation.ts）
 *   3. translateChunkPayload()        — 单个 chunk 全流程（chunkTranslation.ts）
 *
 * 关键设计：
 *   - per-chunk retry 在每次 API 返回后立即触发（不是所有 chunk 跑完才重试），
 *     用户在主进度条上看不到中间态
 *   - 全局重试作为兜底：主循环后再次扫 missing，1-3 块小 chunk 走一次 fresh API
 *   - fanyi-missing class 标记：所有重试都失败时给用户视觉提示
 *   - 动态内容监听：翻译完成后，DOM 变化触发的新 block 走单块翻译
 *   - 服务端翻译失败直接抛错：由 start() 的 catch 展示给用户，不再静默降级到本地翻译
 */

/** Empty-page errors are the only ones worth mining for a wrapped PDF. */
function isEmptyContentError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /No translatable content found|没有找到可翻译的内容/.test(error.message);
}

/**
 * Try to recover from "No translatable content found" by mining iframes/embeds.
 * Returns true when the tab is being replaced with the PDF reader.
 */
async function openPdfReaderForSource(source: PdfSource | null): Promise<boolean> {
  if (!source) return false;
  try {
    const response = (await browser.runtime.sendMessage({
      action: 'openPdfReader',
      url: source.url,
    })) as { success: boolean; error?: string } | undefined;
    if (!response?.success) {
      logger.warn('[PdfReader] Failed to open reader:', response?.error);
      return false;
    }
    return true;
  } catch (err) {
    logger.warn('[PdfReader] openPdfReader threw:', err);
    return false;
  }
}

async function tryOpenPdfReaderForEmptyPage(error: unknown): Promise<boolean> {
  if (!isEmptyContentError(error)) return false;
  return openPdfReaderForSource(findPdfSource(document, window.location.href));
}

/**
 * PDF viewer shells (e.g. a hosted `report.pdf` in a document viewer) expose
 * only toolbar text. Route them to the reader before the iframe-shell fallback,
 * which would otherwise translate viewer chrome / PDF.js text layers as a page.
 */
async function tryOpenPdfReaderForViewerShell(): Promise<boolean> {
  if (!isPdfViewerShell(document)) return false;
  return openPdfReaderForSource(findPdfSource(document, window.location.href));
}

// ============================================================
// 顶层 Controller：暴露给 index.ts 的三个动作
// ============================================================

export interface TranslationController {
  /** 启动/恢复整页翻译（防重入：翻译中再次调用直接返回）。 */
  start(): Promise<void>;
  /** 恢复原文，清理 .fanyi-translated / .fanyi-missing 标记。
   * @param silent 为 true 时不显示状态提示（用于 SPA 自动导航清理状态）。
   */
  restore(silent?: boolean): void;
  /** 切换译文显示/隐藏（不重新翻译，只 toggle .fanyi-translated 类）。 */
  toggle(): void;
  /** 当前是否处于"已翻译"状态。 */
  isTranslated(): boolean;
}

export function createTranslationController(
  isMobile: boolean,
  state: TranslationState,
  isEmbeddedFrame = false,
): TranslationController {
  let isTranslating = false;
  let isTranslatedState = false;
  let domObserver: DOMObserverManager | null = null;
  let overlayHider: OverlayHider | null = null;
  // 通过函数读取/复位，避免调用方赋值 null 后控制流把变量收窄成 null，
  // 导致 catch 分支里 `overlayHider?.stop()` 被判成 never。
  const stopOverlayHider = (): void => {
    overlayHider?.stop();
    overlayHider = null;
  };
  const ctx = { isMobile, isEmbeddedFrame };

  return {
    async start() {
      if (isTranslating) return;
      if (isTranslatedState || isPageTranslated()) {
        showStatus('页面已翻译（如需重新翻译请先恢复原文）', 'success');
        setTimeout(hideStatus, 4000);
        return;
      }

      // PDF viewer shell: route to the reader before DOM extraction or
      // iframe fallback, so toolbar text is never treated as page content.
      if (!ctx.isEmbeddedFrame && await tryOpenPdfReaderForViewerShell()) {
        showStatus('已找到 PDF，正在打开阅读器…', 'success');
        return;
      }

      // 外壳页（HF Spaces 等）：正文全在跨域 iframe，顶层只有导航/计数文字。
      // 必须在 prepareDocument 之前转交，否则顶层会抽出 "103" 这类无关块，
      // 使 blocks.length === 0 的 iframe 兜底条件失效，子 frame 正文永远不翻译。
      if (shouldTranslateEmbeddedFrames(document, ctx.isEmbeddedFrame)) {
        showStatus('正在翻译嵌入内容…', 'loading');
        try {
          const response = await browser.runtime.sendMessage({
            action: 'translateEmbeddedFrames',
          }) as { success: boolean } | undefined;
          if (response?.success) {
            setTimeout(hideStatus, 5000);
            return;
          }
        } catch (err) {
          logger.warn('[ContentScript] Embedded frame translation relay failed:', err);
        }
      }

      const config = await getConfig();
      // 使用服务端翻译且 provider 不是 deepseek 时，才不需要本地 API Key；
      // 其他情况（本地翻译、或服务端翻译但 provider=deepseek）都需要 API Key。
      const needApiKey = !config.useLocalAgent && (!config.useServerTranslation || config.provider === 'deepseek');
      if (needApiKey && !config.deepseekApiKey) {
        showStatus('API Key 没有配置', 'error');
        setTimeout(hideStatus, 5000);
        return;
      }

      // PDF.js viewer：走独立的 canvas 覆盖层翻译流程。
      // PDF.js 把 PDF 内容渲染为 canvas 位图，.textLayer span 是透明的文字选择层，
      // 普通的 inline 双语翻译对它无效（译文继承 color: transparent，用户看不到）。
      // 这里改为在每段下方渲染可见的 div.fanyi-pdfjs-translation 覆盖层。
      if (isPdfJsViewer(document)) {
        isTranslating = true;
        showStatus('正在提取文本...', 'loading');
        try {
          const result = await translatePdfJsViewer(
            config,
            state,
            (msg, type) => {
              showStatus(msg, type);
            },
          );
          isTranslatedState = result.translated;
          if (result.translated) {
            const completionMessage = result.skippedCount > 0
              ? `翻译完成（${result.paragraphCount} 段，${result.skippedCount} 段过短已跳过）`
              : `翻译完成（${result.paragraphCount} 段）`;
            showStatus(
              result.cacheWarning ? `${completionMessage}；${result.cacheWarning}` : completionMessage,
              result.cacheWarning ? 'error' : 'success',
            );
            setTimeout(hideStatus, 5000);
          } else {
            showStatus('翻译失败：没有段落被翻译', 'error');
            setTimeout(hideStatus, 5000);
          }
        } catch (error) {
          logger.error('[PdfJs] Translation failed:', error);
          showStatus(error instanceof Error ? error.message : '翻译失败', 'error');
        } finally {
          isTranslating = false;
        }
        return;
      }

      isTranslating = true;
      showStatus('正在提取文本...', 'loading');

      // 清理上一次翻译遗留的弹层猎手，避免重复 MutationObserver 泄漏。
      stopOverlayHider();

      try {
        const result = await handleFullTranslation(
          config,
          ctx.isMobile,
          state,
          (observer) => { domObserver = observer; },
          (h) => { overlayHider = h; },
        );
        isTranslatedState = result.translated;
        if (result.observer) {
          domObserver = result.observer;
          void domObserver;
        }
      } catch (error) {
        logger.error('Translation failed', { errorType: error instanceof Error ? error.name : 'unknown' });
        // Failure can happen before the normal cleanup point (for example, an empty page
        // or a failed server request). Do not leave a MutationObserver hiding future dialogs
        // or walker attributes that can contaminate the next extraction.
        stopOverlayHider();
        cleanupTempAttrs();
        // 空页面常见于「HTML 外壳 + PDF iframe」。挖掘 iframe/embed 找到 PDF 后
        // 直接切到扩展的 PDF 阅读器；找不到时仍按原逻辑报错。
        if (!ctx.isEmbeddedFrame && await tryOpenPdfReaderForEmptyPage(error)) {
          showStatus('已找到 PDF，正在打开阅读器…', 'success');
          return;
        }
        // 另一类空页面是「HTML 外壳 + 正文 iframe」（Hugging Face Spaces 等），
        // 顶层只有导航文字，正文全在跨域子 frame。让 background 把翻译消息
        // 广播给所有 frame；子 frame 的 content script 完成真正的翻译。
        if (!ctx.isEmbeddedFrame && hasContentIframe(document)) {
          try {
            const response = (await browser.runtime.sendMessage({
              action: 'translateEmbeddedFrames',
            })) as { success: boolean } | undefined;
            if (response?.success) {
              showStatus('正在翻译嵌入内容…', 'loading');
              setTimeout(hideStatus, 5000);
              return;
            }
          } catch (err) {
            logger.warn('[ContentScript] Embedded frame translation relay failed:', err);
          }
        }
        if (ctx.isEmbeddedFrame) {
          // 空的子 frame（统计、支付等 1px iframe）不向用户报错。
          hideStatus();
        } else {
          showStatus(error instanceof Error ? error.message : '翻译失败', 'error');
        }
      } finally {
        isTranslating = false;
      }
    },

    restore(silent = false) {
      isTranslatedState = false;
      // 停止动态弹层猎手（Poptins 等弹层不再需要隐藏）。
      stopOverlayHider();
      // PDF.js viewer：移除覆盖层 div（不需要恢复 span 文本，原文 span 始终未修改）
      if (isPdfJsViewer(document)) {
        restorePdfJsViewer(document);
        state.originalTexts.clear();
        state.translatedBlocks.clear();
        state.translatedTexts.clear();
        if (!silent) {
          showStatus('已恢复原文', 'success');
          setTimeout(hideStatus, 4000);
        }
        return;
      }
      restoreOriginal(state, silent);
    },

    toggle() {
      // PDF.js viewer：toggle 覆盖层 div 的 display
      if (isPdfJsViewer(document)) {
        togglePdfJsViewer(document);
        return;
      }
      toggleTranslation();
    },

    isTranslated() {
      return isTranslatedState || isPageTranslated();
    },
  };
}

// ============================================================
// 整页翻译编排
// ============================================================

interface TranslationResult {
  translated: boolean;
  observer: DOMObserverManager | null;
}

async function handleFullTranslation(
  config: import('../utils/config').Config,
  isMobile: boolean,
  state: TranslationState,
  setObserver: (obs: DOMObserverManager | null) => void,
  setOverlayHider: (h: OverlayHider | null) => void,
): Promise<TranslationResult> {
  const clientRunId = createTranslationRunId();
  const runStartedAt = Date.now();
  void recordTranslationDiagnostic({ runId: clientRunId, surface: 'web', stage: 'run', status: 'started' });
  // Guard every provider route, including direct DeepSeek mode that bypasses Vocal Saga.
  const parkingPageMessage = getDomainParkingPageMessage(document, window.location.href);
  if (parkingPageMessage) {
    void recordTranslationDiagnostic({ runId: clientRunId, surface: 'web', stage: 'run', status: 'failed', durationMs: Date.now() - runStartedAt, details: { errorType: 'domain-parking-page' } });
    logger.warn('[ContentScript] Refusing to translate a likely domain-parking page:', parkingPageMessage);
    throw new Error(parkingPageMessage);
  }

  // 防御性检查：即使 start() 已经判断过，在真正发送请求前再确认一次，
  // 防止 content script 重新注入、或多入口同时触发导致重复翻译。
  if (isPageTranslated()) {
    void recordTranslationDiagnostic({ runId: clientRunId, surface: 'web', stage: 'run', status: 'info', durationMs: Date.now() - runStartedAt, details: { outcome: 'already-translated' } });
    logger.debug('[ContentScript] Page already translated, skip sending request.');
    return { translated: true, observer: null };
  }

  // 站点规则：forceDirectTranslation 强制走 direct deepseek，跳过服务端翻译。
  // YouTube 等重 SPA 站点 clone 整页 HTML 又慢又容易抓到动态内容。
  const siteRule = matchSiteRule(window.location.href)?.siteRule;
  const forceDirect = siteRule?.forceDirectTranslation === true;
  const skipGlossary = siteRule?.skipGlossary === true;
  const useServer = config.useServerTranslation && !config.useLocalAgent && !forceDirect;

  // 必须先 prepareDocument 拿到 blocks：服务端缓存检查要带上本次抽取的结构指纹
  // （block id+tag 序列）。服务端用它判断缓存里的 id→元素映射是否仍与当前页面一致，
  // 不一致就返回 410 让本次走完整翻译 —— 否则页面结构一变，缓存里按旧 id 回填的
  // 译文会贴到错误的块上（a16z.news 故障：小节标题拿到正文段落的译文）。
  const extractStartedAt = Date.now();
  const { blocks, chunks: defaultChunks, fullText } = prepareDocument(document);
  void recordTranslationDiagnostic({ runId: clientRunId, surface: 'web', stage: 'extract', status: 'completed', durationMs: Date.now() - extractStartedAt, details: { blockCount: blocks.length } });
  // Literature Service calls have a higher fixed cost per chunk. Use moderately larger batches to
  // reduce calls; keep remote-provider chunking unchanged to preserve its prompt/KV cache behavior.
  const chunks = config.useLocalAgent
    ? buildChunks(blocks, { targetTokens: 1600, warmupTargetTokens: 800 })
    : defaultChunks;
  if (config.useLocalAgent) {
    logger.debug('[ContentScript] Literature Service chunk plan', { chunks: chunks.length, targetTokens: 1600 });
  }

  // 服务端翻译模式下，查询服务端缓存，命中即可跳过 prepareHtmlForServer 等重计算。
  let cachedHtml: string | null = null;
  if (useServer) {
    // 轮换新的翻译会话 id，让本次翻译的 check 与 page 两次请求共享同一 sid。
    rotateSessionId();
    showStatus('正在检查服务端缓存...', 'loading');
    try {
      const cacheStartedAt = Date.now();
      cachedHtml = await checkServerCache(config, blocks);
      void recordTranslationDiagnostic({ runId: clientRunId, surface: 'web', stage: 'server-cache-check', status: 'completed', durationMs: Date.now() - cacheStartedAt, details: { cacheHit: !!cachedHtml, blockCount: blocks.length } });
      if (cachedHtml) {
        logger.debug('[ContentScript] Server cache hit, skip heavy HTML preparation.');
      }
    } catch (e) {
      void recordTranslationDiagnostic({ runId: clientRunId, surface: 'web', stage: 'server-cache-check', status: 'failed', details: { errorType: e instanceof Error ? e.name : 'unknown' } });
      logger.error('[ContentScript] Server cache check failed:', e);
      // 缓存检查失败不阻塞，继续走正常翻译流程
    }
  }

  // 启动动态弹层猎手：持续隐藏翻译开始后（如 Poptins 的
  // initiatePullPoptinsRequest 动态注入）才出现的全屏营销弹窗 / 通知层，
  // 避免其盖住整页造成"白屏"。restore 时停止。
  // 传入正文根，让猎手跳过正文根的祖先（如 Drupal 的 dialog-off-canvas-main-canvas），
  // 避免误藏整页容器 → 白屏。
  const articleRoot = document.querySelector('main, article, [role="main"]');
  const overlayHider = createOverlayHider(articleRoot);
  overlayHider.start();
  setOverlayHider(overlayHider);

  if (blocks.length === 0) {
    void recordTranslationDiagnostic({ runId: clientRunId, surface: 'web', stage: 'run', status: 'failed', durationMs: Date.now() - runStartedAt, details: { errorType: 'no-translatable-content' } });
    throw new Error('没有找到可翻译的内容');
  }

  showStatus(`共 ${blocks.length} 个文本块`, 'loading');

  const nodeMap = buildNodeMap(blocks, document);
  warnOnNodeMapMismatch(blocks, nodeMap);
  saveOriginalTexts(blocks, nodeMap, state);

  // 使用服务端翻译
  if (useServer) {
    let applyResult: ServerApplyResult;
    if (cachedHtml) {
      showStatus('正在应用服务端缓存...', 'loading');
      const applyStartedAt = Date.now();
      applyResult = applyServerTranslatedHtml(cachedHtml, blocks, nodeMap, state);
      void recordTranslationDiagnostic({ runId: clientRunId, surface: 'web', stage: 'apply-cache', status: 'completed', durationMs: Date.now() - applyStartedAt, details: { translatedBlocks: applyResult.translatedIds.size, mismatchedBlocks: applyResult.mismatched } });
      // 缓存里的 id→元素映射已过期（页面结构变了）：这些块被跳过，而不是把别的段落
      // 的译文贴上去。这里**不**自动整页重译 —— 单个块原地改文案（「142 Likes」→
      // 「184 Likes」）也会命中这条分支，自动重译会让每次访问都白跑一次 LLM。
      // 结构性变化由 checkServerCache 的结构指纹提前拦掉（410 → 当作未命中）。
      if (applyResult.mismatched > 0) {
        logger.warn(
          `[ContentScript] Server cache has ${applyResult.mismatched} stale block mapping(s), skipped.`,
        );
      }
    } else {
      showStatus('正在发送到服务端翻译...', 'loading');
      // 服务端翻译失败直接抛错（由 start() 的 catch 展示给用户），不再降级到本地翻译，
      // 避免静默切换翻译通道导致用户困惑、且本地翻译同样会失败却更慢。
      applyResult = await translateViaServer(config, blocks, nodeMap, clientRunId, state);
    }
    const translatedIds = applyResult.translatedIds;

    const missingIds = markMissingBlocks(nodeMap, translatedIds);
    void recordTranslationDiagnostic({ runId: clientRunId, surface: 'web', stage: 'run', status: missingIds.length ? 'warning' : 'completed', durationMs: Date.now() - runStartedAt, details: { blockCount: blocks.length, translatedCount: translatedIds.size, missing: missingIds.length } });
    cleanupTempAttrs();
    logger.debug(
      `[ContentScript] Server translation end: ${nodeMap.size} blocks total, ${translatedIds.size} translated, ${missingIds.length} missing`,
    );

    // 守卫：0 块实际翻译时不标记"已翻译"，避免后续尝试被 isPageTranslated() 短路。
    // 典型触发场景：LLM 对技术内容返回 identity 翻译（译文=原文），
    // applyServerTranslatedHtml 内部跳过所有块（translatedText === block.text），
    // 但若仍设置 fanyiTranslated=true，用户再点翻译只会看到"页面已翻译"然后退出。
    if (translatedIds.size === 0) {
      showStatus('翻译未生效（译文与原文相同），请重试', 'error');
      setTimeout(hideStatus, 6000);
      return { translated: false, observer: null };
    }

    const statusMsg =
      missingIds.length > 0
        ? `翻译完成（${missingIds.length} 段未返回）`
        : '翻译完成';
    showStatus(statusMsg, 'success');
    setTimeout(hideStatus, 5000);
    if (document.body) {
      document.body.dataset.fanyiTranslated = 'true';
    }

    // Reader pages (e.g. z-library epub) re-render/paginate after translation.
    // Keep the scroll/mutation watcher alive so wiped translations are restored.
    // Do NOT translate newly discovered blocks here: that would silently switch
    // from the user-selected server route to the direct-chunk route.
    const observer = setupDynamicContentObserver(state, config.promptStyle, {
      translateNewBlocks: false,
    });
    return { translated: true, observer };
  }

  // Literary mode uses book/entity memory, not a generic term glossary. Automatically extracted
  // noun phrases can accidentally force names, nationalities and ordinary words to remain English.
  const glossary = config.translationMode === 'literary' || skipGlossary ? {} : await extractGlossary(fullText);

  // 网页翻译只使用用户显式选择的文风；源语言不会隐式改变文风。
  const effectiveStyle = config.promptStyle;
  showStatus(`翻译进度: 0/${chunks.length}`, 'loading');
  const { translatedIds, voiceContext } = await translateChunksViaBackground(
    chunks,
    config.sourceLang,
    config.targetLang,
    nodeMap,
    glossary,
    (current, total) => showStatus(`翻译进度: ${current}/${total}`, 'loading'),
    isMobile,
    state,
    effectiveStyle,
    // 本机无 KV cache，跳过 2 个串行预热直接并行。
    config.useLocalAgent === true,
    config.translationMode || 'technical',
    undefined,
    clientRunId,
  );

  await retryGlobalMissing(blocks, nodeMap, translatedIds, config, isMobile, effectiveStyle, voiceContext, clientRunId);

  const missingIds = markMissingBlocks(nodeMap, translatedIds);
  void recordTranslationDiagnostic({ runId: clientRunId, surface: 'web', stage: 'run', status: missingIds.length ? 'warning' : 'completed', durationMs: Date.now() - runStartedAt, details: { blockCount: blocks.length, translatedCount: translatedIds.size, missing: missingIds.length } });

  const observer = setupDynamicContentObserver(state, effectiveStyle);
  setObserver(observer);

  cleanupTempAttrs();

  logger.debug(
    `[ContentScript] Session end: ${nodeMap.size} blocks total, ${translatedIds.size} translated, ${missingIds.length} missing`,
  );

  // 守卫：与服务端路径一致，0 块实际翻译时不标记"已翻译"。
  if (translatedIds.size === 0) {
    showStatus('翻译未生效（译文与原文相同），请重试', 'error');
    setTimeout(hideStatus, 6000);
    return { translated: false, observer: null };
  }

  const statusMsg =
    missingIds.length > 0
      ? `翻译完成（${missingIds.length} 段未返回，可重试）`
      : '翻译完成';
  showStatus(statusMsg, 'success');
  setTimeout(hideStatus, 5000);

  if (document.body) {
    document.body.dataset.fanyiTranslated = 'true';
  }
  return { translated: true, observer };
}

async function extractGlossary(
  fullText: string,
): Promise<import('../service/_service').Glossary> {
  if (fullText.length < 50) return {};

  showStatus('正在提取术语表...', 'loading');
  try {
    const emphasizedTerms: string[] = [];
    for (const tag of ['em', 'strong', 'code']) {
      for (const el of document.querySelectorAll(tag)) {
        const text = el.textContent?.trim();
        if (text && text.length > 1 && text.length < 80) {
          emphasizedTerms.push(text);
        }
      }
    }

    const sample = fullText.substring(0, 4000);
    return extractGlossaryLocal(sample, emphasizedTerms);
  } catch {
    return {};
  }
}


function cleanupTempAttrs(): void {
  const tempAttrNodes = document.querySelectorAll('[data-fanyi-block-id]');
  for (const node of Array.from(tempAttrNodes)) {
    const el = node as HTMLElement;
    delete el.dataset.fanyiBlockId;
  }
}
