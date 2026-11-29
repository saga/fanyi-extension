// 回归：双栏 PDF 的左右两栏各自生成段落，若每栏都从 p{page}-0 开始编号，
// 同一页会出现重复 data-fanyi-block-id；服务端按 id 回填译文时标题拿到正文、
// 正文段落拿不到译文（WP202623 / s.sunxiunan.com/article/217）。
import { describe, expect, it } from 'vitest';
import { linesToPdfParagraphs } from '../entrypoints/utils/pdfParagraphs';

describe('PDF 双栏段落 ID', () => {
  it('同一页左右两栏按偏移量生成唯一 id，译文按 id 回填不串位', () => {
    const left = linesToPdfParagraphs([
      'Current use is well-',
      'established and broadly positive. Over 70 percent of managers report positive sentiments toward AI and similar shares across other measures.',
    ], 3, 0);
    const right = linesToPdfParagraphs([
      'These patterns are consistent',
      'around three-quarters of managers report their teams use AI at least weekly and over 60 percent report active users.',
    ], 3, left.length);

    expect(left.map((p) => p.id)).toEqual(['p3-0', 'p3-1']);
    expect(right.map((p) => p.id)).toEqual(['p3-2', 'p3-3']);
    expect(new Set([...left, ...right].map((p) => p.id)).size).toBe(4);

    const translations = new Map([
      ['p3-0', '当前使用情况良好'],
      ['p3-1', '相当普及且态度总体积极。超过 70% 的经理人持积极态度。'],
      ['p3-2', '这些模式一致'],
      ['p3-3', '约四分之三的经理人报告团队每周使用人工智能。'],
    ]);
    expect([...left, ...right].map((p) => translations.get(p.id))).toEqual([
      '当前使用情况良好',
      '相当普及且态度总体积极。超过 70% 的经理人持积极态度。',
      '这些模式一致',
      '约四分之三的经理人报告团队每周使用人工智能。',
    ]);
  });

  it('偏移量计入短段落和数学公式之外的所有 flush', () => {
    const column = linesToPdfParagraphs([
      'Short line',
      'A longer paragraph sentence that has enough text to be translated and ends with a period.',
    ], 7, 12);
    expect(column.map((p) => p.id)).toEqual(['p7-12', 'p7-13']);
  });
});
