/**
 * blockExtractor 公共 API
 *
 * 负责对外暴露的函数和类型。内部实现拆分为:
 *   - ./constants  静态数据 (regex, set, 跳过类名, 计数接口)
 *   - ./rules      谓词 (shouldSkip*, is*, classifyChildren, ...)
 *   - ./walker     TreeWalker 收集 (collectBlocks, acceptNode, grabNode)
 *
 * 公开 API:
 *   - extractBlocks(rootNode)         主入口: 提取所有翻译块
 *   - findBlockNode(block, root)      按 id 查回 DOM 节点 (data attr + XPath 兜底)
 *   - buildNodeMap(blocks, root)      构建 blockId → Node 的 Map
 *
 * 为什么不直接用 Mozilla Readability:
 *   - Readability 是"挑出主文章"模式,返回单一 article 节点,适合 Reader View。
 *   - 我们需要"逐块翻译整页所有可读文本",必须保留 nav / sidebar 之外的
 *     所有正文,模型逐块收到独立 context 才能稳定返回 JSON。
 *   - 同类翻译扩展 (XTranslate, 侧边翻译, Read Frog) 都用 block-walking
 *     方案,这是行业标准。
 */

import { collectBlocks } from './walker';
import type { TextBlock } from './types';
import { assertUniqueBlockIds } from '../blockIdGuard';

export type { TextBlock };

/**
 * 合并 CSS letter-spacing 渲染的"分散单词"。
 *
 * hero section、CTA 按钮、品牌名常用 `letter-spacing` 装饰，textContent
 * 抽取后变成 "S t a r t" 这种单字符 + 空格序列。直接送给翻译模型会被
 * 当成独立字符处理，返回 "开 始 使 用" 这种带空格的中文，apply 回 DOM
 * 后视觉错乱。
 *
 * 检测连续 ≥4 个 "ASCII 字母/数字 + 空格" 序列，合并为无空格单词。
 * 阈值 4：避免误伤 "I am a coder" 这类正常英文（"I a" 只有 2 个单字符
 * 序列，远低于阈值）。
 *
 * 不处理 CJK：中文字符本身是有意义的单字，letter-spacing 渲染的中文
 * （如 "开 始 使 用"）应保留原样，让翻译模型按独立字符处理。
 *
 * @example
 *   collapseSpacedText('S t a r t')        // → 'Start'
 *   collapseSpacedText('2 0 2 4 年度报告')  // → '2024 年度报告'
 *   collapseSpacedText('hello world')      // → 'hello world'（不变）
 *   collapseSpacedText('I am a coder')     // → 'I am a coder'（不变）
 *   collapseSpacedText('开 始 使 用')       // → '开 始 使 用'（中文不变）
 */
export function collapseSpacedText(text: string): string {
  // 匹配连续 ≥4 个 ASCII 字母/数字（用空白分隔），整体合并去掉空白。
  // [a-zA-Z0-9] 排除了 CJK 字符，避免误合并中文。
  return text.replace(
    /([a-zA-Z0-9](?:\s+[a-zA-Z0-9]){3,})/g,
    (match) => match.replace(/\s+/g, ''),
  );
}

/**
 * 从 rootNode 出发抽取所有翻译块。
 * @param rootNode Document 或 DocumentFragment
 * @returns 顺序的 TextBlock 数组
 */
export function extractBlocks(rootNode: Node, pageUrl?: string): TextBlock[] {
  const blocks: TextBlock[] = [];
  const blockIdRef = { value: 0 };
  // 记录主 DOM 树中的文本，只有跨入 Shadow DOM 时用于抑制 light-DOM 镜像内容。
  // 主 DOM 中相同文本的不同可见位置仍需独立 block ID，不能因为文本相同而漏译。
  const seenTexts = new Set<string>();

  const isDocumentLike =
    typeof Document !== 'undefined'
      ? rootNode instanceof Document
      : !!(rootNode as Document).body || !!(rootNode as Document).documentElement;
  const startNode = isDocumentLike
    ? (rootNode as Document).body || (rootNode as Document).documentElement
    : rootNode;
  if (!startNode) {
    logger.warn('[BlockExtractor] No valid start node found');
    return [];
  }

  collectBlocks(startNode, blocks, blockIdRef, seenTexts, false, pageUrl);

  // 后处理：合并 CSS letter-spacing 渲染的分散单词。
  // 在 collectBlocks 之后做，避免 collapse 后的归一化文本影响 Shadow DOM 镜像去重。
  for (const block of blocks) {
    block.text = collapseSpacedText(block.text);
  }

  return blocks;
}

/**
 * 从多个并列正文根抽取块，按文档顺序连续编号。
 *
 * 正文有时分散在同一个祖先下的多个兄弟节点里，共同祖先还夹着导航、推荐
 * 等非正文内容。此时逐个根调用 extractBlocks 会让 block id 冲突；这里共享
 * 编号与去重状态，产出与单根抽取同构的连续 TextBlock 数组。
 */
export function extractBlocksFromRoots(roots: Element[], pageUrl?: string): TextBlock[] {
  const unique = Array.from(new Set(roots.filter(Boolean)));
  if (unique.length === 0) return [];
  if (unique.length === 1) return extractBlocks(unique[0]!, pageUrl);

  const ordered = unique.sort((a, b) => {
    const position = a.compareDocumentPosition(b);
    if (position & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
    if (position & Node.DOCUMENT_POSITION_PRECEDING) return 1;
    return 0;
  });

  const blocks: TextBlock[] = [];
  const blockIdRef = { value: 0 };
  const seenTexts = new Set<string>();
  for (const root of ordered) {
    collectBlocks(root, blocks, blockIdRef, seenTexts, false, pageUrl);
  }
  for (const block of blocks) {
    block.text = collapseSpacedText(block.text);
  }
  return blocks;
}

/**
 * 按 block.id 找回 DOM 节点。
 * 优先用临时 data 属性 (更健壮, 抗 DOM 变化), 回退到 XPath。
 */
export function findBlockNode(block: TextBlock, root: Document): Node | null {
  const el = root.querySelector(`[data-fanyi-block-id="${block.id}"]`);
  if (el) return el;

  try {
    const result = root.evaluate(
      block.xpath,
      root,
      null,
      XPathResult.FIRST_ORDERED_NODE_TYPE,
      null
    );
    return result.singleNodeValue;
  } catch {
    return null;
  }
}

/** 批量构建 blockId → Node 映射, 用于翻译应用阶段。 */
export function buildNodeMap(
  blocks: TextBlock[],
  root: Document
): Map<string, Node> {
  assertUniqueBlockIds(blocks, 'buildNodeMap');
  const map = new Map<string, Node>();
  for (const block of blocks) {
    const node = findBlockNode(block, root);
    if (node) map.set(block.id, node);
  }
  return map;
}

// 重新导出内部模块供测试 / 高级用法使用
export { PATTERNS, MIN_TEXT_LENGTH, MAX_TEXT_LENGTH } from './constants';
export {
  isMetadataClass,
  hasContentTokens,
  shouldSkipByClass,
  shouldSkipBySiteRules,
  isElementHidden,
  isNonHTMLNamespace,
  isValidText,
  isInsideArticle,
  hasBlockLevelParent,
  classifyChildren,
  isContentEditable,
  hasTranslateBlockClass,
  isOverlayElement,
  isAccessGateElement,
  setRestrictedContentReveal,
  isRestrictedContentRevealEnabled,
  isPaywallUiElement,
  revealRestrictedNodes,
  hidePaywallShells,
  clearRestrictedContentReveal,
} from './rules';

import { logger } from '../../../utils/logger';