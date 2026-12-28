export type TranslationMode = 'bilingual';

import { logger } from '../../utils/logger';
import { validateBlockMapping } from './mappingValidator';
import { applyQuoteDisplay, QUOTE_BLOCK_CLASS, structuredBlockText } from './quoteDisplay';

/**
 * 页面级译文显示开关（null = 尚未切换，按 DOM 现状推断）。
 *
 * 动态内容翻译、滚动后重绘恢复都会调用 applyBlockTranslation 插入新的译文 span；
 * 若它们不知道当前处于「隐藏译文」状态，就会重新冒出译文，还会让下一次切换
 * 对部分块取反、部分块取正，导致显示状态错乱。
 */
let translationsHidden: boolean | null = null;

export function isTranslationDisplayHidden(): boolean | null {
  return translationsHidden;
}

export function resetTranslationDisplayState(): void {
  translationsHidden = null;
}

export function setTranslationDisplayState(hidden: boolean | null): void {
  translationsHidden = hidden;
}

export function isTranslationSpanHidden(el: HTMLElement): boolean {
  return el.style.getPropertyValue('display') === 'none';
}

export function setTranslationSpansHidden(spans: HTMLElement[], hidden: boolean): void {
  for (const el of spans) {
    if (hidden) {
      // 注入样式表对 .fanyi-translation 用了 display: block !important，
      // 隐藏必须带 important 优先级。
      el.style.setProperty('display', 'none', 'important');
    } else {
      el.style.removeProperty('display');
    }
  }
}

/**
 * Wrap translation around an element without destroying its existing children.
 *
 * Why this matters: the previous implementation used `node.textContent = ''`
 * or `node.textContent = translatedText`, which destroyed any nested links,
 * images, inline formatting, etc. — making the original content unclickable.
 *
 * Now we move the existing child nodes into a `.fanyi-original` span, and
 * append a `.fanyi-translation` span alongside. The original DOM tree is
 * preserved untouched and can be restored by moving the children back in
 * `restoreBlock`.
 *
 * 始终使用双语对照模式 (original + translation 并排显示)。
 */
export function applyBlockTranslation(
  node: HTMLElement,
  translatedText: string,
): void {
  if (node.classList.contains('fanyi-translated')) {
    return;
  }

  const originalText = node.textContent || '';
  const structuredOriginalText = structuredBlockText(node);
  node.classList.add('fanyi-translated');
  node.dataset.originalText = originalText;

  // 映射校验：原文/译文信息量严重不匹配 → 提示 block id 可能错配
  // （覆盖本地翻译路径，以及服务端回填路径）。log-only，不改动展示。
  try {
    const verdict = validateBlockMapping(originalText, translatedText);
    if (verdict.suspect) {
      const blockId = node.dataset.fanyiBlockId || '(unknown)';
      logger.warn(
        '[MappingValidator] Block',
        blockId,
        'suspect mapping:',
        verdict.reasons.join('; '),
        '| origChars',
        verdict.origChars,
        'transChars',
        verdict.transChars,
        '| origSent',
        verdict.origSentences,
        'transSent',
        verdict.transSentences,
        '| orig=',
        originalText.substring(0, 50),
        '| trans=',
        translatedText.substring(0, 50)
      );
      node.dataset.fanyiMappingSuspect = verdict.reasons.join('; ');
    }
  } catch {
    // 校验不应影响翻译主流程
  }

  // Move existing children into .fanyi-original so they survive translation.
  const originalSpan = document.createElement('span');
  originalSpan.className = 'fanyi-original';
  while (node.firstChild) {
    originalSpan.appendChild(node.firstChild);
  }

  const translationSpan = document.createElement('span');
  translationSpan.className = 'fanyi-translation';
  translationSpan.textContent = translatedText;
  // 用户已隐藏译文时，动态新增/重绘恢复的译文也必须跟随隐藏。
  if (translationsHidden === true) {
    translationSpan.style.setProperty('display', 'none', 'important');
  }

  node.appendChild(originalSpan);
  node.appendChild(translationSpan);

  // Forums (Reddit / Hacker News): quotes use a lighter font colour than the
  // commenter's own text. Runs after the original children have been preserved.
  applyQuoteDisplay(node, translationSpan, structuredOriginalText, translatedText);
}

export function restoreBlock(node: HTMLElement): void {
  const originalText = node.dataset.originalText;

  // Also restore Vocal Saga's inline markup. The original wrappers can live on a
  // descendant text host (for example inside an anchor), not directly on node.
  const inlineOriginal = node.querySelector('.fanyi-inline-original');
  const inlineTranslation = node.querySelector('.fanyi-inline-translation');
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

  const originalSpan = node.querySelector('.fanyi-original');
  if (originalSpan) {
    // Move original children back to the parent so links/formatting work again.
    while (originalSpan.firstChild) {
      node.insertBefore(originalSpan.firstChild, originalSpan);
    }
    originalSpan.remove();
  }
  const translationSpan = node.querySelector('.fanyi-translation');
  if (translationSpan) {
    translationSpan.remove();
  }
  if (originalText !== undefined && !node.textContent) {
    node.textContent = originalText;
  }
  node.classList.remove('fanyi-translated');
  node.classList.remove('fanyi-missing');
  node.classList.remove(QUOTE_BLOCK_CLASS);
  node.removeAttribute('title');
  delete node.dataset.originalText;
}

export function getOwnedTranslationSpans(node: HTMLElement): HTMLElement[] {
  return Array.from(
    node.querySelectorAll<HTMLElement>('.fanyi-translation, .fanyi-inline-translation'),
  ).filter((el) => el.closest('.fanyi-translated') === node);
}

export function toggleBlockTranslation(
  node: HTMLElement,
  targetHidden?: boolean,
): 'hidden' | 'shown' | 'none' {
  // 只切换属于当前块的译文 span，避免父块 querySelector 抓到嵌套子块的译文，
  // 随后子块再切一次导致显示状态被抵消。
  const spans = getOwnedTranslationSpans(node);
  if (spans.length === 0) return 'none';
  const currentlyHidden = spans.every(isTranslationSpanHidden);
  const hidden = targetHidden ?? !currentlyHidden;
  setTranslationSpansHidden(spans, hidden);
  return hidden ? 'hidden' : 'shown';
}

/**
 * 清理页面上所有翻译标记（.fanyi-original / .fanyi-translation / .fanyi-translated
 * / .fanyi-missing），但保留 walker 设置的 data-fanyi-block-id。
 *
 * 用途：服务端翻译前，先把当前 DOM 恢复到“未翻译但已标记 block id”的状态，
 * 避免把已有的译文/原文双语文本一起发给服务端。
 */
export function cleanupTranslationMarks(): void {
  for (const node of Array.from(document.querySelectorAll('.fanyi-translated'))) {
    const el = node as HTMLElement;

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
    el.classList.remove(QUOTE_BLOCK_CLASS);
    delete el.dataset.originalText;
  }
  for (const node of Array.from(document.querySelectorAll('.fanyi-missing'))) {
    const el = node as HTMLElement;
    el.classList.remove('fanyi-missing');
    el.removeAttribute('title');
  }
}
