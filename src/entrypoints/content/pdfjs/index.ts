/**
 * PDF.js viewer 翻译模块。
 *
 * 背景：
 *   PDF.js 把 PDF 内容渲染为 `<canvas>` 位图（用户看到的文字是画布上的像素），
 *   `.textLayer span` 是不可见的文字选择层（color: transparent; position: absolute;
 *   transform: scaleX(...)），仅用于支持文字选中/复制。每个 span 通常只含一个词或
 *   短片段，位置被精确调整以对齐 canvas 上的字形。
 *
 *   因此普通 DOM 翻译（`applyBlockTranslation` 把原文包裹进 .fanyi-original，
 *   旁边插入 .fanyi-translation span）对 PDF.js 无效：
 *     1. .fanyi-translation span 继承 color: transparent，用户看不到
 *     2. 注入子 span 破坏原 span 的 transform 对齐，文字选择错位
 *     3. blockExtractor 的 INLINE_SET 分支要求 isInsideArticle，PDF.js 没有 <article>
 *        祖先，多数 span 会被 FILTER_SKIP，最多抓到工具栏 UI 文字
 *
 * 方案：
 *   1. 用 DOM 特征检测识别 PDF.js viewer（`#viewer.pdfViewer`），不靠 URL/host —
 *      同时覆盖 mozilla.github.io demo、Firefox 内置 PDF 查看器、其他站点自托管实例
 *   2. 从所有已渲染的 `.textLayer span` 收集文字，按视觉位置（top 坐标）分组为行，
 *      再按垂直间距/缩进启发式聚合成段落（保留上下文，提升翻译质量）
 *   3. 复用现有 `buildChunks()` 切分翻译块；远程网页翻译走 `/fanyi/page` 与普通网页共用 D1 缓存，
 *      其他配置沿用 Background Provider 路径
 *   4. 在每个段落下方渲染可见的 `div.fanyi-pdfjs-translation` 覆盖层
 *      （半透明白底 + 左侧蓝色边条 + pointer-events:none 不阻挡选择）
 *
 * 滚动/缩放后的增量处理：
 *   - PDF.js 只为视口附近的页面渲染 textLayer，首轮翻译时后面的页面还没有 span。
 *     翻译完成后挂 MutationObserver，新页面 textLayer 出现时增量翻译并渲染覆盖层。
 *   - textLayer 重建（缩放/翻页）时用 page + 段落文本签名复用已有译文，不重复请求 API。
 *
 * 多栏处理：同一 top 上按水平栏沟拆成不同行，段落聚合前按阅读顺序（先左栏后右栏）排序，
 * 避免左右栏交错拼成一句、覆盖层横跨两栏。
 */
import browser from 'webextension-polyfill';
import { buildChunks, type Chunk } from '../../utils/chunkBuilder';
import { orderPdfLinesForReading } from '../../utils/pdfLayout';
import type { TextBlock } from '../../utils/blockExtractor';
import { translateBlocksViaServer } from '../serverTranslation';
import type { Config } from '../../utils/config';
import type { PromptStyle } from '../../service/deepseek';
import type { TranslationState } from '../translationTypes';
import type {
  TranslateChunkMessage,
  TranslateChunkResponse,
  TranslationEntry,
} from '../../../types/messages';

import { logger } from '../../../utils/logger';
import { createTranslationRunId, recordTranslationDiagnostic } from '../../../utils/translationDiagnostics';

// ============================================================
// 检测
// ============================================================

/**
 * 检测当前文档是否是 PDF.js viewer。
 *
 * 信号优先级：
 *   1. `#viewer.pdfViewer` — PDF.js viewer 初始化时给 #viewer div 加 pdfViewer class，
 *      这是最可靠的信号，覆盖 mozilla.github.io demo 和 Firefox 内置查看器
 *   2. `#viewerContainer` + 存在 `.textLayer` — 兜底，处理变体或自托管实例
 *
 * 不依赖 URL/host：用户可能在任意域名托管 PDF.js，host-based 规则会漏。
 */
export function isPdfJsViewer(doc: Document): boolean {
  const viewer = doc.getElementById('viewer');
  if (viewer && viewer.classList.contains('pdfViewer')) return true;

  const container = doc.getElementById('viewerContainer');
  if (container && doc.querySelector('.textLayer') !== null) return true;

  return false;
}

/** 当前文档是否已被本模块翻译过（用于防止重复翻译 + restore 判定）。 */
export function isPdfJsTranslated(doc: Document): boolean {
  return doc.querySelector('.fanyi-pdfjs-translation') !== null;
}

// ============================================================
// 滚动后新渲染页面的增量翻译（PDF.js 只渲染视口附近的页面）
// ============================================================

/** DOM 变化后等待 textLayer 稳定再提取，避免逐 span 渲染触发多次请求。 */
const PAGE_WATCH_DEBOUNCE_MS = 500;

interface PdfJsPageWatcher {
  /** 手动触发一次检查（测试/外部强制刷新用）。 */
  refresh(): void;
  stop(): void;
}

/** 当前挂载的增量翻译观察者；restore 时必须停止，否则按钮恢复后又把译文加回来。 */
let pdfJsPageWatcher: PdfJsPageWatcher | null = null;

/** toggle 隐藏状态，新建的覆盖层要跟随当前显示状态。 */
let pdfJsOverlaysHidden = false;

/**
 * 启动 PDF.js 增量翻译观察。
 *
 * 首轮翻译只覆盖当时已渲染的页面；用户向下滚动后，PDF.js 才为后续页面创建
 * textLayer span。这里观察 #viewer 的 DOM 变化，对新出现的页面做增量翻译，
 * 并在 textLayer 因缩放/翻页重建时按「页码 + 段落文本」复用已有译文。
 */
export function startPdfJsPageWatcher(
  config: Config,
  state: TranslationState,
  onStatus: (msg: string, type: 'loading' | 'success' | 'error') => void,
  clientRunId = createTranslationRunId(),
): void {
  stopPdfJsPageWatcher();
  void recordTranslationDiagnostic({ runId: clientRunId, surface: 'pdf', stage: 'incremental-watch', status: 'started' });

  // 用首轮翻译的原文→译文映射作为缓存种子，避免对已翻译页面重复请求。
  const translations = new Map<string, string>();
  for (const [id, translated] of state.translatedTexts) {
    const original = state.originalTexts.get(id);
    if (original && translated) translations.set(original, translated);
  }

  // 已尝试过的段落不再因为同一段 DOM 变化反复翻译（失败时也不无限重试）。
  const attempted = new Set<string>();
  const pageSignatures = new Map<number, string>();
  for (const [pageNo, paras] of groupParagraphsByPage(collectParagraphs(document))) {
    pageSignatures.set(pageNo, paragraphSignature(paras));
    for (const para of paras) attempted.add(para.text);
  }

  let stopped = false;
  let running = false;
  let pending = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let cachedPageUrl: string | null = null;

  const getPageUrl = (): string => {
    if (cachedPageUrl) return cachedPageUrl;
    try {
      cachedPageUrl = resolvePdfSourceUrl();
    } catch {
      cachedPageUrl = window.location.href;
    }
    return cachedPageUrl;
  };

  const processPages = async (): Promise<void> => {
    const byPage = groupParagraphsByPage(collectParagraphs(document));
    for (const [pageNo, paras] of byPage) {
      if (stopped) return;
      const signature = paragraphSignature(paras);
      if (pageSignatures.get(pageNo) === signature) {
        // textLayer 可能因缩放/翻页被重建，按缓存重新挂覆盖层（不发请求）。
        ensurePageOverlays(paras, translations, state);
        continue;
      }

      const pageStartedAt = Date.now();
      const missing = paras.filter((p) => !translations.has(p.text) && !attempted.has(p.text));
      for (const para of paras) attempted.add(para.text);
      if (missing.length > 0) {
        onStatus('正在翻译新页面...', 'loading');
        try {
          const newlyTranslated = await translateNewParagraphs(missing, config, getPageUrl(), clientRunId);
          for (const [text, translated] of newlyTranslated) translations.set(text, translated);
          void recordTranslationDiagnostic({ runId: clientRunId, surface: 'pdf', stage: 'incremental-page', status: newlyTranslated.size === missing.length ? 'completed' : 'warning', durationMs: Date.now() - pageStartedAt, details: { page: pageNo, paragraphs: missing.length, translated: newlyTranslated.size, missing: missing.length - newlyTranslated.size } });
          if (newlyTranslated.size > 0) {
            onStatus(`新页面翻译完成（${newlyTranslated.size} 段）`, 'success');
          }
        } catch (error) {
          void recordTranslationDiagnostic({ runId: clientRunId, surface: 'pdf', stage: 'incremental-page', status: 'failed', durationMs: Date.now() - pageStartedAt, details: { page: pageNo, paragraphs: missing.length, errorType: error instanceof Error ? error.name : 'unknown' } });
          logger.warn('[PdfJs] incremental page translation failed:', error instanceof Error ? error.name : 'unknown');
        }
      }
      ensurePageOverlays(paras, translations, state);
      pageSignatures.set(pageNo, signature);
    }
  };

  const run = async (): Promise<void> => {
    if (running) {
      pending = true;
      return;
    }
    running = true;
    try {
      do {
        pending = false;
        await processPages();
      } while (pending && !stopped);
    } finally {
      running = false;
    }
  };

  const scheduleRun = (): void => {
    if (stopped) return;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void run();
    }, PAGE_WATCH_DEBOUNCE_MS);
  };

  const observer = new MutationObserver((records) => {
    // 自己插入/移除覆盖层不应该再次触发检查。
    const relevant = records.some((record) =>
      [...record.addedNodes, ...record.removedNodes].some((node) =>
        !(node instanceof Element && node.classList.contains('fanyi-pdfjs-translation')),
      ),
    );
    if (relevant) scheduleRun();
  });
  const viewer = document.getElementById('viewer') || document.body;
  observer.observe(viewer, { childList: true, subtree: true });

  const watcher: PdfJsPageWatcher = {
    refresh: scheduleRun,
    stop() {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      observer.disconnect();
      void recordTranslationDiagnostic({ runId: clientRunId, surface: 'pdf', stage: 'incremental-watch', status: 'info', details: { outcome: 'stopped' } });
      if (pdfJsPageWatcher === watcher) pdfJsPageWatcher = null;
    },
  };
  pdfJsPageWatcher = watcher;
}

/** 停止增量翻译观察（restore 时调用）。 */
export function stopPdfJsPageWatcher(): void {
  pdfJsPageWatcher?.stop();
}

/** 手动触发一次增量检查，供测试或外部强制刷新使用。 */
export function refreshPdfJsPageWatcher(): void {
  pdfJsPageWatcher?.refresh();
}

// ============================================================
// 行收集 + 段落聚合
// ============================================================

/** 一个文本行：同一 .textLayer 内 top 坐标接近的 span 集合。 */
interface PdfLine {
  spans: HTMLElement[];
  text: string;
  textLayer: HTMLElement;
  page: HTMLElement;
  /** 行的边界（相对 .textLayer，单位 px） */
  left: number;
  top: number;
  right: number;
  bottom: number;
  /** 行高（bottom - top），用于段落聚合的间距判断 */
  height: number;
}

/** 一个段落：同一页内垂直间距小、缩进一致的连续行。 */
interface PdfParagraph {
  lines: PdfLine[];
  text: string;
  textLayer: HTMLElement;
  page: HTMLElement;
  left: number;
  top: number;
  right: number;
  bottom: number;
  /** 首行 font-size，用于覆盖层视觉一致 */
  fontSize: string;
}

/** top 坐标聚合容差（px）。同页内 top 差 ≤ 此值的 span 视为同一行。 */
const LINE_TOP_TOLERANCE_PX = 3;

/** 段落断行阈值：行间距 > 行高 × 此倍数时视为段落分隔。 */
const PARAGRAPH_GAP_RATIO = 1.5;

/** 段落缩进变化阈值（px）：左缩进变化超过此值视为新段落。 */
const PARAGRAPH_INDENT_PX = 30;

/** 跳过过短的行（少于 N 字符），避免抓到页码、装饰符号等噪声。 */
const MIN_LINE_CHARS = 2;

/**
 * 解析元素 style 上的 px 值（如 "12.3px" → 12.3）。
 * 失败返回 0。
 */
function parsePxValue(value: string | null): number {
  if (!value) return 0;
  const num = parseFloat(value);
  return Number.isFinite(num) ? num : 0;
}

/**
 * 获取 span 相对其 .textLayer 父级的位置和尺寸。
 *
 * 用 getBoundingClientRect 而非 style.left/top，因为不同 PDF.js 版本可能
 * 用 transform: translate 替代 left/top，getBoundingClientRect 统一处理。
 * textLayer 是 position:absolute; inset:0，其 rect 与 .page 相同，
 * 所以相对 textLayer 的坐标 = 相对 .page 的坐标。
 */
function getSpanRect(span: HTMLElement, textLayer: HTMLElement): {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
} {
  const spanRect = span.getBoundingClientRect();
  const layerRect = textLayer.getBoundingClientRect();
  return {
    left: spanRect.left - layerRect.left,
    top: spanRect.top - layerRect.top,
    right: spanRect.right - layerRect.left,
    bottom: spanRect.bottom - layerRect.top,
    width: spanRect.width,
    height: spanRect.height,
  };
}

/**
 * 找到 span 的 .textLayer 祖先（PDF.js 把 textLayer 放在 .page 下）。
 * 没找到返回 null，调用方应跳过该 span。
 */
function findTextLayer(span: HTMLElement): HTMLElement | null {
  let el: Element | null = span;
  while (el && el !== document.documentElement) {
    if (el instanceof HTMLElement && el.classList.contains('textLayer')) {
      return el;
    }
    el = el.parentElement;
  }
  return null;
}

/**
 * 找到 span 的 .page 祖先（用于按页分组 + 覆盖层定位参考）。
 * 没找到返回 textLayer 作为兜底（极端情况下不应该发生）。
 */
function findPage(span: HTMLElement, textLayer: HTMLElement): HTMLElement {
  let el: Element | null = textLayer.parentElement;
  while (el && el !== document.documentElement) {
    if (el instanceof HTMLElement && el.classList.contains('page')) {
      return el;
    }
    el = el.parentElement;
  }
  return textLayer;
}

/**
 * 从所有已渲染的 .textLayer 收集 span，按 (textLayer, top) 聚合成行。
 *
 * 算法（sort + merge，正确实现"top 差 ≤ 容差即同一行"的契约）：
 *   1. 查询 .textLayer span（含 .markedContent 子节点内的）
 *   2. 跳过无文本/无尺寸（display:none）的 span
 *   3. 按 (textLayer 所属 page 序, top) 排序
 *   4. 顺序扫描：同一 textLayer 内，若当前 span 的 top 与行首 span 的 top
 *      差 ≤ LINE_TOP_TOLERANCE_PX，并入当前行；否则开启新行
 *   5. 行内 span 按 left 排序，拼接文本
 *   6. 跳过过短的行
 *   7. 按 (page 序, top) 排序输出
 *
 * 注：之前用 `Math.round(top / tolerance)` 做桶哈希，但在桶边界处
 *   (如 top=10 入桶 3、top=12 入桶 4) 会把容差内的 span 拆到不同桶，
 *   违反"top 差 ≤ 容差即同行"的契约。sort + merge 没有这个问题。
 */
export function collectLines(doc: Document): PdfLine[] {
  const spans = Array.from(doc.querySelectorAll('.textLayer span')) as HTMLElement[];

  // 收集有效 span 的元数据
  interface SpanInfo {
    span: HTMLElement;
    textLayer: HTMLElement;
    page: HTMLElement;
    rect: { left: number; top: number; right: number; bottom: number; width: number; height: number };
    text: string;
  }
  const spanInfos: SpanInfo[] = [];
  for (const span of spans) {
    const text = (span.textContent || '').trim();
    if (text.length === 0) continue;
    const textLayer = findTextLayer(span);
    if (!textLayer) continue;
    const page = findPage(span, textLayer);
    const rect = getSpanRect(span, textLayer);
    if (rect.width === 0 || rect.height === 0) continue;
    spanInfos.push({ span, textLayer, page, rect, text });
  }

  // 按 (page 序, top) 排序 — 同一 textLayer 的 span 自然聚到一起
  const pageNumber = (el: HTMLElement): number => {
    const n = el.getAttribute('data-page-number');
    return n ? parseInt(n, 10) : 0;
  };
  spanInfos.sort((a, b) => {
    const pageDiff = pageNumber(a.page) - pageNumber(b.page);
    if (pageDiff !== 0) return pageDiff;
    // 同页内不同 textLayer 也按 textLayer 在 DOM 中的顺序（用 page 引用兜底）
    if (a.textLayer !== b.textLayer) {
      return 0; // 同页不同 textLayer 极少发生，保持原序
    }
    return a.rect.top - b.rect.top;
  });

  // 顺序扫描，按 (textLayer, top within tolerance) 聚合成行
  const lines: PdfLine[] = [];
  let currentGroup: SpanInfo[] = [];
  let anchorTop = NaN;
  let currentTextLayer: HTMLElement | null = null;

  const emitFragment = (fragment: SpanInfo[]): void => {
    if (!fragment.length) return;
    const first = fragment[0]!;
    const textLayer = first.textLayer;
    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;
    for (const info of fragment) {
      left = Math.min(left, info.rect.left);
      top = Math.min(top, info.rect.top);
      right = Math.max(right, info.rect.right);
      bottom = Math.max(bottom, info.rect.bottom);
    }
    const text = fragment
      .map((s) => s.text)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (text.length >= MIN_LINE_CHARS) {
      lines.push({
        spans: fragment.map((s) => s.span),
        text,
        textLayer,
        page: first.page,
        left,
        top,
        right,
        bottom,
        height: bottom - top,
      });
    }
  };

  const flushGroup = (): void => {
    if (!currentGroup.length) return;
    // 行内按 left 排序；遇到明显栏沟/大间隙时先拆行，避免左右栏文字交错拼成一行。
    currentGroup.sort((a, b) => a.rect.left - b.rect.left);
    let fragment: SpanInfo[] = [];
    let rightEdge: number | null = null;
    let prevHeight = 0;
    for (const info of currentGroup) {
      const gap = rightEdge === null ? 0 : info.rect.left - rightEdge;
      const gutter = rightEdge !== null && gap > Math.max(18, Math.max(info.rect.height, prevHeight) * 2.5);
      if (gutter) {
        emitFragment(fragment);
        fragment = [];
        rightEdge = null;
        prevHeight = 0;
      }
      fragment.push(info);
      rightEdge = Math.max(rightEdge ?? info.rect.left, info.rect.right);
      prevHeight = Math.max(prevHeight, info.rect.height);
    }
    emitFragment(fragment);
    currentGroup = [];
  };

  for (const info of spanInfos) {
    const newLine =
      currentTextLayer !== info.textLayer ||
      !Number.isNaN(anchorTop) && Math.abs(info.rect.top - anchorTop) > LINE_TOP_TOLERANCE_PX;
    if (newLine) {
      flushGroup();
      anchorTop = info.rect.top;
      currentTextLayer = info.textLayer;
    }
    currentGroup.push(info);
  }
  flushGroup();

  // 最终按 (page 序, top) 排序输出（sort + merge 已经基本有序，这里兜底）
  lines.sort((a, b) => {
    const pageDiff = pageNumber(a.page) - pageNumber(b.page);
    if (pageDiff !== 0) return pageDiff;
    return a.top - b.top;
  });

  return lines;
}

/**
 * 把连续行聚合成段落。
 *
 * 启发式：同一页内，若当前行与前一行满足以下任一条件，则视为新段落开始：
 *   1. 行间距 > 前段平均行高 × PARAGRAPH_GAP_RATIO（明显垂直空隙）
 *   2. 左缩进变化 > PARAGRAPH_INDENT_PX（缩进/凸出，典型如列表项、新段落首行缩进）
 *   3. 前行文本以句末标点结尾（. ! ? 。！？）
 *
 * 否则当前行并入当前段落。
 */
export function groupLinesIntoParagraphs(lines: PdfLine[]): PdfParagraph[] {
  const paragraphs: PdfParagraph[] = [];
  let current: PdfParagraph | null = null;

  const sentenceEndRe = /[.!?。！？]\s*$/;

  for (const line of lines) {
    if (!current) {
      current = makeParagraph(line);
      continue;
    }

    const samePage = line.page === current.page;
    const gap = line.top - current.bottom;
    const avgLineHeight = current.lines.length > 0
      ? current.lines.reduce((sum, l) => sum + l.height, 0) / current.lines.length
      : line.height;
    const largeGap = gap > avgLineHeight * PARAGRAPH_GAP_RATIO;
    const indentChange = Math.abs(line.left - current.left) > PARAGRAPH_INDENT_PX;
    const prevEndedSentence = sentenceEndRe.test(current.lines.at(-1)?.text ?? '');

    if (samePage && !largeGap && !indentChange && !prevEndedSentence) {
      current.lines.push(line);
      current.bottom = line.bottom;
      current.left = Math.min(current.left, line.left);
      current.right = Math.max(current.right, line.right);
      // 段落文本在最后统一拼接
      current.text = '';
    } else {
      finalizeParagraphText(current);
      paragraphs.push(current);
      current = makeParagraph(line);
    }
  }

  if (current) {
    finalizeParagraphText(current);
    paragraphs.push(current);
  }

  return paragraphs;
}

function makeParagraph(line: PdfLine): PdfParagraph {
  return {
    lines: [line],
    text: '',
    textLayer: line.textLayer,
    page: line.page,
    left: line.left,
    top: line.top,
    right: line.right,
    bottom: line.bottom,
    fontSize: getSpanFontSize(line.spans[0]!),
  };
}

function finalizeParagraphText(para: PdfParagraph): void {
  para.text = para.lines
    .map((l) => l.text)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 读取 span 的 font-size（含 inline style 和 computed style 兜底）。 */
function getSpanFontSize(span: HTMLElement): string {
  const inline = span.style.fontSize;
  if (inline) return inline;
  try {
    return window.getComputedStyle(span).fontSize;
  } catch {
    return '14px';
  }
}

/**
 * 同一页按阅读顺序重排（先左栏整列、再右栏整列；跨栏宽行保持在原位置）。
 * CSS 坐标 top 向下增大，转成 PDF 风格 y = -top 交给共享版面排序。
 */
function orderLinesForPdfjsReading(lines: PdfLine[]): PdfLine[] {
  // 按页分组并保持页间顺序
  const order: HTMLElement[] = [];
  const byPage = new Map<HTMLElement, Array<{ line: PdfLine; index: number }>>();
  lines.forEach((line, index) => {
    let bucket = byPage.get(line.page);
    if (!bucket) {
      bucket = [];
      byPage.set(line.page, bucket);
      order.push(line.page);
    }
    bucket.push({ line, index });
  });

  const result: PdfLine[] = [];
  for (const page of order) {
    const bucket = byPage.get(page)!;
    const rawWidth = Math.max(...bucket.map((b) => b.line.right)) - Math.min(...bucket.map((b) => b.line.left));
    const pageWidth = Math.max(rawWidth, 1);
    const pageHeight = Math.max(...bucket.map((b) => b.line.bottom), 1);
    const ordered = orderPdfLinesForReading(
      bucket.map((b, localIdx) => ({
        y: -b.line.top,
        x: b.line.left,
        right: b.line.right,
        height: b.line.height,
        text: b.line.text,
        column: 0,
        localIdx,
      })),
      pageWidth,
      pageHeight,
    );
    for (const ol of ordered) {
      result.push(bucket[(ol as { localIdx?: number }).localIdx ?? 0]!.line);
    }
  }
  return result;
}

/** 收集当前 DOM 中所有可翻译的 PDF.js 段落。 */
export function collectParagraphs(doc: Document): PdfParagraph[] {
  return groupLinesIntoParagraphs(orderLinesForPdfjsReading(collectLines(doc))).filter((para) => para.text.length >= 3);
}

/** 从 .page 元素读取页码；没有页码时归到 0。 */
function pageNumber(page: HTMLElement): number {
  const value = page.getAttribute('data-page-number');
  const parsed = value ? parseInt(value, 10) : NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

function groupParagraphsByPage(paragraphs: PdfParagraph[]): Map<number, PdfParagraph[]> {
  const grouped = new Map<number, PdfParagraph[]>();
  for (const para of paragraphs) {
    const pageNo = pageNumber(para.page);
    const list = grouped.get(pageNo) || [];
    list.push(para);
    grouped.set(pageNo, list);
  }
  return grouped;
}

/**
 * 页面文本签名。textLayer 重建后文本不变即命中缓存，无需重复翻译。
 * 用控制字符而不是空格拼接，避免两段文本边界不同的页面被误判为同一页。
 */
function paragraphSignature(paragraphs: PdfParagraph[]): string {
  return paragraphs.map((para) => para.text).join('\u0001');
}

/**
 * 按已有译文为页面补齐覆盖层。
 *
 * textLayer 在缩放/翻页时会被 PDF.js 重建，旧覆盖层随之消失。这里以段落文本
 * 为 key 重建覆盖层；已有且位置正确的覆盖层保持不动，避免反复插入。
 */
function ensurePageOverlays(
  paragraphs: PdfParagraph[],
  translations: Map<string, string>,
  state: TranslationState,
): void {
  if (paragraphs.length === 0) return;
  const layer = paragraphs[0]!.textLayer;
  const expectedKeys = new Set(paragraphs.map((para) => para.text));

  for (const el of Array.from(layer.querySelectorAll('.fanyi-pdfjs-translation'))) {
    const key = el.getAttribute('data-fanyi-pdfjs-key');
    if (!key || !expectedKeys.has(key)) el.remove();
  }

  for (const [i, para] of paragraphs.entries()) {
    const translated = translations.get(para.text);
    if (!translated) continue;
    const expectedTop = `${para.bottom + 2}px`;
    const alreadyRendered = Array.from(layer.querySelectorAll('.fanyi-pdfjs-translation'))
      .some((el) => el.getAttribute('data-fanyi-pdfjs-key') === para.text
        && (el as HTMLElement).style.top === expectedTop);
    if (alreadyRendered) continue;

    const overlay = renderOverlay(para, translated, para.text);
    if (pdfJsOverlaysHidden) overlay.style.display = 'none';
    const id = `pdfjs-w${pageNumber(para.page)}-${i}`;
    state.originalTexts.set(id, para.text);
    state.translatedTexts.set(id, translated);
    state.translatedBlocks.add(id);
  }
}

/** 翻译新出现页面的段落，返回「段落原文 → 译文」映射。 */
async function translateNewParagraphs(
  paragraphs: PdfParagraph[],
  config: Config,
  pageUrl: string,
  clientRunId: string,
): Promise<Map<string, string>> {
  const blocks: TextBlock[] = paragraphs.map((para, i) => ({
    id: `pdfjs-watch-${i}`,
    xpath: '',
    tag: 'div',
    text: para.text,
    context: { headingPath: [], position: i },
  }));

  const byId: Map<string, string> = config.useServerTranslation && !config.useLocalAgent
    ? await translateBlocksViaServer(config, blocks, pageUrl, document.title || 'PDF', {}, undefined, clientRunId)
    : await translateParagraphs(
      buildChunks(blocks),
      config.sourceLang,
      config.targetLang,
      pageUrl,
      undefined,
      config.promptStyle,
      clientRunId,
    );

  const result = new Map<string, string>();
  blocks.forEach((block, i) => {
    const translated = byId.get(block.id);
    const para = paragraphs[i];
    if (translated && para) result.set(para.text, translated);
  });
  return result;
}

// ============================================================
// 翻译调度
// ============================================================

/** 并行度：同时发送的 chunk 数（与 translateChunksViaBackground 桌面端一致）。 */
const TRANSLATE_CONCURRENCY = 4;

/**
 * 并行发送多个 chunk 到 background 翻译，返回 lineId → 译文 的映射。
 *
 * 不复用 `translateChunksViaBackground`：那个函数把译文直接写回 DOM
 * （`applyBlockTranslation` 注入 .fanyi-original / .fanyi-translation span），
 * 对 PDF.js 透明 span 无效。这里只收集译文，由 `renderOverlay` 负责渲染。
 */
/**
 * Resolve the public source PDF URL from common PDF.js viewer wrappers.
 * The browser's built-in viewer can live on chrome-extension://; its file/src
 * query parameter or document referrer carries the stable server-cache identity.
 */
export function resolvePdfSourceUrl(
  href = window.location.href,
  referrer = document.referrer,
): string {
  const isPublicHttpUrl = (value: string): string | null => {
    try {
      const url = new URL(value);
      if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password) {
        url.hash = '';
        return url.href;
      }
    } catch { /* Try the next candidate. */ }
    return null;
  };

  try {
    const viewerUrl = new URL(href);
    const hashParams = new URLSearchParams(viewerUrl.hash.replace(/^#/, ''));
    for (const key of ['file', 'src', 'url', 'source', 'pdf']) {
      const candidate = viewerUrl.searchParams.get(key) || hashParams.get(key);
      if (!candidate) continue;
      const resolved = isPublicHttpUrl(candidate);
      if (resolved) return resolved;
    }
  } catch { /* href may be an extension-internal URL. */ }

  const direct = isPublicHttpUrl(href);
  if (direct) return direct;
  const fromReferrer = isPublicHttpUrl(referrer);
  if (fromReferrer) return fromReferrer;
  throw new Error('无法识别 PDF 的原始 HTTP(S) 地址。远程翻译需要使用 PDF 的公开来源 URL 才能写入服务器缓存。');
}

async function translateParagraphs(
  chunks: Chunk[],
  sourceLang: string,
  targetLang: string,
  pageUrl: string,
  onProgress?: (current: number, total: number) => void,
  promptStyle?: PromptStyle,
  clientRunId = createTranslationRunId(),
): Promise<Map<string, string>> {
  const results = new Map<string, string>();
  if (chunks.length === 0) return results;

  let completed = 0;
  for (let i = 0; i < chunks.length; i += TRANSLATE_CONCURRENCY) {
    const batch = chunks.slice(i, i + TRANSLATE_CONCURRENCY);
    const batchResults = await Promise.all(
      batch.map((chunk) => translateOneChunk(chunk, sourceLang, targetLang, pageUrl, promptStyle, clientRunId)),
    );
    for (const resultMap of batchResults) {
      for (const [id, text] of resultMap) {
        results.set(id, text);
      }
      completed++;
      onProgress?.(completed, chunks.length);
    }
  }
  return results;
}

/** 发送单个 chunk 到 background，解析响应返回 blockId → 译文。 */
async function translateOneChunk(
  chunk: Chunk,
  sourceLang: string,
  targetLang: string,
  pageUrl: string,
  promptStyle: PromptStyle | undefined,
  clientRunId: string,
): Promise<Map<string, string>> {
  const chunkStartedAt = Date.now();
  void recordTranslationDiagnostic({ runId: clientRunId, surface: 'pdf', stage: 'provider-chunk', status: 'started', details: { inputCount: chunk.blocks.length, route: 'extension-provider' } });
  const message: TranslateChunkMessage = {
    action: 'translateChunk',
    jsonContent: chunk.jsonContent,
    sourceLang,
    targetLang,
    pageUrl,
    promptStyle,
  };
  try {
    const response = (await browser.runtime.sendMessage(message)) as TranslateChunkResponse;
    if (!response.success) {
      void recordTranslationDiagnostic({ runId: clientRunId, surface: 'pdf', stage: 'provider-chunk', status: 'failed', durationMs: Date.now() - chunkStartedAt, details: { inputCount: chunk.blocks.length, errorType: 'provider-error-response' } });
      logger.warn(`[PdfJs] chunk ${chunk.id} translation failed`, { errorType: 'provider-error-response' });
      return new Map();
    }
    const map = new Map<string, string>();
    for (const entry of response.result as TranslationEntry[]) {
      if (Array.isArray(entry) && entry.length === 2 && typeof entry[1] === 'string') {
        map.set(entry[0], entry[1]);
      }
    }
    void recordTranslationDiagnostic({ runId: clientRunId, surface: 'pdf', stage: 'provider-chunk', status: map.size === chunk.blocks.length ? 'completed' : 'warning', durationMs: Date.now() - chunkStartedAt, details: { inputCount: chunk.blocks.length, translatedCount: map.size, missing: Math.max(0, chunk.blocks.length - map.size) } });
    return map;
  } catch (err) {
    void recordTranslationDiagnostic({ runId: clientRunId, surface: 'pdf', stage: 'provider-chunk', status: 'failed', durationMs: Date.now() - chunkStartedAt, details: { inputCount: chunk.blocks.length, errorType: err instanceof Error ? err.name : 'unknown' } });
    logger.error(`[PdfJs] chunk ${chunk.id} threw`, { errorType: err instanceof Error ? err.name : 'unknown' });
    return new Map();
  }
}

// ============================================================
// 覆盖层渲染
// ============================================================

/**
 * 在段落下方渲染可见译文覆盖层。
 *
 * 定位：
 *   - left: para.left（与段落左对齐）
 *   - top: para.bottom + 2px（紧贴段落下方，2px 视觉间隔）
 *   - max-width: page 右边界 - para.left（避免溢出页面）
 *
 * 样式：
 *   - color: 蓝色（#1a73e8），与原文（canvas 黑色）形成对比
 *   - background: 半透明白底（rgba(255,255,255,0.9)），保证在 canvas 上可读
 *   - border-left: 2px 蓝色边条，视觉提示"这是译文"
 *   - pointer-events: none，不阻挡文字选择
 *   - white-space: normal，允许长译文换行
 *
 * 挂载到 .textLayer（与 span 同父级，坐标系一致）。
 */
function renderOverlay(
  para: PdfParagraph,
  translatedText: string,
  key: string = para.text,
): HTMLElement {
  const overlay = document.createElement('div');
  overlay.className = 'fanyi-pdfjs-translation';
  overlay.textContent = translatedText;
  // 增量翻译用它判断覆盖层是否还在、位置是否需要随 textLayer 重建而更新。
  overlay.dataset.fanyiPdfjsKey = key;
  overlay.dataset.fanyiPdfjsPage = String(pageNumber(para.page));

  // 定位
  overlay.style.position = 'absolute';
  overlay.style.left = `${para.left}px`;
  overlay.style.top = `${para.bottom + 2}px`;

  // 限制宽度避免溢出页面右侧，且不横跨到另一栏（覆盖层宽度贴合当前段落栏宽）
  const pageRect = para.page.getBoundingClientRect();
  const pageWidth = pageRect.width;
  const maxWidth = Math.min(pageWidth - para.left, para.right - para.left + 24);
  overlay.style.maxWidth = `${Math.max(100, maxWidth)}px`;

  // 视觉样式（CSS 类已定义基础样式，这里补 inline 以防 CSS 未加载）
  overlay.style.color = '#1a73e8';
  overlay.style.background = 'rgba(255, 255, 255, 0.9)';
  overlay.style.borderLeft = '2px solid #1a73e8';
  overlay.style.padding = '1px 6px';
  overlay.style.borderRadius = '2px';
  overlay.style.fontSize = para.fontSize;
  overlay.style.lineHeight = '1.3';
  overlay.style.whiteSpace = 'normal';
  overlay.style.wordBreak = 'break-word';
  overlay.style.pointerEvents = 'none';
  overlay.style.zIndex = '1';
  overlay.style.boxSizing = 'border-box';

  para.textLayer.appendChild(overlay);
  return overlay;
}

/** 给段落的所有 span 打上 data-fanyi-pdfjs-line 标记，便于调试和 restore。 */
function tagParagraphSpans(para: PdfParagraph, paraId: string): void {
  for (const line of para.lines) {
    for (const span of line.spans) {
      span.dataset.fanyiPdfjsLine = paraId;
    }
  }
}

/** 清除所有 span 上的 data-fanyi-pdfjs-line 标记。 */
function clearSpanTags(doc: Document): void {
  const tagged = doc.querySelectorAll('[data-fanyi-pdfjs-line]');
  for (const el of Array.from(tagged)) {
    (el as HTMLElement).removeAttribute('data-fanyi-pdfjs-line');
  }
}

// ============================================================
// 公共 API
// ============================================================

export interface PdfJsTranslationResult {
  translated: boolean;
  /** 翻译的段落数 */
  paragraphCount: number;
  /** 跳过的段落数（过短/无文本） */
  skippedCount: number;
  /** 翻译成功但 D1 缓存写入失败时的提示。 */
  cacheWarning?: string;
}

/**
 * 翻译 PDF.js viewer 的已渲染页面。
 *
 * 流程：
 *   1. collectLines: 从 .textLayer span 聚合成行
 *   2. groupLinesIntoParagraphs: 按垂直间距/缩进聚合成段落
 *   3. buildChunks: 切分翻译块（复用现有逻辑）
 *   4. translateParagraphs: 并行发送到 background 翻译
 *   5. renderOverlay: 在每段下方渲染可见译文
 *   6. 标记 body.dataset.fanyiTranslated，保存 state 用于 restore
 *
 * @param config 用户配置（sourceLang/targetLang/provider/deepseekApiKey 等）
 * @param state 翻译状态（用于保存 originalTexts/translatedTexts 供 restore）
 * @param onStatus 状态提示回调（msg, type）
 */
export async function translatePdfJsViewer(
  config: Config,
  state: TranslationState,
  onStatus: (msg: string, type: 'loading' | 'success' | 'error') => void,
): Promise<PdfJsTranslationResult> {
  const clientRunId = createTranslationRunId();
  const runStartedAt = Date.now();
  const extractStartedAt = Date.now();
  void recordTranslationDiagnostic({ runId: clientRunId, surface: 'pdf', stage: 'extract', status: 'started' });
  onStatus('正在提取 PDF 文本...', 'loading');

  const lines = collectLines(document);
  if (lines.length === 0) {
    void recordTranslationDiagnostic({ runId: clientRunId, surface: 'pdf', stage: 'extract', status: 'failed', durationMs: Date.now() - extractStartedAt, details: { lineCount: 0, errorType: 'no-rendered-text' } });
    throw new Error('PDF.js viewer 中没有已渲染的文字。请滚动到要翻译的页面后重试。');
  }

  const paragraphs = groupLinesIntoParagraphs(lines);
  // 跳过过短段落（< 3 字符），避免抓到页码、装饰符号
  const translatable = paragraphs.filter((p) => p.text.length >= 3);
  const skippedCount = paragraphs.length - translatable.length;
  void recordTranslationDiagnostic({ runId: clientRunId, surface: 'pdf', stage: 'extract', status: 'completed', durationMs: Date.now() - extractStartedAt, details: { lines: lines.length, paragraphs: paragraphs.length, translatable: translatable.length, skipped: skippedCount, pages: new Set(translatable.map((para) => pageNumber(para.page))).size } });

  if (translatable.length === 0) {
    void recordTranslationDiagnostic({ runId: clientRunId, surface: 'pdf', stage: 'extract', status: 'failed', durationMs: Date.now() - extractStartedAt, details: { lines: lines.length, paragraphs: paragraphs.length, translatable: 0, errorType: 'no-translatable-paragraphs' } });
    throw new Error('PDF.js viewer 中没有可翻译的段落。');
  }

  onStatus(`共 ${translatable.length} 段，正在翻译...`, 'loading');

  // 构建 TextBlock（每段一个）
  const blocks: TextBlock[] = translatable.map((para, i) => {
    const id = `pdfjs-p${i}`;
    tagParagraphSpans(para, id);
    // 保存原文映射，用于 restore
    state.originalTexts.set(id, para.text);
    return {
      id,
      xpath: '',
      tag: 'div',
      text: para.text,
      context: { headingPath: [], position: i },
    };
  });

  const chunks = buildChunks(blocks);
  logger.debug(
    `[PdfJs] ${lines.length} lines → ${paragraphs.length} paragraphs (${translatable.length} translatable, ${skippedCount} skipped) → ${chunks.length} chunks`,
  );

  // 源语言不再隐式切换文风；PDF 与普通网页遵循同一份用户文风配置。
  let pageUrl: string;
  const sourceUrlStartedAt = Date.now();
  try {
    pageUrl = resolvePdfSourceUrl();
    void recordTranslationDiagnostic({ runId: clientRunId, surface: 'pdf', stage: 'source-url', status: 'completed', durationMs: Date.now() - sourceUrlStartedAt, details: { route: config.useServerTranslation && !config.useLocalAgent ? 'server' : 'extension-provider' } });
  } catch (error) {
    void recordTranslationDiagnostic({ runId: clientRunId, surface: 'pdf', stage: 'source-url', status: config.useServerTranslation && !config.useLocalAgent ? 'failed' : 'warning', durationMs: Date.now() - sourceUrlStartedAt, details: { errorType: error instanceof Error ? error.name : 'unknown' } });
    if (config.useServerTranslation && !config.useLocalAgent) throw error;
    pageUrl = window.location.href;
  }

  let translations: Map<string, string>;
  const translateStartedAt = Date.now();
  void recordTranslationDiagnostic({ runId: clientRunId, surface: 'pdf', stage: 'translate', status: 'started', details: { chunks: chunks.length, paragraphs: translatable.length, route: config.useServerTranslation && !config.useLocalAgent ? 'server' : config.useLocalAgent ? 'literature-service' : 'extension-provider' } });
  let cacheWarning: string | undefined;
  try {
    if (config.useServerTranslation && !config.useLocalAgent) {
      onStatus('正在提交远程翻译并检查服务器缓存…', 'loading');
      translations = await translateBlocksViaServer(
        config, blocks, pageUrl, document.title || 'PDF', {},
        (message) => { cacheWarning = message; },
        clientRunId,
      );
    } else {
      translations = await translateParagraphs(
        chunks,
        config.sourceLang,
        config.targetLang,
        pageUrl,
        (current, total) => onStatus(`PDF 翻译进度: ${current}/${total}`, 'loading'),
        config.promptStyle,
        clientRunId,
      );
    }
  } catch (error) {
    void recordTranslationDiagnostic({ runId: clientRunId, surface: 'pdf', stage: 'translate', status: 'failed', durationMs: Date.now() - translateStartedAt, details: { chunks: chunks.length, paragraphs: translatable.length, errorType: error instanceof Error ? error.name : 'unknown' } });
    throw error;
  }

  void recordTranslationDiagnostic({ runId: clientRunId, surface: 'pdf', stage: 'translate', status: 'completed', durationMs: Date.now() - translateStartedAt, details: { chunks: chunks.length, requestedParagraphs: translatable.length, translatedParagraphs: translations.size } });

  // 渲染覆盖层
  const renderStartedAt = Date.now();
  let renderedCount = 0;
  for (const block of blocks) {
    const translated = translations.get(block.id);
    if (!translated) continue;
    const para = translatable[parseInt(block.id.replace('pdfjs-p', ''), 10)];
    if (!para) continue;
    renderOverlay(para, translated);
    state.translatedTexts.set(block.id, translated);
    state.translatedBlocks.add(block.id);
    renderedCount++;
  }

  if (document.body) {
    document.body.dataset.fanyiTranslated = 'true';
  }

  // PDF.js 只渲染视口附近的页面。首轮完成后继续观察，滚动到后续页面时增量翻译。
  if (renderedCount > 0) {
    startPdfJsPageWatcher(config, state, onStatus, clientRunId);
  }

  const missingRenderCount = Math.max(0, translatable.length - renderedCount);
  void recordTranslationDiagnostic({ runId: clientRunId, surface: 'pdf', stage: 'render', status: missingRenderCount ? 'warning' : 'completed', durationMs: Date.now() - renderStartedAt, details: { rendered: renderedCount, missing: missingRenderCount, skipped: skippedCount, paragraphs: translatable.length, totalDurationMs: Date.now() - runStartedAt } });
  logger.info(`[PdfJs][SessionSummary] clientRunId=${clientRunId} pages=${new Set(translatable.map((para) => pageNumber(para.page))).size} paragraphs=${translatable.length} rendered=${renderedCount} skipped=${skippedCount} wallMs=${Date.now() - runStartedAt}`);
  logger.debug(
    `[PdfJs] Translation complete: ${renderedCount}/${translatable.length} paragraphs rendered`,
  );

  return {
    translated: renderedCount > 0,
    paragraphCount: renderedCount,
    skippedCount,
    ...(cacheWarning ? { cacheWarning } : {}),
  };
}

/**
 * 恢复 PDF.js viewer 原文：移除所有覆盖层，清除 span 标记。
 *
 * 不需要恢复 span 文本——原文 span 始终未被修改（只读取 textContent），
 * 覆盖层是独立 div，直接删除即可。
 */
export function restorePdfJsViewer(doc: Document): void {
  stopPdfJsPageWatcher();
  pdfJsOverlaysHidden = false;
  const overlays = doc.querySelectorAll('.fanyi-pdfjs-translation');
  for (const el of Array.from(overlays)) {
    el.remove();
  }
  clearSpanTags(doc);
  if (doc.body) {
    delete doc.body.dataset.fanyiTranslated;
  }
}

/**
 * 切换 PDF.js 译文显示/隐藏。
 *
 * 通过切换覆盖层的 display 属性实现。与 `toggleBlockTranslation` 不同，
 * PDF.js 的译文是独立 div（不是 span 的子元素），直接 toggle display 即可。
 */
export function togglePdfJsViewer(doc: Document): void {
  const overlays = Array.from(doc.querySelectorAll('.fanyi-pdfjs-translation')) as HTMLElement[];
  // 以当前可见状态为准，保证后续增量翻译出来的覆盖层跟随同一个开关。
  pdfJsOverlaysHidden = overlays.length > 0
    ? overlays[0]!.style.display !== 'none'
    : !pdfJsOverlaysHidden;
  for (const el of overlays) {
    el.style.display = pdfJsOverlaysHidden ? 'none' : '';
  }
}
