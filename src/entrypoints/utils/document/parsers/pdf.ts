// 用 legacy 构建：modern 构建依赖 Promise.withResolvers 等较新 API，
// 在 Firefox ESR / 旧版上会直接崩；legacy 额外带 core-js polyfill，兼容性更好。
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import type { DocumentSegment, ParsedDocument, SegmentKind } from '../types';
import { DEFAULT_MAX_SEGMENT_CHARS, splitLongText } from './text';
import { isLabeledDefinitionLine } from '../../pdfParagraphs';
import {
  groupPdfItemsIntoLines,
  orderPdfLinesForReading,
  type PdfLayoutLine,
  type PdfTextItem,
} from '../../pdfLayout';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

export interface ParsePdfOptions {
  maxSegmentChars?: number;
  fileName?: string;
  /** 最多解析页数，防超大 PDF 卡死。默认 300。 */
  maxPages?: number;
  onProgress?: (done: number, total: number) => void;
}

type Line = PdfLayoutLine;
interface ParsedPage { pageNo: number; width: number; height: number; lines: Line[]; }

function isTextItem(item: unknown): item is PdfTextItem {
  return typeof item === 'object' && item !== null &&
    typeof (item as PdfTextItem).str === 'string' &&
    Array.isArray((item as PdfTextItem).transform);
}

function median(values: number[], fallback: number): number {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return fallback;
  const middle = Math.floor(sorted.length / 2);
  const current = sorted[middle] ?? fallback;
  if (sorted.length % 2) return current;
  const previous = sorted[middle - 1] ?? current;
  return (previous + current) / 2;
}

function normalizedFurnitureText(text: string): string {
  return text.toLocaleLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();
}

/** 跨多页、重复出现在页顶/页底的短文本视为页眉/页脚；少页文档不猜测。 */
function removeRepeatedFurniture(pages: ParsedPage[]): number {
  if (pages.length < 3) return 0;
  const pageCountByKey = new Map<string, Set<number>>();
  for (const page of pages) {
    for (const line of page.lines) {
      const atEdge = line.y > page.height * 0.88 ? 'top'
        : line.y < page.height * 0.12 ? 'bottom' : '';
      if (!atEdge || line.text.length > 90 || !/[a-zA-Z\p{Script=Han}]/u.test(line.text)) continue;
      const key = atEdge + ':' + normalizedFurnitureText(line.text);
      const found = pageCountByKey.get(key) ?? new Set<number>();
      found.add(page.pageNo);
      pageCountByKey.set(key, found);
    }
  }
  const threshold = Math.max(3, Math.ceil(pages.length * 0.3));
  const repeated = new Set(
    [...pageCountByKey.entries()].filter(([, pageNos]) => pageNos.size >= threshold).map(([key]) => key),
  );
  let removed = 0;
  for (const page of pages) {
    const before = page.lines.length;
    page.lines = page.lines.filter((line) => {
      const atEdge = line.y > page.height * 0.88 ? 'top'
        : line.y < page.height * 0.12 ? 'bottom' : '';
      if (!atEdge || line.text.length > 90) return true;
      return !repeated.has(atEdge + ':' + normalizedFurnitureText(line.text));
    });
    removed += before - page.lines.length;
  }
  return removed;
}

function endsSentence(text: string): boolean {
  return /[.!?。！？；;:：]["')\]}”’』」]*$/u.test(text.trim());
}

function joinWrappedLines(previous: string, next: string): string {
  const left = previous.trimEnd();
  const right = next.trimStart();
  if (!left) return right;
  if (!right) return left;
  // PDF 常在行末把英文单词断成 hyphen；只在下一行以小写字母开头时去掉连字符。
  if (/[-\u2010\u00ad]$/u.test(left) && /^[a-z]/u.test(right)) {
    return left.replace(/[-\u2010\u00ad]$/u, '') + right;
  }
  const last = Array.from(left).at(-1) ?? '';
  const first = Array.from(right)[0] ?? '';
  const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
  if (cjk.test(last) && cjk.test(first)) return left + right;
  if (/[([{（【「『]$/u.test(left) || /^[,.;:!?，。；：！？、)\]}）】」』]/u.test(right)) return left + right;
  return left + ' ' + right;
}

function isHeadingLine(line: Line, medianHeight: number): boolean {
  const text = line.text.trim();
  const short = text.length > 0 && text.length < 120;
  // 同字号的“1. item”通常是列表；只有字号明显突出时才把编号列表样式提升为标题。
  if (extractListMarker(text) && line.height <= medianHeight * 1.22) return false;
  const semanticHeading = /^(?:\d+(?:\.\d+)*\s+[A-Z][^.!?。！？]{0,90}|chapter\s+\d+\b|abstract\b|introduction\b|conclusion\b|references\b|摘要\b|引言\b|结论\b|参考文献\b)/iu.test(text);
  return short && (line.height > medianHeight * 1.22 || semanticHeading);
}

function extractListMarker(text: string): string | undefined {
  const match = /^\s*(?:([•●▪◦*-])|(\(?\d+[.)、])|([A-Za-z][.)]))\s+/u.exec(text);
  if (!match) return undefined;
  // 统一视觉项目符号，保留数字/字母编号；正文里不包含 marker，防止重复输出。
  return match[2] ?? match[3] ?? '-';
}

function stripListMarker(text: string): string {
  return text.replace(/^\s*(?:[•●▪◦*-]|\(?\d+[.)、]|[A-Za-z][.)])\s+/u, '').trim();
}

function classifyLine(text: string): SegmentKind {
  if (extractListMarker(text)) return 'list-item';
  if (/^(?:fig(?:ure)?|table|图|表)\s*[.:-]?\s*\d+/iu.test(text)) return 'caption';
  if (/^>\s?/u.test(text)) return 'quote';
  return 'paragraph';
}

export async function parsePdfDocument(
  arrayBuffer: ArrayBuffer,
  options: ParsePdfOptions = {},
): Promise<ParsedDocument> {
  const max = options.maxSegmentChars ?? DEFAULT_MAX_SEGMENT_CHARS;
  const maxPages = options.maxPages ?? 300;
  const warnings: string[] = [];
  const segments: DocumentSegment[] = [];
  const loadingTask = pdfjs.getDocument({ data: new Uint8Array(arrayBuffer) });
  const doc = await loadingTask.promise;
  try {
    const total = Math.min(doc.numPages, maxPages);
    if (doc.numPages > maxPages) warnings.push('文档共 ' + doc.numPages + ' 页，本次只解析前 ' + maxPages + ' 页');

    let title = (options.fileName ?? '').replace(/\.[^.]+$/, '') || '未命名作品';
    const blankPages: number[] = [];
    const parsedPages: ParsedPage[] = [];

    // 先按页提取并保留少量几何信息，后续才能统一识别重复页眉/页脚和分栏。
    for (let pageNo = 1; pageNo <= total; pageNo++) {
      const page = await doc.getPage(pageNo);
      try {
        const content = await page.getTextContent();
        // PDF.js 的 items 是 TextItem | TextMarkedContent；先以 unknown 收窄，避免第二个 filter 丢失类型谓词。
        const items = (content.items as unknown[]).filter(
          (item): item is PdfTextItem => isTextItem(item) && item.str.trim().length > 0,
        );
        let width = 0;
        let height = 0;
        if (typeof (page as unknown as { getViewport?: unknown }).getViewport === 'function') {
          const viewport = (page as unknown as { getViewport: (args: { scale: number }) => { width: number; height: number } }).getViewport({ scale: 1 });
          width = viewport.width;
          height = viewport.height;
        }
        if (!items.length) {
          blankPages.push(pageNo);
          options.onProgress?.(pageNo, total);
          parsedPages.push({ pageNo, width, height, lines: [] });
          continue;
        }

        const lines = groupPdfItemsIntoLines(items);
        if (!width) width = Math.max(...lines.map((line) => line.right), 0) + 24;
        if (!height) height = Math.max(...lines.map((line) => line.y), 0) + 24;
        parsedPages.push({ pageNo, width, height, lines });
        options.onProgress?.(pageNo, total);
      } finally {
        page.cleanup?.();
      }
    }

    const removedFurniture = removeRepeatedFurniture(parsedPages);
    if (removedFurniture) warnings.push('已过滤 ' + removedFurniture + ' 条跨页重复的页眉/页脚文本');

    let index = 0;
    const sectionTitles: string[] = [];
    let shortTextPages = 0;

    for (const page of parsedPages) {
      if (!page.lines.length) continue;
      const orderedLines = orderPdfLinesForReading(page.lines, page.width, page.height);
      const medianHeight = median(orderedLines.map((line) => line.height).filter((height) => height >= 4), 10);
      const pitches: number[] = [];
      for (let i = 1; i < orderedLines.length; i++) {
        const previous = orderedLines[i - 1] as Line;
        const current = orderedLines[i] as Line;
        const gap = previous.y - current.y;
        if (previous.column === current.column && gap > medianHeight * 0.55 && gap < medianHeight * 2.8) pitches.push(gap);
      }
      const medianPitch = median(pitches, medianHeight * 1.2);
      // Glossary/词汇表：紧凑行距下至少 3 个 Label: 起始行才按词条切段，普通正文冒号不切。
      const hasDefinitionListPattern = orderedLines.filter(
        (line) => line.height <= medianHeight * 1.2 && isLabeledDefinitionLine(line.text),
      ).length >= 3;

      let bufferedLines: Line[] = [];
      let bufferKind: SegmentKind = 'paragraph';
      let bufferLevel: number | undefined;
      let bufferMarker: string | undefined;
      let bufferPage = page.pageNo;
      let previousLine: Line | null = null;
      const currentContext = () => sectionTitles.filter(Boolean).join(' > ');

      const flush = () => {
        if (!bufferedLines.length) return;
        let text = '';
        for (const line of bufferedLines) text = text ? joinWrappedLines(text, line.text) : line.text.trim();
        text = text.replace(/[ \t]+/g, ' ').trim();
        bufferedLines = [];
        if (!text) return;

        const pieces = splitLongText(text, max);
        for (let pieceIndex = 0; pieceIndex < pieces.length; pieceIndex++) {
          const piece = pieces[pieceIndex] as string;
          segments.push({
            id: 's' + index,
            index,
            text: piece,
            // 超长列表项被软切后，只有第一段保留列表标记，避免导出时每段都重复编号。
            kind: bufferKind === 'list-item' && pieceIndex > 0 ? 'paragraph' : bufferKind,
            level: bufferLevel,
            ...(bufferMarker && pieceIndex === 0 ? { marker: bufferMarker } : {}),
            page: bufferPage,
            contextPath: currentContext() || undefined,
          });
          index++;
        }
        bufferKind = 'paragraph';
        bufferLevel = undefined;
        bufferMarker = undefined;
      };

      for (const line of orderedLines) {
        const text = line.text.trim();
        if (!text) continue;
        const isHeading = isHeadingLine(line, medianHeight);
        const gap = previousLine ? previousLine.y - line.y : 0;
        const columnChanged = !!previousLine && previousLine.column !== line.column;
        const pageWideBoundary = line.column === -1 || previousLine?.column === -1;
        const previousWasHeading = !!previousLine && isHeadingLine(previousLine, medianHeight);
        // 新列表项开始时切段；普通续行继续附着到当前 item，不因为上一行有 marker 而被拆开。
        const listBoundary = !!extractListMarker(text);
        const definitionBoundary = hasDefinitionListPattern && isLabeledDefinitionLine(text);
        const newParagraph = !previousLine ||
          previousWasHeading ||
          listBoundary ||
          definitionBoundary ||
          columnChanged ||
          pageWideBoundary ||
          gap > Math.max(medianPitch * 1.5, medianHeight * 1.8) ||
          (!!previousLine && endsSentence(previousLine.text) && gap > medianHeight * 0.95);

        if (isHeading || newParagraph) flush();

        if (isHeading) {
          const level = line.height > medianHeight * 1.65 ? 1 : 2;
          sectionTitles.length = Math.min(sectionTitles.length, level - 1);
          sectionTitles[level - 1] = text;
          bufferKind = 'heading';
          bufferLevel = level;
          if (page.pageNo === 1 && index === 0 && text.length < 100) title = text;
        } else if (bufferedLines.length === 0) {
          bufferKind = classifyLine(text);
          bufferLevel = undefined;
          bufferMarker = bufferKind === 'list-item' ? extractListMarker(text) : undefined;
        }
        if (bufferedLines.length === 0) bufferPage = page.pageNo;
        bufferedLines.push(bufferKind === 'list-item' && extractListMarker(text)
          ? { ...line, text: stripListMarker(text) }
          : line);
        previousLine = line;
      }
      flush();
      if (page.lines.reduce((sum, line) => sum + line.text.length, 0) < 80) shortTextPages++;
    }

    if (!segments.length) {
      warnings.push('未提取到文字；该 PDF 可能是扫描件，需要 OCR 后才能翻译');
    } else if (blankPages.length) {
      warnings.push(
        '第 ' + blankPages.slice(0, 8).join('、') + (blankPages.length > 8 ? ' 等' : '') +
        ' ' + blankPages.length + ' 页无可提取文字（可能是扫描页或空白页）',
      );
    }
    if (shortTextPages > 0 && segments.length > 0) {
      warnings.push(shortTextPages + ' 页提取到的文本较少，请检查这些页面是否为扫描页、图表页或文本层损坏的页面');
    }

    return {
      format: 'pdf',
      title,
      segments,
      meta: {
        charCount: segments.reduce((n, segment) => n + segment.text.length, 0),
        segmentCount: segments.length,
        pageCount: total,
        warnings,
      },
    };
  } finally {
    // pdfjs v6 的 destroy() 属于 PDFDocumentLoadingTask，不属于 PDFDocumentProxy。
    await loadingTask.destroy();
  }
}
