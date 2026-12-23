/**
 * PDF 文本项 → 版面行 → 阅读顺序的纯逻辑，供文档解析器与 pdf-reader 共用。
 *
 * 双栏论文里左右两栏的同一基线（y 相同）必须拆成两行，否则按行拼接会把
 * 两栏句子交错成一段（Bainbridge 1983 等双栏 PDF 的根因）。拆行后还要把
 * 同一栏的连续行聚成阅读单元，保证「先读完整左栏，再读右栏」，跨栏标题
 * 仍留在原来的 y 位置切分阅读区域。
 */

import {
  createPdfParagraphIdFactory,
  linesToPdfParagraphs,
  type PdfParagraph,
} from './pdfParagraphs';

export interface PdfTextItem {
  str: string;
  transform: number[];
  height?: number;
  width?: number;
}

export interface PdfLayoutLine {
  y: number;
  x: number;
  right: number;
  height: number;
  text: string;
  /** 0/1 为检测到的正文栏，-1 为疑似跨栏标题；未检测出分栏时全为 0。 */
  column: number;
}

interface Atom {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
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

function toAtom(item: PdfTextItem): Atom | null {
  const text = item.str.replace(/\u0000/g, '').replace(/[\t\u00a0 ]+/g, ' ').trim();
  // PDF.js transform 类型本身是 number[]，索引访问在 strict/noUncheckedIndexedAccess 下可为 undefined。
  // 无有效坐标的 text item 直接丢弃，不让 undefined 进入后续几何计算。
  const x = item.transform[4] ?? Number.NaN;
  const y = item.transform[5] ?? Number.NaN;
  const height = item.height || Math.abs(item.transform[3] || 0) || 10;
  if (!text || !Number.isFinite(x) || !Number.isFinite(y)) return null;
  // PDF.js 的 width 通常可靠；测试夹具/异常 PDF 缺失 width 时以平均字宽估算。
  const width = Number.isFinite(item.width) && (item.width as number) > 0
    ? item.width as number
    : Math.max(height * 0.25, Array.from(text).length * height * 0.5);
  return { text, x, y, width, height };
}

/** 相同基线的文字项依照 x 排列；明显跨越空白槽的片段先拆开，供双栏判定。 */
export function groupPdfItemsIntoLines(items: ReadonlyArray<PdfTextItem>): PdfLayoutLine[] {
  const atoms = items
    .map(toAtom)
    .filter((atom): atom is Atom => atom !== null)
    .sort((a, b) => b.y - a.y || a.x - b.x);
  const rows: Atom[][] = [];

  for (const atom of atoms) {
    const current = rows[rows.length - 1];
    const rowHeight = current?.reduce((height, entry) => Math.max(height, entry.height), 0) ?? atom.height;
    const rowY = current?.length ? median(current.map((entry) => entry.y), atom.y) : atom.y;
    if (current && Math.abs(rowY - atom.y) <= Math.max(atom.height, rowHeight) * 0.48) {
      current.push(atom);
    } else {
      rows.push([atom]);
    }
  }

  const lines: PdfLayoutLine[] = [];
  for (const row of rows) {
    row.sort((a, b) => a.x - b.x);
    let fragment: Atom[] = [];
    const flushFragment = () => {
      if (!fragment.length) return;
      const first = fragment[0] as Atom;
      let text = first.text;
      let right = first.x + first.width;
      let height = first.height;
      let x = first.x;
      for (let i = 1; i < fragment.length; i++) {
        const atom = fragment[i] as Atom;
        const previousText = text.trimEnd();
        const nextText = atom.text.trimStart();
        const gap = atom.x - right;
        const previousChar = Array.from(previousText).at(-1) ?? '';
        const nextChar = Array.from(nextText)[0] ?? '';
        const noSpaceScript = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
        const punctuationStart = /^[,.;:!?，。；：！？、)】》」』〕］｝]/u.test(nextText);
        const needsSpace = gap > Math.max(1, Math.min(atom.height, height) * 0.12) &&
          previousChar && nextChar && !/\s/u.test(previousChar) &&
          !punctuationStart && !(noSpaceScript.test(previousChar) && noSpaceScript.test(nextChar));
        if (needsSpace) text += ' ';
        text += nextText;
        right = Math.max(right, atom.x + atom.width);
        height = Math.max(height, atom.height);
        x = Math.min(x, atom.x);
      }
      lines.push({
        y: median(fragment.map((atom) => atom.y), first.y),
        x, right, height,
        text: text.replace(/[ \t]+/g, ' ').trim(),
        column: 0,
      });
      fragment = [];
    };

    let rightEdge: number | null = null;
    let previousHeight = 0;
    for (const atom of row) {
      // 留白大于约 2.5 个字高通常表示栏沟或表格单元格间隔。
      const gap = rightEdge === null ? 0 : atom.x - rightEdge;
      const gutter = rightEdge !== null && gap > Math.max(18, Math.max(atom.height, previousHeight) * 2.5);
      if (gutter) {
        flushFragment();
        rightEdge = null;
        previousHeight = 0;
      }
      fragment.push(atom);
      rightEdge = Math.max(rightEdge ?? atom.x, atom.x + atom.width);
      previousHeight = Math.max(previousHeight, atom.height);
    }
    flushFragment();
  }
  return lines.filter((line) => line.text.length > 0);
}

/**
 * 只在证据充分时重排双栏：两侧均有多行、起始 x 相距明显、纵向范围重叠，
 * 且每栏不是由短小表格单元格组成。否则保留逐行阅读顺序，避免把表格变成列优先。
 */
export function orderPdfLinesForReading(
  lines: ReadonlyArray<PdfLayoutLine>,
  pageWidth: number,
  pageHeight: number,
): PdfLayoutLine[] {
  const working = lines.map((line) => ({ ...line }));
  const topDown = [...working].sort((a, b) => b.y - a.y || a.x - b.x);
  if (working.length < 8 || !(pageWidth > 0)) return topDown;
  const bodyHeight = median(working.map((line) => line.height).filter((height) => height >= 4), 10);
  const body = working.filter((line) => line.right - line.x < pageWidth * 0.68);
  const tolerance = Math.max(bodyHeight * 1.8, pageWidth * 0.018);
  const clusters: Array<{ center: number; lines: PdfLayoutLine[] }> = [];

  for (const line of [...body].sort((a, b) => a.x - b.x)) {
    const nearest = clusters
      .map((cluster, index) => ({ cluster, index, distance: Math.abs(cluster.center - line.x) }))
      .filter((entry) => entry.distance <= tolerance)
      .sort((a, b) => a.distance - b.distance)[0];
    if (nearest) {
      nearest.cluster.lines.push(line);
      nearest.cluster.center = median(nearest.cluster.lines.map((entry) => entry.x), line.x);
    } else {
      clusters.push({ center: line.x, lines: [line] });
    }
  }

  const viable = clusters.filter((cluster) => cluster.lines.length >= 3).sort((a, b) => a.center - b.center);
  let selected: [typeof viable[number], typeof viable[number]] | null = null;
  let selectedGap = 0;
  for (let i = 0; i < viable.length; i++) {
    for (let j = i + 1; j < viable.length; j++) {
      const left = viable[i] as typeof viable[number];
      const right = viable[j] as typeof viable[number];
      const gap = right.center - left.center;
      if (gap < Math.max(bodyHeight * 7, pageWidth * 0.16)) continue;
      const leftTop = Math.min(...left.lines.map((line) => line.y));
      const leftBottom = Math.max(...left.lines.map((line) => line.y));
      const rightTop = Math.min(...right.lines.map((line) => line.y));
      const rightBottom = Math.max(...right.lines.map((line) => line.y));
      const overlap = Math.max(0, Math.min(leftBottom, rightBottom) - Math.max(leftTop, rightTop));
      if (overlap < Math.max(bodyHeight * 4, pageHeight * 0.2)) continue;
      const averageLength = (group: typeof left) =>
        group.lines.reduce((sum, line) => sum + line.text.length, 0) / group.lines.length;
      // 表格列常由大量短文本组成；除非两侧都更像正文，否则不把列优先当成双栏文章。
      if (averageLength(left) < 28 || averageLength(right) < 28) continue;
      if (gap > selectedGap) {
        selected = [left, right];
        selectedGap = gap;
      }
    }
  }

  // 没有充分的双栏证据时，不强行重排；普通单栏与大多数表格保持原来的从上到下顺序。
  if (!selected) return topDown;

  const [leftCluster, rightCluster] = selected;
  // 两栏区域的上边界（排除页顶页眉所在的顶边距）：位于两栏之上的居中标题/作者
  // 不归属任何一栏，否则会被分到最近的那一栏、排到该栏正文之后（论文标题跑到摘要后面）。
  const columnLines = [...leftCluster.lines, ...rightCluster.lines];
  const columnBodyLines = columnLines.filter((line) => line.y <= pageHeight * 0.88);
  const columnTop = Math.max(
    ...(columnBodyLines.length ? columnBodyLines : columnLines).map((line) => line.y),
  );
  const alignedToColumn = (line: PdfLayoutLine): boolean =>
    Math.abs(line.x - leftCluster.center) <= tolerance ||
    Math.abs(line.x - rightCluster.center) <= tolerance;
  for (const line of working) {
    if (line.right - line.x >= pageWidth * 0.68) line.column = -1;
    else if (line.y > columnTop + bodyHeight * 0.5 && !alignedToColumn(line)) line.column = -1;
    else line.column =
      Math.abs(line.x - leftCluster.center) <= Math.abs(line.x - rightCluster.center) ? 0 : 1;
  }

  // 宽行在真实 y 位置切分阅读区域：跨栏标题/图注不会全部跑到页面最前面。
  // 每个区域先读完整左栏，再读完整右栏，从根本上避免左右栏逐行交错。
  const output: PdfLayoutLine[] = [];
  let band: PdfLayoutLine[] = [];
  const flushBand = () => {
    if (!band.length) return;
    output.push(...band.filter((line) => line.column === 0).sort((a, b) => b.y - a.y || a.x - b.x));
    output.push(...band.filter((line) => line.column === 1).sort((a, b) => b.y - a.y || a.x - b.x));
    band = [];
  };
  for (const line of topDown) {
    if (line.column === -1) {
      flushBand();
      output.push(line);
    } else {
      band.push(line);
    }
  }
  flushBand();
  return output;
}

/**
 * 把已排好阅读顺序的行切成「同一栏的连续片段」。
 *
 * 段落切分需要每栏独立计算左边距/行距，否则左右两栏混在一个几何序列里会被
 * 当成单栏重新按 y 排序。跨栏宽行（column=-1）各自成段，保持原始位置。
 */
export function splitPdfLinesByColumn<T extends { column?: number }>(lines: ReadonlyArray<T>): T[][] {
  const runs: T[][] = [];
  let current: T[] = [];
  let currentColumn: number | undefined;
  for (const line of lines) {
    const column = line.column ?? 0;
    if (current.length && column !== currentColumn) {
      runs.push(current);
      current = [];
    }
    current.push(line);
    currentColumn = column;
  }
  if (current.length) runs.push(current);
  return runs;
}

/**
 * 一页文本项 → 按阅读顺序排好的段落。
 *
 * 先用版面几何拆出左右栏（同一基线的两栏文字项按栏沟切开），再把每栏
 * 连续行交给段落切分；所有栏共用页级 ID 工厂，避免 p{page}-0 撞车。
 */
export function pdfPageItemsToParagraphs(
  items: ReadonlyArray<PdfTextItem>,
  pageWidth: number,
  pageHeight: number,
  pageNo: number,
): PdfParagraph[] {
  const lines = groupPdfItemsIntoLines(items);
  if (!lines.length) return [];
  const ordered = orderPdfLinesForReading(lines, pageWidth, pageHeight);
  const nextId = createPdfParagraphIdFactory(pageNo);
  return splitPdfLinesByColumn(ordered)
    .flatMap((run) => linesToPdfParagraphs(run, pageNo, nextId));
}
