/**
 * PDF 文本层 → 段落的纯逻辑，供 pdf-reader 与测试复用。
 *
 * ID 由页级工厂分配，调用方拿不到「从几开始编号」这个参数。同一页的
 * 左右两栏必须共享同一个工厂，否则两栏都会生成 p3-0，译文按 id 回填时
 * 会互相串位（WP202623 / s.sunxiunan.com/article/217）。
 */

export interface PdfParagraph {
  id: string;
  text: string;
  page: number;
  heading: boolean;
  translated?: string;
}

export type PdfParagraphIdFactory = () => string;

export function createPdfParagraphIdFactory(page: number): PdfParagraphIdFactory {
  let index = 0;
  return () => `p${page}-${index++}`;
}

export function normalizePdfLine(text: string): string {
  return text.replace(/\s+/g, ' ').replace(/\u00ad/g, '').trim();
}

export function isLikelyPdfMath(text: string): boolean {
  const compact = text.replace(/\s/g, '');
  if (compact.length < 3) return false;
  const symbols = (compact.match(/[=<>±×÷∑∏∫√∞∂∇∈∉⊂⊃≤≥≠≈→←↔∀∃λμσθαβγδπΩℝℤℕ∝∼∩∪]/g) || []).length;
  return symbols >= 2 || (/[=<>]/.test(compact) && /[_^{}]/.test(compact));
}

/** nextId 由调用方在「页」这一级创建，同一页的所有列共用。 */
export function linesToPdfParagraphs(
  lines: string[],
  page: number,
  nextId: PdfParagraphIdFactory,
): PdfParagraph[] {
  const result: PdfParagraph[] = [];
  let buffer: string[] = [];
  const flush = () => {
    const text = normalizePdfLine(buffer.join(' '));
    buffer = [];
    if (text.length < 18 || isLikelyPdfMath(text)) {
      if (text.length >= 4) {
        result.push({ id: nextId(), text, page, heading: false });
      }
      return;
    }
    const heading = text.length < 115 && !/[.!?;:,]$/.test(text) &&
      (/^(\d+(\.\d+)*\s+)?[A-Z][A-Za-z0-9 ,:()/-]{2,}$/.test(text) || text === text.toUpperCase());
    result.push({ id: nextId(), text, page, heading });
  };
  for (const line of lines) {
    if (!line) continue;
    if (buffer.length && /[.!?:;)]$/.test(buffer[buffer.length - 1]!) && line.length > 35) flush();
    buffer.push(line);
    if (line.length < 100 && /^(\d+(\.\d+)*\s+)?[A-Z][A-Za-z0-9 ,:()/-]{2,}$/.test(line)) flush();
  }
  if (buffer.length) flush();
  return result;
}

/**
 * 一页多列的唯一入口：页级只创建一个 ID 工厂，调用方无法为每列重新编号。
 */
export function pdfColumnsToParagraphs(
  columns: ReadonlyArray<ReadonlyArray<string>>,
  page: number,
): PdfParagraph[] {
  const nextId = createPdfParagraphIdFactory(page);
  return columns.flatMap((column) => linesToPdfParagraphs([...column], page, nextId));
}
