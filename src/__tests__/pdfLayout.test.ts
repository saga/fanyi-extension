// 回归：双栏论文同一基线的左右两栏文字项必须拆行并按「先左栏、后右栏」排序。
// 旧 pdf-reader 用「全部 x 排序找最大间隙」拆栏，正文两栏都两端对齐时 x 连续、
// 找不到间隙，于是左右栏逐行拼成一句（Bainbridge 1983 双栏 PDF 译文对不上的根因）。
import { describe, expect, it } from 'vitest';
import {
  groupPdfItemsIntoLines,
  orderPdfLinesForReading,
  pdfPageItemsToParagraphs,
  splitPdfLinesByColumn,
  type PdfTextItem,
} from '../entrypoints/utils/pdfLayout';
import { assertUniqueBlockIds } from '../entrypoints/utils/blockIdGuard';
import { mergeContinuedPdfParagraphs } from '../entrypoints/utils/pdfParagraphs';

const PAGE_WIDTH = 591;
const PAGE_HEIGHT = 843;
const BODY_HEIGHT = 7.7;

/** 把一行文字拆成按字宽排布的词级 text item（复刻 PDF.js 的真实 x 分布）。 */
function lineItems(text: string, x: number, y: number, height = BODY_HEIGHT): PdfTextItem[] {
  const words = text.split(' ');
  const charWidth = height * 0.42;
  const totalChars = words.reduce((sum, word) => sum + word.length, 0);
  const lineWidth = Math.min(213, totalChars * charWidth);
  const gap = words.length > 1 ? Math.max(1.5, (lineWidth - totalChars * charWidth) / (words.length - 1)) : 0;
  let cursor = x;
  return words.map((word) => {
    const width = word.length * charWidth;
    const item: PdfTextItem = { str: word, transform: [1, 0, 0, height, cursor, y], height, width };
    cursor += width + gap;
    return item;
  });
}

function twoColumnPageItems(): PdfTextItem[] {
  const items: PdfTextItem[] = [];
  // 居中标题（位于两栏上方，不应归入右栏排到正文后面）
  items.push({ str: 'Ironies of Automation*', transform: [1, 0, 0, 15.1, 218.4, 715.4], height: 15.1, width: 154 });

  // [y, 文本, 首行缩进（段首为 8，续行为 0）]
  type Row = [number, string, number?];
  const left: Row[] = [
    [607.7, 'Abstract--This paper discusses the ways in which automation of'],
    [598.6, 'industrial processes may expand rather than eliminate problems'],
    [589.7, 'with the human operator. Some comments will be made on'],
    [580.6, 'methods of alleviating these problems within the classic'],
    [571.4, 'approach of leaving the operator with responsibility for'],
    [562.6, 'abnormal conditions, and on the potential for continued use of'],
    [553.4, 'the human operator for on-line decision-making within'],
    [544.1, 'human-computer collaboration.'],
    [485.0, 'THE classic aim of automation is to replace human manual'],
    [475.9, 'control, planning and problem solving by automatic devices and'],
    [466.3, 'computers. However, as Bibby and colleagues point out:'],
    [457.2, 'even highly automated systems, such as electric power networks,'],
    [448.1, 'need human beings for supervision and adjustment.'],
    [430.1, 'This paper is particularly concerned with control in process', 8],
    [421.0, 'industries, although examples will be drawn from flight-deck'],
    [412.1, 'automation and other examples from process plants.'],
    [259.0, '1. Introduction'],
    [249.8, 'The important ironies of the classic approach to automation', 8],
    [241.0, 'lie in the expectations of the system designers and in the'],
    [231.8, 'nature of the tasks left for the human operators.'],
    [222.7, "The designer's view of the human operator may be that the", 8],
    [213.8, 'operator is unreliable and inefficient, so should be eliminated'],
    [204.7, 'from the system. There are two ironies of this attitude. One is that'],
  ];
  const right: Row[] = [
    [607.7, 'designer errors can be a major source of operating problems.'],
    [598.6, 'Unfortunately people who have collected data on this are'],
    [589.7, 'reluctant to publish them, as the actual figures are difficult to'],
    [580.6, 'interpret. Some types of error may be reported more readily than'],
    [571.4, 'others, and there may be disagreement about their origin. The'],
    [562.6, 'second irony is that the designer who tries to eliminate the'],
    [553.4, 'operator still leaves the operator to do the tasks which the'],
    [544.1, 'designer cannot think how to automate. It is this approach which'],
    [535.0, 'causes the problems to be discussed here, as it means that the'],
    [526.0, 'operator can be left with an arbitrary collection of tasks.'],
    [508.0, '1.1. Tasks after automation. There are two general categories', 8],
    [498.8, 'of task left for an operator in an automated system. He may be'],
    [489.9, 'expected to monitor that the automatic system is operating'],
    [480.8, 'correctly, and if it is not he may be expected to call a more'],
    [471.7, 'experienced operator or to take-over himself. We will discuss the'],
    [462.6, 'ironies of manual take-over first, as the points made also have'],
    [453.7, 'implications for monitoring and for the cognitive skills needed.'],
    [435.0, 'To take over and stabilize the process requires manual control', 8],
    [426.0, 'skills, while to diagnose the fault requires cognitive skills.'],
    [417.0, 'These two categories of skill raise different problems here.'],
  ];

  for (const [y, text, indent] of left) items.push(...lineItems(text, 71 + (indent ?? 0), y));
  for (const [y, text, indent] of right) items.push(...lineItems(text, 309.6 + (indent ?? 0), y));
  return items;
}

describe('PDF 版面行与双栏阅读顺序', () => {
  it('同一基线的左右栏文字项按栏沟拆成两行，不再交错成一句', () => {
    const lines = groupPdfItemsIntoLines(twoColumnPageItems());

    const abstractLine = lines.find((line) => line.text.includes('Abstract--This paper discusses'));
    expect(abstractLine?.text).toBe('Abstract--This paper discusses the ways in which automation of');
    expect(abstractLine?.text).not.toContain('designer errors');

    const rightLine = lines.find((line) => line.text.includes('designer errors can be'));
    expect(rightLine?.text).toBe('designer errors can be a major source of operating problems.');
    expect(rightLine?.x).toBeGreaterThan(abstractLine!.x);
  });

  it('先读完左栏再读右栏，两栏上方的居中标题排在最前', () => {
    const lines = groupPdfItemsIntoLines(twoColumnPageItems());
    const ordered = orderPdfLinesForReading(lines, PAGE_WIDTH, PAGE_HEIGHT);

    const title = ordered.find((line) => line.text === 'Ironies of Automation*');
    const abstractLine = ordered.find((line) => line.text.includes('Abstract--This paper discusses'));
    const rightLine = ordered.find((line) => line.text.includes('designer errors can be'));
    const leftBottom = ordered.find((line) => line.text.includes('from the system. There are two ironies'));
    expect(title?.column).toBe(-1);
    expect(abstractLine?.column).toBe(0);
    expect(rightLine?.column).toBe(1);

    const indexOf = (target: typeof title) => ordered.indexOf(target!);
    expect(indexOf(title)).toBeLessThan(indexOf(abstractLine));
    expect(indexOf(abstractLine)).toBeLessThan(indexOf(leftBottom));
    expect(indexOf(leftBottom)).toBeLessThan(indexOf(rightLine));
  });

  it('整页段落无跨栏交错、ID 唯一，跨栏续段仍能合并', () => {
    const paragraphs = mergeContinuedPdfParagraphs(
      pdfPageItemsToParagraphs(twoColumnPageItems(), PAGE_WIDTH, PAGE_HEIGHT, 1)
        .filter((paragraph) => paragraph.text.length >= 4),
    );
    const texts = paragraphs.map((paragraph) => paragraph.text);

    expect(texts[0]).toBe('Ironies of Automation*');
    // 旧实现把左栏 "automation of" 与右栏 "designer errors..." 拼在同一行。
    expect(texts.some((text) => /automation of designer errors/.test(text))).toBe(false);
    // 左栏末尾无句末标点、右栏顶部小写续写：合并为同一段。
    expect(texts.some((text) =>
      text.includes("One is that designer errors can be a major source of operating problems."))).toBe(true);
    expect(() => assertUniqueBlockIds(paragraphs, 'pdf-layout-test')).not.toThrow();
  });

  it('按栏切分连续片段：同一栏的行留在同一组', () => {
    const lines = groupPdfItemsIntoLines(twoColumnPageItems());
    const ordered = orderPdfLinesForReading(lines, PAGE_WIDTH, PAGE_HEIGHT);
    const runs = splitPdfLinesByColumn(ordered);
    // 标题（-1）+ 左栏（0）+ 右栏（1）
    expect(runs.map((run) => run[0]?.column)).toEqual([-1, 0, 1]);
    expect(runs[1]!.every((line) => line.column === 0)).toBe(true);
    expect(runs[2]!.every((line) => line.column === 1)).toBe(true);
  });

  it('单栏页面保持从上到下顺序，短表格单元格不会被当成双栏', () => {
    const single: PdfTextItem[] = [];
    for (let i = 0; i < 12; i++) {
      single.push(...lineItems(`Single column line number ${i} with enough body text to look like prose.`, 72, 700 - i * 14));
    }
    const singleOrdered = orderPdfLinesForReading(groupPdfItemsIntoLines(single), PAGE_WIDTH, PAGE_HEIGHT);
    expect(singleOrdered.every((line) => line.column === 0)).toBe(true);
    expect(singleOrdered.map((line) => line.y)).toEqual([...singleOrdered.map((line) => line.y)].sort((a, b) => b - a));

    const cells: PdfTextItem[] = [];
    for (let i = 0; i < 10; i++) {
      cells.push(...lineItems('12.5', 72, 700 - i * 14));
      cells.push(...lineItems('3.4', 320, 700 - i * 14));
    }
    const cellOrdered = orderPdfLinesForReading(groupPdfItemsIntoLines(cells), PAGE_WIDTH, PAGE_HEIGHT);
    expect(cellOrdered.every((line) => line.column === 0)).toBe(true);
  });
});
