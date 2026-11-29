/**
 * PDF 文本层 → 段落的纯逻辑，供 pdf-reader 与测试复用。
 *
 * 双栏 PDF 的左右两栏会各自调用 linesToParagraphs；id 必须按调用方传入的
 * 偏移量递增，否则两栏都会生成 p3-0 / p3-1，译文按 id 回填时会互相串位。
 */

export interface PdfParagraph {
  id: string;
  text: string;
  page: number;
  heading: boolean;
  translated?: string;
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

/** idOffset 是本次调用之前同一页已经生成的段落数，由调用方累加。 */
export function linesToPdfParagraphs(
  lines: string[],
  page: number,
  idOffset = 0,
): PdfParagraph[] {
  const result: PdfParagraph[] = [];
  let buffer: string[] = [];
  const flush = () => {
    const text = normalizePdfLine(buffer.join(' '));
    buffer = [];
    if (text.length < 18 || isLikelyPdfMath(text)) {
      if (text.length >= 4) {
        result.push({ id: 'p' + page + '-' + (idOffset + result.length), text, page, heading: false });
      }
      return;
    }
    const heading = text.length < 115 && !/[.!?;:,]$/.test(text) &&
      (/^(\d+(\.\d+)*\s+)?[A-Z][A-Za-z0-9 ,:()/-]{2,}$/.test(text) || text === text.toUpperCase());
    result.push({ id: 'p' + page + '-' + (idOffset + result.length), text, page, heading });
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
