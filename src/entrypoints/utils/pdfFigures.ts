/**
 * PDF 图表/插图区域识别与图文混排（纯逻辑，不依赖 DOM Canvas，便于单测）。
 *
 * 背景：财经/研究类 PDF 的图表大多是矢量矩形 + 文字标签（或位图 + 矢量叠加），
 * 只抽嵌入位图会漏掉矢量图；若只抽文本，坐标轴刻度（"2.5%"）和柱内标签会被
 * 拆成零散小段落送翻译，读者既看不到图又对不上文字。
 *
 * 做法：
 *   1. 扫描 operatorList 中位图放置与矢量路径的包围盒（应用当前 CTM）；
 *   2. 把空间上相互靠近的填充块/粗线条聚成图形簇（过滤细线分隔线、页面底纹、
 *      单个底色框、表格细边框），产出候选插图区域；
 *   3. 插图区域内的文字行不进入段落提取，插图本身由调用方渲染成图片插在
 *      阅读顺序中对应的位置。
 */

import {
  groupPdfItemsIntoLines,
  orderPdfLinesForReading,
  splitPdfLinesByColumn,
  type PdfLayoutLine,
  type PdfTextItem,
} from './pdfLayout';
import {
  createPdfParagraphIdFactory,
  linesToPdfParagraphs,
  type PdfParagraph,
} from './pdfParagraphs';

export interface OperatorListLike {
  fnArray: ReadonlyArray<number>;
  argsArray: ReadonlyArray<unknown>;
}

export interface PdfFigureRegion {
  /** 外扩后的裁剪区域（含坐标轴刻度与分类标签留白）。 */
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  /** 未外扩的图形核心包围盒，用于判断文字/正文行在图的上方还是下方。 */
  coreMinX: number;
  coreMinY: number;
  coreMaxX: number;
  coreMaxY: number;
  /** 是否包含嵌入位图（位图区域更紧凑；纯矢量图适当外扩以收进坐标轴刻度）。 */
  hasRasterImage: boolean;
}

export type PdfFlowParagraph = PdfParagraph & {
  /** 有值时该块是插图（显示图片、不送翻译）。 */
  imageUrl?: string;
  imageWidth?: number;
  imageHeight?: number;
};

type Box = { minX: number; minY: number; maxX: number; maxY: number };

/** 2D 仿射矩阵 [a,b,c,d,e,f]：x' = a*x + c*y + e，y' = b*x + d*y + f。 */
type Matrix = [number, number, number, number, number, number];

function multiply(m: Matrix, n: ReadonlyArray<number>): Matrix {
  const [a1, b1, c1, d1, e1, f1] = m;
  const [a2 = 0, b2 = 0, c2 = 0, d2 = 0, e2 = 0, f2 = 0] = n;
  return [
    a1 * a2 + c1 * b2,
    b1 * a2 + d1 * b2,
    a1 * c2 + c1 * d2,
    b1 * c2 + d1 * d2,
    a1 * e2 + c1 * f2 + e1,
    b1 * e2 + d1 * f2 + f1,
  ];
}

function point(m: Matrix, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

function boxFromCorners(points: Array<[number, number]>): Box | null {
  if (!points.length) return null;
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  return { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) };
}

function boxFromLocalRect(box: unknown, ctm: Matrix): Box | null {
  if (!box || typeof box !== 'object') return null;
  const b = box as Record<number, number | undefined>;
  const x0 = b[0];
  const y0 = b[1];
  const x1 = b[2];
  const y1 = b[3];
  if ([x0, y0, x1, y1].some((v) => typeof v !== 'number' || !Number.isFinite(v))) return null;
  return boxFromCorners([
    point(ctm, x0!, y0!),
    point(ctm, x1!, y0!),
    point(ctm, x0!, y1!),
    point(ctm, x1!, y1!),
  ]);
}

function unionBox(a: Box, b: Box): Box {
  return {
    minX: Math.min(a.minX, b.minX),
    minY: Math.min(a.minY, b.minY),
    maxX: Math.max(a.maxX, b.maxX),
    maxY: Math.max(a.maxY, b.maxY),
  };
}

function expandBox(a: Box, left: number, bottom: number, right: number, top: number): Box {
  return { minX: a.minX - left, minY: a.minY - bottom, maxX: a.maxX + right, maxY: a.maxY + top };
}

function boxesOverlap(a: Box, b: Box): boolean {
  return a.minX <= b.maxX && b.minX <= a.maxX && a.minY <= b.maxY && b.minY <= a.maxY;
}

const PATH_FILL_OPS = new Set([22, 23, 24, 25, 26, 27]);

interface Primitive {
  box: Box;
  isImage: boolean;
  isFill: boolean;
}

/**
 * 从 operatorList 识别矢量图表与嵌入位图区域（PDF 坐标系，y 向上增大）。
 * OPS 传入 `pdfjs.OPS`；未提供个别 op 码时回退到 pdf.js v6 的常量值。
 */
export function detectPdfFigureRegions(
  operatorList: OperatorListLike | null | undefined,
  OPS: Record<string, number>,
  pageWidth: number,
  pageHeight: number,
): PdfFigureRegion[] {
  if (!operatorList || !(pageWidth > 0) || !(pageHeight > 0)) return [];
  const { fnArray, argsArray } = operatorList;
  if (!Array.isArray(fnArray) || !Array.isArray(argsArray)) return [];

  const pageArea = pageWidth * pageHeight;
  const opConstructPath = OPS.constructPath ?? 91;
  const opSave = OPS.save ?? 10;
  const opRestore = OPS.restore ?? 11;
  const opTransform = OPS.transform ?? 12;
  const imageOps = new Set([
    OPS.paintImageXObject ?? 85,
    OPS.paintImageMaskXObject ?? 83,
    OPS.paintInlineImageXObject ?? 86,
  ]);

  const ctmStack: Matrix[] = [];
  let ctm: Matrix = [1, 0, 0, 1, 0, 0];
  const primitives: Primitive[] = [];

  for (let i = 0; i < fnArray.length; i++) {
    const op = fnArray[i]!;
    const args = (argsArray[i] ?? []) as unknown[];
    if (op === opSave) {
      ctmStack.push(ctm);
    } else if (op === opRestore) {
      ctm = ctmStack.pop() ?? [1, 0, 0, 1, 0, 0];
    } else if (op === opTransform) {
      if (args.length >= 6) ctm = multiply(ctm, args as number[]);
    } else if (op === opConstructPath) {
      const paintOp = args[0] as number;
      const bbox = boxFromLocalRect(args[2], ctm);
      if (!bbox) continue;
      const width = bbox.maxX - bbox.minX;
      const height = bbox.maxY - bbox.minY;
      // 细线（分隔线、坐标轴线、表格边框）不参与图形簇聚合，但渲染整页时会保留在图内。
      if (width < 2.5 || height < 2.5) continue;
      if (width * height > pageArea * 0.8) continue;
      primitives.push({
        box: bbox,
        isImage: false,
        isFill: PATH_FILL_OPS.has(paintOp),
      });
    } else if (imageOps.has(op)) {
      // PDF.js 位图绘制将图像画在单位正方形内，由当前 CTM 定位。
      const bbox = boxFromCorners([
        point(ctm, 0, 0),
        point(ctm, 1, 0),
        point(ctm, 0, 1),
        point(ctm, 1, 1),
      ]);
      if (!bbox) continue;
      const width = bbox.maxX - bbox.minX;
      const height = bbox.maxY - bbox.minY;
      // 小图标/徽标不单独当插图。
      if (width < 32 || height < 32) continue;
      primitives.push({ box: bbox, isImage: true, isFill: false });
    }
  }

  if (!primitives.length) return [];

  // 并查集做 24pt 邻近聚合：传递合并与顺序无关，不会因为合并顺序把一张图拆成多簇。
  const parent = primitives.map((_, index) => index);
  const find = (x: number): number => {
    let root = x;
    while (parent[root] !== root) root = parent[root]!;
    while (parent[x] !== root) {
      const next = parent[x]!;
      parent[x] = root;
      x = next;
    }
    return root;
  };
  const near = (a: Box, b: Box): boolean =>
    boxesOverlap(expandBox(a, 24, 24, 24, 24), b) || boxesOverlap(a, expandBox(b, 24, 24, 24, 24));
  for (let i = 0; i < primitives.length; i++) {
    for (let j = i + 1; j < primitives.length; j++) {
      if (find(i) === find(j)) continue;
      if (near(primitives[i]!.box, primitives[j]!.box)) parent[find(j)] = find(i);
    }
  }

  const groups = new Map<number, Primitive[]>();
  for (let i = 0; i < primitives.length; i++) {
    const root = find(i);
    const bucket = groups.get(root);
    if (bucket) bucket.push(primitives[i]!);
    else groups.set(root, [primitives[i]!]);
  }

  const regions: PdfFigureRegion[] = [];
  for (const items of groups.values()) {
    const box = items.map((item) => item.box).reduce(unionBox);
    const width = box.maxX - box.minX;
    const height = box.maxY - box.minY;
    if (width < 60 || height < 40) continue;
    if (width * height > pageArea * 0.9) continue;
    const imageCount = items.filter((item) => item.isImage).length;
    const fillCount = items.filter((item) => item.isFill).length;
    const strokeCount = items.length - imageCount - fillCount;
    // 单个底色框（callout 背景/顶部徽标）或单条边框不当插图，避免把框内正文吞掉。
    if (imageCount === 0 && fillCount < 2 && strokeCount < 2) continue;
    const padded = imageCount > 0
      ? expandBox(box, 8, 8, 8, 8)
      : expandBox(box, 40, 10, 10, 6);
    regions.push({
      minX: Math.max(0, padded.minX),
      minY: Math.max(0, padded.minY),
      maxX: Math.min(pageWidth, padded.maxX),
      maxY: Math.min(pageHeight, padded.maxY),
      coreMinX: box.minX,
      coreMinY: box.minY,
      coreMaxX: box.maxX,
      coreMaxY: box.maxY,
      hasRasterImage: imageCount > 0,
    });
  }

  // 外扩后重叠的区域合并，避免同一张图被切成两段。
  const deduped: PdfFigureRegion[] = [];
  for (const region of regions.sort((a, b) => b.minY - a.minY || a.minX - b.minX)) {
    const overlap = deduped.find((existing) => boxesOverlap(existing, region));
    if (overlap) {
      overlap.minX = Math.min(overlap.minX, region.minX);
      overlap.minY = Math.min(overlap.minY, region.minY);
      overlap.maxX = Math.max(overlap.maxX, region.maxX);
      overlap.maxY = Math.max(overlap.maxY, region.maxY);
      overlap.coreMinX = Math.min(overlap.coreMinX, region.coreMinX);
      overlap.coreMinY = Math.min(overlap.coreMinY, region.coreMinY);
      overlap.coreMaxX = Math.max(overlap.coreMaxX, region.coreMaxX);
      overlap.coreMaxY = Math.max(overlap.coreMaxY, region.coreMaxY);
      overlap.hasRasterImage = overlap.hasRasterImage || region.hasRasterImage;
    } else {
      deduped.push({ ...region });
    }
  }
  return deduped.sort((a, b) => b.minY - a.minY || a.minX - b.minX);
}

const SOURCE_PREFIX_RE = /^(?:sources?|notes?|source\s*:|note\s*:|来源|资料来源|注)\s*[:：]/i;

function isFringeLabelText(text: string): boolean {
  return text.length <= 48 &&
    !/[.!?。！？]$/.test(text) &&
    !SOURCE_PREFIX_RE.test(text);
}

function horizontalDistanceToCore(line: PdfLayoutLine, region: PdfFigureRegion): number {
  if (line.right < region.coreMinX) return region.coreMinX - line.right;
  return Math.max(0, line.x - region.coreMaxX);
}

function isFringeLabelLine(line: PdfLayoutLine, region: PdfFigureRegion): boolean {
  if (!isFringeLabelText(line.text)) return false;
  if (horizontalDistanceToCore(line, region) > 50) return false;
  const cy = line.y + line.height * 0.3;
  return cy >= region.coreMinY - 32 && cy <= region.coreMaxY + 12;
}

/**
 * 根据图旁的短标签（y 轴刻度、x 轴分类名）把裁剪框外扩到刚好完整包住这些标签。
 * 这样裁剪出的图片不会切掉半个 "2.5%"，也不会把下方的 Source 长句截进图片里。
 * 函数幂等：渲染前与段落交错时各调用一次结果一致。
 */
export function expandPdfFigureRegionsForLabels(
  items: ReadonlyArray<PdfTextItem>,
  regions: ReadonlyArray<PdfFigureRegion>,
  pageWidth: number,
  pageHeight: number,
): PdfFigureRegion[] {
  if (!regions.length) return [];
  const lines = groupPdfItemsIntoLines(items);
  return regions.map((region) => {
    if (region.hasRasterImage || !lines.length) return { ...region };
    let { minX, minY, maxX, maxY } = region;
    for (const line of lines) {
      if (!isFringeLabelLine(line, region)) continue;
      minX = Math.min(minX, line.x - 4);
      maxX = Math.max(maxX, line.right + 4);
      minY = Math.min(minY, line.y - 3);
      maxY = Math.max(maxY, line.y + line.height + 3);
    }
    return {
      ...region,
      minX: Math.max(0, minX),
      minY: Math.max(0, minY),
      maxX: Math.min(pageWidth, maxX),
      maxY: Math.min(pageHeight, maxY),
    };
  });
}

/**
 * 判断一行文本是否落在插图区域内（不进入翻译块）。
 * 核心框内的文字（柱标签、图内标题）一律归入图片；外扩留白区只吸收短标签
 * （坐标轴刻度、分类名），避免把紧贴图表上下的 Source 注释或正文长句吞掉。
 */
export function isPdfLineInsideFigure(line: PdfLayoutLine, region: PdfFigureRegion): boolean {
  const cy = line.y + line.height * 0.3;
  if (cy < region.minY || cy > region.maxY) return false;
  if (line.right <= region.minX + 2 || line.x >= region.maxX - 2) return false;
  const inCore = cy >= region.coreMinY && cy <= region.coreMaxY &&
    line.right > region.coreMinX + 2 && line.x < region.coreMaxX - 2;
  if (inCore) return true;
  return isFringeLabelLine(line, region);
}

export interface RenderedPdfFigure {
  region: PdfFigureRegion;
  imageUrl: string;
  imageWidth: number;
  imageHeight: number;
}

/**
 * 一页的文字项与已渲染插图 → 按阅读顺序交错的段落/插图块。
 *
 * 段落块用页级共享 ID 工厂编号（跨栏不撞车）；插图块 `text` 为空字符串，
 * 且带 `imageUrl`，调用方直接展示图片，不会送去翻译。
 */
export function pdfPageItemsToFlowParagraphs(
  items: ReadonlyArray<PdfTextItem>,
  figures: ReadonlyArray<RenderedPdfFigure>,
  pageWidth: number,
  pageHeight: number,
  pageNo: number,
): PdfFlowParagraph[] {
  const allLines = groupPdfItemsIntoLines(items);
  if (!allLines.length && !figures.length) return [];
  const expandedRegions = expandPdfFigureRegionsForLabels(items, figures.map((f) => f.region), pageWidth, pageHeight);
  const figureBoxes = expandedRegions.map((region, index) => ({ ...figures[index]!, region }));
  const keptLines = allLines.filter((line) =>
    !figureBoxes.some((figure) => isPdfLineInsideFigure(line, figure.region)));
  const ordered = orderPdfLinesForReading(keptLines, pageWidth, pageHeight);
  const nextId = createPdfParagraphIdFactory(pageNo);

  const leftClusterX = medianColumnX(ordered, 0);
  const rightClusterX = medianColumnX(ordered, 1);
  const insertions = figureBoxes.map((figure) => {
    const region = figure.region;
    const width = region.maxX - region.minX;
    const figCx = (region.minX + region.maxX) / 2;
    let targetCol: number;
    if (width >= pageWidth * 0.68 || rightClusterX === undefined || leftClusterX === undefined) {
      targetCol = -1;
    } else {
      targetCol = Math.abs(figCx - leftClusterX) <= Math.abs(figCx - rightClusterX) ? 0 : 1;
    }
    const lineCenterY = (line: PdfLayoutLine) => line.y + line.height * 0.3;
    const belongsToFlow = (line: PdfLayoutLine) =>
      targetCol === -1 ? true : (line.column === targetCol || line.column === -1);

    // 插到核心图框下方的第一行正文之前；找不到则放到同栏最后一段之后。
    let insertIndex = -1;
    for (let i = 0; i < ordered.length; i++) {
      const line = ordered[i]!;
      if (belongsToFlow(line) && lineCenterY(line) < region.coreMinY) {
        insertIndex = i;
        break;
      }
    }
    if (insertIndex < 0) {
      let lastSameCol = -1;
      for (let i = 0; i < ordered.length; i++) {
        if (targetCol === -1 || ordered[i]!.column === targetCol) lastSameCol = i;
      }
      insertIndex = lastSameCol >= 0 ? lastSameCol + 1 : ordered.length;
    }
    return { index: insertIndex, figure };
  }).sort((a, b) => a.index - b.index);

  const result: PdfFlowParagraph[] = [];
  let cursor = 0;
  const flushLines = (slice: PdfLayoutLine[]) => {
    if (!slice.length) return;
    for (const run of splitPdfLinesByColumn(slice)) {
      result.push(...linesToPdfParagraphs(run, pageNo, nextId));
    }
  };
  for (const insertion of insertions) {
    flushLines(ordered.slice(cursor, insertion.index));
    result.push({
      id: nextId(),
      text: '',
      page: pageNo,
      heading: false,
      imageUrl: insertion.figure.imageUrl,
      imageWidth: insertion.figure.imageWidth,
      imageHeight: insertion.figure.imageHeight,
    });
    cursor = insertion.index;
  }
  flushLines(ordered.slice(cursor));
  return result;
}

function medianColumnX(lines: ReadonlyArray<PdfLayoutLine>, column: number): number | undefined {
  const xs = lines.filter((line) => line.column === column).map((line) => line.x).sort((a, b) => a - b);
  if (!xs.length) return undefined;
  const mid = Math.floor(xs.length / 2);
  return xs.length % 2 ? xs[mid]! : (xs[mid - 1]! + xs[mid]!) / 2;
}
