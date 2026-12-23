/**
 * Forum quote styling helpers.
 *
 * Forums such as Reddit render quotes as <blockquote>, while Hacker News
 * comments have no blockquote markup and use literal lines prefixed with ">".
 * The translation display uses a lighter font colour for quotes so readers can
 * tell quoted text apart from the commenter's own words.
 */

const QUOTE_CONTAINER_SELECTOR = [
  'blockquote',
  '.quote',
  '.quoted',
  '.quote-block',
  '.quote-container',
  '.quote-text',
  '.post-quote',
  '.bbcode-quote',
  '.forum-quote',
  '[data-quote]',
].join(',');

const FORUM_COMMENT_SELECTOR = [
  '.commtext',
  '.comment-body',
  '.comment-text',
  '.comment-content',
  '.md',
  '.markdown',
  '.markdown-body',
  'shreddit-comment',
  '[data-testid*="comment"]',
].join(',');

const BLOCK_TAGS = new Set([
  'P', 'DIV', 'SECTION', 'ARTICLE', 'LI', 'UL', 'OL', 'BLOCKQUOTE',
  'PRE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'TABLE', 'TR', 'TD', 'TH',
]);

export const QUOTE_BLOCK_CLASS = 'fanyi-quote';
export const QUOTE_TEXT_CLASS = 'fanyi-quote-text';

function isQuoteLine(line: string): boolean {
  return /^\s*>/.test(line);
}

/** Semantic quote containers already present in the page DOM. */
export function isSemanticQuoteBlock(node: Element): boolean {
  try {
    return node.closest(QUOTE_CONTAINER_SELECTOR) !== null;
  } catch {
    return false;
  }
}

function isForumCommentBlock(node: Element): boolean {
  try {
    return node.closest(FORUM_COMMENT_SELECTOR) !== null;
  } catch {
    return false;
  }
}

/**
 * Build paragraph-aware text from a block node. `textContent` concatenates
 * `<p>` siblings without separators (e.g. HN's bare-text + <p> comments), which
 * would merge a quote and the reply into one line.
 */
export function structuredBlockText(node: Node): string {
  let out = '';
  const append = (value: string): void => {
    out += value;
  };
  const ensureParagraphBreak = (): void => {
    if (!out) return;
    if (out.endsWith('\n\n')) return;
    if (out.endsWith('\n')) out += '\n';
    else out += '\n\n';
  };

  const visit = (current: Node): void => {
    for (const child of Array.from(current.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) {
        append(child.textContent ?? '');
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      const el = child as Element;
      if (el.tagName === 'BR') {
        if (out && !out.endsWith('\n')) out += '\n';
        continue;
      }
      const isBlock = BLOCK_TAGS.has(el.tagName);
      if (isBlock) ensureParagraphBreak();
      visit(el);
      if (isBlock) ensureParagraphBreak();
    }
  };

  visit(node);
  return out.trim();
}

interface ParagraphToken {
  text: string;
  separator: boolean;
}

function splitParagraphTokens(text: string): ParagraphToken[] {
  return text
    .split(/(\r?\n[ \t]*\r?\n+)/)
    .filter((part) => part.length > 0)
    .map((part) => ({
      text: part,
      separator: /^\r?\n[ \t]*\r?\n+$/.test(part),
    }));
}

function paragraphContents(text: string): string[] {
  return splitParagraphTokens(text)
    .filter((token) => !token.separator && token.text.trim().length > 0)
    .map((token) => token.text.trim());
}

function lineQuoteMask(paragraph: string): boolean[] {
  return paragraph.split(/\r?\n/).map(isQuoteLine);
}

function appendRenderedText(container: HTMLElement, text: string, quoted: boolean): void {
  if (!text) return;
  if (!quoted) {
    container.appendChild(document.createTextNode(text));
    return;
  }
  const span = document.createElement('span');
  span.className = QUOTE_TEXT_CLASS;
  span.textContent = text;
  container.appendChild(span);
}

function appendParagraphWithMask(
  container: HTMLElement,
  text: string,
  mask: boolean[],
): void {
  const lines = text.split(/(\r?\n)/);
  const lineParts = lines.filter((_, index) => index % 2 === 0);
  if (lineParts.length !== mask.length) {
    appendRenderedText(container, text, mask.every(Boolean));
    return;
  }
  for (let i = 0; i < lines.length; i++) {
    if (i % 2 === 1) {
      container.appendChild(document.createTextNode(lines[i]!));
      continue;
    }
    appendRenderedText(container, lines[i]!, !!mask[i / 2]);
  }
}

/**
 * Render the translation into quote-aware spans when a forum comment mixes a
 * quoted paragraph with the commenter's own reply.
 */
export function applyQuoteDisplay(
  node: HTMLElement,
  translationSpan: HTMLElement,
  originalText: string,
  translatedText: string,
): void {
  if (isSemanticQuoteBlock(node)) {
    node.classList.add(QUOTE_BLOCK_CLASS);
    return;
  }
  if (!isForumCommentBlock(node)) return;

  const sourceParagraphs = paragraphContents(originalText);
  if (sourceParagraphs.length === 0) return;
  const sourceMasks = sourceParagraphs.map(lineQuoteMask);
  const flatSourceMask = sourceMasks.flat();
  if (!flatSourceMask.some(Boolean)) return;

  // The whole block is a quote: style original and translation together.
  if (flatSourceMask.every(Boolean)) {
    node.classList.add(QUOTE_BLOCK_CLASS);
    return;
  }

  // Prefer explicit ">" markers preserved by the translation model.
  const translatedTokens = splitParagraphTokens(translatedText);
  const translatedParagraphs = translatedTokens.filter(
    (token) => !token.separator && token.text.trim().length > 0,
  );
  const translatedMasks = translatedParagraphs.map((token) => lineQuoteMask(token.text.trim()));
  if (translatedMasks.flat().some(Boolean)) {
    let paragraphIndex = 0;
    translationSpan.replaceChildren();
    for (const token of translatedTokens) {
      if (token.separator || token.text.trim().length === 0) {
        translationSpan.appendChild(document.createTextNode(token.text));
        continue;
      }
      const mask = translatedMasks[paragraphIndex++] || [];
      if (mask.every(Boolean)) {
        appendRenderedText(translationSpan, token.text, true);
      } else if (mask.some(Boolean)) {
        appendParagraphWithMask(translationSpan, token.text, mask);
      } else {
        translationSpan.appendChild(document.createTextNode(token.text));
      }
    }
    return;
  }

  // Otherwise align by paragraph/line structure between source and translation.
  if (translatedParagraphs.length === sourceParagraphs.length) {
    let paragraphIndex = 0;
    translationSpan.replaceChildren();
    for (const token of translatedTokens) {
      if (token.separator || token.text.trim().length === 0) {
        translationSpan.appendChild(document.createTextNode(token.text));
        continue;
      }
      const mask = sourceMasks[paragraphIndex++] || [];
      if (mask.every(Boolean)) {
        appendRenderedText(translationSpan, token.text, true);
      } else if (mask.some(Boolean)) {
        appendParagraphWithMask(translationSpan, token.text, mask);
      } else {
        translationSpan.appendChild(document.createTextNode(token.text));
      }
    }
    return;
  }

  // Last resort: align non-empty lines when the model collapsed paragraph breaks.
  const sourceLines = originalText.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const translatedLineTokens = translatedText.split(/(\r?\n)/);
  const translatedLines = translatedLineTokens.filter((_, index) => index % 2 === 0);
  if (sourceLines.length === translatedLines.length) {
    const mask = sourceLines.map(isQuoteLine);
    translationSpan.replaceChildren();
    for (let i = 0; i < translatedLineTokens.length; i++) {
      if (i % 2 === 1) {
        translationSpan.appendChild(document.createTextNode(translatedLineTokens[i]!));
        continue;
      }
      appendRenderedText(translationSpan, translatedLineTokens[i]!, !!mask[i / 2]);
    }
  }
}
