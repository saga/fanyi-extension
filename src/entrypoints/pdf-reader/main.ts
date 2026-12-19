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
  normalizePdfLine,
  pdfColumnsToParagraphs,
  type PdfLine,
  type PdfParagraph,
} from '../utils/pdfParagraphs';
import { isPdfDownloadUrl, isPdfUrl } from '../utils/pdfSource';
import type { FetchPdfBinaryResponse, TranslateChunkMessage, TranslateChunkResponse } from '../../types/messages';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

type Paragraph = PdfParagraph;
type PdfTextItem = { str: string; transform: number[]; width: number; height: number; hasEOL?: boolean };

const params = new URLSearchParams(location.search);
const sourceUrl = params.get('url') || '';
const titleNode = document.querySelector<HTMLElement>('#source-title')!;
const statusNode = document.querySelector<HTMLElement>('#status')!;
const paperNode = document.querySelector<HTMLElement>('#paper')!;
const translateButton = document.querySelector<HTMLButtonElement>('#translate')!;
const modeButton = document.querySelector<HTMLButtonElement>('#mode-toggle')!;
let paragraphs: Paragraph[] = [];
let translationOnly = false;
let translated = false;

function status(message: string, error = false): void {
  statusNode.textContent = message;
  statusNode.classList.toggle('error', error);
}

/** Fetch through the background so cookies/session and extension host permissions apply. */
async function downloadPdf(url: string): Promise<{ data: Uint8Array; fileName?: string }> {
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

function splitColumns(items: PdfTextItem[], pageWidth: number): PdfTextItem[][] {
  const xs = items.map(item => item.transform[4]).filter((x): x is number => typeof x === 'number' && Number.isFinite(x)).sort((a,b)=>a-b);
  if (xs.length < 20) return [items];
  let bestGap = 0;
  let splitX = 0;
  for (let i=1;i<xs.length;i++) {
    const gap = xs[i]! - xs[i-1]!;
    if (gap > bestGap) { bestGap = gap; splitX = (xs[i]! + xs[i-1]!)/2; }
  }
  if (bestGap < pageWidth * 0.075 || splitX < pageWidth * 0.3 || splitX > pageWidth * 0.7) return [items];
  const left = items.filter(item => item.transform[4]! < splitX);
  const right = items.filter(item => item.transform[4]! >= splitX);
  if (left.length < 8 || right.length < 8) return [items];
  return [left, right];
}

function itemsToLines(items: PdfTextItem[]): PdfLine[] {
  const sorted = [...items].sort((a,b) => {
    const ay = a.transform[5]!, by = b.transform[5]!;
    return Math.abs(ay-by) > 2 ? by-ay : a.transform[4]!-b.transform[4]!;
  });
  const lines: Array<{ y:number; parts:PdfTextItem[] }> = [];
  for (const item of sorted) {
    if (!item.str?.trim()) continue;
    const y = item.transform[5]!;
    const tolerance = Math.max(2.5, (item.height || 0) * 0.35);
    let line = lines.find(candidate => Math.abs(candidate.y-y) <= tolerance);
    if (!line) { line = {y,parts:[]}; lines.push(line); }
    line.parts.push(item);
  }
  // 保留每行的 y/x/宽度/字号，供 pdfParagraphs 按版式（行距、缩进、字号）切段；
  // 只传字符串会把正文行误判成短标题（New Yorker 段落被腰斩的根因）。
  return lines.sort((a,b)=>b.y-a.y).map(line => {
    const parts = line.parts.sort((a,b)=>a.transform[4]!-b.transform[4]!);
    const text = normalizePdfLine(parts.map(item=>item.str).join(' '));
    const heights = parts.map(item => item.height || 0).filter(height => height > 0).sort((a,b)=>a-b);
    const height = heights[Math.floor(heights.length / 2)] ?? 0;
    const x = Math.min(...parts.map(item => item.transform[4]!));
    const right = Math.max(...parts.map(item => item.transform[4]! + (item.width || 0)));
    return { text, y: line.y, x, right, height };
  }).filter(line => line.text.length > 0);
}

async function extractPdf(url: string): Promise<void> {
  if (!isPdfUrl(url) && !isPdfDownloadUrl(url)) throw new Error('不是有效的 HTTP(S) PDF 地址。');
  status('正在下载并解析 PDF…');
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
    for (let pageNo=1; pageNo<=pdf.numPages; pageNo++) {
      status('正在提取 PDF：第 '+pageNo+' / '+pdf.numPages+' 页');
      const page = await pdf.getPage(pageNo);
      const viewport = page.getViewport({scale:1});
      const content = await page.getTextContent();
      const items = content.items.filter(item =>
        typeof (item as PdfTextItem).str === 'string' && !!(item as PdfTextItem).str.trim()
      ) as unknown as PdfTextItem[];
      const columns = splitColumns(items, viewport.width);
      all.push(...pdfColumnsToParagraphs(columns.map(itemsToLines), pageNo));
      page.cleanup();
    }
    await pdf.cleanup();
    paragraphs = mergeContinuedPdfParagraphs(all.filter(item => item.text.length >= 4));
    assertUniqueBlockIds(paragraphs, 'pdf-reader paragraphs');
    if (!paragraphs.length) throw new Error('PDF 没有可提取的文本；扫描版/OCR PDF 暂不支持。');
    renderPaper();
    status('已提取 '+paragraphs.length+' 个文本段落，共 '+pdf.numPages+' 页，开始翻译…');
    void translateAll();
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
    const detected = detectLanguage(paragraphs.slice(0,12).map(p=>p.text).join('\\n'));
    const sourceLang = config.sourceLang === 'auto'
      ? (detected.language === 'unknown' ? 'en' : detected.language)
      : config.sourceLang;
    const targetLang = config.targetLang || 'zh';
    const eligible = paragraphs.filter(p => !p.translated && !isLikelyPdfMath(p.text) && p.text.length >= (p.heading ? 4 : 18));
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
    translated = paragraphs.every(p => isLikelyPdfMath(p.text) || p.text.length < (p.heading ? 4 : 18) || !!p.translated);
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
