/**
 * 选区捕获的纯逻辑：把浏览器的 Selection/Range 转成可高亮的 Range。
 *
 * 背景：web-highlighter 的 `run()` 用冒泡阶段的 `mouseup` 触发选区，
 * 现代站点（React/Vue/富文本/PDF 查看器）常在内容节点上 `stopPropagation()`，
 * 事件到不了 document，导致网页上划词完全失效。
 * 这里改用捕获阶段的 pointerup/keyup/selectionchange 主动读取选区，
 * 再交给 highlighter.fromRange() 渲染，不依赖库的事件绑定。
 */

export interface SelectionLike {
  isCollapsed: boolean;
  rangeCount: number;
  getRangeAt(index: number): Range;
  toString(): string;
}

export interface SelectionCaptureOptions {
  /** 允许高亮的最小文本长度（去空白后）。 */
  minLength?: number;
}

export interface ValidSelection {
  range: Range;
  text: string;
}

function isNodeInside(node: Node | null, root: Node): boolean {
  if (!node) return false;
  let current: Node | null = node;
  while (current) {
    if (current === root) return true;
    current = current.parentNode;
  }
  return false;
}

function isElementMatching(element: Element | null, selectors: readonly string[]): boolean {
  if (!element || typeof element.closest !== 'function') return false;
  return selectors.some((selector) => {
    try {
      return element.closest(selector) !== null;
    } catch {
      return false;
    }
  });
}

/**
 * 校验一个选区是否值得高亮。
 * 排除折叠选区、空文本、跨 frame 节点、表单/可编辑区域与扩展自身 UI。
 */
export function validateSelection(
  selection: SelectionLike | null | undefined,
  root: Node,
  exceptSelectors: readonly string[],
  options: SelectionCaptureOptions = {},
): ValidSelection | null {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const text = selection.toString().trim();
  const minLength = options.minLength ?? 1;
  if (text.length < minLength) return null;

  const range = selection.getRangeAt(0);
  const start = range.startContainer;
  const end = range.endContainer;
  if (!isNodeInside(start, root) || !isNodeInside(end, root)) return null;

  const startElement = start.nodeType === Node.ELEMENT_NODE
    ? (start as Element)
    : start.parentElement;
  const endElement = end.nodeType === Node.ELEMENT_NODE
    ? (end as Element)
    : end.parentElement;
  if (isElementMatching(startElement, exceptSelectors)
    || isElementMatching(endElement, exceptSelectors)) return null;

  return { range, text };
}

/** 右键菜单传来的选区文本可能带换行；比较时统一折成单个空格。 */
export function normalizeSelectionText(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/**
 * 右键"高亮"时选区可能已被浏览器折叠，改用此前缓存的 Range。
 * 校验它仍然落在当前文档里，并且文本与右键时的 selectionText 一致，避免高亮错位置。
 */
export function isSelectionRangeUsable(
  range: Range | null | undefined,
  root: Node,
  expectedText?: string,
): range is Range {
  if (!range || range.collapsed) return false;
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return false;
  const wanted = normalizeSelectionText(expectedText || '');
  if (wanted && normalizeSelectionText(range.toString()) !== wanted) return false;
  return true;
}

/**
 * 判断选区是否完全落在某个已有高亮包装节点内。
 *
 * web-highlighter 对「部分重叠已有 wrapper」的选区会抛 replaceChild 错误，
 * 而高亮后我们会保留选区；用户再次划选同一段文字时必须跳过，否则会触发库内部崩溃。
 */
export function isSelectionInsideHighlight(
  range: Range | null | undefined,
  highlightSelector: string,
  root: Node,
): boolean {
  if (!range || range.collapsed) return false;
  const start = range.startContainer;
  const end = range.endContainer;
  const startEl = start.nodeType === Node.ELEMENT_NODE ? (start as Element) : start.parentElement;
  const endEl = end.nodeType === Node.ELEMENT_NODE ? (end as Element) : end.parentElement;
  if (!startEl || !endEl) return false;
  const startWrap = startEl.closest(highlightSelector);
  const endWrap = endEl.closest(highlightSelector);
  if (!startWrap || startWrap !== endWrap) return false;
  if (!root.contains(startWrap)) return false;
  // 选区必须完全被这一个 wrapper 覆盖，不能跨出其边界。
  const wrapperRange = document.createRange();
  wrapperRange.selectNodeContents(startWrap);
  return wrapperRange.compareBoundaryPoints(Range.START_TO_START, range) <= 0
    && wrapperRange.compareBoundaryPoints(Range.END_TO_END, range) >= 0;
}

/**
 * 键盘/触摸选区结束后判断是否为「刚由本模块创建的高亮」引发的重复事件。
 * 用选区签名 + 时间窗去重，避免一次划词生成多条高亮。
 */
export function isDuplicateSelection(
  signature: string,
  seen: { signature: string; at: number } | null,
  now: number,
  windowMs = 400,
): boolean {
  return !!seen && seen.signature === signature && now - seen.at < windowMs;
}

export function selectionSignature(text: string, range: Range): string {
  const start = range.startContainer;
  const end = range.endContainer;
  const parent = start.nodeType === Node.ELEMENT_NODE ? (start as Element) : start.parentElement;
  const parentTag = parent?.tagName ?? '';
  return `${parentTag}|${start.nodeType}:${range.startOffset}|${end.nodeType}:${range.endOffset}|${text.length}|${text.slice(0, 60)}`;
}

const KEYBOARD_SELECTION_KEYS = new Set([
  'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown',
]);

/** Shift + 这些键会延长键盘选区；期间不应提交高亮，否则选区会被 fromRange 清空。 */
export function isKeyboardSelectionKey(key: string): boolean {
  return KEYBOARD_SELECTION_KEYS.has(key);
}

/**
 * 键盘选区结束的信号：松开 Shift，或 Ctrl/Cmd+A 全选。
 * Shift+方向键的 keyup 不算结束——选区还在继续延长。
 */
export function shouldCommitOnKeyUp(event: {
  key: string;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
}): boolean {
  if (event.key === 'Shift') return true;
  return (event.ctrlKey || event.metaKey) === true && event.key.toLowerCase() === 'a';
}
