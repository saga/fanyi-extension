import { describe, expect, it } from 'vitest';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import {
  detectPdfFigureRegions,
  isPdfLineInsideFigure,
  pdfPageItemsToFlowParagraphs,
} from '../entrypoints/utils/pdfFigures';
import { linesToPdfParagraphs, createPdfParagraphIdFactory } from '../entrypoints/utils/pdfParagraphs';
import type { PdfTextItem } from '../entrypoints/utils/pdfLayout';
import { assertUniqueBlockIds } from '../entrypoints/utils/blockIdGuard';

const OPS = pdfjs.OPS as unknown as Record<string, number>;
const OP_SAVE = OPS.save ?? 10;
const OP_RESTORE = OPS.restore ?? 11;
const OP_TRANSFORM = OPS.transform ?? 12;
const OP_FILL = OPS.fill ?? 22;
const OP_STROKE = OPS.stroke ?? 20;
const OP_CONSTRUCT_PATH = OPS.constructPath ?? 91;
const OP_PAINT_IMAGE = OPS.paintImageXObject ?? 85;
const PAGE_W = 600;
const PAGE_H = 800;

function makeOpList(entries: Array<[number, unknown[]]>) {
  return {
    fnArray: entries.map(([fn]) => fn),
    argsArray: entries.map(([, args]) => args),
  };
}

describe('PDF 插图区域识别（矢量图表 + 位图）', () => {
  it('把相邻填充柱合并成矢量图，应用 CTM 变换并外扩收进轴标签；忽略细线、单底色框与小图标', () => {
    const opList = makeOpList([
      // 页面顶部分隔细线（CTM 平移 x+100，但 thin stroke 忽略）
      [OP_SAVE, []],
      [OP_TRANSFORM, [1, 0, 0, 1, 100, 0]],
      [OP_CONSTRUCT_PATH, [OP_STROKE, null, { 0: 0, 1: 700, 2: 300, 3: 701.2 }]],
      [OP_RESTORE, []],
      // 单个 callout 底色框（单个 fill 且远离图表，不当插图）
      [OP_CONSTRUCT_PATH, [OP_FILL, null, { 0: 480, 1: 670, 2: 580, 3: 740 }]],
      // 页面底纹（>80% 页面面积，忽略）
      [OP_CONSTRUCT_PATH, [OP_FILL, null, { 0: 0, 1: 0, 2: 580, 3: 790 }]],
      // 图表背景面板 + 三根柱（相邻/重叠的多个 fill）
      // CTM: scale(2) + translate(20, 0) => x' = 2x + 20, y' = y
      [OP_SAVE, []],
      [OP_TRANSFORM, [2, 0, 0, 1, 20, 0]],
      [OP_CONSTRUCT_PATH, [OP_FILL, null, { 0: 30, 1: 400, 2: 230, 3: 620 }]], // 实际 x=80..480, y=400..620
      [OP_CONSTRUCT_PATH, [OP_FILL, null, { 0: 40, 1: 400, 2: 55, 3: 560 }]],
      [OP_CONSTRUCT_PATH, [OP_FILL, null, { 0: 75, 1: 400, 2: 95, 3: 590 }]],
      [OP_RESTORE, []],
      // 小图标（16x16 < 32pt，忽略），CTM 放到远离图表的位置
      [OP_SAVE, []],
      [OP_TRANSFORM, [1, 0, 0, 1, 450, 100]],
      [OP_PAINT_IMAGE, ['img_icon', 16, 16]],
      [OP_RESTORE, []],
    ]);

    const regions = detectPdfFigureRegions(opList, OPS, PAGE_W, PAGE_H);
    expect(regions).toHaveLength(1);
    const r = regions[0]!;
    // 核心柱框 x=80..480, y=400..620，矢量基础外扩左 40、下 10、右 10、上 6
    expect(r.coreMinX).toBeCloseTo(80);
    expect(r.coreMaxX).toBeCloseTo(480);
    expect(r.minX).toBeCloseTo(40);
    expect(r.minY).toBeCloseTo(390);
    expect(r.maxY).toBeCloseTo(626);
    expect(r.hasRasterImage).toBe(false);
  });

  it('识别 CTM 定位的嵌入位图（排除小图标），区域紧凑且标记 hasRasterImage', () => {
    const opList = makeOpList([
      [OP_SAVE, []],
      [OP_TRANSFORM, [200, 0, 0, 150, 60, 100]],
      [OP_PAINT_IMAGE, ['img_1', 800, 600]],
      [OP_RESTORE, []],
    ]);
    const regions = detectPdfFigureRegions(opList, OPS, PAGE_W, PAGE_H);
    expect(regions).toHaveLength(1);
    expect(regions[0]!.hasRasterImage).toBe(true);
    expect(regions[0]!.minX).toBe(52);
    expect(regions[0]!.maxX).toBe(268);
    expect(regions[0]!.minY).toBe(92);
    expect(regions[0]!.maxY).toBe(258);
  });
});

function textItem(str: string, x: number, y: number, width?: number, height = 10): PdfTextItem {
  return { str, transform: [height, 0, 0, height, x, y], width: width ?? str.length * height * 0.5, height };
}

describe('PDF 图文混排与轴标签去噪', () => {
  it('图表插到副标题与 Source 之间，刻度/柱标签不进翻译块，Source 长句保留', () => {
    const region = detectPdfFigureRegions(makeOpList([
      [OP_CONSTRUCT_PATH, [OP_FILL, null, { 0: 70, 1: 320, 2: 400, 3: 560 }]],
      [OP_CONSTRUCT_PATH, [OP_FILL, null, { 0: 100, 1: 320, 2: 160, 3: 520 }]],
      [OP_CONSTRUCT_PATH, [OP_FILL, null, { 0: 240, 1: 320, 2: 320, 3: 510 }]],
    ]), OPS, PAGE_W, PAGE_H)[0]!;

    const items: PdfTextItem[] = [
      textItem('AI era tech capex vs 20th century infrastructure projects', 40, 730, 500, 14),
      textItem('Tech capital spending vs spending on major US infrastructure projects', 40, 690, 480, 12),
      textItem('2.5%', 42, 540, 22, 9),
      textItem('2.0%', 42, 490, 22, 9),
      textItem('Interstate highway (1966)', 250, 480, 130, 9),
      textItem('Tech capital spending (2025)', 95, 300, 130, 9),
      textItem('Source: Manhattan District History, BEA, Planetary Society, JPMAM, 2025 report data.', 40, 275, 460, 8),
      textItem('Tech capex reached a peak share of GDP compared with earlier public works programs.', 40, 230, 480, 10),
    ];

    const flow = pdfPageItemsToFlowParagraphs(items, [
      { region, imageUrl: 'data:image/png;base64,AAAA', imageWidth: 380, imageHeight: 280 },
    ], PAGE_W, PAGE_H, 1);

    expect(() => assertUniqueBlockIds(flow, 'flow')).not.toThrow();
    const figures = flow.filter((b) => b.imageUrl);
    expect(figures).toHaveLength(1);
    expect(figures[0]!.text).toBe('');

    // 图内刻度与柱标签不会作为独立段落送去翻译。
    const texts = flow.filter((b) => !b.imageUrl).map((b) => b.text).join('\n');
    expect(texts).not.toContain('2.5%');
    expect(texts).not.toContain('2.0%');
    expect(texts).not.toContain('Interstate highway (1966)');
    expect(texts).not.toContain('Tech capital spending (2025)');
    // 标题、副标题、Source 长句和正文保留。
    expect(texts).toContain('AI era tech capex vs 20th century infrastructure projects');
    expect(texts).toContain('Tech capital spending vs spending on major US infrastructure projects');
    expect(texts).toContain('Source: Manhattan District History');
    expect(texts).toContain('Tech capex reached a peak share of GDP');

    // 图片块位于副标题之后、Source 之前。
    const indices = {
      subtitle: flow.findIndex((b) => b.text.includes('Tech capital spending vs spending')),
      figure: flow.findIndex((b) => !!b.imageUrl),
      source: flow.findIndex((b) => b.text.includes('Source: Manhattan District')),
    };
    expect(indices.subtitle).toBeGreaterThanOrEqual(0);
    expect(indices.figure).toBeGreaterThan(indices.subtitle);
    expect(indices.source).toBeGreaterThan(indices.figure);
  });

  it('isPdfLineInsideFigure 对外扩区只吸收短标签，长正文行不误吞', () => {
    const region = {
      minX: 36, minY: 300, maxX: 420, maxY: 568,
      coreMinX: 70, coreMinY: 320, coreMaxX: 400, coreMaxY: 560,
      hasRasterImage: false,
    };
    expect(isPdfLineInsideFigure({ x: 40, right: 62, y: 520, height: 9, text: '2.5%', column: 0 }, region)).toBe(true);
    expect(isPdfLineInsideFigure({
      x: 40, right: 420, y: 303, height: 8,
      text: 'Source: Very long source attribution that should remain selectable body text in the reader.',
      column: 0,
    }, region)).toBe(false);
  });
});

describe('PDF 词汇表（Glossary）分行切段', () => {
  it('紧凑行距的 Label: 词条各自成段，折行续行归属当前词条，不与下一条目粘连', () => {
    const raw = [
      ['Training vs inference: Training is the process through which an AI model learns from data. Inference is the application of a trained', 'model to perform tasks, answer questions or generate content.'],
      ['Tokens: Units of information processed or generated by an AI model. One token is approximately ¾ of an English word. Token', 'consumption is a common measure of AI usage and a basis for AI pricing.'],
      ['Open vs closed weight models: Open weight models make their underlying learned parameters publicly available, allowing third', 'parties to run and customize them. Closed weight models retain proprietary control over these parameters.'],
      ['Hyperscalers: Technology companies like Amazon, Microsoft, Alphabet, Meta and Oracle that build and operate data centers.'],
      ['GPU vs TPU (Graphics vs Tensor Processing Units): Two types of semiconductor chips used in AI computations. GPUs are', 'versatile processors originally developed for graphics, while TPUs are custom processors developed by Google.'],
      ['Off-balance-sheet obligations: Future financial commitments that do not currently appear as liabilities on a company’s', 'balance sheet, such as payments for data center leases that have not yet begun.'],
    ];
    const lines = raw.flatMap((entryLines, index) =>
      entryLines.map((text, lineIndex) => ({
        text, y: 700 - index * 26 - lineIndex * 13, x: 50, height: 9.5,
      })));
    // 用 lineToPdfParagraphs 走真实几何切段（传入时包含 Glossary 标题）
    const all = [{ text: 'Glossary', y: 750, x: 50, height: 18 }, ...lines];
    const paragraphs = linesToPdfParagraphs(all, 1, createPdfParagraphIdFactory(1));
    const entries = paragraphs.filter((p) => p.text.includes(':'));
    expect(entries.length).toBeGreaterThanOrEqual(5);
    const tokens = entries.find((p) => p.text.startsWith('Tokens:'));
    expect(tokens).toBeDefined();
    expect(tokens!.text).toContain('AI pricing.');
    expect(tokens!.text).not.toContain('Open vs closed');
    const training = entries.find((p) => p.text.startsWith('Training vs inference:'));
    expect(training!.text).toContain('model to perform tasks');
    expect(training!.text).not.toContain('Tokens:');
  });

  it('普通正文只出现一次冒号时不按词条切断', () => {
    const lines = [
      { text: 'The committee reached a clear conclusion: inflation remains the central risk for the economy.', y: 500, x: 50, height: 10 },
      { text: 'Policymakers therefore decided to keep interest rates unchanged for another quarter.', y: 488, x: 50, height: 10 },
    ];
    const paragraphs = linesToPdfParagraphs(lines, 2, createPdfParagraphIdFactory(2));
    expect(paragraphs).toHaveLength(1);
    expect(paragraphs[0]!.text).toContain('unchanged for another quarter.');
  });
});
