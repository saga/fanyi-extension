import browser from 'webextension-polyfill';
import type { ProxyServerFetchResponse } from '../../types/messages';
import { applyBlockTranslation } from '../utils/translationDisplay';
import type { TextBlock } from '../utils/blockExtractor';
import { assertUniqueBlockIds } from '../utils/blockIdGuard';
import type { Config } from '../utils/config';
import type { TranslationState } from './translationTypes';

import { logger } from '../../utils/logger';
import { createTranslationRunId, recordTranslationDiagnostic } from '../../utils/translationDiagnostics';
import { getSessionId } from '../utils/session';
import { inlineStylesheetsInClone } from './inlineStylesheets';

/**
 * 服务端翻译失败时抛出的错误。
 * - statusCode: HTTP 状态码；0 表示网络错误（未拿到响应）。
 * 调用方（content script）收到后直接展示错误给用户，不再降级到本地翻译。
 */
export class ServerTranslationError extends Error {
  constructor(
    message: string,
    public statusCode: number,
  ) {
    super(message);
    this.name = 'ServerTranslationError';
  }
}

// 超过此阈值时只做轻量压缩，不作为请求大小上限。最终请求大小由部署平台决定。
const REDUCE_LARGE_HTML_THRESHOLD_BYTES = 4_000_000;

const JAVASCRIPT_MIME_TYPES = new Set([
  'application/ecmascript',
  'application/javascript',
  'application/x-ecmascript',
  'application/x-javascript',
  'text/ecmascript',
  'text/javascript',
  'text/jscript',
  'text/livescript',
  'text/x-ecmascript',
  'text/x-javascript',
]);

/** JSON、JSON-LD、importmap 等数据脚本不是可执行 JS，必须保留在快照中。 */
function isExecutableScript(script: HTMLScriptElement): boolean {
  const type = (script.getAttribute('type') || '').trim().toLowerCase();
  if (!type || type === 'module') return true;
  const mimeType = type.split(';', 1)[0]?.trim() || '';
  return JAVASCRIPT_MIME_TYPES.has(mimeType);
}

/** 扩展端注入到 DOM 的 UI 选择器，发送 HTML 前需要移除。 */
const EXTENSION_UI_SELECTORS = [
  '.fanyi-status-overlay',
  '.fanyi-floating-btn',
  '.fanyi-config-panel',
  '.selection-translator',
] as const;

/**
 * 准备发送给服务端的 HTML：
 * 1. clone 当前 DOM，不影响用户正在看到的页面。
 * 2. 清理已有的双语译文结构（.fanyi-original / .fanyi-translation）。
 * 3. 清理扩展端 UI（状态提示、浮动按钮、配置面板等）。
 * 4. 保留 data-fanyi-block-id，让服务端能直接定位 block。
 * 5. 在浏览器上下文内联外联样式表（服务端 cssInliner 抓不到防爬站点的 CSS，
 *    见 inlineStylesheets.ts 头注释），让缓存页自包含。
 */
export async function prepareHtmlForServer(): Promise<string> {
  const clone = document.documentElement.cloneNode(true) as HTMLElement;

  // 清理 clone 上的翻译标记，恢复成"已标记 block id 但未翻译"的状态。
  for (const node of Array.from(clone.querySelectorAll('.fanyi-translated'))) {
    const el = node as HTMLElement;

    // Vocal Saga can render short blocks with inline-specific classes; unwrap them before
    // resubmitting HTML or the old translation may be translated again as source text.
    const inlineOriginal = el.querySelector('.fanyi-inline-original');
    const inlineTranslation = el.querySelector('.fanyi-inline-translation');
    if (inlineOriginal && inlineTranslation) {
      const host = inlineOriginal.parentElement;
      if (host) {
        while (inlineOriginal.firstChild) {
          host.insertBefore(inlineOriginal.firstChild, inlineOriginal);
        }
        inlineOriginal.remove();
        inlineTranslation.remove();
      }
    }

    const originalSpan = el.querySelector('.fanyi-original');
    if (originalSpan) {
      while (originalSpan.firstChild) {
        el.insertBefore(originalSpan.firstChild, originalSpan);
      }
      originalSpan.remove();
    }
    el.querySelector('.fanyi-translation, .fanyi-inline-translation')?.remove();
    el.classList.remove('fanyi-translated');
    delete el.dataset.originalText;
  }
  for (const node of Array.from(clone.querySelectorAll('.fanyi-missing'))) {
    const el = node as HTMLElement;
    el.classList.remove('fanyi-missing');
    el.removeAttribute('title');
  }

  // 移除扩展端 UI，避免服务端把它们当成页面正文翻译或保存。
  for (const selector of EXTENSION_UI_SELECTORS) {
    for (const node of Array.from(clone.querySelectorAll(selector))) {
      node.remove();
    }
  }

  // 中和不安全的 form action：把 http:// 升级为 https://。
  // 站点（如 sigarch.org 的 FeedBlitz 订阅表单）可能在运行时被 JS 把
  // form action 改成 http://，这会触发 Mixed Content 警告并污染发送给
  // 服务端的 HTML。升级到 https 既消除警告又不破坏表单语义。
  for (const form of Array.from(clone.querySelectorAll('form[action^="http://"]'))) {
    const action = form.getAttribute('action');
    if (action) {
      form.setAttribute('action', action.replace(/^http:\/\//i, 'https://'));
    }
  }

  // 样式内联在序列化之前：成功内联的表会显著增大 HTML，必须让下面的
  // 体积回退逻辑基于内联后的真实尺寸做判断。
  await inlineStylesheetsInClone(clone);

  const fullHtml = clone.outerHTML;
  const fullHtmlBytes = utf8ByteLength(fullHtml);

  // 4 MB 只是压缩非正文资源的触发阈值，不是请求上限。
  // 大页面只移除可执行 JS 和预加载提示；保留 JSON/JSON-LD/Next/Nuxt 数据岛。
  // 绝不截断 HTML，也不删除 head/style 或 data-fanyi-block-id；压缩后仍然很大时照常发送。
  if (fullHtmlBytes <= REDUCE_LARGE_HTML_THRESHOLD_BYTES) return fullHtml;

  logger.warn(
    '[ServerTranslation] Large HTML payload (' +
      fullHtmlBytes +
      ' UTF-8 bytes); removing executable scripts and preload hints, without truncating the document.',
  );
  clone.querySelectorAll('script').forEach((node) => {
    if (isExecutableScript(node as HTMLScriptElement)) node.remove();
  });
  clone.querySelectorAll(
    'link[rel~="preload"], link[rel~="prefetch"], link[rel~="modulepreload"]',
  ).forEach((node) => node.remove());

  const reducedHtml = clone.outerHTML;
  const reducedHtmlBytes = utf8ByteLength(reducedHtml);
  if (reducedHtmlBytes > REDUCE_LARGE_HTML_THRESHOLD_BYTES) {
    logger.warn(
      '[ServerTranslation] Sending full reduced document (' +
        reducedHtmlBytes +
        ' UTF-8 bytes); no client-side hard size limit is applied.',
    );
  }
  return reducedHtml;
}

/** 返回 HTML 的 UTF-8 字节数，用于判断最终 JSON 请求体的页面内容预算。 */
function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function getDefaultServerUrl(config: Config): string {
  return config.serverUrl?.trim() || 'https://s.sunxiunan.com/fanyi/page';
}

/** 大页面分批翻译：单批与服务端 /fanyi/blocks 的预算保持一致，控制 Workers CPU 占用。 */
const BLOCKS_BATCH_MAX_CHARS = 40_000;
const BLOCKS_BATCH_MAX_BLOCKS = 150;
const SERVER_BATCHES_THRESHOLD_CHARS = 40_000;
const SERVER_BATCHES_THRESHOLD_BLOCKS = 150;

/** 由服务端翻译地址派生 /fanyi/blocks 地址。 */
export function getBlocksServerUrl(config: Config): string {
  const configured = config.serverUrl?.trim();
  if (!configured) return 'https://s.sunxiunan.com/fanyi/blocks';
  try {
    const url = new URL(configured);
    url.pathname = url.pathname.replace(/\/fanyi\/page\/?$/, '') + '/fanyi/blocks';
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return 'https://s.sunxiunan.com/fanyi/blocks';
  }
}

/** 按文本预算把 blocks 切成顺序批次，保持原块顺序与 id 不变。 */
export function splitBlocksIntoBatches(blocks: TextBlock[]): TextBlock[][] {
  const batches: TextBlock[][] = [];
  let current: TextBlock[] = [];
  let chars = 0;
  for (const block of blocks) {
    if (
      current.length > 0 &&
      (current.length >= BLOCKS_BATCH_MAX_BLOCKS || chars + block.text.length > BLOCKS_BATCH_MAX_CHARS)
    ) {
      batches.push(current);
      current = [];
      chars = 0;
    }
    current.push(block);
    chars += block.text.length;
  }
  if (current.length) batches.push(current);
  return batches;
}

/** 翻译服务端响应只需这几个字段；background 回退路径用普通对象满足同一契约。 */
interface ServerHttpResponse {
  ok: boolean;
  status: number;
  statusText: string;
  headers?: { get(name: string): string | null };
  text(): Promise<string>;
  json(): Promise<any>;
}

/**
 * 向翻译服务端发请求。
 *
 * content script 的跨源 fetch 遵循所在页面的 CORS/CSP（Chrome 85+ 起）。带
 * `connect-src 'self'` 的页面（Cloudflare 挑战页、部分新闻站）会在请求发出前就抛
 * `TypeError: Failed to fetch`，服务端完全收不到请求。直连失败时转由 background
 * 重试一次：扩展上下文有自身 host 权限，不受页面 CSP 约束。重试仍失败则保留原错误，
 * 由调用方按既有语义展示。
 */
async function requestTranslationServer(
  url: string,
  init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: string; signal?: AbortSignal },
): Promise<ServerHttpResponse> {
  try {
    return await fetch(url, init);
  } catch (directError) {
    if (init.signal?.aborted) throw directError;
    const detail = directError instanceof Error ? directError.message : String(directError);
    logger.warn(
      '[ServerTranslation] direct fetch failed, retrying through background: ' +
        `url=${url} method=${init.method} bodyBytes=${utf8ByteLength(init.body ?? '')} error=${detail}`,
    );
    let proxied: ProxyServerFetchResponse;
    try {
      proxied = (await browser.runtime.sendMessage({
        action: 'proxyServerFetch',
        url,
        method: init.method,
        headers: init.headers,
        body: init.body,
      })) as ProxyServerFetchResponse;
    } catch (proxyError) {
      logger.error('[ServerTranslation] background proxy unavailable:', proxyError);
      throw directError;
    }
    if (!proxied?.success) {
      logger.error('[ServerTranslation] background proxy failed:', proxied?.error ?? 'no response');
      throw directError;
    }
    logger.info('[ServerTranslation] background proxy succeeded:', proxied.status);
    return {
      ok: proxied.status >= 200 && proxied.status < 300,
      status: proxied.status,
      statusText: proxied.statusText,
      headers: { get: (name) => proxied.headers?.[name.toLowerCase()] ?? null },
      text: async () => proxied.body,
      json: async () => JSON.parse(proxied.body),
    };
  }
}

/**
 * 采集当前浏览器/设备的精确信息，随请求发给服务端。
 * 服务端据此在错误日志里标注「哪个浏览器、是否移动端、屏幕多大」，
 * 用于定位「Firefox Android 失败、Chrome 成功」这类客户端差异问题。
 * 只带运行时可测量的精确值（UA / 平台 / 触屏 / 真实屏幕与视口尺寸），
 * browser / os / deviceType 由服务端统一从 UA 解析，避免两端解析逻辑不一致。
 */
function buildClientInfo() {
  const ua = navigator.userAgent || '';
  const isMobile =
    /Android/i.test(ua) ||
    /iPhone|iPad|iPod|Mobile/i.test(ua) ||
    (typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 767px)').matches);
  const touch =
    'ontouchstart' in window || (navigator.maxTouchPoints ?? 0) > 0;
  const screenW = window.screen?.width;
  const screenH = window.screen?.height;
  return {
    ua,
    platform: navigator.platform ?? '',
    isMobile,
    touch,
    ...(typeof screenW === 'number' ? { screenWidth: screenW } : {}),
    ...(typeof screenH === 'number' ? { screenHeight: screenH } : {}),
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
  };
}

/**
 * 通过服务端 /fanyi/blocks 翻译纯文本块（YouTube 字幕等）。
 *
 * 与网页翻译共用 provider / promptStyle / 服务端托管 Key，不要求用户额外配置
 * DeepSeek API Key；直连受页面 CSP 拦截时由 background 重试。
 */
export async function translateTextBlocksViaServer(
  config: Config,
  blocks: Array<{ id: string; text: string }>,
  signal?: AbortSignal,
): Promise<Map<string, string>> {
  if (blocks.length === 0) return new Map();
  const provider = config.provider || 'deepseek';
  const apiKey = config.deepseekApiKey?.trim();
  const body = {
    url: window.location.href,
    title: document.title || '',
    blocks,
    source: config.sourceLang,
    target: config.targetLang,
    provider,
    ...(provider === 'deepseek' && apiKey ? { apiKey } : {}),
    promptStyle: config.promptStyle,
    translationMode: 'technical',
    qualityMode: config.webEnhancedQuality ? 'enhanced' : 'fast',
    client: buildClientInfo(),
    sessionId: getSessionId(),
  };
  const response = await requestTranslationServer(getBlocksServerUrl(config), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Session-Id': getSessionId() },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    let detail = text.substring(0, 300);
    try {
      const parsed = JSON.parse(text);
      detail = parsed.detail || parsed.error || detail;
    } catch { /* keep raw preview */ }
    throw new Error(`服务端字幕翻译失败：HTTP ${response.status} - ${detail}`);
  }
  const data = await response.json() as { translations?: Record<string, string> };
  const map = new Map<string, string>();
  for (const block of blocks) {
    const translated = data?.translations?.[block.id];
    if (typeof translated === 'string' && translated.trim()) map.set(block.id, translated);
  }
  return map;
}

/**
 * 计算 blocks 的内容指纹——包含 ID、标签和可翻译文本。
 *
 * 为什么需要它：服务端缓存里的双语 HTML 靠 `data-fanyi-block-id` 回填，而这些
 * id 只在**生成缓存时那次抽取**里才有意义。页面动态变化（插入/删除/重排块）会让
 * 同一个 id 指向不同元素，缓存命中后译文就会贴到错误的块上（a16z.news 故障：
 * 标题拿到正文段落的译文）。
 *
 * 正文变化必须让整页缓存失效；只有带明确互动标签的短计数（例如 `73 views`）
 * 会被归一化，从而避免常见动态数字无谓触发重译。百分比不能当成普通计数，
 * 因为调查结果中的 `73%` 本身就是需要保持最新的业务内容。
 *
 * @returns 紧凑的确定性指纹，直接作为 contentHash 发给服务端。
 */
export function computeBlocksFingerprint(blocks: TextBlock[]): string {
  // 正文文本变化时缓存应失效；仅排除带明确互动标签的短动态计数，不忽略调查百分比。
  const isVolatileCounter = (text: string): boolean => {
    const value = text.trim();
    if (value.length > 48) return false;
    return /^[+\-]?\d[\d,.]*\s+(?:likes?|views?|comments?|replies?|votes?|followers?|following|points?|stars?|results?)$/i.test(value);
  };
  const source = blocks
    .map((b) => `${b.id}:${b.tag}:${isVolatileCounter(b.text) ? '<counter>' : normalizeForMatch(b.text)}`)
    .join('\u001f');
  let hashA = 0x811c9dc5;
  let hashB = 0x9e3779b9;
  for (let i = 0; i < source.length; i++) {
    const code = source.charCodeAt(i);
    hashA = Math.imul(hashA ^ code, 0x01000193) >>> 0;
    hashB = Math.imul(hashB ^ (code + i), 0x85ebca6b) >>> 0;
  }
  return `v2:${blocks.length}:${hashA.toString(36)}:${hashB.toString(36)}`;
}

/** 归一化文本用于映射校验：去掉零宽/不可见格式字符 + 折叠空白。 */
function normalizeForMatch(text: string): string {
  return text
    .replace(/[\u200B\u200C\u200D\u2060\uFEFF\u00AD]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 校验服务端元素里的原文与当前 block 文本是否指向同一段内容。
 *
 * 方向是**单向包含**：服务端原文应当是客户端 block 文本的超集。因为客户端文本可能
 * 剔除了站点装饰（HN 的 .titleline 去掉 .comhead）或合并了 letter-spacing
 * （"S t a r t" → "Start"），所以客户端文本更短是正常的；反过来（服务端原文比
 * 客户端文本还短）则说明两者不是同一段内容。
 *
 * 额外比较「去掉全部空白」的形态，兼容 collapseSpacedText 造成的差异。
 */
function isSameBlockText(serverOriginal: string, blockText: string): boolean {
  const a = normalizeForMatch(serverOriginal);
  const b = normalizeForMatch(blockText);
  if (!a || !b) return false;
  if (a === b || a.includes(b)) return true;
  const a2 = a.replace(/\s+/g, '');
  const b2 = b.replace(/\s+/g, '');
  return a2 === b2 || a2.includes(b2);
}

/**
 * 查询服务端是否已有当前 URL 的翻译缓存。
 *
 * `blocks` 用于计算 contentHash：服务端据此判断缓存里的 block id 映射是否仍与
 * 当前页面一致。**参数是必填的**——不传指纹时服务端无法做陈旧校验，只能无条件返回
 * 缓存，页面结构一变就会出现译文错位（a16z.news 故障就是这么来的）。
 *
 * @returns 命中的翻译后 HTML；未命中或缓存已过期（410）返回 null。
 */
export async function checkServerCache(
  config: Config,
  blocks: TextBlock[],
): Promise<string | null> {
  const serverUrl = getDefaultServerUrl(config);
  const checkUrl = new URL(serverUrl);
  checkUrl.pathname = checkUrl.pathname.replace(/\/$/, '') + '/check';
  checkUrl.searchParams.set('url', window.location.href);
  checkUrl.searchParams.set('source', config.sourceLang || 'en');
  checkUrl.searchParams.set('target', config.targetLang || 'zh');
  checkUrl.searchParams.set('provider', config.provider || 'deepseek');
  checkUrl.searchParams.set('promptStyle', config.promptStyle || 'default');
  // The remote webpage service always uses its lightweight technical pipeline.
  checkUrl.searchParams.set('translationMode', 'technical');
  checkUrl.searchParams.set('qualityMode', config.webEnhancedQuality ? 'enhanced' : 'fast');
  if (blocks.length > 0) {
    checkUrl.searchParams.set('contentHash', computeBlocksFingerprint(blocks));
  }

  const response = await requestTranslationServer(checkUrl.toString(), {
    method: 'GET',
    headers: { 'X-Session-Id': getSessionId() },
  });
  // 204 表示未缓存
  if (response.status === 204) {
    return null;
  }
  // 410 表示缓存已过期（服务端比对 contentHash 不一致）→ 当成未命中，
  // 让调用方走完整 pipeline 重新翻译。这不是错误，不要抛异常。
  if (response.status === 410) {
    logger.debug('[ServerTranslation] Server cache stale (410), will re-translate.');
    return null;
  }
  if (!response.ok) {
    throw new Error(`服务端缓存检查失败: ${response.status} ${response.statusText}`);
  }
  return response.text();
}

export interface ServerApplyResult {
  /** 成功回填译文的 block id 集合 */
  translatedIds: Set<string>;
  /**
   * 命中了 id、但服务端原文与当前 block 文本对不上的块数（这些块已被跳过，没有回填）。
   *
   * >0 说明这份 HTML 的 id→元素映射已经过期（缓存陈旧 / 页面结构变了）。
   * 调用方只需要记录/上报：结构性变化本应由 checkServerCache 的 contentHash 指纹
   * 提前拦掉（410 → 未命中），走到这里通常只是单个块原地改了文案（如点赞数），
   * 所以**不**要为此触发整页重译。
   */
  mismatched: number;
}

/**
 * 只取元素**直接子节点**里的翻译标记。
 *
 * 代码高亮页面会把同一个 block id 分配给父代码行和内部语法 span；服务端 HTML
 * 里父元素内会嵌着子元素自己的 `.fanyi-original` / `.fanyi-translation`。
 * 用 `querySelector` 会误拿子块的译文，给父块贴上 "“lead”" 这种错误译文，
 * 并在映射校验里产生大量 false stale warning。
 */
function directChildWithClass(el: Element, className: string): Element | null {
  for (const child of Array.from(el.children)) {
    if (child.classList.contains(className)) return child;
  }
  return null;
}

/** 取服务端元素里属于该 block 自己的译文（不含嵌套子块的译文）。 */
function getDirectTranslationText(el: Element): string {
  return directChildWithClass(el, 'fanyi-translation')?.textContent?.trim() || '';
}

/** 取服务端元素里的「原文」文本，用于校验 id→元素映射是否仍然成立。 */
function getServerOriginalText(el: Element): string {
  // 父元素可能只有嵌套子块的 .fanyi-original；必须用直接子节点，否则会把
  // 子块的 `"lead"` 当成父代码行的原文。
  const orig = directChildWithClass(el, 'fanyi-original');
  const clone = (orig ?? el).cloneNode(true) as Element;
  // 子块的译文需要剔除，否则父块原文里会混入 `“lead”` 之类的译文。
  clone.querySelectorAll('.fanyi-translation').forEach((n) => n.remove());
  return clone.textContent ?? '';
}

/**
 * 解析服务端返回的双语对照 HTML，按 block id 回填到当前 DOM。
 *
 * ⚠️ 回填前**必须校验**服务端元素里的原文与当前 block 文本是否一致：
 * `data-fanyi-block-id` 只在生成这份 HTML 的那次抽取里才有意义，页面结构一变
 * （块被插入/删除/重排），同一个 id 就指向另一个元素，直接回填会把译文贴错。
 * 校验不通过时跳过该块并计入 `mismatched`，由调用方决定是否重新翻译。
 */
export function applyServerTranslatedHtml(
  translatedHtml: string,
  blocks: TextBlock[],
  nodeMap: Map<string, Node>,
  state?: TranslationState,
): ServerApplyResult {
  const parser = new DOMParser();
  // 服务端返回的 HTML 可能包含 <base href="...">，用于相对路径解析。
  // 但某些站点 CSP 设置 base-uri 'none'，DOMParser 解析 <base> 时会触发违例。
  // 扩展端只提取 .fanyi-translation 文本回填，不需要 base URI，直接移除。
  const sanitizedHtml = translatedHtml
    .replace(/<base\b[^>]*>/gi, '')
    .replace(/<\/base\b[^>]*>/gi, '');
  const translatedDoc = parser.parseFromString(sanitizedHtml, 'text/html');

  const translatedIds = new Set<string>();
  let mismatched = 0;
  for (const block of blocks) {
    const el = translatedDoc.querySelector(`[data-fanyi-block-id="${block.id}"]`);
    if (!el) continue;

    // 服务端返回的是双语对照 HTML：元素内部有 .fanyi-original 和 .fanyi-translation
    // 扩展端只取 .fanyi-translation 的文本回填，保持与本地翻译一致的双语显示。
    const translatedText = getDirectTranslationText(el);
    if (!translatedText || translatedText === block.text) continue;

    // 映射校验：服务端这份 HTML 里该 id 对应的原文，必须就是当前这个块的内容。
    if (!isSameBlockText(getServerOriginalText(el), block.text)) {
      mismatched++;
      logger.warn(
        '[ServerTranslation] block id mapping stale for',
        block.id,
        '| block=',
        block.text.substring(0, 60),
        '| server original=',
        getServerOriginalText(el).substring(0, 60),
      );
      continue;
    }

    const node = nodeMap.get(block.id);
    if (node instanceof HTMLElement) {
      applyBlockTranslation(node, translatedText);
      translatedIds.add(block.id);
      // Same bookkeeping as the direct-translation path: without this, the
      // scroll/mutation observer cannot restore translations when a reader
      // re-renders its DOM (e.g. z-library epub pagination).
      state?.translatedTexts.set(block.id, translatedText);
      state?.translatedBlocks.add(block.id);
    }
  }

  return { translatedIds, mismatched };
}

/**
 * Translate extracted PDF blocks through the normal webpage endpoint.
 * A deterministic synthetic HTML document lets PDF.js share /fanyi/page's
 * D1 cache and history records. The PDF binary itself is never uploaded.
 */
export async function translateBlocksViaServer(
  config: Config,
  blocks: TextBlock[],
  pageUrl: string,
  title: string,
  languageOverrides: { sourceLang?: string; targetLang?: string } = {},
  onCacheWarning?: (message: string) => void,
  clientRunId = createTranslationRunId(),
): Promise<Map<string, string>> {
  if (!blocks.length) return new Map();
  const runStartedAt = Date.now();
  void recordTranslationDiagnostic({ runId: clientRunId, surface: 'pdf', stage: 'server-run', status: 'started', details: { blockCount: blocks.length, provider: config.provider || 'deepseek' } });
  // HTML 里的 data-fanyi-block-id 与 blocks 数组共用同一份 id；
  // 撞车必须在构造 HTML 之前拦下，否则服务端缓存和回填都会串位。
  assertUniqueBlockIds(blocks, 'translateBlocksViaServer');

  let canonicalUrl: URL;
  try {
    canonicalUrl = new URL(pageUrl);
  } catch {
    void recordTranslationDiagnostic({ runId: clientRunId, surface: 'pdf', stage: 'server-run', status: 'failed', durationMs: Date.now() - runStartedAt, details: { errorType: 'invalid-source-url' } });
    throw new ServerTranslationError('无法识别 PDF 的原始网页地址，不能写入服务器页面缓存。', 0);
  }
  if ((canonicalUrl.protocol !== 'https:' && canonicalUrl.protocol !== 'http:') ||
      canonicalUrl.username || canonicalUrl.password) {
    void recordTranslationDiagnostic({ runId: clientRunId, surface: 'pdf', stage: 'server-run', status: 'failed', durationMs: Date.now() - runStartedAt, details: { errorType: 'unsupported-source-url' } });
    throw new ServerTranslationError('PDF 服务器缓存只接受公开的 HTTP(S) 原始地址。', 0);
  }
  canonicalUrl.hash = '';

  const provider = config.provider || 'deepseek';
  const apiKey = config.deepseekApiKey?.trim();
  if (provider === 'deepseek' && !apiKey) {
    void recordTranslationDiagnostic({ runId: clientRunId, surface: 'pdf', stage: 'server-run', status: 'failed', durationMs: Date.now() - runStartedAt, details: { errorType: 'missing-api-key', provider } });
    throw new ServerTranslationError('DeepSeek API Key 未配置，服务端翻译（DeepSeek）需要 API Key', 0);
  }

  const prepareStartedAt = Date.now();
  const escapeHtml = (value: string): string => value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
  const safeTags = new Set(['p', 'div', 'li', 'blockquote', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
  const html = [
    '<!doctype html><html data-vs-pdf-text-cache="true"><head><meta charset="utf-8"><title>',
    escapeHtml(title || canonicalUrl.pathname.split('/').pop() || 'PDF'),
    '</title><style data-vs-pdf-text-layout>',
    'body{max-width:860px;margin:0 auto;padding:32px 24px;font:16px/1.75 system-ui,-apple-system,sans-serif;color:#1f2937}',
    'main{display:block;overflow-wrap:anywhere}',
    '[data-fanyi-block-id]{margin:0 0 1.1em}',
    '</style></head><body><main>',
    ...blocks.map((block) => {
      const tag = safeTags.has(block.tag) ? block.tag : 'p';
      return `<${tag} data-fanyi-block-id="${escapeHtml(block.id)}">${escapeHtml(block.text)}</${tag}>`;
    }),
    '</main></body></html>',
  ].join('');
  void recordTranslationDiagnostic({ runId: clientRunId, surface: 'pdf', stage: 'prepare-html', status: 'completed', durationMs: Date.now() - prepareStartedAt, details: { htmlBytes: utf8ByteLength(html), blockCount: blocks.length } });

  const source = languageOverrides.sourceLang || config.sourceLang || 'auto';
  const target = languageOverrides.targetLang || config.targetLang || 'zh';
  const body: Record<string, unknown> = {
    html,
    url: canonicalUrl.href,
    blocks: blocks.map(({ id, tag, text }) => ({ id, tag, text })),
    source,
    target,
    mode: 'bilingual',
    provider,
    promptStyle: config.promptStyle || 'default',
    translationMode: 'technical',
    qualityMode: config.webEnhancedQuality ? 'enhanced' : 'fast',
    contentHash: computeBlocksFingerprint(blocks),
    client: buildClientInfo(),
    sessionId: getSessionId(),
  };
  if (provider === 'deepseek' && apiKey) body.apiKey = apiKey;

  const requestBody = JSON.stringify(body);
  const requestStartedAt = Date.now();
  void recordTranslationDiagnostic({ runId: clientRunId, surface: 'pdf', stage: 'server-request', status: 'started', details: { requestBytes: utf8ByteLength(requestBody), blockCount: blocks.length, provider } });
  let response: ServerHttpResponse;
  try {
    response = await requestTranslationServer(getDefaultServerUrl(config), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Id': getSessionId() },
      body: requestBody,
    });
    void recordTranslationDiagnostic({ runId: clientRunId, surface: 'pdf', stage: 'server-request', status: 'completed', durationMs: Date.now() - requestStartedAt, details: { httpStatus: response.status, ...(response.headers?.get?.('X-Request-Id') ? { serviceRequestId: response.headers.get('X-Request-Id')! } : {}) } });
  } catch (error) {
    void recordTranslationDiagnostic({ runId: clientRunId, surface: 'pdf', stage: 'server-request', status: 'failed', durationMs: Date.now() - requestStartedAt, details: { errorType: error instanceof Error ? error.name : 'unknown' } });
    void recordTranslationDiagnostic({ runId: clientRunId, surface: 'pdf', stage: 'server-run', status: 'failed', durationMs: Date.now() - runStartedAt, details: { provider } });
    throw error;
  }
  if (!response.ok) {
    void recordTranslationDiagnostic({ runId: clientRunId, surface: 'pdf', stage: 'server-run', status: 'failed', durationMs: Date.now() - runStartedAt, details: { httpStatus: response.status, provider, ...(response.headers?.get?.('X-Request-Id') ? { serviceRequestId: response.headers.get('X-Request-Id')! } : {}) } });
    const errorBody = await response.text().catch(() => '');
    logger.error('[ServerTranslation] PDF server request failed', { httpStatus: response.status, responseBytes: utf8ByteLength(errorBody) });
    let detail = errorBody.slice(0, 400);
    try {
      const parsed = JSON.parse(errorBody) as { error?: unknown; detail?: unknown };
      if (typeof parsed.error === 'string') detail = parsed.error;
      if (typeof parsed.detail === 'string' && parsed.detail !== detail) detail += ` — ${parsed.detail}`;
    } catch { /* Keep the plain response body. */ }
    throw new ServerTranslationError(
      `PDF 服务端翻译失败: ${response.status} ${response.statusText}${detail ? ` — ${detail}` : ''}`,
      response.status,
    );
  }

  const cacheWarning = response.headers?.get?.('X-Translate-Warning')?.trim();
  if (cacheWarning) {
    const message = `译文已返回，但 Vocal Saga 未能写入 D1 缓存：${cacheWarning}`;
    logger.warn('[ServerTranslation] PDF translation returned without a D1 cache record:', cacheWarning);
    onCacheWarning?.(message);
  }

  const responseStartedAt = Date.now();
  let translatedHtml: string;
  try {
    translatedHtml = await response.text();
    void recordTranslationDiagnostic({ runId: clientRunId, surface: 'pdf', stage: 'server-response', status: 'completed', durationMs: Date.now() - responseStartedAt, details: { responseBytes: utf8ByteLength(translatedHtml), httpStatus: response.status } });
  } catch (error) {
    void recordTranslationDiagnostic({ runId: clientRunId, surface: 'pdf', stage: 'server-response', status: 'failed', durationMs: Date.now() - responseStartedAt, details: { errorType: error instanceof Error ? error.name : 'unknown' } });
    void recordTranslationDiagnostic({ runId: clientRunId, surface: 'pdf', stage: 'server-run', status: 'failed', durationMs: Date.now() - runStartedAt, details: { errorType: 'response-read-failed' } });
    throw error;
  }
  const applyStartedAt = Date.now();
  let translatedDoc: Document;
  try {
    translatedDoc = new DOMParser().parseFromString(
      translatedHtml.replace(/<base\b[^>]*>/gi, ''),
      'text/html',
    );
  } catch (error) {
    void recordTranslationDiagnostic({ runId: clientRunId, surface: 'pdf', stage: 'apply-html', status: 'failed', durationMs: Date.now() - applyStartedAt, details: { errorType: error instanceof Error ? error.name : 'unknown' } });
    void recordTranslationDiagnostic({ runId: clientRunId, surface: 'pdf', stage: 'server-run', status: 'failed', durationMs: Date.now() - runStartedAt, details: { errorType: 'apply-html-failed' } });
    throw error;
  }
  const result = new Map<string, string>();
  const elements = new Map(
    Array.from(translatedDoc.querySelectorAll('[data-fanyi-block-id]')).map((element) => [
      element.getAttribute('data-fanyi-block-id') || '', element,
    ]),
  );
  for (const block of blocks) {
    const element = elements.get(block.id);
    if (!element) continue;
    const translated = getDirectTranslationText(element);
    if (!translated || translated === block.text) continue;
    if (!isSameBlockText(getServerOriginalText(element), block.text)) {
      logger.warn('[ServerTranslation] PDF block mapping mismatch; ignoring cached translation:', block.id);
      continue;
    }
    result.set(block.id, translated);
  }
  void recordTranslationDiagnostic({ runId: clientRunId, surface: 'pdf', stage: 'apply-html', status: 'completed', durationMs: Date.now() - applyStartedAt, details: { translatedBlocks: result.size, requestedBlocks: blocks.length, missing: Math.max(0, blocks.length - result.size) } });
  void recordTranslationDiagnostic({ runId: clientRunId, surface: 'pdf', stage: 'server-run', status: 'completed', durationMs: Date.now() - runStartedAt, details: { blockCount: blocks.length, translatedBlocks: result.size, provider } });
  return result;
}

/**
 * 大页面分批翻译：逐批向 /fanyi/blocks 发送纯 blocks，全部成功后统一回填。
 * 不传整页 HTML，避免服务端 linkedom 解析/序列化触发 Workers Free CPU 上限。
 */
export async function translateViaServerBatches(
  config: Config,
  blocks: TextBlock[],
  nodeMap: Map<string, Node>,
  clientRunId = createTranslationRunId(),
  state?: TranslationState,
): Promise<ServerApplyResult> {
  const runStartedAt = Date.now();
  const provider = config.provider || 'deepseek';
  const apiKey = config.deepseekApiKey?.trim();
  const batches = splitBlocksIntoBatches(blocks);
  const url = window.location.href;
  void recordTranslationDiagnostic({
    runId: clientRunId, surface: 'web', stage: 'server-run', status: 'started',
    details: { blockCount: blocks.length, provider, qualityMode: config.webEnhancedQuality ? 'enhanced' : 'fast', route: 'batches' },
  });

  const translations = new Map<string, string>();
  for (let i = 0; i < batches.length; i++) {
    const batch = batches[i]!;
    const batchIndex = i + 1;
    const body: Record<string, unknown> = {
      url,
      title: document.title || '',
      blocks: batch.map(({ id, tag, text }) => ({ id, tag, text })),
      source: config.sourceLang,
      target: config.targetLang,
      provider,
      promptStyle: config.promptStyle,
      translationMode: 'technical',
      qualityMode: config.webEnhancedQuality ? 'enhanced' : 'fast',
      contentHash: computeBlocksFingerprint(batch),
      client: buildClientInfo(),
      sessionId: getSessionId(),
      batchIndex,
      batchCount: batches.length,
    };
    if (provider === 'deepseek' && apiKey) body.apiKey = apiKey;
    const requestBody = JSON.stringify(body);
    const requestStartedAt = Date.now();
    void recordTranslationDiagnostic({
      runId: clientRunId, surface: 'web', stage: 'server-request', status: 'started',
      details: { requestBytes: utf8ByteLength(requestBody), blockCount: batch.length, provider, batchIndex },
    });
    let response: ServerHttpResponse;
    try {
      response = await requestTranslationServer(getBlocksServerUrl(config), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Session-Id': getSessionId() },
        body: requestBody,
      });
      void recordTranslationDiagnostic({
        runId: clientRunId, surface: 'web', stage: 'server-request', status: 'completed',
        durationMs: Date.now() - requestStartedAt,
        details: { batchIndex, httpStatus: response.status, ...(response.headers?.get?.('X-Request-Id') ? { serviceRequestId: response.headers.get('X-Request-Id')! } : {}) },
      });
    } catch (networkErr) {
      void recordTranslationDiagnostic({
        runId: clientRunId, surface: 'web', stage: 'server-request', status: 'failed',
        durationMs: Date.now() - requestStartedAt,
        details: { batchIndex, errorType: networkErr instanceof Error ? networkErr.name : 'unknown' },
      });
      void recordTranslationDiagnostic({
        runId: clientRunId, surface: 'web', stage: 'server-run', status: 'failed',
        durationMs: Date.now() - runStartedAt, details: { provider, route: 'batches' },
      });
      const msg = networkErr instanceof Error ? networkErr.message : String(networkErr);
      throw new ServerTranslationError(
        `第 ${batchIndex}/${batches.length} 批服务端翻译网络请求失败（${msg}）。已尝试后台通道重试；若仍失败请检查网络或该页面的 CSP 设置。`,
        0,
      );
    }

    if (!response.ok) {
      const errorBody = await response.text().catch(() => '');
      let detail = errorBody.substring(0, 500);
      try {
        const parsed = JSON.parse(errorBody) as Record<string, unknown>;
        if (typeof parsed.error === 'string' && parsed.error.trim()) detail = parsed.error.trim();
        if (typeof parsed.detail === 'string' && parsed.detail.trim() && parsed.detail.trim() !== detail) {
          detail += ` — ${parsed.detail.trim().substring(0, 300)}`;
        }
      } catch { /* Keep plain response body. */ }
      void recordTranslationDiagnostic({
        runId: clientRunId, surface: 'web', stage: 'server-run', status: 'failed',
        durationMs: Date.now() - runStartedAt, details: { httpStatus: response.status, provider, route: 'batches' },
      });
      throw new ServerTranslationError(
        `第 ${batchIndex}/${batches.length} 批服务端翻译失败: ${response.status} ${response.statusText}` +
          (detail ? ` — ${detail}` : ''),
        response.status,
      );
    }

    let payload: { translations?: Record<string, unknown> };
    try {
      payload = JSON.parse(await response.text()) as { translations?: Record<string, unknown> };
    } catch {
      throw new ServerTranslationError(`第 ${batchIndex}/${batches.length} 批服务端返回了非法 JSON`, response.status);
    }
    if (!payload || typeof payload.translations !== 'object' || payload.translations === null) {
      throw new ServerTranslationError(`第 ${batchIndex}/${batches.length} 批服务端响应缺少 translations`, response.status);
    }
    for (const block of batch) {
      const text = payload.translations[block.id];
      if (typeof text === 'string' && text.trim()) translations.set(block.id, text);
    }
  }

  const translatedIds = new Set<string>();
  for (const block of blocks) {
    const text = translations.get(block.id);
    if (!text || text === block.text) continue;
    const node = nodeMap.get(block.id);
    if (node instanceof HTMLElement) {
      applyBlockTranslation(node, text);
      translatedIds.add(block.id);
      state?.translatedTexts.set(block.id, text);
      state?.translatedBlocks.add(block.id);
    }
  }
  void recordTranslationDiagnostic({
    runId: clientRunId, surface: 'web', stage: 'server-run', status: 'completed',
    durationMs: Date.now() - runStartedAt,
    details: { blockCount: blocks.length, translatedBlocks: translatedIds.size, provider, route: 'batches' },
  });
  return { translatedIds, mismatched: 0 };
}

/**
 * Translate the current webpage through /fanyi/page and apply returned bilingual spans.
 * Any HTTP, network or mapping error is surfaced to the caller; do not silently fall back.
 */
export async function translateViaServer(
  config: Config,
  blocks: TextBlock[],
  nodeMap: Map<string, Node>,
  clientRunId = createTranslationRunId(),
  state?: TranslationState,
): Promise<ServerApplyResult> {
  assertUniqueBlockIds(blocks, 'translateViaServer');
  const runStartedAt = Date.now();
  void recordTranslationDiagnostic({ runId: clientRunId, surface: 'web', stage: 'server-run', status: 'started', details: { blockCount: blocks.length, provider: config.provider || 'deepseek', qualityMode: config.webEnhancedQuality ? 'enhanced' : 'fast' } });
  const serverUrl = getDefaultServerUrl(config);
  const url = window.location.href;
  // 服务端翻译使用的 LLM 提供方，直接复用本地 provider 配置
  // （deepseek/openrouter/nvidia/cloudflare/gemini）。
  // 服务端 /fanyi/page 与 /fanyi/blocks 根据 provider 字段选择对应的 LLM。
  const provider = config.provider || 'deepseek';

  const apiKey = config.deepseekApiKey?.trim();
  // provider=deepseek 时，服务端会用客户端提供的 API Key 调用 DeepSeek，所以必须校验；
  // 其他 provider 由服务端自行管理凭据，客户端不需要 API Key。
  if (provider === 'deepseek' && !apiKey) {
    void recordTranslationDiagnostic({ runId: clientRunId, surface: 'web', stage: 'server-run', status: 'failed', durationMs: Date.now() - runStartedAt, details: { errorType: 'missing-api-key', provider } });
    throw new Error('DeepSeek API Key 未配置，服务端翻译（DeepSeek）需要 API Key');
  }

  // 大页面改走分批纯文本端点：Workers Free 每请求 CPU 上限无法承受
  // 2.6 MB HTML 的 linkedom 解析与序列化。小页面继续走 /fanyi/page 以复用 D1 页级缓存。
  const totalChars = blocks.reduce((sum, block) => sum + block.text.length, 0);
  if (totalChars > SERVER_BATCHES_THRESHOLD_CHARS || blocks.length > SERVER_BATCHES_THRESHOLD_BLOCKS) {
    return translateViaServerBatches(config, blocks, nodeMap, clientRunId, state);
  }

  const prepareStartedAt = Date.now();
  const html = await prepareHtmlForServer();
  void recordTranslationDiagnostic({ runId: clientRunId, surface: 'web', stage: 'prepare-html', status: 'completed', durationMs: Date.now() - prepareStartedAt, details: { htmlBytes: utf8ByteLength(html), blockCount: blocks.length, cssSnapshot: html.includes('data-fanyi-css-snapshot') } });
  logger.debug(
    `[ServerTranslation] host=${new URL(url).host} provider=${provider} sentHtmlBytes=${utf8ByteLength(html)} ` +
      `(snapshot=${html.includes('data-fanyi-css-snapshot') ? 'marked' : 'not-marked'})`,
  );

  const body: Record<string, any> = {
    html,
    url,
    // 使用浏览器端实际抽取的文本；服务端只按标记 ID 定位回填。
    blocks: blocks.map(({ id, tag, text }) => ({ id, tag, text })),
    source: config.sourceLang,
    target: config.targetLang,
    // 扩展端只支持双语对照模式，服务端也已强制此模式
    mode: 'bilingual' as const,
    provider,
    // 翻译文风：default=通用直译, jinyong=金庸武侠, acheng=阿城白描, wangxiaobo=王小波大白话
    promptStyle: config.promptStyle,
    // Keep the remote webpage path separate from local literary/document translation.
    translationMode: 'technical',
    qualityMode: config.webEnhancedQuality ? 'enhanced' : 'fast',
    // 本次抽取的结构指纹。服务端原样存进 content_hash，下次 check 时用它判断
    // 缓存里的 block id 映射是否仍与当前页面一致（不一致就 410 重译，避免译文错位）。
    contentHash: computeBlocksFingerprint(blocks),
    // 客户端浏览器/设备信息，供服务端错误日志标注（见 vocal-saga lib/clientInfo）
    client: buildClientInfo(),
    // 单次翻译会话标识，供服务端把 check→page→报错 整条链路关联到同一 sid
    sessionId: getSessionId(),
  };
  // 仅当 provider=deepseek 时才把客户端的 API Key 发给服务端；
  // 其他 provider 的凭据由服务端自行管理。
  if (provider === 'deepseek' && apiKey) {
    body.apiKey = apiKey;
  }

  // 网络错误（DNS 失败、连接超时、页面 CSP 拦截等）拿不到 HTTP 响应，
  // 直接抛错由调用方展示给用户。直连失败时 requestTranslationServer 会先走一次
  // background 通道重试，能救回被页面 CSP 拦截的请求。
  const requestBody = JSON.stringify(body);
  let response: ServerHttpResponse;
  const requestStartedAt = Date.now();
  void recordTranslationDiagnostic({ runId: clientRunId, surface: 'web', stage: 'server-request', status: 'started', details: { requestBytes: utf8ByteLength(requestBody), blockCount: blocks.length, provider } });
  try {
    response = await requestTranslationServer(serverUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Id': getSessionId() },
      body: requestBody,
    });
    void recordTranslationDiagnostic({ runId: clientRunId, surface: 'web', stage: 'server-request', status: 'completed', durationMs: Date.now() - requestStartedAt, details: { httpStatus: response.status, ...(response.headers?.get?.('X-Request-Id') ? { serviceRequestId: response.headers.get('X-Request-Id')! } : {}) } });
  } catch (networkErr) {
    void recordTranslationDiagnostic({ runId: clientRunId, surface: 'web', stage: 'server-request', status: 'failed', durationMs: Date.now() - requestStartedAt, details: { errorType: networkErr instanceof Error ? networkErr.name : 'unknown' } });
    void recordTranslationDiagnostic({ runId: clientRunId, surface: 'web', stage: 'server-run', status: 'failed', durationMs: Date.now() - runStartedAt, details: { provider } });
    const msg = networkErr instanceof Error ? networkErr.message : String(networkErr);
    logger.error(
      '[ServerTranslation] network error:', msg,
      `sentHtmlBytes=${utf8ByteLength(html)} requestBytes=${utf8ByteLength(requestBody)}`,
    );
    throw new ServerTranslationError(
      `服务端翻译网络请求失败（${msg}）。已尝试后台通道重试；若仍失败请检查网络或该页面的 CSP 设置。`,
      0, // 0 表示未拿到 HTTP 响应
    );
  }

  if (!response.ok) {
    void recordTranslationDiagnostic({ runId: clientRunId, surface: 'web', stage: 'server-run', status: 'failed', durationMs: Date.now() - runStartedAt, details: { httpStatus: response.status, provider, ...(response.headers?.get?.('X-Request-Id') ? { serviceRequestId: response.headers.get('X-Request-Id')! } : {}) } });
    const errorBody = await response.text().catch(() => '');
    logger.error('[ServerTranslation] server request failed', { httpStatus: response.status, responseBytes: utf8ByteLength(errorBody) });

    // Vocal Saga returns structured errors for rejected pages (for example, a registrar
    // parking page). Show the actionable server message instead of a raw JSON blob.
    let detail = errorBody.substring(0, 500);
    if (errorBody) {
      try {
        const parsed: unknown = JSON.parse(errorBody);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const payload = parsed as Record<string, unknown>;
          if (typeof payload.error === 'string' && payload.error.trim()) {
            detail = payload.error.trim();
            if (
              typeof payload.detail === 'string' &&
              payload.detail.trim() &&
              payload.detail.trim() !== detail
            ) {
              detail += ` — ${payload.detail.trim().substring(0, 300)}`;
            }
            if (typeof payload.code === 'string' && payload.code.trim()) {
              logger.warn('[ServerTranslation] server error code:', payload.code);
            }
          }
        }
      } catch {
        // Non-JSON upstream errors remain visible as their plain response body.
      }
    }

    throw new ServerTranslationError(
      `服务端翻译失败: ${response.status} ${response.statusText}` +
        (detail ? ` — ${detail}` : ''),
      response.status,
    );
  }

  const responseStartedAt = Date.now();
  let translatedHtml: string;
  try {
    translatedHtml = await response.text();
    void recordTranslationDiagnostic({ runId: clientRunId, surface: 'web', stage: 'server-response', status: 'completed', durationMs: Date.now() - responseStartedAt, details: { responseBytes: utf8ByteLength(translatedHtml), httpStatus: response.status } });
  } catch (error) {
    void recordTranslationDiagnostic({ runId: clientRunId, surface: 'web', stage: 'server-response', status: 'failed', durationMs: Date.now() - responseStartedAt, details: { errorType: error instanceof Error ? error.name : 'unknown' } });
    void recordTranslationDiagnostic({ runId: clientRunId, surface: 'web', stage: 'server-run', status: 'failed', durationMs: Date.now() - runStartedAt, details: { errorType: 'response-read-failed' } });
    throw error;
  }
  const applyStartedAt = Date.now();
  let applied: ServerApplyResult;
  try {
    applied = applyServerTranslatedHtml(translatedHtml, blocks, nodeMap, state);
  } catch (error) {
    void recordTranslationDiagnostic({ runId: clientRunId, surface: 'web', stage: 'apply-html', status: 'failed', durationMs: Date.now() - applyStartedAt, details: { errorType: error instanceof Error ? error.name : 'unknown' } });
    void recordTranslationDiagnostic({ runId: clientRunId, surface: 'web', stage: 'server-run', status: 'failed', durationMs: Date.now() - runStartedAt, details: { errorType: 'apply-html-failed' } });
    throw error;
  }
  void recordTranslationDiagnostic({ runId: clientRunId, surface: 'web', stage: 'apply-html', status: 'completed', durationMs: Date.now() - applyStartedAt, details: { translatedBlocks: applied.translatedIds.size, mismatchedBlocks: applied.mismatched, missing: Math.max(0, blocks.length - applied.translatedIds.size) } });
  void recordTranslationDiagnostic({ runId: clientRunId, surface: 'web', stage: 'server-run', status: 'completed', durationMs: Date.now() - runStartedAt, details: { blockCount: blocks.length, translatedBlocks: applied.translatedIds.size, mismatchedBlocks: applied.mismatched, provider } });
  return applied;
}

/**
 * 从翻译服务地址派生 only-save 地址。
 * 自定义 serverUrl 可能以 /fanyi/page 结尾，也可能只配到域名，两种都兼容。
 */
export function getSaveOriginalServerUrl(config: Config): string {
  const configured = config.serverUrl?.trim();
  if (!configured) return 'https://s.sunxiunan.com/fanyi/save-original';
  try {
    const url = new URL(configured);
    url.pathname = url.pathname.replace(/\/fanyi\/page\/?$/, '') + '/fanyi/save-original';
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return 'https://s.sunxiunan.com/fanyi/save-original';
  }
}

export interface SaveOriginalServerResult {
  ok: boolean;
  contentHash?: string;
  htmlChars?: number;
}

/**
 * 只把原始 HTML 存档到服务端，不调用翻译。
 * 与 translateViaServer 共用 HTML 采集、请求通道（含 CSP 代理重试）和会话标识。
 */
export async function saveOriginalViaServer(
  config: Config,
  html: string,
  url: string,
  title: string,
): Promise<SaveOriginalServerResult> {
  const body: Record<string, unknown> = {
    html,
    url,
    title,
    source: config.sourceLang || 'auto',
    target: config.targetLang || 'zh',
    client: buildClientInfo(),
    sessionId: getSessionId(),
  };
  const response = await requestTranslationServer(getSaveOriginalServerUrl(config), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Session-Id': getSessionId() },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const errorBody = await response.text().catch(() => '');
    throw new ServerTranslationError(
      `原文保存失败: ${response.status} ${response.statusText}` +
        (errorBody ? ` — ${errorBody.slice(0, 200)}` : ''),
      response.status,
    );
  }
  let result: {
    ok?: boolean;
    contentHash?: string;
    htmlChars?: number;
    error?: string;
  } = {};
  try {
    result = JSON.parse(await response.text());
  } catch {
    // 非 JSON 响应视为未确认，避免把错误页面当成保存成功。
  }
  if (result.ok !== true) {
    throw new Error(`原文保存失败: ${result.error || '服务端未确认'}`);
  }
  return { ok: true, contentHash: result.contentHash, htmlChars: result.htmlChars };
}
