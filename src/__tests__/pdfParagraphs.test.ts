// 回归：双栏 PDF 的左右两栏若各自从 p{page}-0 编号，同一页会出现重复
// data-fanyi-block-id；服务端按 id 回填译文时标题拿到正文、正文拿不到译文
// （WP202623 / s.sunxiunan.com/article/217）。现在唯一性由页级 ID 工厂保证。
import { describe, expect, it } from 'vitest';
import {
  createPdfParagraphIdFactory,
  isLikelyPdfMath,
  mergeContinuedPdfParagraphs,
  pdfColumnsToParagraphs,
  type PdfLine,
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

    expect(paragraphs.map((p) => p.id)).toEqual(['p3-0', 'p3-1']);
    expect(paragraphs[0]!.text).toContain('well-established and broadly positive');
    expect(() => assertUniqueBlockIds(paragraphs, 'test')).not.toThrow();

    const translations = new Map([
      ['p3-0', '当前使用情况良好，且总体积极。'],
      ['p3-1', '这些模式一致，约四分之三的经理人报告团队每周使用人工智能。'],
    ]);
    expect(paragraphs.map((p) => translations.get(p.id))).toEqual([
      '当前使用情况良好，且总体积极。',
      '这些模式一致，约四分之三的经理人报告团队每周使用人工智能。',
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

describe('PDF 按版式切段', () => {
  it('同一段的行距/字号一致时合并，不再把正文首行误判成短标题（New Yorker 回归）', () => {
    const lines: PdfLine[] = [
      { text: 'Illustration by Irene Rinaldi', y: 207, x: 255.5, height: 9 },
      { text: 'Also taking the stage is Justin Vivian Bond, a chanteuse whose elegance is equalled', y: 177, x: 77, height: 13.5 },
      { text: 'only by her wry humor. In “Mx Viv’s Holiday Glaze” (through Dec. 20), she', y: 159.75, x: 77, height: 13.5 },
      { text: 'delivers seasonal standards alongside covers of George Michael and Dolly Parton,', y: 142.5, x: 77, height: 13.5 },
      { text: 'show tunes alongside No Wave (look it up, kids). Hot on her high heels is another', y: 124.5, x: 77, height: 13.5 },
      { text: 'quick-witted performer with a far-reaching repertoire, the endearingly catty Meow', y: 107.25, x: 77, height: 13.5 },
      { text: 'Meow. This self-described “post-post-modern diva” appears in “Feline Festive”', y: 89.25, x: 77, height: 13.5 },
      { text: '(Dec. 21-22), in which her distinctive mix of French chansons, Weimar ribaldry,', y: 72, x: 77, height: 13.5 },
      { text: 'audience-assisted shticks, and original compositions gets the Yuletide treatment.', y: 54.75, x: 77, height: 13.5 },
    ];

    const paragraphs = pdfColumnsToParagraphs([lines], 4);

    expect(paragraphs).toHaveLength(2);
    expect(paragraphs[0]!.text).toBe('Illustration by Irene Rinaldi');
    expect(paragraphs[1]!.heading).toBe(false);
    expect(paragraphs[1]!.text).toContain('elegance is equalled only by her wry humor.');
    expect(paragraphs[1]!.text).toContain('Yuletide treatment.');
  });

  it('大行距切开段落，较大字号的多行标题仍合并为一个 heading', () => {
    const lines: PdfLine[] = [
      { text: 'Spiked Punch with Murray Hill, Justin Vivian Bond, and', y: 692.3, x: 107, height: 17 },
      { text: 'Sandra Bernhard', y: 672, x: 107, height: 17 },
      { text: 'Also: August Wilson’s moving “Seven Guitars,” Esperanza Spalding’s avant-garde', y: 642.8, x: 107, height: 13.5 },
      { text: 'experiment, Alvin Ailey’s winter season, and more.', y: 625.5, x: 107, height: 13.5 },
      { text: 'At the downtown concert venue Joe’s Pub, the eight nights of Hanukkah and the', y: 559.5, x: 107, height: 13.5 },
      { text: 'twelve days of Christmas add up to nearly a month of cabaret. Don your gay apparel', y: 541.5, x: 107, height: 13.5 },
    ];

    const paragraphs = pdfColumnsToParagraphs([lines], 4);

    expect(paragraphs).toHaveLength(3);
    expect(paragraphs[0]!.heading).toBe(true);
    expect(paragraphs[0]!.text).toBe('Spiked Punch with Murray Hill, Justin Vivian Bond, and Sandra Bernhard');
    expect(paragraphs[1]!.heading).toBe(false);
    expect(paragraphs[1]!.text).toContain('season, and more.');
    expect(paragraphs[2]!.heading).toBe(false);
    expect(paragraphs[2]!.text).toContain('Don your gay apparel');
  });

  it('首行缩进切开段落，续行回到左边距不切', () => {
    const lines: PdfLine[] = [
      { text: 'First paragraph first line starts flush left with enough words to pass.', y: 500, x: 72, height: 12 },
      { text: 'and continues on the next line at the same left margin.', y: 486, x: 72, height: 12 },
      { text: 'Second paragraph begins with an indent and more text follows here.', y: 472, x: 84, height: 12 },
      { text: 'continuing second paragraph line at the left margin again.', y: 458, x: 72, height: 12 },
    ];

    const paragraphs = pdfColumnsToParagraphs([lines], 2);

    expect(paragraphs).toHaveLength(2);
    expect(paragraphs[0]!.text).toContain('same left margin.');
    expect(paragraphs[1]!.text).toContain('Second paragraph begins with an indent');
    expect(paragraphs[1]!.text).toContain('left margin again.');
  });

  it('行末断词：普通单词去掉连字符，复合词前缀保留连字符', () => {
    const paragraphs = pdfColumnsToParagraphs([[
      { text: 'The document contains a reli-', y: 100, x: 72, height: 12 },
      { text: 'able translation pipeline.', y: 86, x: 72, height: 12 },
    ], [
      { text: 'Current use is well-', y: 100, x: 300, height: 12 },
      { text: 'established and broadly positive.', y: 86, x: 300, height: 12 },
    ]], 1);

    expect(paragraphs[0]!.text).toBe('The document contains a reliable translation pipeline.');
    expect(paragraphs[1]!.text).toBe('Current use is well-established and broadly positive.');
  });
});

describe('PDF 跨页段落合并', () => {
  it('上一段无句末标点且下一段小写开头时合并（跨页段落不腰斩）', () => {
    const paragraphs = mergeContinuedPdfParagraphs([
      { id: 'p16-8', text: 'The bill was passed after a long debate, and critics argued that', page: 16, heading: false },
      { id: 'p17-0', text: 'when Democrats held the White House, Republicans had backed almost all its provisions.', page: 17, heading: false },
    ]);

    expect(paragraphs).toHaveLength(1);
    expect(paragraphs[0]!.id).toBe('p16-8');
    expect(paragraphs[0]!.text).toContain('critics argued that when Democrats');
  });

  it('句末标点、大写开头或标题块不合并', () => {
    const paragraphs = mergeContinuedPdfParagraphs([
      { id: 'p1-0', text: 'This paragraph already ends with a full stop.', page: 1, heading: false },
      { id: 'p2-0', text: 'lowercase continuation should stay separate after punctuation.', page: 2, heading: false },
      { id: 'p2-1', text: 'Another paragraph starts with a capital letter and ends mid', page: 2, heading: false },
      { id: 'p2-2', text: 'Uppercase next paragraph stays separate.', page: 2, heading: false },
      { id: 'p2-3', text: 'Heading block without punctuation', page: 2, heading: true },
      { id: 'p2-4', text: 'lowercase continuation after heading stays separate.', page: 2, heading: false },
    ]);

    expect(paragraphs).toHaveLength(6);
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
    const paragraphs = pdfColumnsToParagraphs([[{
      text: 'Removing context self-management with 90% threshold auto-compaction leaves accuracy statistically unchanged on both ALE (67.7% ± 1.0 vs. 67.5% ± 0.4) and Terminal-Bench 4.',
      y: 100,
      x: 72,
      height: 12,
    }]], 9);
    expect(paragraphs).toHaveLength(1);
    expect(paragraphs[0]!.text.length).toBeGreaterThan(18);
    expect(isLikelyPdfMath(paragraphs[0]!.text)).toBe(false);
  });
});
