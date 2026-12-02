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

/**
 * 判断一段 PDF 文本是否「其实是公式/符号表」，不需要翻译。
 *
 * 不能按「出现 ≥2 个符号」判断：科技论文正文里 ± / → / ∼ / < / = 非常常见
 * （`67.7% ± 1.0`、`0.59M → 1.33M`、`p < 0.001`）。旧规则把这类正文整段排除，
 * 造成明显漏翻（arXiv 2612.02442 的消融段落 832 字符含 4 个 ±，完全没有译文）。
 *
 * 只在「短片段 + 真正的数学结构/符号占绝对主导」时才跳过，正文一律送去翻译。
 */
export function isLikelyPdfMath(text: string): boolean {
  const compact = text.replace(/\s/g, '');
  if (compact.length < 6) return false;

  // 正常英文正文几乎不会出现的数学记号。
  const hard = (compact.match(/[∑∏∫√∞∂∇∈∉⊂⊃≤≥≠≈∀∃ℝℤℕ∝∩∪]/g) || []).length;
  // 上下标、花括号、反斜杠命令：公式结构。
  // 不能把普通标识符里的下划线（request_user_input）算进来，否则工具名列表会被误判。
  const structure =
    (compact.match(/_\{|\^\{/g) || []).length +
    (compact.match(/[{}]/g) || []).length +
    (compact.match(/\\[A-Za-z]/g) || []).length;
  // 统计/比较记号：正文里也很常见，只能当密度信号。
  const soft = (compact.match(/[=<>±×÷→←↔∼λμσθαβγδπΩ]/g) || []).length;
  const length = compact.length;

  // 短片段里出现明显的公式结构 → 公式。
  if (length < 240 && hard + structure >= 3) return true;
  // 几乎没有字母的纯符号串 → 符号表。
  if (length < 200) {
    const letters = (compact.match(/[A-Za-z]/g) || []).length;
    if (soft >= 3 && soft / length >= 0.15 && letters / length < 0.3) return true;
  }
  return false;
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
