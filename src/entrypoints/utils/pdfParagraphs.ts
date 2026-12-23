/**
 * PDF 文本层 → 段落的纯逻辑，供 pdf-reader 与测试复用。
 *
 * ID 由页级工厂分配，调用方拿不到「从几开始编号」这个参数。同一页的
 * 左右两栏必须共享同一个工厂，否则两栏都会生成 p3-0，译文按 id 回填时
 * 会互相串位（WP202623 / s.sunxiunan.com/article/217）。
 *
 * 段落切分优先使用版式几何（行距、字号、缩进）：
 *   - 正文行距中位数决定「段内换行」与「段间空隙」；
 *   - 字号变化（标题/图注/正文）触发切段；
 *   - 首行缩进触发切段。
 * 只有调用方拿不到几何信息（纯字符串输入）时才退回保守的文本规则，
 * 不再把「纯字母且较短的正文行」误判成标题。
 */

export interface PdfParagraph {
  id: string;
  text: string;
  page: number;
  heading: boolean;
  translated?: string;
}

/** 一行文本及其版式几何（PDF 坐标系：y 向上增大）。 */
export interface PdfLine {
  text: string;
  y?: number;
  x?: number;
  right?: number;
  height?: number;
}

export type PdfLineInput = PdfLine | string;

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

function median(values: number[], fallback: number): number {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return fallback;
  const middle = Math.floor(sorted.length / 2);
  const current = sorted[middle] ?? fallback;
  if (sorted.length % 2) return current;
  const previous = sorted[middle - 1] ?? current;
  return (previous + current) / 2;
}

// 必须整行匹配：旧写法没有行尾锚点，正文行 "1969 Mercury Comet ... . Elizabeth described her"
// 会被 `^\d+\s+[A-Z]...` 前缀命中，误判成章节标题把同一段切开。
const SEMANTIC_HEADING_RE = /^(?:\d+(?:\.\d+)*\s+[A-Z][^.!?。！？]{0,90}|chapter\s+\d+\b[^.!?。！？]{0,60}|abstract|introduction|conclusion|references|摘要|引言|结论|参考文献)[:：]?$/iu;

/** 常见复合词前缀：行末断在这些前缀后时保留连字符（well-established）。 */
const COMPOUND_PREFIXES = new Set([
  'well', 'self', 'non', 'pre', 'post', 'anti', 'multi', 'semi', 'co', 'ex',
  'mid', 'high', 'low', 'long', 'short', 'full', 'part', 'half', 'cross',
  'over', 'under', 'out', 'up', 'down', 'off', 'on', 'in',
]);

/** 合并同一段落内的换行：处理行末断词连字符、CJK 拼接与标点间距。 */
function joinWrappedLines(previous: string, next: string): string {
  const left = previous.trimEnd();
  const right = next.trimStart();
  if (!left) return right;
  if (!right) return left;
  if (/[-\u2010\u00ad]$/u.test(left) && /^[a-z]/u.test(right)) {
    const word = /([A-Za-z]+)[-\u2010\u00ad]$/u.exec(left)?.[1]?.toLowerCase() ?? '';
    if (COMPOUND_PREFIXES.has(word)) return left + right;
    return left.replace(/[-\u2010\u00ad]$/u, '') + right;
  }
  if (/[—–]$/u.test(left)) return left + right;
  const last = Array.from(left).at(-1) ?? '';
  const first = Array.from(right)[0] ?? '';
  const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
  if (cjk.test(last) && cjk.test(first)) return left + right;
  if (/[([{（【「『]$/u.test(left) || /^[,.;:!?，。；：！？、)\]}）】」』]/u.test(right)) return left + right;
  return left + ' ' + right;
}

/**
 * 词汇表/定义列表的词条起始行：`Label:` 或 `Label：` 后接定义正文。
 * 允许括号与连字符（如 `DRAM and HBM (Dynamic Random-Access Memory and High Bandwidth Memory):`），
 * 但不跨句末标点，避免误吞上一句正文。
 */
export function isLabeledDefinitionLine(text: string): boolean {
  const trimmed = text.trim();
  const match = /^([^:：.!?。！？\n]{2,85})[:：]/u.exec(trimmed);
  if (!match) return false;
  const label = match[1]!.trim();
  return label.length >= 2 && /^[\p{L}\d(]/u.test(label);
}

function isAllCapsHeading(text: string): boolean {
  return text.length > 0 && text.length < 80 && text === text.toUpperCase() && /[A-Z]{3,}/.test(text);
}

function isSemanticHeadingLine(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length > 0 && trimmed.length < 120 && SEMANTIC_HEADING_RE.test(trimmed);
}

function isHeadingBlock(text: string, blockHeight: number, bodyHeight: number): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 160) return false;
  const short = trimmed.length < 120;
  const largerFont = blockHeight > bodyHeight * 1.18;
  if (largerFont && !/[.!?。！？]$/.test(trimmed)) return true;
  return short && (isAllCapsHeading(trimmed) || isSemanticHeadingLine(trimmed));
}

interface GeometryLine extends PdfLine {
  text: string;
  y: number;
  x: number;
  height: number;
}

function hasGeometry(line: PdfLine): line is GeometryLine {
  return typeof line.text === 'string' &&
    typeof line.y === 'number' && Number.isFinite(line.y) &&
    typeof line.x === 'number' && Number.isFinite(line.x) &&
    typeof line.height === 'number' && Number.isFinite(line.height) && line.height > 0;
}

function pushParagraph(
  result: PdfParagraph[],
  text: string,
  heading: boolean,
  page: number,
  nextId: PdfParagraphIdFactory,
): void {
  const normalized = normalizePdfLine(text);
  if (!normalized) return;
  if (normalized.length < 18) {
    if (normalized.length >= 4) {
      result.push({ id: nextId(), text: normalized, page, heading: false });
    }
    return;
  }
  result.push({ id: nextId(), text: normalized, page, heading });
}

/** 有版式信息时：按行距、字号、缩进切段，标题用字号/语义判断。 */
function linesToPdfParagraphsWithGeometry(
  lines: GeometryLine[],
  page: number,
  nextId: PdfParagraphIdFactory,
): PdfParagraph[] {
  const result: PdfParagraph[] = [];
  const ordered = [...lines].sort((a, b) => b.y - a.y || a.x - b.x);
  const bodyHeight = median(ordered.map((line) => line.height), 10);
  const bodyLeftValues = ordered
    .filter((line) => line.height <= bodyHeight * 1.18)
    .map((line) => line.x);
  const bodyLeft = bodyLeftValues.length
    ? Math.min(...bodyLeftValues)
    : Math.min(...ordered.map((line) => line.x));

  const pitches: number[] = [];
  for (let i = 1; i < ordered.length; i++) {
    const gap = ordered[i - 1]!.y - ordered[i]!.y;
    if (gap > 0 && gap < bodyHeight * 4) pitches.push(gap);
  }
  const medianPitch = median(pitches, bodyHeight * 1.2);
  const breakGap = Math.max(medianPitch * 1.45, bodyHeight * 1.35);
  // 只有同一版式片段里至少出现 3 个「标签:」起始行才按词条切段，普通正文里的冒号句子不切。
  const hasDefinitionListPattern = ordered.filter(
    (line) => line.height <= bodyHeight * 1.2 && isLabeledDefinitionLine(line.text),
  ).length >= 3;

  let buffer: GeometryLine[] = [];
  const flush = () => {
    if (!buffer.length) return;
    const blockHeight = Math.max(...buffer.map((line) => line.height));
    const text = buffer.reduce(
      (merged, line, index) => (index === 0 ? line.text : joinWrappedLines(merged, line.text)),
      '',
    );
    buffer = [];
    pushParagraph(result, text, isHeadingBlock(text, blockHeight, bodyHeight), page, nextId);
  };

  for (const line of ordered) {
    if (!line.text) continue;
    if (!buffer.length) {
      buffer.push(line);
      continue;
    }
    const previous = buffer[buffer.length - 1]!;
    const gap = previous.y - line.y;
    const heightChanged = Math.abs(line.height - previous.height) > Math.max(1, bodyHeight * 0.15);
    const bigGap = gap > breakGap || gap > bodyHeight * 2.2;
    const indented = line.x > bodyLeft + bodyHeight * 0.8 &&
      previous.x <= bodyLeft + bodyHeight * 0.5;
    const previousSemanticHeading = previous.height <= bodyHeight * 1.18 &&
      (isAllCapsHeading(previous.text) || isSemanticHeadingLine(previous.text));
    const definitionStart = hasDefinitionListPattern &&
      line.height <= bodyHeight * 1.2 &&
      isLabeledDefinitionLine(line.text);
    if (bigGap || heightChanged || indented || previousSemanticHeading || definitionStart || gap < -bodyHeight * 0.5) {
      flush();
    }
    buffer.push(line);
  }
  flush();
  return result;
}

/** 无几何信息（纯字符串输入）时的保守文本切分：只识别明确的标题行，其余连续行合并成段。 */
function linesToPdfParagraphsFromText(
  lines: string[],
  page: number,
  nextId: PdfParagraphIdFactory,
): PdfParagraph[] {
  const result: PdfParagraph[] = [];
  let buffer: string[] = [];
  const flush = () => {
    if (!buffer.length) return;
    const text = buffer.reduce(
      (merged, line, index) => (index === 0 ? line : joinWrappedLines(merged, line)),
      '',
    );
    buffer = [];
    pushParagraph(result, text, false, page, nextId);
  };
  const hasDefinitionListPattern = lines.filter((line) => isLabeledDefinitionLine(normalizePdfLine(line))).length >= 3;
  for (const raw of lines) {
    const line = normalizePdfLine(raw);
    if (!line) continue;
    if (hasDefinitionListPattern && isLabeledDefinitionLine(line)) {
      flush();
      buffer.push(line);
      continue;
    }
    if (isAllCapsHeading(line) || isSemanticHeadingLine(line)) {
      flush();
      pushParagraph(result, line, true, page, nextId);
      continue;
    }
    buffer.push(line);
  }
  flush();
  return result;
}

/** nextId 由调用方在「页」这一级创建，同一页的所有列共用。 */
export function linesToPdfParagraphs(
  lines: ReadonlyArray<PdfLineInput>,
  page: number,
  nextId: PdfParagraphIdFactory,
): PdfParagraph[] {
  const normalized: PdfLine[] = lines
    .map((line) => typeof line === 'string'
      ? { text: normalizePdfLine(line) }
      : { ...line, text: normalizePdfLine(line.text) })
    .filter((line) => line.text.length > 0);
  if (!normalized.length) return [];
  if (normalized.every(hasGeometry)) {
    return linesToPdfParagraphsWithGeometry(normalized, page, nextId);
  }
  return linesToPdfParagraphsFromText(normalized.map((line) => line.text), page, nextId);
}

/**
 * 一页多列的唯一入口：页级只创建一个 ID 工厂，调用方无法为每列重新编号。
 */
export function pdfColumnsToParagraphs(
  columns: ReadonlyArray<ReadonlyArray<PdfLineInput>>,
  page: number,
): PdfParagraph[] {
  const nextId = createPdfParagraphIdFactory(page);
  return columns.flatMap((column) => linesToPdfParagraphs([...column], page, nextId));
}

const TERMINAL_PUNCTUATION_RE = /[.!?。！？…]["”’»」』）)\]]?$/;

/**
 * 合并被跨页/跨栏/版式中断切开的同一段：上一段没有句末标点，下一段以小写字母开头。
 *
 * 每页独立抽取时，跨页段落必然被切成两个 block；合并后送翻译的是一段完整语义，
 * 不会出现上一块以 "…the" 结尾、下一块从 "next sentence…" 开始的割裂译文。
 */
export function mergeContinuedPdfParagraphs(paragraphs: PdfParagraph[]): PdfParagraph[] {
  const merged: PdfParagraph[] = [];
  for (const paragraph of paragraphs) {
    const previous = merged[merged.length - 1];
    const canMerge = !!previous &&
      !previous.heading &&
      !paragraph.heading &&
      previous.text.length >= 40 &&
      !TERMINAL_PUNCTUATION_RE.test(previous.text) &&
      /^[a-z]/.test(paragraph.text) &&
      !/^https?:\/\//i.test(paragraph.text);
    if (canMerge && previous) {
      previous.text = normalizePdfLine(joinWrappedLines(previous.text, paragraph.text));
      continue;
    }
    merged.push({ ...paragraph });
  }
  return merged;
}
