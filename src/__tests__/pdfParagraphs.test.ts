// 回归：双栏 PDF 的左右两栏若各自从 p{page}-0 编号，同一页会出现重复
// data-fanyi-block-id；服务端按 id 回填译文时标题拿到正文、正文拿不到译文
// （WP202623 / s.sunxiunan.com/article/217）。现在唯一性由页级 ID 工厂保证。
import { describe, expect, it } from 'vitest';
import {
  createPdfParagraphIdFactory,
  isLikelyPdfMath,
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

describe('PDF 数学段落判定', () => {
  it('统计正文里的 ± / → / ∼ / < / = 不算公式（arxiv 2612.02442 漏翻回归）', () => {
    const ablation = '• Removing context self-management ( Freehand (w/o Self-Management)). Replacing model- side context self-management with 90% threshold auto-compaction leaves accuracy statistically unchanged on both ALE (67.7% ± 1.0 vs. 67.5% ± 0.4) and Terminal-Bench 4 (56.8% ± 2.1 vs. 57.1% ± 3.0), while raising per-task cost by 19% ($2.28 vs. $1.92; cumulative input +56%, 0.92M vs. 0.59M tokens) and 7% ($3.35 vs. $3.12; cumulative input +41%, 1.40M vs. 0.99M tokens), respectively. Together with short-horizon AutomationBench ( N = 600, 2 rounds, where Freehand gains +4.7 and +6.5 pp and cuts cost by 30%–37% despite zero context edits on 99.8% of tasks), this confirms that both capability gains and the bulk of cost savings stem from strategy and execution freedom, while context self-management further reduces cost on long-horizon tasks.';
    expect(isLikelyPdfMath(ablation)).toBe(false);

    const continuation = 'input tokens 0.59M → 1.33M); on Terminal-Bench 4, accuracy falls by 2.5 pp from 57.1% to 54.6% at +53% cost ($3.12 → $4.78; input tokens 0.99M → 2.11M). Prescriptive prompts and specialized tools are the primary driver of both score loss and cost inflation.';
    expect(isLikelyPdfMath(continuation)).toBe(false);

    expect(isLikelyPdfMath('Statistical power tracks task count closely: the mean half-width of the score 95% CI shrinks from 9.1 pp on TB-Science ( N = 70 ) and 7.3 pp on Terminal-Bench 4 ( N = 63 ) to 5.1 pp.')).toBe(false);
    expect(isLikelyPdfMath('On short workflows (AutomationBench, ∼ 14 turns), context stays small and models leave history untouched on 99.8% of tasks.')).toBe(false);
    expect(isLikelyPdfMath('Across its 10 frontier settings, Freehand outscores DeepSeek Harness in all 10/10 (+2.4 to +11.0 pp), with 6/10 individually significant at p < 0.05.')).toBe(false);
    // 工具名里的下划线不是下标语法。
    expect(isLikelyPdfMath('11 direct tools ( functions.exec , functions.wait , functions.request_user_input , functions.request_user_input_async , clock.sleep , and 6 collaboration.* agent tools)')).toBe(false);
  });

  it('真正的公式与纯符号串仍然跳过', () => {
    expect(isLikelyPdfMath('( B ) on task i ∈ { 1 , . . . , N } in round r . Letting ¯ y and ¯ y be the within-task round averages and i i ∑ F B 1 N')).toBe(true);
    expect(isLikelyPdfMath('× 28 × 30 × 7.8 × 12.9 × 2.4 × 1.3 × 2.7 × 7.0 × 1.0')).toBe(true);
  });

  it('含统计符号的正文不会被 linesToPdfParagraphs 误判为数学块', () => {
    const paragraphs = pdfColumnsToParagraphs([[
      'Removing context self-management with 90% threshold auto-compaction leaves accuracy statistically unchanged on both ALE (67.7% ± 1.0 vs. 67.5% ± 0.4) and Terminal-Bench 4.',
    ]], 9);
    expect(paragraphs).toHaveLength(1);
    expect(paragraphs[0]!.text.length).toBeGreaterThan(18);
    expect(isLikelyPdfMath(paragraphs[0]!.text)).toBe(false);
  });
});
