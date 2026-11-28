import type { SiteRule } from './types';

/**
 * Claude Cookbook / docs 的代码单元格不是 <pre>/<code>，而是
 * `<div class="code-scroll-region">` 内逐行的 `<div data-code-line="">`。
 * blockExtractor 的全局 SKIP_SET 只认标签，不认这种语义标记，
 * 于是每一行 Python 都被当成可翻译块（真实页面 587 行 → 587 个块）。
 *
 * 这里只跳过代码单元格子树；正文里的行内 <code> 仍由全局 SKIP_SET
 * 处理（自身不成块，但文字留在父段落里，不会翻出残缺句子）。
 */
export const claudeRule: SiteRule = {
  hostPattern: '*.claude.com',
  skipSelectors: [
    '[data-code-line]',
    '.code-scroll-region',
    '[class~="text-code"]',
  ],
  promptInstructions:
    'This is a Claude documentation or cookbook page. Keep Python/JavaScript code, API identifiers, file paths, model names and CLI commands untranslated. Translate only the explanatory prose.',
};
