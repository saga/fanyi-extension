// 回归：双栏 PDF 的左右两栏若各自从 p{page}-0 编号，同一页会出现重复
// data-fanyi-block-id；服务端按 id 回填译文时标题拿到正文、正文拿不到译文
// （WP202623 / s.sunxiunan.com/article/217）。现在唯一性由页级 ID 工厂保证。
import { describe, expect, it } from 'vitest';
import {
  createPdfParagraphIdFactory,
  pdfColumnsToParagraphs,
} from '../entrypoints/utils/pdfParagraphs';
import { assertUniqueBlockIds } from '../entrypoints/utils/blockIdGuard';

describe('PDF 双栏段落 ID', () => {
  it('多列共用页级工厂，生成连续且唯一的 id，译文按 id 回填不串位', () => {
    const paragraphs = pdfColumnsToParagraphs([
      [
        'Current use is well-',
        'established and broadly positive. Over 70 percent of managers report positive sentiments toward AI and similar shares across other measures.',
      ],
      [
        'These patterns are consistent',
        'around three-quarters of managers report their teams use AI at least weekly and over 60 percent report active users.',
      ],
    ], 3);

    expect(paragraphs.map((p) => p.id)).toEqual(['p3-0', 'p3-1', 'p3-2', 'p3-3']);
    expect(() => assertUniqueBlockIds(paragraphs, 'test')).not.toThrow();

    const translations = new Map([
      ['p3-0', '当前使用情况良好'],
      ['p3-1', '相当普及且态度总体积极。超过 70% 的经理人持积极态度。'],
      ['p3-2', '这些模式一致'],
      ['p3-3', '约四分之三的经理人报告团队每周使用人工智能。'],
    ]);
    expect(paragraphs.map((p) => translations.get(p.id))).toEqual([
      '当前使用情况良好',
      '相当普及且态度总体积极。超过 70% 的经理人持积极态度。',
      '这些模式一致',
      '约四分之三的经理人报告团队每周使用人工智能。',
    ]);
  });

  it('调用方拿不到起始偏移量：工厂只暴露 next()', () => {
    const nextId = createPdfParagraphIdFactory(7);
    expect(Object.keys(nextId)).toHaveLength(0);
    expect([nextId(), nextId(), nextId()]).toEqual(['p7-0', 'p7-1', 'p7-2']);
  });

  it('不同页独立编号，页间撞车由唯一性 gate 拦下', () => {
    const page3 = pdfColumnsToParagraphs([['A paragraph long enough to be translated normally.']], 3);
    const page4 = pdfColumnsToParagraphs([['Another paragraph long enough to be translated normally.']], 4);
    expect(page3[0]!.id).toBe('p3-0');
    expect(page4[0]!.id).toBe('p4-0');
    expect(() => assertUniqueBlockIds([...page3, ...page4], 'test')).not.toThrow();
  });
});
