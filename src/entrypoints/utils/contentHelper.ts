import {
  extractBlocks,
  isAccessGateElement,
  isOverlayElement,
  isRestrictedContentRevealEnabled,
  revealRestrictedNodes,
  type TextBlock,
} from './blockExtractor';
import { assertUniqueBlockIds } from './blockIdGuard';
import { buildChunks, type Chunk } from './chunkBuilder';
import { detectArticleRoot, type ContentRoot } from './contentDetector';
import { matchSiteRule } from '../../rules';

import { logger } from '../../utils/logger';

// =============================================================================
// 后处理噪声过滤：基于文本特征移除 UI / 媒体播放器 / 工具栏块
// =============================================================================
// 覆盖 class-less 站点（archive.md 等）的内联样式噪声无法被 classifyNode 拦截的问题。
// 保守策略：只移除明确匹配 UI/媒体控制模式的块，不误伤正文。

const NOISE_TEXT_PATTERNS: RegExp[] = [
  // 音频/视频播放器控件
  /^Listen$/i,
  /^\d+ minutes?$/,
  /^\d{1,2}:\d{2}$/,  // "00:00", "58:00"
  /^Loaded:?\s*\d+%?$/i,
  /^Progress:?\s*\d+%?$/i,
  /^(Current |Remaining )Time$/i,
  /^-\d{1,2}:\d{2}$/,  // "-0:00"
  /^Unmute$/i,
  /^Volume:?\s*\d+%?$/i,
  // 视频嵌入
  /^Video From /i,
  /^The live event has ended/i,
  // 卡通/图片工具
  /^Cartoon by\s+/i,
  /^Copy link to (cartoon|image)/i,
  /^Link copied$/i,
  /^Open cartoon gallery/i,
  /^Shop$/i,
  // 页面工具按钮
  /^Save this story$/i,
  // 摄影署名（非正文）
  /^Photographs by .+ for The New Yorker$/i,
  // 纯空白块（仅含空格/换行）
  /^[\s\n\r\t]*$/,
];

/** 单个块是否命中噪声模式。 */
function isNoiseBlock(block: TextBlock): boolean {
  const text = block.text.trim();
  if (text.length === 0) return true;
  for (const pattern of NOISE_TEXT_PATTERNS) {
    if (pattern.test(text)) return true;
  }
  return false;
}

/**
 * 从提取结果中移除基于文本特征的噪声块。
 * 返回 [filteredBlocks, removedCount]。
 */
function filterNoiseBlocks(blocks: TextBlock[]): [TextBlock[], TextBlock[]] {
  const kept: TextBlock[] = [];
  const removed: TextBlock[] = [];

  for (const block of blocks) {
    if (isNoiseBlock(block)) {
      removed.push(block);
    } else {
      kept.push(block);
    }
  }

  if (removed.length > 0) {
    logger.debug(
      `[ContentHelper] Noise filter: removed ${removed.length}/${blocks.length + removed.length} blocks`,
    );
  }

  return [kept, removed];
}
// 优先级：先 class 后标签，先更具体的子容器再更通用的包裹元素。
// 像 bankingdive.com 把 <article> 用作整页 wrapper、正文放在
// .article-body 的站点，会直接定位到 .article-body。HBR 这种把整篇
// 装在 <article> 内的站点仍然走 <article>。
const ARTICLE_SELECTORS = [
  '.article-body',
  '.article-content',
  '.article-text',
  '.story-body',
  '.story-content',
  '.u-rich-text-blog',        // Webflow blog rich text (claude.com)
  '.rich-text',               // Generic rich text wrapper
  '.blog-content',            // Ghost CMS
  '.post-content',            // Common blog CMS (Jane Street, Hugo, Jekyll)
  '.post__content',           // Ghost/WordPress BEM (404media.co, github.blog)
  '.entry-content',           // WordPress
  '.page-content',
  'article',
  '[role="article"]',
  '[role="main"]',
  'main',
  '.main-content',
  '.content-body',
];

/**
 * 对于 bankingdive.com 这类把 <article> 当作整页 wrapper 的站点，
 * 直接用 <article> 会把页眉（h1、导语、分享菜单、署名、图片说明）
 * 和正文混在一起进同一个 chunk：模型拿到一份头重脚轻的输入，往
 * 往往正文翻译甚至直接截断。
 *
 * 策略：优先 .article-body 等具体容器，但当具体容器**外层是
 * <article> 且 <article> 里有不在该容器内的 h1/h2 标题**时，向上
 * 扩展到 <article>（TreeWalker 会一并遍历到 .first-page-pdf 里的 h1）。
 *
 * 校验：仅当 <article> 内**不在**该容器内、且有非空文本的 h1/h2
 * 才扩展。空标题（<h1></h1> 或全空格/装饰性 svg）不触发扩展，
 * 避免无谓把整页包装带回来。
 */
function hasValidHeadingOutside(
  container: Element,
  ancestor: Element
): Element | null {
  const headings = ancestor.querySelectorAll('h1, h2');
  for (const h of Array.from(headings)) {
    if (container.contains(h)) continue;
    const text = (h.textContent || '').trim();
    if (text.length < 4) continue;
    return h;
  }
  return null;
}

function refineArticleRoot(candidate: Element): Element {
  const SPECIFIC_SELECTORS = [
    '.article-body',
    '.article-content',
    '.article-text',
    '.story-body',
    '.story-content',
    '.post-content',            // Jane Street, Hugo, Jekyll
    '.post__content',           // Ghost/WordPress BEM (404media.co, github.blog)
  ];

  if (SPECIFIC_SELECTORS.some((sel) => candidate.matches?.(sel))) {
    // candidate 已经是具体内容容器。如果它的祖先是 <article> 且
    // article 里有 h1/h2 标题不在 candidate 内，向上扩展到 <article>。
    const articleAncestor = candidate.closest('article');
    if (articleAncestor && articleAncestor !== candidate) {
      const heading = hasValidHeadingOutside(candidate, articleAncestor);
      if (heading) {
        logger.debug(
          '[ContentHelper] Bumping root up to <article> to capture heading:',
          heading.textContent?.slice(0, 40)
        );
        return articleAncestor;
      }
    }
    return candidate;
  }

  for (const sel of SPECIFIC_SELECTORS) {
    const inner = candidate.querySelector(sel);
    if (inner && candidate.contains(inner)) {
      // candidate 是 <article> 时：如果它本身含有效 h1/h2 标题而
      // inner 不含（典型：标题在 .first-page-pdf，正文在 .article-body），
      // 保留 candidate（<article>）并依赖 SKIP_CLASS_PATTERNS 过滤
      // 噪声；否则下钻到 inner。
      if (candidate.tagName.toLowerCase() === 'article') {
        const heading = hasValidHeadingOutside(inner, candidate);
        if (heading) {
          logger.debug(
            '[ContentHelper] Keeping outer <article> to preserve heading outside inner body:',
            heading.textContent?.slice(0, 40)
          );
          return candidate;
        }
      }
      logger.debug('[ContentHelper] Refining article root to inner:', sel);
      return inner;
    }
  }
  return candidate;
}

function hasMeaningfulContent(el: Element): boolean {
  // 过滤掉空的占位容器（如 Microsoft TechCommunity 里第一个 <article>
  // 是 CustomComponent_lia-article__sQ7z4 这类无正文的包装）。
  const text = (el.textContent || '').trim();
  return text.length > 0;
}

/**
 * 穿透纯包装层：当 parent 的文本和 child 相同（parent 只是 wrapper）时向上穿。
 * 不负责"hero/content 是否同一篇文章"等业务判断 —— 那是 chooseBestRoot 的事。
 *
 * 保留 nav/footer/header 等 class 的守卫：这些不是 wrapper，遇到就停。
 */
function expandWrappers(el: Element): Element {
  let current: Element = el;
  const MAX_UP = 6;
  for (let i = 0; i < MAX_UP; i++) {
    const parent = current.parentElement;
    if (!parent) break;

    const tag = parent.tagName.toLowerCase();
    if (tag === 'body' || tag === 'html') break;

    const classes = `${parent.className || ''} ${parent.id || ''}`;
    if (/nav|menu|sidebar|footer|header|comment|widget/i.test(classes)) break;

    const parentLen = (parent.textContent || '').trim().length;
    const currentLen = (current.textContent || '').trim().length;

    // 纯包装层（文本相同），穿过它继续向上
    if (parentLen <= currentLen) {
      current = parent;
      continue;
    }
    break;
  }
  return current;
}

// =============================================================================
// ArticleRootScorer —— 基于启发式评分的根节点选择
// =============================================================================
//
// 把"hero 和正文是否同一篇文章""parent 是否比 candidate 更适合做根"等判断
// 从 ad-hoc 规则（expandIfFragmented 的兄弟文本检测）改为统一的评分函数。
// chooseBestRoot 对 candidate / parent / grandParent 三层评分，选最高分。
// 随着评分因子积累，绝大多数博客（Webflow / WordPress / Ghost / Medium /
// Hugo / Substack / OpenAI / Anthropic / Cloudflare）都能通过统一逻辑识别，
// 无需为每个站点写 site rule。

interface RootScore {
  score: number;
  reasons: string[];
}

const scoreCache = new WeakMap<Element, RootScore>();

/**
 * 对一个候选容器评分。评分不是黑盒：reasons 记录每个因子的贡献，
 * 日志一眼看出为什么选了/没选这个节点。
 */
function scoreArticleContainer(container: Element): RootScore {
  const cached = scoreCache.get(container);
  if (cached) return cached;

  let score = 0;
  const reasons: string[] = [];

  // 1) h1：单 h1 是文章标志，多 h1 可能是列表页
  const h1Count = container.querySelectorAll('h1').length;
  if (h1Count === 1) {
    score += 20;
    reasons.push('+20 single h1');
  } else if (h1Count > 1) {
    score -= 10;
    reasons.push(`-10 multiple h1 (${h1Count})`);
  }

  // 2) h2 >= 2：说明有多个小节，像正文
  const h2Count = container.querySelectorAll('h2').length;
  if (h2Count >= 2) {
    score += 10;
    reasons.push(`+10 sections (h2=${h2Count})`);
  }

  // 3) 正文长度：800 字 +1，8000 字 +10，24000 字 +30（封顶）
  const textLength = (container.textContent ?? '').trim().length;
  const textScore = Math.min(30, textLength / 800);
  score += textScore;
  reasons.push(`+${textScore.toFixed(1)} text length (${textLength})`);

  // 4) 段落数：越多越像正文（封顶 20）
  const pCount = container.querySelectorAll('p').length;
  const pScore = Math.min(20, pCount);
  score += pScore;
  reasons.push(`+${pScore} paragraphs (${pCount})`);

  // 5) 图片：博客一般都有图（封顶 5）
  const figures = container.querySelectorAll('img, figure').length;
  const figScore = Math.min(5, figures);
  score += figScore;
  reasons.push(`+${figScore} images (${figures})`);

  // 6) 作者署名
  const author = container.querySelector(
    '[rel=author], .author, .byline, [class*=author]',
  );
  if (author) {
    score += 8;
    reasons.push('+8 author');
  }

  // 7) 发布时间
  const time = container.querySelector('time, [class*=date], [class*=publish]');
  if (time) {
    score += 6;
    reasons.push('+6 time');
  }

  // 8) 导航类元素扣分（nav/menu/sidebar/footer/header）
  const navCount = container.querySelectorAll(
    'nav, .menu, .sidebar, footer, header',
  ).length;
  if (navCount > 0) {
    const penalty = navCount * 8;
    score -= penalty;
    reasons.push(`-${penalty} nav elements (${navCount})`);
  }

  // 9) 按钮过多：CTA 页面特征
  const buttons = container.querySelectorAll('button, a.btn').length;
  if (buttons > 10) {
    score -= 15;
    reasons.push(`-15 too many buttons (${buttons})`);
  }

  // 10) 相关推荐区域扣分
  const related = container.querySelector('[class*=related], [class*=recommend]');
  if (related) {
    score -= 8;
    reasons.push('-8 related/recommend section');
  }

  // 11) 列表项过多：可能是导航/目录页
  const liCount = container.querySelectorAll('li').length;
  if (liCount > 80) {
    score -= 10;
    reasons.push(`-10 too many li (${liCount})`);
  }

  const result: RootScore = { score, reasons };
  scoreCache.set(container, result);
  return result;
}

/**
 * 对 candidate / parent / grandParent 三层评分，选最高分。
 * 把"hero 和正文分属兄弟 section"这类判断从规则改为评分：
 * 如果 parent（包含 hero + 正文）的分数比 candidate（只含正文）高，就选 parent。
 *
 * 守卫：candidate 已有 h1 时直接返回。h1 是文章主标题，candidate 有 h1
 * 说明它就是文章根（如 .post-content 自己带 h1），不需要向上找。
 * 只有 candidate 缺 h1（如 claude.com 的 h1 在 hero section）时才向上评分。
 */
function chooseBestRoot(candidate: Element): Element {
  // h1 守卫：candidate 已有 h1（文章主标题），直接返回。
  // 如 Jane Street 的 .post-content 自带 h1，说明它就是文章根。
  if (candidate.querySelector('h1')) {
    return candidate;
  }

  // candidate 缺 h1 时（如 claude.com 的 h1 在 hero section，正文 section 缺 h1），
  // 向上扫描直到遇到含 h1 的祖先或 body/html，收集所有候选后评分选最高分。
  // 固定 3 层不够：claude.com 的 .u-rich-text-blog 到 main.page_main 有 7 层嵌套。
  const list: Element[] = [];
  let p: Element | null = candidate;
  while (p) {
    const tag = p.tagName.toLowerCase();
    if (tag === 'body' || tag === 'html') break;
    list.push(p);
    // 遇到含 h1 的祖先就停止向上 —— h1 是文章主标题的标志，
    // 更上层的容器（如 page_wrap 含整个页面）只会引入噪声。
    if (p.querySelector('h1')) break;
    p = p.parentElement;
  }

  // list always contains at least the candidate itself in practice; keep the
  // original return semantics when it is empty by asserting the first slot.
  let best = list[0]!;
  let bestScore = -Infinity;
  for (const node of list) {
    const result = scoreArticleContainer(node);
    logger.debug(
      `[ContentHelper] Candidate <${node.tagName}> .${(node.className || '').slice(0, 40)} score=${result.score.toFixed(1)}`,
      result.reasons,
    );
    if (result.score > bestScore) {
      best = node;
      bestScore = result.score;
    }
  }
  return best;
}

/**
 * 对根候选执行轻量的真实抽取预检。
 *
 * 选择器/Readability 只提出“可能的正文根”，不能证明 walker 真能从中抽取正文。
 * 这里在候选 DOM 的副本上运行同一个 extractBlocks 与噪声过滤，再决定是否采用；
 * 因而无需针对每个新网站增加选择器规则。
 */
interface RootExtractionAssessment {
  usable: boolean;
  reason: string;
  rootTextLength: number;
  extractedTextLength: number;
  coverage: number;
  qualityScore: number;
  /** 正文分散在多个兄弟节点时，记录实际含正文的顶层子节点。 */
  scope?: Element[];
}

interface BestEffortRoot {
  candidate: ContentRoot;
  assessment: RootExtractionAssessment;
}

function containsOpenShadowRoot(root: Element): boolean {
  if ((root as HTMLElement).shadowRoot) return true;
  for (const el of Array.from(root.querySelectorAll('*'))) {
    if ((el as HTMLElement).shadowRoot) return true;
  }
  return false;
}

/** 计算元素相对 root 的子元素索引路径（root 自身为空数组）。 */
function getElementIndexPath(root: Element, el: Element): number[] | null {
  const path: number[] = [];
  let current: Element | null = el;
  while (current && current !== root) {
    const parent: Element | null = current.parentElement;
    if (!parent) return null;
    path.push(Array.prototype.indexOf.call(parent.children, current));
    current = parent;
  }
  return current === root ? path.reverse() : null;
}

/** 按子元素索引路径在原始 DOM 中找回对应元素。 */
function resolveElementIndexPath(root: Element, path: readonly number[]): Element | null {
  let current: Element | null = root;
  for (const index of path) {
    current = current?.children[index] ?? null;
    if (!current) return null;
  }
  return current;
}

/**
 * 在共同祖先的克隆里只保留 scope 子节点，抽取后把 block id 写回原始 DOM 的
 * 对应元素。 walker 不能从单个 <p> 起遍历（缺少块级父上下文），所以必须在
 * 容器克隆上跑；id 写回后下游 findBlockNode 仍按 data 属性定位原文节点。
 *
 * 写回不再按文本匹配：block 文本经过站点剔除选择器与段落分隔符（\n\n）
 * 处理，与 element.textContent 天然不一致（多段 HN 评论会因此匹配失败、
 * 丢失 data-fanyi-block-id，服务端只能翻译到没标记的块）。改为给克隆里
 * 非 scope 子节点打上 walker 会拒绝的标记，保持克隆与原始 DOM 结构一致，
 * 再按子元素索引路径确定性映射回原节点。
 */
export function extractBlocksWithinScope(
  root: Element,
  scope: Element[],
  pageUrl?: string,
): TextBlock[] {
  const clone = root.cloneNode(true) as Element;
  const scopeSet = new Set(scope);
  const cloneChildren = Array.from(clone.children);
  const originalChildren = Array.from(root.children);
  for (let i = 0; i < cloneChildren.length; i++) {
    if (!scopeSet.has(originalChildren[i]!)) {
      // walker 的 hasTranslateBlockClass 会整棵拒绝该子树；只改克隆，不动原页面。
      cloneChildren[i]!.classList.add('fanyi-bilingual-block');
    }
  }

  const blocks = extractBlocks(clone, pageUrl);
  const markedElements = Array.from(clone.querySelectorAll('[data-fanyi-block-id]'));
  for (const marked of markedElements) {
    const id = marked.getAttribute('data-fanyi-block-id');
    if (!id) continue;
    const path = getElementIndexPath(clone, marked);
    if (!path) continue;
    const target = resolveElementIndexPath(root, path);
    if (target) target.setAttribute('data-fanyi-block-id', id);
  }
  assertUniqueBlockIds(blocks, 'extractBlocksWithinScope');
  return blocks;
}

/**
 * body 根下正文常分散在多个兄弟节点，中间夹着导航/推荐等非正文节点。
 * 用预检中已经通过噪声过滤的块反查含正文的顶层子节点，作为正式抽取的范围。
 * 只有确实形成多个区域且排除了部分兄弟节点时才返回 scope。
 */
function deriveContentScope(
  root: Element,
  doc: Document,
  blocks: TextBlock[],
): Element[] | undefined {
  if (root !== doc.body && root !== doc.documentElement) return undefined;
  const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
  const wanted = blocks.map((block) => normalize(block.text)).filter((text) => text.length >= 30);
  if (wanted.length === 0) return undefined;
  const children = Array.from(root.children);
  const scope = children.filter((child) => {
    const text = normalize(child.textContent || '');
    return text.length > 0 && wanted.some((candidate) => text.includes(candidate));
  });
  logger.debug(
    `[ContentHelper] Content scope: ${scope.length} of ${children.length} top-level children`,
  );
  if (scope.length < 2 || scope.length >= children.length) return undefined;
  return scope;
}

/**
 * 永远不产出翻译块的子树：代码 / 表格 / 脚本 / 媒体 / 隐藏内容。
 * 评估根候选覆盖率时若把它们计入分母，代码密集页面（文档站、幻灯片）会因为
 * walker 按规则跳过这些子树而被误判为「抽取稀疏」，进而拒绝真正的正文根。
 */
const NON_TRANSLATABLE_TEXT_SELECTOR = [
  'script', 'style', 'noscript', 'template',
  'pre', 'code', 'kbd', 'samp', 'var', 'tt',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'caption',
  'svg', 'math', 'canvas', 'iframe', 'video', 'audio', 'object', 'embed',
  '[hidden]', '[aria-hidden="true"]',
].join(',');

/** 估算根节点里「可被翻译」的文本长度（剔除不可翻译子树）。 */
function measureTranslatableTextLength(root: Element): number {
  try {
    const clone = root.cloneNode(true) as Element;
    for (const el of Array.from(clone.querySelectorAll(NON_TRANSLATABLE_TEXT_SELECTOR))) {
      el.remove();
    }
    return (clone.textContent || '').trim().length;
  } catch {
    return (root.textContent || '').trim().length;
  }
}

function assessArticleRoot(doc: Document, root: Element, pageUrl?: string): RootExtractionAssessment {
  const rootTextLength = (root.textContent || '').trim().length;
  const translatableTextLength = measureTranslatableTextLength(root);
  const pageTextLength = (doc.body?.textContent || '').trim().length;
  const blockedAncestor = !!root.closest(
    '[hidden], [aria-hidden="true"], [contenteditable]:not([contenteditable="false"])',
  );

  // cloneNode 不复制 shadowRoot。若候选内有开放 Shadow DOM，不能用不完整的 clone
  // 错误地否定候选；保留已有选择，由正式 walker 跨 Shadow DOM 抽取。
  if (containsOpenShadowRoot(root)) {
    return {
      usable: !blockedAncestor,
      reason: blockedAncestor ? 'candidate is hidden or editable' : 'open shadow root; preflight deferred',
      rootTextLength,
      extractedTextLength: rootTextLength,
      coverage: 1,
      qualityScore: rootTextLength,
    };
  }

  try {
    const probe = root.cloneNode(true) as Element;
    const extracted = extractBlocks(probe, pageUrl);
    const [usableBlocks] = filterNoiseBlocks(extracted);
    const extractedTextLength = usableBlocks.reduce((sum, block) => sum + block.text.length, 0);
    const coverage = translatableTextLength > 0 ? extractedTextLength / translatableTextLength : 0;

    // 两类“有命中但不代表正文成功”的情形：
    // 1. 容器文本很多，但 walker 实际留下的正文很少；
    // 2. 候选只包含整页文本中很小的一点（例如菜单/卡片），而页面其余部分明显更丰富。
    const sparseExtraction =
      translatableTextLength >= 800 && (extractedTextLength < 120 || coverage < 0.1);
    const suspiciouslySmallCandidate =
      pageTextLength >= 1800 &&
      rootTextLength < pageTextLength * 0.025 &&
      extractedTextLength < 180;
    const usable = !blockedAncestor &&
      usableBlocks.length > 0 &&
      !sparseExtraction &&
      !suspiciouslySmallCandidate;
    const reason = blockedAncestor
      ? 'candidate is hidden or editable'
      : usableBlocks.length === 0
        ? 'walker extracted zero blocks'
        : sparseExtraction
          ? 'extracted text is sparse relative to candidate'
          : suspiciouslySmallCandidate
            ? 'candidate is too small relative to page content'
            : 'preflight passed';

    // 兼顾正文覆盖率与实际提取量：防止一个高覆盖率的短菜单击败较完整的正文。
    const qualityScore = extractedTextLength * (0.65 + Math.min(coverage, 1) * 0.35);
    return {
      usable,
      reason,
      rootTextLength,
      extractedTextLength,
      coverage,
      qualityScore,
      scope: deriveContentScope(root, doc, usableBlocks),
    };
  } catch (error) {
    // 预检本身失败不应直接让整页翻译失败。记录原因并把决定权交给正式抽取兜底。
    logger.warn('[ContentHelper] Root preflight failed; retaining candidate:', error);
    return {
      usable: !blockedAncestor && rootTextLength > 0,
      reason: 'preflight threw; best effort',
      rootTextLength,
      extractedTextLength: 0,
      coverage: 0,
      qualityScore: 0,
    };
  }
}

/**
 * 识别由多个并列正文区域组成的页面（搜索/调查结果/专题首页）。
 * 只在 main 下存在至少两个互不嵌套、具备段落内容的区域，且它们共同
 * 覆盖了 main 的相当部分时才返回 true；普通单篇文章不会因此扩大根范围。
 */
function hasMultipleContentRegions(main: Element): boolean {
  const mainTextLength = (main.textContent || '').trim().length;
  if (mainTextLength < 300) return false;

  const candidates = Array.from(
    main.querySelectorAll('section, article, [role="article"]'),
  ).filter((el) => {
    if (el.closest('nav, aside, footer, [hidden], [aria-hidden="true"], [contenteditable]:not([contenteditable="false"])')) {
      return false;
    }
    const textLength = (el.textContent || '').trim().length;
    if (textLength < 80) return false;
    return el.querySelector('p, li, blockquote') !== null;
  });
  const candidateSet = new Set(candidates);
  const topRegions = candidates.filter((el) => {
    let parent = el.parentElement;
    while (parent && parent !== main) {
      if (candidateSet.has(parent)) return false;
      parent = parent.parentElement;
    }
    return true;
  });

  if (topRegions.length < 2) return false;
  const regionTextLength = topRegions.reduce(
    (sum, el) => sum + (el.textContent || '').trim().length,
    0,
  );
  const largestRegion = Math.max(
    ...topRegions.map((el) => (el.textContent || '').trim().length),
  );
  return regionTextLength >= largestRegion * 1.3 &&
    regionTextLength / mainTextLength >= 0.35;
}

function findArticleRoot(doc: Document, pageUrlOverride?: string): ContentRoot {
  const seen = new Set<Element>();
  const pageUrl = pageUrlOverride ?? (typeof window !== 'undefined' ? window.location.href : '');
  // Hold the best-effort root in an object property: the checker resets narrowing
  // of dotted names after the candidate-evaluation calls, whereas a bare `let`
  // assigned only inside the nested closure would be narrowed to `never` here.
  const bestEffortState: { current: BestEffortRoot | null } = { current: null };

  const addCandidate = (
    element: Element | null | undefined,
    source: ContentRoot['source'],
    confidence: number,
  ): ContentRoot | null => {
    if (!element || seen.has(element) || !hasMeaningfulContent(element)) return null;
    seen.add(element);
    return {
      element,
      source,
      confidence,
      evidence: { textLength: (element.textContent || '').trim().length },
    };
  };

  const evaluateCandidate = (candidate: ContentRoot): ContentRoot | null => {
    const assessment = assessArticleRoot(doc, candidate.element, pageUrl);
    logger.debug(
      '[ContentHelper] Root preflight: source=' + candidate.source +
      ', tag=' + candidate.element.tagName +
      ', chars=' + assessment.rootTextLength +
      ', extracted=' + assessment.extractedTextLength +
      ', coverage=' + assessment.coverage.toFixed(3) +
      ', usable=' + assessment.usable +
      ', reason=' + assessment.reason,
    );

    if (assessment.usable) {
      return {
        ...candidate,
        ...(assessment.scope ? { scope: assessment.scope } : {}),
        evidence: {
          ...candidate.evidence,
          textLength: assessment.rootTextLength,
        },
      };
    }

    // 保留仍有价值的部分正文；隐藏/编辑器根绝不进入 best-effort。
    if (
      !candidate.element.closest(
        '[hidden], [aria-hidden="true"], [contenteditable]:not([contenteditable="false"])',
      ) &&
      assessment.extractedTextLength > 0 &&
      (!bestEffortState.current || assessment.qualityScore > bestEffortState.current.assessment.qualityScore)
    ) {
      bestEffortState.current = { candidate, assessment };
    }
    return null;
  };

  // 只有当前层级的候选未通过预检，才尝试下一层。
  // 尤其不要在显式选择器已经命中有效正文时，无条件执行 Readability 克隆整页。
  const siteRule = pageUrl ? matchSiteRule(pageUrl)?.siteRule : undefined;
  if (siteRule?.articleRootSelector) {
    try {
      const el = doc.querySelector(siteRule.articleRootSelector);
      const candidate = addCandidate(el, 'site-rule', 0.95);
      if (candidate) {
        const selected = evaluateCandidate(candidate);
        if (selected) return selected;
      } else {
        logger.warn(
          '[ContentHelper] Site rule articleRootSelector "' + siteRule.articleRootSelector +
          '" matched no meaningful element',
        );
      }
    } catch (error) {
      logger.warn('[ContentHelper] Invalid site rule articleRootSelector:', error);
    }
  }

  // 多分区页面优先尝试聚合 main，但仅在没有显式站点根规则时启用。
  // 聚合根仍走同一套真实抽取预检；预检失败就继续原有候选链。
  if (!siteRule?.articleRootSelector) {
    const main = doc.querySelector('main');
    if (main && hasMultipleContentRegions(main)) {
      const candidate = addCandidate(main, 'multi-region-main', 0.88);
      if (candidate) {
        const selected = evaluateCandidate(candidate);
        if (selected) return selected;
      }
    }
  }

  // Layer 1：严格按 selector 的优先顺序逐个提案与验证；有效命中后立即停止扫描。
  for (const selector of ARTICLE_SELECTORS) {
    let els: Element[];
    try {
      els = Array.from(doc.querySelectorAll(selector));
    } catch (error) {
      logger.warn('[ContentHelper] Invalid article selector "' + selector + '":', error);
      continue;
    }
    let bestInSelector: Element | null = null;
    let bestLen = 0;
    for (const el of els) {
      const len = (el.textContent || '').trim().length;
      if (len > bestLen) {
        bestLen = len;
        bestInSelector = el;
      }
    }
    if (!bestInSelector) continue;

    const refined = refineArticleRoot(bestInSelector);
    const expanded = expandWrappers(refined);
    const best = chooseBestRoot(expanded);
    const candidate = addCandidate(best, 'selector', 0.9);
    if (!candidate) continue;

    const selected = evaluateCandidate(candidate);
    if (selected) return selected;
  }

  // Layer 2：只有站点规则和显式选择器全部不合格，才执行较重的 Readability / 语义评分。
  if (pageUrl) {
    try {
      const detected = detectArticleRoot(doc);
      if (detected && hasMeaningfulContent(detected.element)) {
        const candidate = addCandidate(
          detected.element,
          detected.source,
          detected.confidence,
        );
        if (candidate) {
          const selected = evaluateCandidate(candidate);
          if (selected) return selected;
        }
      }
    } catch (error) {
      logger.warn('[ContentHelper] Readability/scoring root detection failed:', error);
    }
  }

  // Layer 3：body 只有在上述所有候选都失败后才会运行真实抽取预检。
  const body = doc.body || doc.documentElement;
  const bodyCandidate: ContentRoot = {
    element: body,
    source: 'body-fallback',
    confidence: 0.4,
    evidence: { textLength: (body.textContent || '').trim().length },
  };
  const selectedBody = evaluateCandidate(bodyCandidate);
  if (selectedBody) return selectedBody;

  const bestEffort = bestEffortState.current;
  if (bestEffort) {
    logger.warn(
      '[ContentHelper] No root candidate passed extraction quality checks; using best-effort root ' +
      bestEffort.candidate.element.tagName + ' from ' + bestEffort.candidate.source,
    );
    return {
      ...bestEffort.candidate,
      confidence: Math.min(bestEffort.candidate.confidence, 0.55),
      evidence: {
        ...bestEffort.candidate.evidence,
        textLength: bestEffort.assessment.rootTextLength,
      },
    };
  }

  // Body fallback is an intentional last resort, not an error. Warn-level logs
  // here are misleading on shell pages whose real content lives in an iframe.
  logger.debug('[ContentHelper] All root candidates failed preflight; falling back to body.');
  return bodyCandidate;
}

/**
 * 动态弹层猎手（Dynamic Overlay Hider）
 *
 * 内容抽取只读页面，不在 prepareDocument / TreeWalker 阶段改变真实 DOM。
 * 需要避免遮挡时，由 createOverlayHider 在翻译期间短暂隐藏明确识别出的弹层，
 * 并在 stop() 时撤销本实例添加的标记。
 */

// 页面脚本可能在翻译期间动态插入遮罩，因此只监听新增节点；内容提取本身保持只读。
// 候选选择器只是快速收窄范围，最终是否隐藏由 isOverlayElement 做语义判断。
/** 候选元素（包括通知/订阅关键词）；最终由 isOverlayElement 排除普通组件与访问门禁。 */
const OVERLAY_CANDIDATE_SELECTOR =
  '[class*="modal"], [class*="popup"], [class*="overlay"], ' +
  '[class*="dialog"], [class*="backdrop"], [class*="lightbox"], ' +
  '[class*="cookie"], [class*="poptin"], [class*="notification"], ' +
  '[class*="subscriber"], [class*="paywall"], [class*="subscription"], ' +
  '[id*="modal"], [id*="popup"], [id*="overlay"], ' +
  '[id*="dialog"], [id*="cookie"], [id*="poptin"], [id*="notification"], ' +
  '[id*="subscriber"], [id*="paywall"], [id*="subscription"], ' +
  '[role="dialog"], [role="alertdialog"], ' +
  'iframe[src*="popt.in"], form[action^="http://"]';

const BLOCKING_OVERLAY_MIN_WIDTH_RATIO = 0.35;
const BLOCKING_OVERLAY_MIN_HEIGHT_RATIO = 0.35;
const BLOCKING_OVERLAY_MIN_AREA_RATIO = 0.25;
const BLOCKING_OVERLAY_MIN_Z_INDEX = 100;
const BLOCKING_OVERLAY_FULLSCREEN_RATIO = 0.85;
const BLOCKING_OVERLAY_PROBE_POINTS: ReadonlyArray<readonly [number, number]> = [
  [0.5, 0.5],
  [0.2, 0.2],
  [0.8, 0.2],
  [0.2, 0.8],
  [0.8, 0.8],
];

export interface OverlayHider {
  start(): void;
  stop(): void;
}

export function createOverlayHider(articleRoot?: Element | null): OverlayHider {
  let observer: MutationObserver | null = null;
  let scanTimer: ReturnType<typeof setTimeout> | null = null;
  let scrollWatchTimer: ReturnType<typeof setInterval> | null = null;
  let scrollUnlocked = false;
  let hiddenOverlaySeen = false;
  let savedScrollY = 0;
  // 只记录本实例实际添加的标记，stop() 不会删除页面或其他扩展预先设置的标记。
  const markedElements = new Set<HTMLElement>();
  interface SavedInlineStyle {
    value: string;
    priority: string;
    applied: string;
  }
  const savedInlineStyles = new Map<HTMLElement, Map<string, SavedInlineStyle>>();

  function readScrollState() {
    const html = document.documentElement;
    const body = document.body;
    if (!html || !body) return null;
    let htmlStyle: CSSStyleDeclaration;
    let bodyStyle: CSSStyleDeclaration;
    try {
      htmlStyle = window.getComputedStyle(html);
      bodyStyle = window.getComputedStyle(body);
    } catch {
      return null;
    }
    const hiddenOverflow = (value: string) => value === 'hidden' || value === 'clip';
    return {
      html,
      body,
      htmlStyle,
      bodyStyle,
      htmlOverflowLocked: hiddenOverflow(htmlStyle.overflowY),
      bodyOverflowLocked: hiddenOverflow(bodyStyle.overflowY),
      htmlPositionLocked: htmlStyle.position === 'fixed',
      bodyPositionLocked: bodyStyle.position === 'fixed',
      htmlTouchLocked: htmlStyle.touchAction === 'none',
      bodyTouchLocked: bodyStyle.touchAction === 'none',
    };
  }

  function applyInlineOverride(el: HTMLElement, prop: string, value: string): void {
    let props = savedInlineStyles.get(el);
    if (!props) {
      props = new Map();
      savedInlineStyles.set(el, props);
    }
    if (!props.has(prop)) {
      props.set(prop, {
        value: el.style.getPropertyValue(prop),
        priority: el.style.getPropertyPriority(prop),
        applied: value,
      });
    }
    el.style.setProperty(prop, value, 'important');
  }

  function restoreInlineOverrides(): void {
    for (const [el, props] of savedInlineStyles) {
      for (const [prop, saved] of props) {
        const current = el.style.getPropertyValue(prop);
        const priority = el.style.getPropertyPriority(prop);
        // 站点自己改过的内联样式不要覆盖，只撤销本实例写入的值。
        if (current !== saved.applied || priority !== 'important') continue;
        if (saved.value) el.style.setProperty(prop, saved.value, saved.priority);
        else el.style.removeProperty(prop);
      }
    }
    savedInlineStyles.clear();
  }

  /**
   * 很多弹窗库在打开遮罩时会锁住页面滚动（html/body overflow:hidden 或
   * body position:fixed）。我们只隐藏遮罩还不够，必须临时恢复滚动，
   * 否则页面看起来正常但无法上下拖动。停止翻译时移除标记，让站点恢复自己的锁定。
   *
   * 注意：有些站点（React/Base UI 等）在弹层插入后的下一帧才通过 useEffect
   * 写入滚动锁，所以隐藏瞬间可能还检测不到锁；调用方需要持续复查。
   */
  function unlockPageScroll(): void {
    const state = readScrollState();
    if (!state) return;
    const overflowLocked = state.htmlOverflowLocked || state.bodyOverflowLocked;
    const positionLocked = state.htmlPositionLocked || state.bodyPositionLocked;
    const touchLocked = state.htmlTouchLocked || state.bodyTouchLocked;
    if (!overflowLocked && !positionLocked && !touchLocked) return;

    const currentScrollY = window.scrollY || document.documentElement?.scrollTop || 0;
    const fixedTop = [state.bodyStyle, state.htmlStyle]
      .filter((s) => s.position === 'fixed')
      .map((s) => Number.parseFloat(s.top || ''))
      .find((v) => Number.isFinite(v) && v < 0);
    const targetScrollY =
      fixedTop !== undefined
        ? Math.abs(fixedTop)
        : currentScrollY > 0
          ? currentScrollY
          : savedScrollY;

    if (!scrollUnlocked) {
      state.html.setAttribute('data-fanyi-scroll-unlocked', 'true');
      scrollUnlocked = true;
    }

    // 标记 CSS 已经能覆盖绝大多数滚动锁；如果站点用内联 !important
    // 或更高优先级规则继续锁住滚动，再直接写内联 !important 兜底。
    const after = readScrollState();
    if (after) {
      if (after.htmlOverflowLocked) applyInlineOverride(state.html, 'overflow-y', 'auto');
      if (after.bodyOverflowLocked) {
        applyInlineOverride(state.body, 'overflow-x', 'visible');
        applyInlineOverride(state.body, 'overflow-y', 'visible');
      }
      if (after.htmlPositionLocked) applyInlineOverride(state.html, 'position', 'static');
      if (after.bodyPositionLocked) applyInlineOverride(state.body, 'position', 'static');
      if (after.htmlTouchLocked) applyInlineOverride(state.html, 'touch-action', 'auto');
      if (after.bodyTouchLocked) applyInlineOverride(state.body, 'touch-action', 'auto');
    }

    if (targetScrollY > 0 && Math.abs((window.scrollY || 0) - targetScrollY) > 1) {
      const restore = () => {
        try {
          window.scrollTo(0, targetScrollY);
        } catch {
          // jsdom 等无滚动实现的环境，静默忽略
        }
      };
      restore();
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(restore);
    }
  }

  function startScrollLockWatch(): void {
    unlockPageScroll();
    if (scrollWatchTimer !== null) return;
    // 弹层插入和站点写入滚动锁可能不在同一帧，持续复查直到翻译结束。
    scrollWatchTimer = setInterval(() => {
      if (!observer) return;
      unlockPageScroll();
    }, 200);
  }

  function isExtensionUi(el: Element): boolean {
    const cls = el.classList;
    if (cls.contains('selection-translator')) return true;
    for (let i = 0; i < cls.length; i++) {
      if (cls[i]?.startsWith('fanyi-')) return true;
    }
    return false;
  }

  function getViewportSize(): { width: number; height: number } {
    return {
      width: window.innerWidth || document.documentElement?.clientWidth || 0,
      height: window.innerHeight || document.documentElement?.clientHeight || 0,
    };
  }

  /**
   * 大型阻断式弹层通常没有 modal/popup 类名（例如 Admiral 等第三方
   * 订阅/反广告拦截弹窗），只能靠布局特征识别：fixed/sticky、高 z-index、
   * 覆盖大面积视口，并且不包含正文根。
   */
  function isLargeBlockingOverlay(el: Element): boolean {
    if (!(el instanceof HTMLElement)) return false;
    const tag = el.tagName.toLowerCase();
    if (tag === 'body' || tag === 'html') return false;
    if (tag === 'video' || tag === 'audio' || tag === 'canvas') return false;
    if (el.matches('main, article, [role="main"], [role="article"]')) return false;
    if (isExtensionUi(el)) return false;
    if (articleRoot && (el === articleRoot || el.contains(articleRoot))) return false;
    // 整页容器/应用外壳可能很大，但绝不会是弹层；避免误隐藏整页。
    if (el.querySelector('main, article, [role="main"], [role="article"]')) return false;
    if (isAccessGateElement(el)) return false;

    let style: CSSStyleDeclaration;
    try {
      style = window.getComputedStyle(el);
    } catch {
      return false;
    }
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    const opacity = Number.parseFloat(style.opacity || '1');
    if (Number.isFinite(opacity) && opacity <= 0.01) return false;
    if (style.position !== 'fixed' && style.position !== 'sticky') return false;

    const rect = el.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return false;
    const viewport = getViewportSize();
    if (viewport.width <= 0 || viewport.height <= 0) return false;
    const widthRatio = rect.width / viewport.width;
    const heightRatio = rect.height / viewport.height;
    if (
      widthRatio < BLOCKING_OVERLAY_MIN_WIDTH_RATIO ||
      heightRatio < BLOCKING_OVERLAY_MIN_HEIGHT_RATIO ||
      widthRatio * heightRatio < BLOCKING_OVERLAY_MIN_AREA_RATIO
    ) {
      return false;
    }

    const zIndex = Number.parseInt(style.zIndex || '', 10);
    const role = el.getAttribute('role') || '';
    const classId = ((el.getAttribute('class') || '') + ' ' + (el.getAttribute('id') || '')).toLowerCase();
    const modalLike =
      role === 'dialog' ||
      role === 'alertdialog' ||
      el.getAttribute('aria-modal') === 'true' ||
      /(?:modal|popup|overlay|dialog|admiral|admrl|engage|consent|subscribe|paywall|interstitial)/.test(classId);
    const elevated = Number.isFinite(zIndex) && zIndex >= BLOCKING_OVERLAY_MIN_Z_INDEX;
    const fullscreen = widthRatio >= BLOCKING_OVERLAY_FULLSCREEN_RATIO && heightRatio >= BLOCKING_OVERLAY_FULLSCREEN_RATIO;
    const hasContent = modalLike || fullscreen || (el.textContent || '').trim().length > 0 ||
      el.querySelector('iframe, [role="dialog"], button') !== null;
    if (!modalLike && !elevated && !(fullscreen && hasContent)) return false;
    if (['nav', 'header', 'footer'].includes(tag) && !modalLike) return false;
    if (!modalLike && el.querySelector('video, audio') !== null) return false;
    return true;
  }

  function hideIfOverlay(el: Element): void {
    if (!(el instanceof HTMLElement)) return;
    const tag = el.tagName.toLowerCase();
    if (tag === 'body' || tag === 'html') return;
    if (el.hasAttribute('data-fanyi-remove')) return;
    if (isExtensionUi(el)) return;
    // 跳过正文根的祖先（如 Drupal 的 dialog-off-canvas-main-canvas），避免隐藏
    // 整页容器 → 白屏。动态注入的弹层（Poptins 等）通常是 body 的直接子节点，
    // 不会命中所指的祖先，因此这条保护不会误伤真正的弹层。
    if (articleRoot && el !== articleRoot && el.contains(articleRoot)) return;
    if (isOverlayElement(el) || isLargeBlockingOverlay(el)) {
      el.setAttribute('data-fanyi-remove', 'true');
      markedElements.add(el);
      if (!hiddenOverlaySeen) {
        hiddenOverlaySeen = true;
        savedScrollY = window.scrollY || document.documentElement?.scrollTop || 0;
      }
      startScrollLockWatch();
    }
  }

  function findBlockingOverlayCandidates(): Element[] {
    const found = new Set<Element>();
    try {
      for (const el of Array.from(document.querySelectorAll(OVERLAY_CANDIDATE_SELECTOR))) {
        found.add(el);
      }
      for (const frame of Array.from(document.querySelectorAll('iframe'))) {
        if (isLargeBlockingOverlay(frame)) found.add(frame);
      }
      for (const child of Array.from(document.body?.children || [])) {
        if (isLargeBlockingOverlay(child)) found.add(child);
      }
    } catch {
      // jsdom 等无 layout 环境，静默忽略
    }

    // 弹层不一定挂在 body 直接子节点下，也不一定有语义类名。
    // 从视口几个采样点取最上层元素并向上查找 fixed/sticky 遮罩。
    if (typeof document.elementsFromPoint === 'function') {
      const viewport = getViewportSize();
      if (viewport.width > 0 && viewport.height > 0) {
        for (const [xRatio, yRatio] of BLOCKING_OVERLAY_PROBE_POINTS) {
          let stack: Element[] = [];
          try {
            stack = document.elementsFromPoint(viewport.width * xRatio, viewport.height * yRatio);
          } catch {
            stack = [];
          }
          for (const hit of stack) {
            let current: Element | null = hit;
            while (current && current !== document.body && current !== document.documentElement) {
              if (isLargeBlockingOverlay(current)) found.add(current);
              current = current.parentElement;
            }
          }
        }
      }
    }
    return Array.from(found);
  }

  function scanBlockingOverlays(): void {
    for (const el of findBlockingOverlayCandidates()) {
      hideIfOverlay(el);
    }
  }

  function scheduleBlockingOverlayScan(): void {
    if (scanTimer !== null) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      if (observer) scanBlockingOverlays();
    }, 60);
  }

  function sweep(node: Node): void {
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    // 新增节点本身可能是无类名的大型弹层；先检查根节点，再按选择器扫子树。
    if (['DIV', 'SECTION', 'ASIDE', 'DIALOG', 'IFRAME'].includes(el.tagName)) {
      hideIfOverlay(el);
    }
    if (typeof el.matches === 'function' && el.matches(OVERLAY_CANDIDATE_SELECTOR)) {
      hideIfOverlay(el);
    }
    if (typeof el.querySelectorAll === 'function') {
      for (const child of Array.from(el.querySelectorAll(OVERLAY_CANDIDATE_SELECTOR))) {
        hideIfOverlay(child);
      }
    }
  }

  return {
    start() {
      if (observer) return;
      // 启动时扫描已存在的候选弹层，随后再监听本次翻译期间新增的节点。
      scanBlockingOverlays();
      observer = new MutationObserver((mutations) => {
        let hasAddedNodes = false;
        for (const m of mutations) {
          if (m.type !== 'childList') continue;
          if (m.addedNodes.length > 0) hasAddedNodes = true;
          m.addedNodes.forEach((n) => sweep(n));
        }
        if (hasAddedNodes) scheduleBlockingOverlayScan();
      });
      observer.observe(document.documentElement, { childList: true, subtree: true });
    },
    stop() {
      if (scanTimer !== null) {
        clearTimeout(scanTimer);
        scanTimer = null;
      }
      if (scrollWatchTimer !== null) {
        clearInterval(scrollWatchTimer);
        scrollWatchTimer = null;
      }
      if (observer) {
        observer.disconnect();
        observer = null;
      }
      for (const el of markedElements) {
        el.removeAttribute('data-fanyi-remove');
      }
      markedElements.clear();
      restoreInlineOverrides();
      if (scrollUnlocked) {
        document.documentElement?.removeAttribute('data-fanyi-scroll-unlocked');
        scrollUnlocked = false;
      }
      hiddenOverlaySeen = false;
      savedScrollY = 0;
    },
  };
}

// =============================================================================
// Data Island fallback —— 从 SPA 数据岛提取正文
// =============================================================================
//
// 许多 SPA 站点（Next.js / Nuxt / SvelteKit）首屏 DOM 是骨架，真正的内容塞在
// <script type="application/json"> / #__NEXT_DATA__ / #__NUXT_DATA__ 里。
// 当 DOM 上 extractBlocks 抓到 0 块时，尝试从数据岛解析结构化数据，递归提取
// 字符串字段，包装成 TextBlock。
//
// 不修改 DOM：返回的 TextBlock 用占位 xpath `/data-island/[i]`，调用方据此
// 知道这些块没有真实 DOM 节点，apply 阶段会跳过 DOM 修改。

/** 优先字段名：这些字段通常是正文（不分大小写）。 */
const DATA_ISLAND_PRIORITY_FIELDS =
  /^(articleBody|text|content|description|body|html|markdown|summary|excerpt|plaintext)$/i;

/** 跳过字段名：导航/元数据/技术字段（不分大小写）。 */
const DATA_ISLAND_SKIP_FIELDS =
  /^(url|href|src|image|icon|logo|type|@type|@context|id|key|name|slug|tag|category|author|date|published|modified|created|updated|locale|lang|language|version|site|domain|host|path|query|method|status|code|token|csrf|nonce)$/i;

/** 短于此长度的字符串不算正文（过滤标题、面包屑、按钮文案）。 */
const DATA_ISLAND_MIN_TEXT_LEN = 50;

/**
 * 明显不是自然语言的字符串：CSS 值、URL、代码片段。
 * 任意 `application/json` 脚本（图表配置、分析埋点、主题 token）也可能带长字符串，
 * 例如 ECharts 配置里的 `color-mix(in srgb, var(--deck-fg) 18%, var(--deck-bg))`，
 * 不能把它当正文抽出来（这种块没有 DOM 节点，也无法回填）。
 */
const DATA_ISLAND_NON_PROSE_PATTERNS: readonly RegExp[] = [
  /^(?:https?:\/\/|data:|mailto:|tel:|\/\/)/i,
  /\bvar\(--/,
  /^(?:color-mix|rgba?|hsla?|hwb|oklch|oklab|lab|lch|color|url|calc|min|max|clamp|linear-gradient|radial-gradient|conic-gradient|translate[xyz]?|scale[xyz]?|rotate|skew[xy]?|matrix(?:3d)?|cubic-bezier|steps)\(/i,
  /^(?:function|const|let|var|return|import|export|class)\b/,
];

function isNonProseDataIslandString(text: string): boolean {
  return DATA_ISLAND_NON_PROSE_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * 递归遍历 JSON 数据，提取正文字符串。
 * - 命中 PRIORITY_FIELDS 的字段：长度 ≥ 1 即采集（标题、description 可能短）
 * - 其他字段：长度 ≥ DATA_ISLAND_MIN_TEXT_LEN 才采集（避免短字段污染）
 * - SKIP_FIELDS 字段：跳过
 */
function walkDataIsland(
  obj: unknown,
  fieldName: string | undefined,
  texts: string[],
  seen: Set<string>,
): void {
  if (obj == null || typeof obj === 'number' || typeof obj === 'boolean') return;

  if (typeof obj === 'string') {
    const trimmed = obj.trim();
    if (trimmed.length === 0) return;
    if (seen.has(trimmed)) return;

    if (fieldName && DATA_ISLAND_SKIP_FIELDS.test(fieldName)) return;
    if (isNonProseDataIslandString(trimmed)) return;

    // 优先字段：短文本也采集（如 description、summary）
    // 其他字段：长度阈值过滤
    const isPriority = fieldName && DATA_ISLAND_PRIORITY_FIELDS.test(fieldName);
    if (!isPriority && trimmed.length < DATA_ISLAND_MIN_TEXT_LEN) return;

    seen.add(trimmed);
    texts.push(trimmed);
    return;
  }

  if (Array.isArray(obj)) {
    for (const item of obj) walkDataIsland(item, fieldName, texts, seen);
    return;
  }

  if (typeof obj === 'object') {
    const record = obj as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      walkDataIsland(record[key], key, texts, seen);
    }
  }
}

/**
 * 页面数据岛可能包含未展示的文章字段。只有页面没有可见正文时才会尝试使用，
 * 但若 DOM 明确标识了付费/订阅门禁，就不从隐藏 JSON 中回填正文。
 */
function documentHasAccessGate(doc: Document): boolean {
  // reveal 模式下不再因为付费 UI 外壳拒绝数据岛正文；用户已确认要显示浏览器已收到的内容。
  if (isRestrictedContentRevealEnabled()) return false;
  const selector = [
    '[class]', '[id]', '[data-testid]', '[data-qa]',
    '[data-paywall]', '[data-gate]', '[data-access]', '[aria-label]',
    '[role="dialog"]', '[role="alertdialog"]',
  ].join(',');
  return Array.from(doc.querySelectorAll(selector)).some((el) => isAccessGateElement(el, true));
}

/**
 * 从 SPA 数据岛提取正文 TextBlock。
 *
 * 候选 script（按优先级）：
 * 1. #__NEXT_DATA__（Next.js SSR 数据）
 * 2. #__NUXT_DATA__（Nuxt SSR 数据）
 * 3. <script type="application/json">（通用，排除前两者）
 *
 * 解析失败的 script 静默跳过；提取到的字符串去重后包装成 TextBlock。
 * 不修改 DOM，返回的 xpath 是占位符 `/data-island/[i]`。
 */
export function extractFromDataIsland(doc: Document): TextBlock[] {
  if (documentHasAccessGate(doc)) return [];

  const candidates: string[] = [];

  // 优先级 1：Next.js
  const nextData = doc.getElementById('__NEXT_DATA__');
  if (nextData?.textContent) candidates.push(nextData.textContent);

  // 优先级 2：Nuxt
  const nuxtData = doc.getElementById('__NUXT_DATA__');
  if (nuxtData?.textContent) candidates.push(nuxtData.textContent);

  // 优先级 3：通用 application/json（排除已收集的）
  const scripts = doc.querySelectorAll('script[type="application/json"]');
  for (const s of Array.from(scripts)) {
    if (s.id === '__NEXT_DATA__' || s.id === '__NUXT_DATA__') continue;
    if (s.textContent) candidates.push(s.textContent);
  }

  if (candidates.length === 0) return [];

  const texts: string[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    try {
      const data = JSON.parse(candidate);
      walkDataIsland(data, undefined, texts, seen);
    } catch {
      // JSON 解析失败，跳过这个 script
    }
  }

  if (texts.length === 0) return [];

  logger.debug(
    `[ContentHelper] Extracted ${texts.length} blocks from data island (${candidates.length} script(s) scanned)`,
  );

  return texts.map((text, i) => ({
    id: `data-island-${i}`,
    xpath: `/data-island/${i}`,
    tag: 'p',
    text,
  }));
}

/**
 * 检测文档是否是 PDF.js viewer 页面。
 *
 * PDF.js viewer 把 PDF 内容渲染为 <canvas> 位图，.textLayer span 是透明的
 * 文字选择层。服务端（vocal-saga）不执行 JavaScript，抓取到的 HTML 只有
 * 空壳（#viewer.pdfViewer + <canvas>），没有可翻译的文本。
 *
 * 检测信号（按可靠性排序）：
 *   1. #viewer.pdfViewer — PDF.js viewer 初始化时加的 class，在初始 HTML 中就存在
 *   2. #viewerContainer — PDF.js viewer 的页面容器，ID 足够独特
 *
 * 注：.textLayer 在服务端抓取的 HTML 中不存在（由 JavaScript 在客户端创建），
 * 所以不作为服务端检测信号。
 */
function isPdfJsViewerHtml(root: Document | Element): boolean {
  const doc = root instanceof Document ? root : root.ownerDocument;
  if (!doc) return false;
  const viewer = doc.getElementById('viewer');
  if (viewer && viewer.classList.contains('pdfViewer')) return true;
  return doc.getElementById('viewerContainer') !== null;
}

export function prepareDocument(root: Document | Element, pageUrl?: string): {
  blocks: TextBlock[];
  chunks: Chunk[];
  fullText: string;
} {
  // reveal 模式：站点脚本可能给已交付正文加内联隐藏样式；先还原再抽取。
  if (isRestrictedContentRevealEnabled()) revealRestrictedNodes(root);

  // 优先使用文章容器，减少 TreeWalker 遍历范围
  const rootOrContent = root instanceof Document ? findArticleRoot(root, pageUrl) : root;
  const effectiveRoot: Element =
    rootOrContent instanceof Element ? rootOrContent : rootOrContent.element;

  // 正文分散在多个兄弟节点时，按 scope 抽取，跳过共同祖先里的非正文节点。
  const scope = rootOrContent instanceof Element ? undefined : rootOrContent.scope;
  let blocks = scope && scope.length > 0
    ? extractBlocksWithinScope(effectiveRoot, scope, pageUrl)
    : extractBlocks(effectiveRoot, pageUrl);

  // 后处理噪声过滤：移除 UI 控件 / 媒体播放器 / 工具栏块。
  // 覆盖 class-less 站点（archive.md 等）内联样式噪声无法被 walker class 规则拦截的问题。
  // 被剔除的块同时清掉 DOM 上的 data-fanyi-block-id：否则上传给服务端的标记
  // HTML 比客户端 blocks 快照多出块，服务端校验数量不一致只能整体回退，
  // 还会白白翻译这些客户端不会回填的块。
  const [keptBlocks, removedBlocks] = filterNoiseBlocks(blocks);
  blocks = keptBlocks;
  for (const removed of removedBlocks) {
    try {
      root.querySelector(`[data-fanyi-block-id="${removed.id}"]`)?.removeAttribute('data-fanyi-block-id');
    } catch {
      // 无效选择器（理论上 id 固定为 bN）不影响主流程
    }
  }

  // 防御性回退: 当 detectArticleRoot 误判 (e.g. 选了一个高密度但被 walker 整棵
  // 剪枝的容器, 如 cookie banner) 导致 0 块时, 从整个 body 重试。
  // 走到 body 后, walker 仍会用 overlay/cookie 规则过滤掉同意 SDK, 真正的正文
  // 会被抓到。回归 case: databricks.com 博客。
  if (blocks.length === 0 && root instanceof Document && effectiveRoot !== root.body) {
    logger.warn(
      `[ContentHelper] Detected root <${effectiveRoot.tagName}> yielded 0 blocks, falling back to <body>`,
    );
    blocks = extractBlocks(root.body || root.documentElement, pageUrl);
  }

  // Data Island fallback: SPA 站点（Next.js / Nuxt / SvelteKit）首屏 DOM
  // 是骨架，内容塞在 __NEXT_DATA__ / __NUXT_DATA__ / application/json
  // script 里。body fallback 仍 0 块时，从结构化数据提取正文。
  // 回归 case: vercel.com 文档站、部分 Next.js SSR 站点首屏未 hydrate。
  if (blocks.length === 0 && root instanceof Document) {
    if (documentHasAccessGate(root)) {
      throw new Error(
        '检测到订阅或访问门禁。扩展只翻译网页当前已授权展示的正文，不会从隐藏数据中提取受限内容。请先在网站完成登录/订阅验证，并确认正文正常显示后重试。',
      );
    }
    blocks = extractFromDataIsland(root);
  }

  if (blocks.length === 0) {
    if (isPdfJsViewerHtml(root)) {
      throw new Error(
        'PDF.js viewer pages render content client-side as canvas bitmap. ' +
        'Server-side translation cannot extract text. ' +
        'Please use the browser extension directly on this URL for client-side PDF translation.',
      );
    }
    throw new Error('No translatable content found');
  }

  const fullText = blocks.map((b) => b.text).join('\n\n');
  const chunks = buildChunks(blocks);

  return { blocks, chunks, fullText };
}

export type { TextBlock, Chunk };
