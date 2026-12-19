/**
 * blockExtractor 判定规则
 *
 * 所有 shouldSkip* / is* 谓词集中在这里,逻辑上分两类:
 *   1. 节点级判定: 根据元素自身属性决定 (class, hidden, namespace, ...)
 *   2. 上下文判定: 向上/向下遍历父链或子树 (isInsideArticle, hasBlockLevelParent, ...)
 *
 * 为什么独立: walker.ts 只负责"按这些规则决定 FILTER_*",不混入具体判定逻辑;
 * 每条规则都可独立加测试。
 */

import { matchSiteRule, type SiteRule } from '../../../rules';
import {
  AD_IFRAME_PATTERNS,
  AD_SIZE_PATTERNS,
  ARTICLE_CONTAINER_CLASS_PATTERNS,
  CONTENT_TOKENS,
  COOKIE_BANNER_TEXT_PATTERNS,
  DIRECT_SET,
  DYNAMIC_NOISE_CONTAINER_TAGS,
  INLINE_SET,
  MAX_TEXT_LENGTH,
  METADATA_TOKENS,
  MIN_TEXT_LENGTH,
  PATTERNS,
  POPUP_STYLE_DETECTION,
  SKIP_CLASS_PATTERNS,
  XHTML_NAMESPACE,
} from './constants';

// =============================================================================
// SiteRule 缓存
// =============================================================================
//
// matchSiteRule() 内部会对 URL 做模式匹配,每个 walker 节点都查会重复工作。
// 缓存到模块级,URL 变化时刷新。SPA 路由切换会触发刷新。

let cachedRule: SiteRule | null = null;
let cachedUrl: string | null = null;

function getSiteRule(pageUrlOverride?: string): SiteRule | null {
  const currentUrl = pageUrlOverride ?? window.location.href;
  if (cachedUrl === currentUrl) {
    return cachedRule;
  }
  const matched = matchSiteRule(currentUrl);
  cachedUrl = currentUrl;
  cachedRule = matched?.siteRule || null;
  return cachedRule;
}

// =============================================================================
// Class 匹配工具
// =============================================================================

/**
 * 把 className 按空白切分,小写。
 * 防御: SVG 元素的 className 是 SVGAnimatedString,不是 string,直接当 string 用会报错。
 *
 * 过滤含 ':' 或 '[' 的 token: 这些是 Tailwind CSS 的变体前缀(如
 * 'toc-visible:@md:col-span-8')和任意值语法(如 'backdrop-blur-[4.375rem]'),
 * 不是语义化的 class 名。保留它们会导致 'toc-visible:' 被误匹配为 'toc'
 * 目录, 'backdrop-blur-[...]' 被误匹配为 'backdrop' 弹窗, 从而跳过正文内容。
 */
function tokenizeClass(el: Element): string[] {
  if (!el.className || typeof el.className !== 'string') return [];
  return el.className
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t && !t.includes(':') && !t.includes('['));
}

/**
 * 精确 / 前后缀边界匹配 (与 SKIP_CLASS_PATTERNS 配合使用):
 *   - 精确:    "social-share" === "social-share"
 *   - 前缀:    "social-share-buttons" startsWith "social-share-"
 *   - 后缀:    "post-social-share" endsWith "-social-share"
 *   - 不匹配:  "social-shareholder-list" (前缀 'social-share' 后不是 '-' 或 '_')
 */
/**
 * 状态修饰前缀 token（`has-toc` / `with-sidebar` / `no-footer`）只描述容器具备或
 * 缺少某特性，不是该特性组件本身。若让它们参与前后缀匹配，`has-toc` 会命中
 * `toc` 噪声模式，把整个正文容器（如 treasure-deck 的 `<section class="slide
 * has-toc">`）整棵剪掉。带这些前缀的 token 一律不参与 class 模式匹配。
 */
const STATE_MODIFIER_PREFIXES = [
  'has-', 'has_', 'with-', 'with_', 'without-', 'without_', 'no-', 'no_',
] as const;

function isStateModifierToken(token: string): boolean {
  return STATE_MODIFIER_PREFIXES.some((prefix) => token.startsWith(prefix));
}

function matchesSkipClass(token: string, pattern: string): boolean {
  if (isStateModifierToken(token)) return false;
  return (
    token === pattern ||
    token.startsWith(pattern + '-') ||
    token.startsWith(pattern + '_') ||
    token.endsWith('-' + pattern) ||
    token.endsWith('_' + pattern)
  );
}

/**
 * 噪声类元素文本长度安全阀：超过此长度的元素不视为噪声，防误杀长 FAQ。
 *
 * webclaw 借鉴：cookie/consent/footer 等噪声类元素若 textContent > 5000 字符，
 * 很可能是长 FAQ / 长隐私政策正文 / 长评论，不应被整棵跳过。
 *
 * 回归 case: #cookiesModal (Bootstrap modal 含 cookie policy tabs) 有 ~50k
 * 字符文本，因 class 含 "cookie" 被跳过，但它实际是页面正文。
 */
const NOISE_TEXT_SAFE_VALVE = 5000;

/**
 * 检查元素是否因当前文本长度而豁免噪声判定。
 * 不跨扫描缓存：SPA 可能复用同一节点并替换文本。
 */
function isNoiseSafeValve(el: Element): boolean {
  return (el.textContent || '').length > NOISE_TEXT_SAFE_VALVE;
}

/**
 * 是否因 class 命中 SKIP_CLASS_PATTERNS 而应跳过 (整棵子树拒绝)。
 * 跨站通用: 广告 / cookie / 推荐 / 弹窗 / 导航 等。
 *
 * 安全阀：若元素 textContent > 5000 字符，即使 class 命中噪声模式也不跳过，
 * 防止误杀长 FAQ / 长隐私政策等正文内容。
 */
export function shouldSkipByClass(
  el: Element,
  patternExceptions: readonly string[] = [],
): boolean {
  const tokens = tokenizeClass(el);
  if (tokens.length === 0) return false;
  for (const token of tokens) {
    for (const pattern of SKIP_CLASS_PATTERNS) {
      // 站点级豁免只跳过指定的通用模式，不改变其它噪声规则。
      if (patternExceptions.includes(pattern)) continue;
      if (matchesSkipClass(token, pattern)) {
        // 安全阀：噪声类元素若 text > 5000 字符则不视为噪声
        if (isNoiseSafeValve(el)) return false;
        return true;
      }
    }
  }
  return false;
}

/**
 * 节点分类（ADR-001 P0）：显式区分「节点自身是噪声」与「节点子树该被剪掉」
 * 两个语义，避免把结构性内容容器（article / main）当噪声整棵剪枝。
 *
 * - nodeNoise: 节点自身命中噪声模式（class / 站点规则）。
 * - structuralContainer: 节点是否为结构性内容容器（article / main）。
 *   这类容器即使自身 class 命中噪声 token，也不应被整棵剪枝——
 *   例如 404media.co 的 <article class="... has-sidebar">，命中 "sidebar"
 *   但它是正文根，必须下钻提取内部段落。
 * - subtreePrune: 是否应剪掉整棵子树（nodeNoise 且非结构容器）。
 */
export interface NodeClassification {
  nodeNoise: boolean;
  structuralContainer: boolean;
  subtreePrune: boolean;
}

export function classifyNode(
  el: Element,
  patternExceptions: readonly string[] = [],
  pageUrl?: string,
): NodeClassification {
  const nodeNoise = shouldSkipByClass(el, patternExceptions) || shouldSkipBySiteRules(el, pageUrl);
  const tag = el.tagName.toLowerCase();
  const structuralContainer = tag === 'article' || tag === 'main';
  return {
    nodeNoise,
    structuralContainer,
    subtreePrune: nodeNoise && !structuralContainer,
  };
}

/**
 * 是否为元数据容器 (作者 / 日期 / 分类 / byline)。
 * 用**整词分割**匹配,不是子串——避免误伤 "metadata-block" / "authorship"。
 * 命中后整棵子树拒绝,避免误翻人名 / 日期格式 / 分类标签。
 */
export function isMetadataClass(el: Element): boolean {
  const tokens = tokenizeClass(el);
  if (tokens.length === 0) return false;
  // 整词分割: "post-meta-info" → ['post', 'meta', 'info']
  // 但我们的 tokens 已经是按空格切的,对 '-' '_' 分隔需要二次拆分
  for (const token of tokens) {
    for (const sub of token.split(/[_\-]+/)) {
      if (METADATA_TOKENS.has(sub)) return true;
    }
  }
  return false;
}

/**
 * 元素是否同时拥有内容容器 token (post/content/article/story/entry/rich)。
 *
 * WordPress 等CMS 会在正文容器上叠加 category-* / tag-* 等 metadata class
 * (如 <section class="post__content category-ai-and-ml">)。
 * 当元素同时命中 metadata 和 content token 时, 它是正文容器, 不应被拒绝。
 */
export function hasContentTokens(el: Element): boolean {
  const tokens = tokenizeClass(el);
  if (tokens.length === 0) return false;
  for (const token of tokens) {
    for (const sub of token.split(/[_\-]+/)) {
      if (CONTENT_TOKENS.has(sub)) return true;
    }
  }
  return false;
}

// =============================================================================
// Site-specific 规则
// =============================================================================

/**
 * 站点特殊规则 (src/rules/): 命中后整棵子树拒绝。
 * 通过 CSS selector 匹配,允许站点级更复杂的命中 (e.g. 复合选择器)。
 */
export function shouldSkipBySiteRules(el: Element, pageUrl?: string): boolean {
  const rule = getSiteRule(pageUrl);
  if (!rule?.skipSelectors) return false;

  for (const selector of rule.skipSelectors) {
    if (el.closest(selector)) return true;
  }
  return false;
}

/**
 * 站点规则里影响 walker 行为的两个开关，一次取齐（避免每个节点多次读缓存）。
 *
 * `excludeFromText` 是**文本剔除**选择器：`shouldSkipBySiteRules` 只阻止 walker
 * **遍历**（不产生独立块），但 `el.textContent` 仍会把被跳过子树的文字算进来。
 * 见 `SiteRule.excludeFromTextSelectors` 的注释（GitHub 行内 <code> 反例）。
 *
 * `translateTables` 是**表格放行**开关：SKIP_SET 会剪掉整棵 table 子树，
 * 对用 table 做整页布局的站点（Hacker News）等于整页零块。
 */
export interface SiteWalkOptions {
  /** 当前抽取任务 URL，确保所有站点判定使用同一上下文。 */
  pageUrl: string;
  /** 抽取块文本时需剔除的选择器；undefined = 走 textContent 快路径（默认）。 */
  excludeFromText: readonly string[] | undefined;
  /** 是否放行 SKIP_SET 里的 <table> 系标签。 */
  translateTables: boolean;
  /** 针对特定站点，声明通用噪声类名模式的豁免项。 */
  skipClassPatternExceptions: readonly string[] | undefined;
}

/** 无站点规则时关闭所有站点专属行为，保持历史默认值。 */
const DEFAULT_SITE_WALK_OPTIONS: Omit<SiteWalkOptions, 'pageUrl'> = {
  excludeFromText: undefined,
  translateTables: false,
  skipClassPatternExceptions: undefined,
};

export function getSiteWalkOptions(pageUrl?: string): SiteWalkOptions {
  const currentUrl = pageUrl ?? (typeof window !== 'undefined' ? window.location.href : '');
  const rule = getSiteRule(currentUrl);
  if (!rule) return { ...DEFAULT_SITE_WALK_OPTIONS, pageUrl: currentUrl };

  const exclude = rule.excludeFromTextSelectors;
  const exceptions = rule.skipClassPatternExceptions;
  return {
    pageUrl: currentUrl,
    excludeFromText: exclude && exclude.length > 0 ? exclude : undefined,
    translateTables: rule.translateTables === true,
    skipClassPatternExceptions: exceptions && exceptions.length > 0 ? exceptions : undefined,
  };
}

// =============================================================================
// 元素可见性
// =============================================================================

/**
 * 是否隐藏 (display: none / visibility: hidden / hidden 属性 / aria-hidden=true)。
 *
 * ⚠️ 性能: 原实现走父链 + getComputedStyle, 大型页面 (~1000 节点 × 15 深)
 * 触发 ~15000 次 layout。优化后只检查 el 自身 (cheap attributes + inline style
 * + 单次 getComputedStyle)。理由:
 *   1. 父链上 hidden 的元素, 它的子元素会被 rejectedCache 拦截, walker
 *      根本不会访问到——所以"父隐藏子"的情况不会浪费检查。
 *   2. display:none 几乎总在 inline style 或顶层 modal/popover 容器上,
 *      极少需要沿父链回溯。
 *   3. 如果实测有漏网, 可以升级为带 memoization 的实现 (WeakSet 已查过 visible
 *      的元素跳过 computed style 查), 见 _elementVisibilityMemo。
 */
export function isElementHidden(el: Element): boolean {
  // 每次扫描都读取当前状态；SPA 可能复用节点并改变隐藏属性或样式。

  // Cheap: 显式属性
  if (el.hasAttribute('hidden')) return true;
  if (el.getAttribute('aria-hidden') === 'true') return true;

  // Cheap: inline style
  if (el instanceof HTMLElement) {
    const s = el.style;
    if (s.display === 'none' || s.visibility === 'hidden') return true;
  }

  // 兜底: getComputedStyle (会触发 layout, 谨慎使用)
  if (el instanceof HTMLElement) {
    try {
      const computed = window.getComputedStyle(el);
      if (computed.display === 'none' || computed.visibility === 'hidden') {
        return true;
      }
    } catch {
      // jsdom 等无 layout 环境, 静默忽略
    }
  }

  return false;
}

// =============================================================================
// 命名空间
// =============================================================================

/**
 * 是否在非 HTML 命名空间 (SVG, MathML)。
 * 翻译 SVG <text> 元素很危险 (可能破坏图表); 整棵拒绝。
 */
export function isNonHTMLNamespace(el: Element): boolean {
  return el.namespaceURI !== null && el.namespaceURI !== XHTML_NAMESPACE;
}

// =============================================================================
// 文本有效性
// =============================================================================

/**
 * 规整块文本：去掉首尾的空白 + 零宽 / 不可见格式字符。
 *
 * 这是块文本的**唯一出口**（`getBlockText`、headingPath、服务端的
 * `extractBlocksFromMarkedHtml` 都走它），因此 `trim()` 的语义在这里被扩展为
 * 「连不可见格式字符一起去掉」，见 `PATTERNS.INVISIBLE_EDGE` 的注释。
 *
 * 为什么在这里做是安全的：块文本只用于「送给模型 / 去重 / token 估算 / 报告」，
 * **从不用于回填渲染** —— 回填走 DOM 节点（`applyBlockTranslation` 搬移原有子节点），
 * 所以规整文本不会影响页面渲染。
 *
 * 幂等：对已规整的文本再调一次结果不变。
 */
export function normalizeBlockText(text: string): string {
  return text.replace(PATTERNS.INVISIBLE_EDGE, '');
}

/**
 * 文本是否值得翻译。
 *   - 长度在 [MIN_TEXT_LENGTH, MAX_TEXT_LENGTH) 之间
 *   - 不是全大写短 UI 文本 / 纯数字 / 元组列表 / base64 块
 *   - 不匹配站点规则的 skipTextPatterns
 *
 * 调用方应传入 `normalizeBlockText()` 规整后的文本（或 `getBlockText()` 的返回值），
 * 否则首尾的零宽字符会被算进长度。
 */
export function isValidText(text: string | undefined | null, pageUrl?: string): boolean {
  if (!text) return false;

  const trimmed = text.trim();
  if (trimmed.length < MIN_TEXT_LENGTH || trimmed.length >= MAX_TEXT_LENGTH) {
    return false;
  }

  // 全大写短 UI 文本: 翻译 "EMAIL" → "电子邮件" 反而破坏表单语义
  if (
    trimmed.length < 25 &&
    PATTERNS.UI_TEXT.test(trimmed) &&
    !PATTERNS.DIGIT_SPACE.test(trimmed)
  ) {
    return false;
  }

  // 误抓的元组列表 / base64 块
  const tupleMatches = trimmed.match(PATTERNS.TUPLE);
  if (tupleMatches && tupleMatches.length >= 8) return false;
  if (PATTERNS.BASE64.test(trimmed)) return false;

  // 站点特殊文本规则 (e.g. Reddit 的 Sentry chunk 列表)
  const rule = getSiteRule(pageUrl);
  if (rule?.skipTextPatterns) {
    for (const pattern of rule.skipTextPatterns) {
      try {
        if (new RegExp(pattern, 'i').test(trimmed)) return false;
      } catch {
        // 无效正则静默忽略,不 crash 整个 extraction
      }
    }
  }

  return true;
}

// =============================================================================
// 上下文判定 (parent chain / child walk)
// =============================================================================

/**
 * 元素是否在文章容器内 (<article> 标签 / role=article / role=main /
 * 常见文章类名)。仅在 INLINE_SET 元素上调用 (判断 span/a/em 是否值得抓)。
 */
export function isInsideArticle(el: Element): boolean {
  let current: Element | null = el;
  while (current) {
    const tag = current.tagName.toLowerCase();
    if (tag === 'article') return true;

    const role = current.getAttribute('role');
    if (role === 'article' || role === 'main') return true;

    // 常见文章容器类名
    const tokens = tokenizeClass(current);
    for (const token of tokens) {
      for (const pattern of ARTICLE_CONTAINER_CLASS_PATTERNS) {
        if (matchesSkipClass(token, pattern)) return true;
      }
    }

    current = current.parentElement;
  }
  return false;
}

// =============================================================================
// 段落类容器判定（用于把站点特定的 div 当作 <p> 同级处理）
// =============================================================================

const PARAGRAPH_LIKE_CLASS_PATTERNS: readonly string[] = [
  // X (Twitter) 长文使用 Draft.js 渲染，段落是 <div class="public-DraftStyleDefault-block">。
  // 这些 div 内部可能混有 <span> 和包裹 <a> 的 inline div，walker 会把它当成容器跳过，
  // 导致一段正文被拆成多个 inline 块。把它们识别为段落类容器后可整体抓取。
  'public-draftstyledefault-block',
  // AWS Builder Center 等站点用 Slate 渲染只读正文：段落是 <div class="slate-p">
  // 且文本全部落在嵌套 <span data-slate-node="text"> 中。它不是 <p>，又没有任何
  // 直接文本子节点，walker 的 acceptNode 会接受、grabNode 却因 hasDirectText=false
  // 拒绝，导致整个段落漏译。按段落类容器处理后可整体抓取，内部 inline 不再拆碎。
  'slate-p',
];

/**
 * 显式声明「我是一个段落」的属性标记 (属性名 → 属性值)。
 *
 * Mintlify 系文档站 (docs.langchain.com 等) 把 Markdown 段落渲染成
 * `<span data-as="p">` 而不是 `<p>`，外层套 `<div class="mdx-content">`。
 * 这些 span 落在 INLINE_SET 里，只有在「article 内且无块级父」时才可能被单独抓；
 * 而文档站正文根通常是 `<main>`，没有 <article> 语义，isInsideArticle 返回 false
 * → 整页正文段落被丢弃，只剩标题被翻译。
 * （典型症状：标题变中文、正文仍是英文。）
 *
 * `data-as="p"` 是框架给出的显式段落声明，按它识别既精确又不必写域名级站点规则；
 * 同时它会成为 hasBlockLevelParent 的边界，避免段落内部的 <a>/<code>/<strong>
 * 被拆成碎片块。
 */
const PARAGRAPH_LIKE_ATTRS: readonly (readonly [string, string])[] = [
  ['data-as', 'p'],
];

/**
 * 元素是否被声明为段落级块。
 *
 * 三个来源，按「越显式越优先」排列：
 *   1. 站点规则 `blockSelectors`（站点自己声明的整块容器，如 HN `.commtext`）
 *   2. 框架属性标记 `PARAGRAPH_LIKE_ATTRS`（如 Mintlify 的 `data-as="p"`）
 *   3. 站点/框架特定的段落类 class（如 X 长文的 Draft.js 段落）
 *
 * 判定为真有两个后果（都在 walker 里）：
 *   - acceptNode / grabNode 把它整体当作一个翻译块（内部不再拆碎片）
 *   - hasBlockLevelParent 把它视为块级父边界
 */
export function isParagraphLikeElement(el: Element, pageUrl?: string): boolean {
  const rule = getSiteRule(pageUrl);
  if (rule?.blockSelectors) {
    for (const selector of rule.blockSelectors) {
      try {
        if (el.matches(selector)) return true;
      } catch {
        // 无效选择器：忽略，宁可少抓也不要让抽取崩掉
      }
    }
  }
  for (const [name, value] of PARAGRAPH_LIKE_ATTRS) {
    if (el.getAttribute(name) === value) return true;
  }
  const cls = (el.getAttribute('class') || '').toLowerCase();
  for (const pattern of PARAGRAPH_LIKE_CLASS_PATTERNS) {
    if (cls.includes(pattern)) return true;
  }
  return false;
}

/**
 * 元素是否有 DIRECT_SET 或段落类容器父 (p/li/dd/blockquote/... / public-DraftStyleDefault-block)。
 * 用在 INLINE_SET 元素上: 如果外层已是块级,内联不单独抓 (会碎片化句子);
 * 如果只在 inline 容器里 (e.g. <span class="highlight">单独成段</span>),可单独抓。
 */
export function hasBlockLevelParent(el: Element, pageUrl?: string): boolean {
  let current: Element | null = el.parentElement;
  while (current) {
    const tag = current.tagName.toLowerCase();
    if (DIRECT_SET.has(tag)) return true;
    // 站点特定的段落类 div (如 X 长文的 Draft.js 段落) 也视为块级父,
    // 避免其内部 <span>/<a> 碎片被单独提取。
    if (isParagraphLikeElement(current, pageUrl)) return true;
    if (tag === 'body' || tag === 'html') return false;
    current = current.parentElement;
  }
  return false;
}

// =============================================================================
// 子树结构分析
// =============================================================================

export interface ChildClassification {
  /** 是否有直接文本子节点 (非空)。 */
  hasDirectText: boolean;
  /** 是否有非 INLINE_SET 的子元素。 */
  hasNonInlineChild: boolean;
  /** 是否有非空子元素。 */
  hasNonEmptyElement: boolean;
  /** 是否所有子元素都在 INLINE_SET。 */
  hasOnlyInlineChildren: boolean;
}

/**
 * 把一个非块级元素分类成"容器"或"内联文本":
 *   - hasDirectText=true + hasOnlyInlineChildren=true → 当作翻译块
 *   - hasNonInlineChild=true → 容器,跳过 (子树会被独立处理)
 *   - 都没有 → 空容器,跳过
 */
export function classifyChildren(el: Element): ChildClassification {
  let hasDirectText = false;
  let hasNonEmptyElement = false;
  let hasOnlyInlineChildren = true;

  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE && child.textContent?.trim()) {
      hasDirectText = true;
      continue;
    }
    if (child.nodeType !== Node.ELEMENT_NODE) continue;

    const childEl = child as Element;
    if (childEl.textContent?.trim()) {
      hasNonEmptyElement = true;
    }
    if (!DIRECT_SET.has(childEl.tagName.toLowerCase()) &&
        !INLINE_SET.has(childEl.tagName.toLowerCase())) {
      hasOnlyInlineChildren = false;
    }
  }

  return {
    hasDirectText,
    hasNonInlineChild: !hasOnlyInlineChildren,
    hasNonEmptyElement,
    hasOnlyInlineChildren,
  };
}

// =============================================================================
// 杂项
// =============================================================================

/** 元素是否处于可编辑状态 (contenteditable / isContentEditable)。
 *
 * 注意：部分 DOM 实现会把 contenteditable="false" 的 isContentEditable 误判为 true，
 * 导致 X (Twitter) 长文等只读 Draft.js 编辑器内容被整棵跳过。因此以显式属性值优先判断。
 */
export function isContentEditable(el: Element): boolean {
  const attr = el.getAttribute('contenteditable');
  if (attr === 'false') return false;
  if (attr === 'true' || attr === '') return true;
  return !!(el as HTMLElement).isContentEditable;
}

/** 元素是否被自身标记 "不要翻译" (fanyi-bilingual-block) 或 "notranslate"。 */
export function hasTranslateBlockClass(el: Element): boolean {
  return (
    el.classList.contains('fanyi-bilingual-block') ||
    el.classList.contains('notranslate')
  );
}

// =============================================================================
// 动态噪声检测 (DOM / Style 特征)
// =============================================================================
//
// 第三方脚本动态插入的节点往往没有固定 class,这里用 style/文本/尺寸做启发式判断。
// 这些检查相对 expensive,因此:
//   1. 只在大容器标签上调用 (DYNAMIC_NOISE_CONTAINER_TAGS)
//   2. 用 WeakSet 缓存结果,同一元素不会重复计算
//   3. 放在 walker 的 class/站点规则检查之后,优先用廉价规则过滤

/**
 * 是否因文本内容命中 Cookie Banner / Consent 弹窗关键词。
 * 命中后整棵子树拒绝；不缓存正向命中，因为 SPA 可能复用节点并替换文本。
 */
export function isCookieBannerByText(el: Element): boolean {

  const tag = el.tagName.toLowerCase();
  if (!DYNAMIC_NOISE_CONTAINER_TAGS.has(tag)) return false;

  // 只检查直接文本子节点,不深入子树——子树会在 walker 中也被逐个访问,
  // 命中后通过 rejectedCache 连坐拒绝,避免 O(n^2) 重复扫描。
  const directText = Array.from(el.childNodes)
    .filter((n): n is Text => n.nodeType === Node.TEXT_NODE)
    .map(n => n.textContent || '')
    .join(' ')
    .toLowerCase();

  const matched = Array.from(COOKIE_BANNER_TEXT_PATTERNS).some(p => directText.includes(p));
  if (matched) {
    return true;
  }
  return false;
}

/**
 * 是否因固定 / sticky 定位 + 高 z-index + 大面积覆盖视口而被判定为 Popup / Modal。
 * 命中后整棵子树拒绝,避免翻译 Newsletter 订阅框、登录弹窗、促销浮层等。
 */
export function isPopupByStyle(el: Element): boolean {
  if (!(el instanceof HTMLElement)) return false;

  const tag = el.tagName.toLowerCase();
  if (!DYNAMIC_NOISE_CONTAINER_TAGS.has(tag)) return false;

  try {
    const style = window.getComputedStyle(el);
    if (style.position !== 'fixed' && style.position !== 'sticky') return false;

    const zIndex = parseInt(style.zIndex || '0', 10);
    if (Number.isNaN(zIndex) || zIndex < POPUP_STYLE_DETECTION.MIN_Z_INDEX) return false;

    const rect = el.getBoundingClientRect();
    const area = rect.width * rect.height;
    if (area < POPUP_STYLE_DETECTION.MIN_AREA_PX) return false;

    const viewportArea = window.innerWidth * window.innerHeight;
    if (viewportArea <= 0) return false;

    const coverRatio = area / viewportArea;
    if (coverRatio < POPUP_STYLE_DETECTION.MIN_VIEWPORT_COVER_RATIO) return false;

    return true;
  } catch {
    // jsdom 等无 layout 环境,静默忽略
    return false;
  }
}

/**
 * 是否因尺寸匹配标准广告位而被判定为广告容器。
 * 命中后整棵子树拒绝。
 */
export function isAdBySize(el: Element): boolean {
  if (!(el instanceof HTMLElement)) return false;

  const tag = el.tagName.toLowerCase();
  if (!DYNAMIC_NOISE_CONTAINER_TAGS.has(tag) && tag !== 'iframe') return false;

  // 尺寸只是广告位的必要条件，不是充分条件：正文容器也可能恰好落在标准广告
  // 尺寸上（HN 的 div.comment 在桌面端约 469×61，正好命中 468×60 ±5px，导致
  // 整条评论被当广告整棵拒绝、漏译）。已有正文文本的容器一律不按尺寸判广告；
  // 真正的广告位通常是空容器 / 只有图片或 iframe 的外壳。
  if ((el.textContent || '').trim().length >= 20) return false;

  try {
    const rect = el.getBoundingClientRect();
    for (const [w, h] of AD_SIZE_PATTERNS) {
      if (Math.abs(rect.width - w) <= 5 && Math.abs(rect.height - h) <= 5) {
        return true;
      }
    }
  } catch {
    // jsdom 等无 layout 环境,静默忽略
  }
  return false;
}

/**
 * 广告 iframe: 通过 src 匹配常见广告/追踪域名。
 * 命中后整棵子树拒绝。
 */
export function isAdIframe(el: Element): boolean {
  if (el.tagName.toLowerCase() !== 'iframe') return false;
  const src = ((el as HTMLIFrameElement).src || '').toLowerCase();
  return Array.from(AD_IFRAME_PATTERNS).some(p => src.includes(p));
}

// =============================================================================
// 低优先级 / Overlay 元素标记
// =============================================================================
//
// 这些元素 walker 会拒绝翻译，但保留在 DOM 中。通过 data 属性标记后，
// 注入的 CSS 可以对它们进行视觉弱化或完全隐藏，让阅读注意力集中在正文上。

const LOW_PRIORITY_SELECTORS = [
  // 语义标签（含 heading 的 header 除外，由调用方判断）
  { tag: 'nav' },
  { tag: 'footer' },
  { tag: 'aside' },

  // 广告 / 推广
  // ≤6 字符模式用 \b 词边界，防止 "promo" 误伤 "promontory"
  { classPattern: /\bad\b|banner|sponsor|\bpromo\b|affiliate|advert/i },
  { idPattern: /\bad\b|banner|sponsor|\bpromo\b|advert/i },

  // 社交分享 / 评论 / 相关推荐
  // ≤6 字符模式用 \b 词边界，防止 "share" 误伤 "shareholder"、"social" 误伤 "socialism"
  { classPattern: /\bshare\b|\bsocial\b|comment|related|recommend|sidebar/i },
  { idPattern: /\bshare\b|\bsocial\b|comment|related|recommend|sidebar/i },

  // 站点级 chrome（非文章内容）
  // ≤6 字符模式用 \b 词边界
  { classPattern: /\bnavbar\b|site-nav|global-nav|\btopbar\b|subscribe|newsletter|\bcookie\b|\bconsent\b/i },
  { idPattern: /\bnavbar\b|site-nav|global-nav|\btopbar\b|subscribe|newsletter|\bcookie\b|\bconsent\b/i },
  { tag: 'form', classPattern: /subscribe|newsletter/i },
];

const OVERLAY_PATTERNS = [
  // Cookie / GDPR / 隐私同意
  // ≤6 字符模式用 \b 词边界，防止 "gdpr" 误伤 "gdpr-doc"
  { classPattern: /\bcookie\b|\bconsent\b|\bgdpr\b|privacy-banner|cookie-banner/i },
  { idPattern: /\bcookie\b|\bconsent\b|\bgdpr\b|privacy/i },

  // 通用弹窗 / Modal / Overlay
  // ≤6 字符模式用 \b 词边界，防止 "dialog" 误伤 "dialogue"
  { classPattern: /\bpopup\b|\bmodal\b|overlay|\bdialog\b|backdrop|lightbox/i },
  { idPattern: /\bpopup\b|\bmodal\b|overlay|\bdialog\b/i },
  { role: 'dialog' },

  // 明确的订阅营销弹窗。实际访问门禁由 isAccessGateElement 保护，不会被隐藏。
  { classPattern: /subscribe-popup|newsletter-modal/i },

  // 通知类名称必须同时具备弹层语义，不能把 notification-center / subscribers-count
  // 这类正常页面组件当作遮罩。
  { classPattern: /(?:push[-_\s]?notification|browser[-_\s]?notification|notifications?|subscribers?)(?:[-_\s]+[\w-]+){0,2}[-_\s]+(?:popup|modal|overlay|prompt|banner|dialog)(?:$|[-_\s])/i },
  { idPattern: /(?:push[-_\s]?notification|browser[-_\s]?notification|notifications?|subscribers?)(?:[-_\s]+[\w-]+){0,2}[-_\s]+(?:popup|modal|overlay|prompt|banner|dialog)(?:$|[-_\s])/i },
  { role: 'alertdialog' },

  // Poptins 等营销弹窗 / 全屏通知层（poptins.com）。MIT Sloan 等站点集成，
  // 点击翻译后才由页面脚本动态注入（initiatePullPoptinsRequest），会盖住整页
  // 造成"白屏"。其节点 class/id 多为 "poptin*"，或以 iframe(src 含 popt.in) 形式加载。
  { classPattern: /poptin/i },
  { idPattern: /poptin/i },
  {
    tag: 'iframe',
    styleCheck: (el: Element) => {
      const src = (el as HTMLIFrameElement).src || '';
      return /popt\.in/i.test(src);
    },
  },

  // 固定定位的干扰性 banner（顶部/底部 fixed bar）
  {
    tag: 'div',
    styleCheck: (el: Element) => {
      if (!(el instanceof HTMLElement)) return false;
      return isPopupByStyle(el);
    },
  },

  // 表单 action 指向 http://（Mixed Content 来源）。
  // 站点（如 sigarch.org 的 FeedBlitz 订阅表单）可能在运行时被 JS
  // 把 form action 改成 http://，这会触发 Mixed Content 警告且污染
  // 发往服务端的 HTML。这类表单通常是订阅/登录/搜索小部件，不属于正文，
  // 直接隐藏。
  {
    tag: 'form',
    styleCheck: (el: Element) => {
      const action = el.getAttribute('action');
      if (!action) return false;
      return /^http:\/\//i.test(action);
    },
  },
];

function matchSelectorRule(
  el: Element,
  rule: {
    tag?: string;
    classPattern?: RegExp;
    idPattern?: RegExp;
    role?: string;
    styleCheck?: (el: Element) => boolean;
  },
): boolean {
  // tag/role 是前置过滤条件
  if (rule.tag && el.tagName.toLowerCase() !== rule.tag) return false;
  if (rule.role && el.getAttribute('role') !== rule.role) return false;

  // 如果规则只有 tag/role，匹配即命中
  const hasHitCondition = rule.classPattern || rule.idPattern || rule.styleCheck;
  if (!hasHitCondition) return true;

  // 有附加命中条件时，任一条件满足即命中
  if (rule.classPattern) {
    // SVG 元素的 className 是 SVGAnimatedString，需要防御
    const cls = (typeof el.className === 'string' ? el.className : '').toLowerCase();
    if (rule.classPattern.test(cls)) return true;
  }
  if (rule.idPattern) {
    const id = (el.id || '').toLowerCase();
    if (rule.idPattern.test(id)) return true;
  }
  if (rule.styleCheck) {
    // styleCheck 是确定性条件：通过则命中，不通过则此规则不命中
    if (rule.styleCheck(el)) return true;
  }

  return false;
}

/**
 * 是否为低优先级元素（需要视觉弱化但保留 DOM）。
 * 注意：这只是标记建议，最终是否打标记由 walker 在拒绝分支中决定。
 */
export function isLowPriorityElement(el: Element): boolean {
  const tag = el.tagName.toLowerCase();

  // header 含 heading 时不视为低优先级（可能是文章标题区）
  if (tag === 'header') {
    const hasHeading = el.querySelector('h1,h2,h3,h4,h5,h6') !== null;
    if (hasHeading) return false;
  }

  for (const rule of LOW_PRIORITY_SELECTORS) {
    if (matchSelectorRule(el, rule)) return true;
  }
  return false;
}

/**
 * 用户显式开启后，把网站已随页面 HTML 交付、但由客户端脚本遮住的正文视为可翻译内容。
 * 仅影响本扩展的抽取/展示，不改网站账号、cookie 或订阅状态。
 */
let revealRestrictedContentEnabled = false;

export function setRestrictedContentReveal(enabled: boolean): void {
  revealRestrictedContentEnabled = enabled === true;
}

export function isRestrictedContentRevealEnabled(): boolean {
  return revealRestrictedContentEnabled;
}

/**
 * 站点的付费 UI 外壳（弹窗/底栏/内联 barrier），与已交付的正文段落区分。
 * Condé Nast 系站点把内联 barrier 命名为 InContentBarrier / DualInContentBarrier，
 * 类名里没有 paywall；data-testid 也没带 paywall，必须一并识别。
 */
const PAYWALL_UI_PATTERN =
  /paywall[-_]?(?:modal|bar|barrier|inline|gateway|cta)|paywallmodal|paywallbar|paywallbarthin|(?:in[-_]?)?content[-_]?barrier|journey[-_]?unit|full[-_]?barrier|truncation[-_]?message/i;

/**
 * 是否为用户显式要求显示的付费 UI 外壳。仅在 reveal 开关打开时生效。
 */
export function isPaywallUiElement(el: Element): boolean {
  if (!revealRestrictedContentEnabled) return false;
  const className = el.getAttribute('class') || '';
  const id = el.getAttribute('id') || '';
  const testId = el.getAttribute('data-testid') || '';
  return PAYWALL_UI_PATTERN.test(className + ' ' + id + ' ' + testId);
}

/**
 * 去掉站点脚本对已交付正文施加的客户端隐藏样式，让扩展能抽取并展示这些段落。
 * 只处理带 paywall 类且位于文章/正文容器内的段落类节点，不触碰弹窗外壳。
 */
export function revealRestrictedNodes(root: Document | Element): number {
  if (!revealRestrictedContentEnabled) return 0;
  const doc = root instanceof Document ? root : root.ownerDocument;
  if (!doc) return 0;
  const scope: Element = root instanceof Document ? (doc.body || doc.documentElement) : root;
  const nodes = Array.from(scope.querySelectorAll('[class~="paywall"]'));
  let changed = 0;
  for (const el of nodes) {
    if (isPaywallUiElement(el)) continue;
    if (!(el instanceof HTMLElement)) continue;
    const tag = el.tagName.toLowerCase();
    if (!['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'blockquote', 'div', 'hr'].includes(tag)) continue;
    if (el.hasAttribute('hidden')) {
      el.removeAttribute('hidden');
      changed += 1;
    }
    if (!el.hasAttribute('data-fanyi-paywall-body')) {
      el.setAttribute('data-fanyi-paywall-body', 'true');
      changed += 1;
    }
    const style = el.style;
    const before = style.cssText;
    style.removeProperty('display');
    style.removeProperty('visibility');
    style.removeProperty('opacity');
    style.removeProperty('max-height');
    style.removeProperty('overflow');
    style.removeProperty('filter');
    style.removeProperty('mask');
    style.removeProperty('mask-image');
    style.removeProperty('-webkit-mask');
    style.removeProperty('-webkit-mask-image');
    if (style.cssText !== before) changed += 1;
  }
  return changed;
}

/** reveal 模式下由本扩展给付费外壳加的隐藏标记（与 overlay hider 的标记分开）。 */
export const PAYWALL_HIDDEN_ATTR = 'data-fanyi-paywall-hidden';

/**
 * 隐藏付费 UI 外壳。内容脚本启动/开关打开时调用，不必等到翻译开始。
 */
export function hidePaywallShells(root: Document | Element): number {
  if (!revealRestrictedContentEnabled) return 0;
  const doc = root instanceof Document ? root : root.ownerDocument;
  if (!doc) return 0;
  const scope: Element = root instanceof Document ? (doc.body || doc.documentElement) : root;
  let changed = 0;
  const candidates = Array.from(scope.querySelectorAll(
    '[class*="paywall" i], [id*="paywall" i], [class*="barrier" i], [id*="barrier" i],'
    + ' [data-testid*="paywall" i], [data-testid*="barrier" i],'
    + ' [class*="journey-unit" i], [class*="truncation" i]',
  ));
  for (const el of candidates) {
    if (!isPaywallUiElement(el)) continue;
    if (!el.hasAttribute(PAYWALL_HIDDEN_ATTR)) {
      el.setAttribute(PAYWALL_HIDDEN_ATTR, 'true');
      changed += 1;
    }
  }
  return changed;
}

/** 关闭 reveal 时撤销本扩展添加的显示/隐藏标记。 */
export function clearRestrictedContentReveal(root: Document | Element): void {
  const doc = root instanceof Document ? root : root.ownerDocument;
  if (!doc) return;
  const scope: Element = root instanceof Document ? (doc.body || doc.documentElement) : root;
  for (const el of Array.from(scope.querySelectorAll(
    `[${PAYWALL_HIDDEN_ATTR}], [data-fanyi-paywall-body]`,
  ))) {
    el.removeAttribute(PAYWALL_HIDDEN_ATTR);
    el.removeAttribute('data-fanyi-paywall-body');
  }
}

/**
 * 判断节点是否为订阅/付费访问门禁。该判断只用于避免扩展隐藏门禁或从
 * 页面数据岛读取受限正文，不会尝试改变网站的访问状态。
 */
const ACCESS_GATE_PATTERN =
  /(?:^|[^a-z])(?:paywall|metered[-_\s]?(?:access|content)|subscriber[-_\s]?(?:only|popup|modal|gate|required)|members?[-_\s]?(?:only|popup|modal|gate|required)|subscription[-_\s]?(?:gate|wall|required|popup|modal)|premium[-_\s]?(?:gate|content)|content[-_\s]?gate|paid[-_\s]?members?[-_\s]?only)(?:$|[^a-z])/i;

const ACCESS_GATE_VALUES = /^(?:true|1|paid|subscriber|subscribers|member|members|premium|restricted|metered|locked|required)$/i;
const ACCESS_GATE_TEXT_PATTERN =
  /subscribe to (?:continue|read|unlock)|members? only|paid subscribers? only|premium content|subscription required|sign in to (?:continue|read)/i;

export function isAccessGateElement(el: Element, includeContentRoots = false): boolean {
  // 用户显式开启 reveal 时，已随 HTML 交付的正文不再当作访问门禁；只有真正的
  // 付费 UI 外壳仍被排除在正文抽取之外（由 isPaywallUiElement / overlay 处理）。
  if (revealRestrictedContentEnabled) {
    return isPaywallUiElement(el);
  }
  // 文章/页面根节点可以带有 has-paywall、paid-content 等状态类；只要正文已在
  // DOM 中正常呈现，就不应因为根容器的状态类而跳过整篇文章。
  const isContentRoot = el.matches('article, main, [role="main"], [role="article"]');
  if (isContentRoot && !includeContentRoots) return false;

  const className = el.getAttribute('class') || '';
  const id = el.getAttribute('id') || '';
  const semanticAttributes = [
    el.getAttribute('data-testid'),
    el.getAttribute('data-qa'),
    el.getAttribute('aria-label'),
  ].filter((value): value is string => !!value);
  if (ACCESS_GATE_PATTERN.test([className, id, ...semanticAttributes].join(' '))) {
    return true;
  }

  const explicitMarker = ['data-paywall', 'data-gate', 'data-access'].some((name) => {
    const value = el.getAttribute(name)?.trim();
    return !!value && ACCESS_GATE_VALUES.test(value);
  });
  if (explicitMarker) return true;

  // 只有明确的 dialog/modal 容器才读取短文本线索，避免扫描整篇正文并误判。
  const role = el.getAttribute('role');
  const dialogLike =
    role === 'dialog' ||
    role === 'alertdialog' ||
    el.getAttribute('aria-modal') === 'true' ||
    /(?:modal|popup|paywall|subscrib|member|premium)/i.test(className + ' ' + id);
  if (!dialogLike) return false;
  return ACCESS_GATE_TEXT_PATTERN.test((el.textContent || '').slice(0, 800));
}

/**
 * 是否为弹窗 / overlay / cookie banner 等遮挡性元素。
 * 访问门禁不是可清理的营销遮罩，必须由网站保持原样。
 *
 * 注意：article / main 内部的容器即使 class 含 "overlay" 也很可能是
 * 站点 CMS 包装（如 Substack 的 .overlay-zrMCxn），不在此列。
 */
export function isOverlayElement(el: Element): boolean {
  // reveal 模式下，付费 UI 外壳属于可隐藏的遮挡层；即使它嵌在正文容器内也一样。
  if (revealRestrictedContentEnabled && isPaywallUiElement(el)) return true;
  if (isAccessGateElement(el)) return false;
  const inArticle = el.closest('article, main, [role="main"], [role="article"]');
  if (inArticle) return false;

  for (const rule of OVERLAY_PATTERNS) {
    if (matchSelectorRule(el, rule)) return true;
  }
  return false;
}

/** 与 aside 同级出现时，说明它夹在正文流里（而非布局侧栏）的块级标签。 */
const PROSE_FLOW_TAGS = new Set([
  'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'ul', 'ol', 'blockquote', 'pre', 'figure', 'table', 'picture',
]);

/**
 * `<aside>` 是否其实是文章正文的一部分（Key takeaways / TL;DR / 结论卡）。
 *
 * 编辑类站点（cube.dev、多数 Next.js 博客）用 `<aside>` 承载正文内的要点框，
 * 语义上不属于页面 chrome。无条件整棵拒绝会让这些卡片完全不翻译。
 *
 * 判定为正文需同时满足：
 *   1. 不在 nav / footer / dialog 内；
 *   2. 自身 class/id 不命中广告、推荐、分享、侧栏等噪声模式；
 *   3. 处于文章区域（article/main/role，或祖先 class 含 article/post/story/content…）；
 *   4. 夹在正文流中（同级存在 p/h2/ul 等正文块），或自身文本 ≥ 200 字符。
 *
 * 任一不满足则维持原语义（整棵拒绝），避免把真正的侧栏 / 相关阅读当成正文。
 */
export function isContentAside(el: Element): boolean {
  if (el.tagName.toLowerCase() !== 'aside') return false;
  if (el.closest('nav, footer, dialog')) return false;

  // 噪声类名优先否决（跳过纯标签规则：aside 本身必然命中 { tag: 'aside' }）
  for (const rule of LOW_PRIORITY_SELECTORS) {
    if (rule.tag) continue;
    if (matchSelectorRule(el, rule)) return false;
  }

  let inArticleRegion =
    el.closest('article, main, [role="main"], [role="article"]') !== null;
  if (!inArticleRegion) {
    let cur: Element | null = el.parentElement;
    while (cur) {
      if (hasContentTokens(cur)) {
        inArticleRegion = true;
        break;
      }
      cur = cur.parentElement;
    }
  }

  const inProseFlow = Array.from(el.parentElement?.children ?? []).some(
    (sib) => sib !== el && PROSE_FLOW_TAGS.has(sib.tagName.toLowerCase()),
  );

  if (!inArticleRegion && !inProseFlow) return false;

  if (normalizeBlockText(el.textContent ?? '').length >= 200) return true;

  return inProseFlow && el.querySelector('p, li, blockquote, h1, h2, h3, h4, h5, h6') !== null;
}
