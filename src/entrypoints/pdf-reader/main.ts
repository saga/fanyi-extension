import browser from 'webextension-polyfill';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import { getConfig } from '../utils/config';
import { detectLanguage } from '../utils/languageDetector';
import { translateBlocksViaServer } from '../content/serverTranslation';
import type { TextBlock } from '../utils/blockExtractor';
import { assertUniqueBlockIds } from '../utils/blockIdGuard';
import {
  isLikelyPdfMath,
  mergeContinuedPdfParagraphs,
} from '../utils/pdfParagraphs';
import { type PdfTextItem } from '../utils/pdfLayout';
import {
  detectPdfFigureRegions,
  expandPdfFigureRegionsForLabels,
  pdfPageItemsToFlowParagraphs,
  type PdfFigureRegion,
  type PdfFlowParagraph,
  type RenderedPdfFigure,
} from '../utils/pdfFigures';
import { isLocalPdfFileUrl, isPdfDownloadUrl, isPdfUrl } from '../utils/pdfSource';
import type { FetchPdfBinaryResponse, TranslateChunkMessage, TranslateChunkResponse } from '../../types/messages';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

type Paragraph = PdfFlowParagraph;

const params = new URLSearchParams(location.search);
const sourceUrl = params.get('url') || '';
const titleNode = document.querySelector<HTMLElement>('#source-title')!;
const statusNode = document.querySelector<HTMLElement>('#status')!;
const paperNode = document.querySelector<HTMLElement>('#paper')!;
const translateButton = document.querySelector<HTMLButtonElement>('#translate')!;
const modeButton = document.querySelector<HTMLButtonElement>('#mode-toggle')!;
let paragraphs: Paragraph[] = [];
const figureNodeCache = new Map<string, HTMLElement>();
let translationOnly = false;
let translated = false;

function status(message: string, error = false): void {
  statusNode.textContent = message;
  statusNode.classList.toggle('error', error);
}

const MAX_PDF_BYTES = 30 * 1024 * 1024;

function localPdfFileName(url: string): string | undefined {
  try {
    const name = decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() || '');
    return name || undefined;
  } catch {
    return undefined;
  }
}

async function isFileSchemeAccessAllowed(): Promise<boolean | null> {
  const extensionApi = (browser as unknown as { extension?: { isAllowedFileSchemeAccess?: () => Promise<boolean> } }).extension;
  if (typeof extensionApi?.isAllowedFileSchemeAccess !== 'function') return null;
  try {
    return await extensionApi.isAllowedFileSchemeAccess();
  } catch {
    return null;
  }
}

function hasPdfHeader(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.length, 1024);
  for (let i = 0; i <= limit - 5; i++) {
    if (bytes[i] === 0x25 && bytes[i + 1] === 0x50 && bytes[i + 2] === 0x44
      && bytes[i + 3] === 0x46 && bytes[i + 4] === 0x2d) {
      return true;
    }
  }
  return false;
}

/**
 * Read a local `file://` PDF from the extension page itself. The background
 * service worker cannot reliably fetch file:// URLs, and Chrome requires the
 * user to enable "Allow access to file URLs" for this extension.
 */
async function readLocalPdfFile(url: string): Promise<Uint8Array> {
  const allowed = await isFileSchemeAccessAllowed();
  if (allowed === false) {
    throw new Error(
      '扩展未获得访问本地文件的权限：请在扩展管理页打开本扩展的详细信息，开启“允许访问文件网址”（Allow access to file URLs）后重试；也可以在“文档翻译”页手动选择该 PDF 文件。',
    );
  }
  const bytes = await new Promise<Uint8Array>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', url, true);
    xhr.responseType = 'arraybuffer';
    xhr.onload = () => {
      const buffer = xhr.response as ArrayBuffer | null;
      if (!buffer || buffer.byteLength === 0) {
        reject(new Error('本地 PDF 读取失败：文件为空或无法读取。请确认文件仍然存在，并已开启“允许访问文件网址”。'));
        return;
      }
      resolve(new Uint8Array(buffer));
    };
    xhr.onerror = () => reject(new Error(
      '无法读取本地 PDF 文件。请在扩展管理页为本扩展开启“允许访问文件网址”（Allow access to file URLs）后重试，或在“文档翻译”页手动选择该 PDF 文件。',
    ));
    xhr.send();
  });
  if (bytes.byteLength > MAX_PDF_BYTES) {
    throw new Error(`PDF exceeds ${MAX_PDF_BYTES} byte limit`);
  }
  if (!hasPdfHeader(bytes)) throw new Error('本地文件不是有效的 PDF。');
  return bytes;
}

/** Fetch through the background so cookies/session and extension host permissions apply. */
async function downloadPdf(url: string): Promise<{ data: Uint8Array; fileName?: string }> {
  if (isLocalPdfFileUrl(url)) {
    const data = await readLocalPdfFile(url);
    return { data, fileName: localPdfFileName(url) };
  }
  const response = await browser.runtime.sendMessage({
    action: 'fetchPdfBinary',
    url,
  }) as FetchPdfBinaryResponse;
  if (!response.success) throw new Error(response.error);
  const binary = atob(response.base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return { data: bytes, fileName: response.fileName };
}

const FIGURE_RENDER_SCALE = 2;

/** 把检测到的矢量图表/嵌入图片所在区域渲染成图片（含图内文字与坐标轴，不送翻译）。 */
async function renderPageFigures(
  page: pdfjs.PDFPageProxy,
  viewport: ReturnType<pdfjs.PDFPageProxy['getViewport']>,
  regions: ReadonlyArray<PdfFigureRegion>,
): Promise<RenderedPdfFigure[]> {
  if (!regions.length) return [];
  const scale = FIGURE_RENDER_SCALE;
  const fullCanvas = document.createElement('canvas');
  fullCanvas.width = Math.ceil(viewport.width * scale);
  fullCanvas.height = Math.ceil(viewport.height * scale);
  const fullCtx = fullCanvas.getContext('2d');
  if (!fullCtx) return [];
  const hiViewport = page.getViewport({ scale });
  await page.render({ canvas: fullCanvas, canvasContext: fullCtx, viewport: hiViewport }).promise;

  const rendered: RenderedPdfFigure[] = [];
  for (const region of regions) {
    const [x0, y0] = hiViewport.convertToViewportPoint(region.minX, region.maxY);
    const [x1, y1] = hiViewport.convertToViewportPoint(region.maxX, region.minY);
    const sx = Math.max(0, Math.floor(Math.min(x0, x1)));
    const sy = Math.max(0, Math.floor(Math.min(y0, y1)));
    const sw = Math.min(fullCanvas.width - sx, Math.ceil(Math.abs(x1 - x0)));
    const sh = Math.min(fullCanvas.height - sy, Math.ceil(Math.abs(y1 - y0)));
    if (sw < 16 || sh < 16) continue;
    const crop = document.createElement('canvas');
    crop.width = sw;
    crop.height = sh;
    const cropCtx = crop.getContext('2d');
    if (!cropCtx) continue;
    cropCtx.fillStyle = '#ffffff';
    cropCtx.fillRect(0, 0, sw, sh);
    cropCtx.drawImage(fullCanvas, sx, sy, sw, sh, 0, 0, sw, sh);
    rendered.push({
      region,
      imageUrl: crop.toDataURL('image/png'),
      imageWidth: region.maxX - region.minX,
      imageHeight: region.maxY - region.minY,
    });
  }
  // 尽快释放整页高清 canvas 的位图内存（dataURL 已导出到各裁剪小图）。
  fullCanvas.width = 0;
  fullCanvas.height = 0;
  return rendered;
}

async function extractPdf(url: string): Promise<void> {
  if (!isPdfUrl(url) && !isPdfDownloadUrl(url) && !isLocalPdfFileUrl(url)) {
    throw new Error('不是有效的 HTTP(S) 或本地 PDF 地址。');
  }
  status(isLocalPdfFileUrl(url) ? '正在读取并解析本地 PDF…' : '正在下载并解析 PDF…');
  const { data, fileName } = await downloadPdf(url);
  const loadingTask = pdfjs.getDocument({ data, url });
  try {
    const pdf = await loadingTask.promise;
    let fallbackTitle = 'PDF paper';
    try {
      fallbackTitle = decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() || fallbackTitle);
    } catch { /* Keep the fallback title. */ }
    titleNode.textContent = fileName || fallbackTitle;
    const all: Paragraph[] = [];
    let figureCount = 0;
    for (let pageNo=1; pageNo<=pdf.numPages; pageNo++) {
      status('正在提取 PDF：第 '+pageNo+' / '+pdf.numPages+' 页');
      const page = await pdf.getPage(pageNo);
      const viewport = page.getViewport({scale:1});
      const content = await page.getTextContent();
      const items = content.items.filter(item =>
        typeof (item as PdfTextItem).str === 'string' && !!(item as PdfTextItem).str.trim()
      ) as unknown as PdfTextItem[];
      let figures: RenderedPdfFigure[] = [];
      try {
        const operatorList = await page.getOperatorList();
        const regions = expandPdfFigureRegionsForLabels(
          items,
          detectPdfFigureRegions(
            operatorList as unknown as { fnArray: number[]; argsArray: unknown[] },
            pdfjs.OPS as unknown as Record<string, number>,
            viewport.width,
            viewport.height,
          ),
          viewport.width,
          viewport.height,
        );
        figures = await renderPageFigures(page, viewport, regions);
      } catch {
        // 图形检测/渲染失败不影响正文提取与翻译。
        figures = [];
      }
      figureCount += figures.length;
      all.push(...pdfPageItemsToFlowParagraphs(items, figures, viewport.width, viewport.height, pageNo));
      page.cleanup();
    }
    await pdf.cleanup();
    paragraphs = mergeContinuedPdfParagraphs(all.filter(item => item.imageUrl || item.text.length >= 4));
    figureNodeCache.clear();
    assertUniqueBlockIds(paragraphs, 'pdf-reader paragraphs');
    if (!paragraphs.length) throw new Error('PDF 没有可提取的文本；扫描版/OCR PDF 暂不支持。');
    renderPaper();
    const textCount = paragraphs.filter(item => !item.imageUrl).length;
    status('已提取 '+textCount+' 个文本段落'+(figureCount ? '、'+figureCount+' 张图表' : '')+'，共 '+pdf.numPages+' 页'+(textCount ? '，开始翻译…' : '。'));
    if (textCount) void translateAll();
  } finally {
    await loadingTask.destroy();
  }
}

function renderPaper(): void {
  paperNode.replaceChildren();
  const heading = document.createElement('h1');
  heading.className = 'paper-title';
  heading.textContent = titleNode.textContent || 'arXiv paper';
  paperNode.append(heading);
  const meta = document.createElement('div');
  meta.className = 'paper-meta';
  meta.textContent = sourceUrl;
  paperNode.append(meta);
  let currentSection: HTMLElement | null = null;
  for (const paragraph of paragraphs) {
    if (paragraph.imageUrl) {
      if (!currentSection) {
        currentSection = document.createElement('section');
        paperNode.append(currentSection);
      }
      // 翻译分批回填会多次重渲染正文；复用同一个 figure DOM 节点避免反复解码大图闪烁。
      let figureBlock = figureNodeCache.get(paragraph.id);
      if (!figureBlock) {
        figureBlock = document.createElement('div');
        figureBlock.className = 'figure-block';
        figureBlock.dataset.paragraphId = paragraph.id;
        const img = document.createElement('img');
        img.src = paragraph.imageUrl;
        img.alt = 'PDF 图表';
        img.loading = 'lazy';
        img.width = paragraph.imageWidth || 600;
        figureBlock.append(img);
        figureNodeCache.set(paragraph.id, figureBlock);
      }
      currentSection.append(figureBlock);
      continue;
    }
    if (paragraph.heading) {
      currentSection = document.createElement('section');
      const h = document.createElement('h2');
      h.className = 'original';
      h.textContent = paragraph.text;
      h.classList.toggle('hidden', translationOnly);
      const translatedHeading = document.createElement('div');
      translatedHeading.className = 'translation';
      translatedHeading.textContent = paragraph.translated || '';
      translatedHeading.classList.toggle('hidden', !paragraph.translated);
      currentSection.append(h, translatedHeading);
      paperNode.append(currentSection);
      continue;
    }
    if (!currentSection) {
      currentSection = document.createElement('section');
      paperNode.append(currentSection);
    }
    const block = document.createElement('div');
    block.className = 'block';
    block.dataset.paragraphId = paragraph.id;
    const original = document.createElement('p');
    original.className = 'original';
    original.textContent = paragraph.text;
    const translation = document.createElement('p');
    translation.className = 'translation';
    translation.textContent = paragraph.translated || '';
    translation.classList.toggle('hidden', !paragraph.translated);
    original.classList.toggle('hidden', translationOnly);
    block.append(original, translation);
    currentSection.append(block);
  }
}

async function translateAll(): Promise<void> {
  if (!paragraphs.length || translated) return;
  translateButton.disabled = true;
  translateButton.textContent = '正在翻译…';
  try {
    const config = await getConfig();
    const detected = detectLanguage(paragraphs.filter(p => !p.imageUrl).slice(0,12).map(p=>p.text).join('\\n'));
    const sourceLang = config.sourceLang === 'auto'
      ? (detected.language === 'unknown' ? 'en' : detected.language)
      : config.sourceLang;
    const targetLang = config.targetLang || 'zh';
    const eligible = paragraphs.filter(p => !p.imageUrl && !!p.text && !p.translated && !isLikelyPdfMath(p.text) && p.text.length >= (p.heading ? 4 : 18));
    if (!eligible.length) {
      translated = true;
      status('没有需要翻译的文本段落。');
      translateButton.textContent = '翻译完成';
      translateButton.disabled = true;
      return;
    }
    let cacheWarning: string | undefined;
    if (config.useServerTranslation && !config.useLocalAgent) {
      const serverBlocks: TextBlock[] = eligible.map((paragraph, index) => ({
        id: paragraph.id,
        xpath: '',
        tag: paragraph.heading ? 'h2' : 'p',
        text: paragraph.text,
        context: { headingPath: [], position: index },
      }));
      const translatedMap = await translateBlocksViaServer(
        config,
        serverBlocks,
        sourceUrl,
        titleNode.textContent || 'arXiv paper',
        { sourceLang, targetLang },
        (message) => { cacheWarning = message; },
      );
      for (const paragraph of eligible) paragraph.translated = translatedMap.get(paragraph.id);
      renderPaper();
      status('服务器翻译已返回 '+eligible.filter(p => !!p.translated).length+' / '+eligible.length+' 段。');
    } else {
    const batchSize = 8;
    let done = 0;
    for (let offset=0; offset<eligible.length; offset+=batchSize) {
      const batch = eligible.slice(offset, offset+batchSize);
      const message: TranslateChunkMessage = {
        action:'translateChunk',
        jsonContent: JSON.stringify(batch.map(p=>({id:p.id,text:p.text}))),
        sourceLang,
        targetLang,
        pageUrl:sourceUrl,
        promptStyle:config.promptStyle,
        translationMode:'technical',
      };
      const response = await browser.runtime.sendMessage(message) as TranslateChunkResponse;
      if (!response?.success) throw new Error(response?.error || '翻译请求失败');
      const translatedMap = new Map(response.result.map(([id,text])=>[id,text]));
      for (const paragraph of batch) paragraph.translated = translatedMap.get(paragraph.id);
      done += batch.length;
      renderPaper();
      status('正在翻译：'+done+' / '+eligible.length+' 段');
    }
    }
    translated = paragraphs.every(p => !!p.imageUrl || isLikelyPdfMath(p.text) || p.text.length < (p.heading ? 4 : 18) || !!p.translated);
    const completionMessage = translated
      ? '翻译完成。共翻译 '+paragraphs.filter(p=>p.translated).length+' 段。'
      : '部分段落未返回译文，可再次点击重试。';
    status(cacheWarning ? `${completionMessage} ${cacheWarning}` : completionMessage, !!cacheWarning || !translated);
    translateButton.textContent = translated ? '翻译完成' : '重试未完成段落';
    translateButton.disabled = translated;
  } catch (error) {
    status(error instanceof Error ? error.message : String(error), true);
    translateButton.textContent = '重试未完成段落';
    translateButton.disabled = false;
  }
}

modeButton.addEventListener('click', () => {
  translationOnly = !translationOnly;
  modeButton.textContent = translationOnly ? '显示原文' : '仅显示译文';
  for (const original of paperNode.querySelectorAll<HTMLElement>('.original')) {
    original.classList.toggle('hidden', translationOnly);
  }
  for (const translation of paperNode.querySelectorAll<HTMLElement>('.translation')) {
    translation.classList.toggle('hidden', !translation.textContent);
  }
});

translateButton.addEventListener('click', () => void translateAll());
document.querySelector<HTMLButtonElement>('#back')!.addEventListener('click', () => history.back());

if (!sourceUrl) {
  status('缺少 PDF 地址。请在 PDF 页面或包含 PDF 的页面点击扩展翻译。', true);
  translateButton.disabled = true;
} else {
  void extractPdf(sourceUrl).catch(error => status(error instanceof Error ? error.message : String(error), true));
}
