import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  applyBlockTranslation,
  restoreBlock,
  toggleBlockTranslation,
} from '../entrypoints/utils/translationDisplay';
import { logger } from '../utils/logger';
import { getStyles } from '../entrypoints/content/styles';

function createP(text: string): HTMLParagraphElement {
  const p = document.createElement('p');
  p.textContent = text;
  return p;
}

describe('applyBlockTranslation', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('wraps original and translation in spans inside the original element', () => {
    const p = createP('Hello world');
    applyBlockTranslation(p, '你好世界');

    expect(p.classList.contains('fanyi-translated')).toBe(true);
    expect(p.dataset.originalText).toBe('Hello world');

    const originalSpan = p.querySelector('.fanyi-original');
    const translationSpan = p.querySelector('.fanyi-translation');

    expect(originalSpan).not.toBeNull();
    expect(translationSpan).not.toBeNull();
    expect(originalSpan?.textContent).toBe('Hello world');
    expect(translationSpan?.textContent).toBe('你好世界');
  });


  describe('mapping validation (suspect block-id misalignment)', () => {
    it('warns when a short title gets a long paragraph translation', () => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const p = createP(
        'AI financial advice is surprisingly good especially if you ask the right questions'
      );
      p.dataset.fanyiBlockId = 'b3';
      applyBlockTranslation(
        p,
        '人们越来越多地转向人工智能寻求财务建议。最近的一项研究发现，当被正确引导时，人工智能给出的建议质量出奇地高。研究还表明，提问的方式会显著影响回答的质量。'
      );

      expect(warn).toHaveBeenCalled();
      const allArgs = warn.mock.calls.flat().map(String).join(' | ');
      expect(allArgs).toMatch(/suspect mapping/);
      expect(allArgs).toContain('b3');
      // 校验不应阻断翻译：译文照常注入
      expect(p.querySelector('.fanyi-translation')?.textContent).toContain('人工智能');
      expect(p.dataset.fanyiMappingSuspect).toBeTruthy();
      warn.mockRestore();
    });

    it('does NOT warn on a normal title → short translation', () => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const p = createP('AI financial advice is surprisingly good');
      applyBlockTranslation(p, '人工智能理财建议出奇地好');

      const allArgs = warn.mock.calls.flat().map(String).join(' | ');
      expect(allArgs).not.toMatch(/suspect mapping/);
      expect(p.dataset.fanyiMappingSuspect).toBeUndefined();
      warn.mockRestore();
    });

    it('does NOT warn on a normal body → body translation', () => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const p = createP(
        'People are increasingly turning to AI for financial advice. A study found that the way questions are asked significantly affects answer quality.'
      );
      applyBlockTranslation(
        p,
        '人们越来越多地转向人工智能寻求财务建议。研究发现提问方式会显著影响回答质量。'
      );

      const allArgs = warn.mock.calls.flat().map(String).join(' | ');
      expect(allArgs).not.toMatch(/suspect mapping/);
      warn.mockRestore();
    });
  });

  describe('DOM preservation (regression for link/formatting breakage)', () => {
    it('preserves nested <a> links and keeps them clickable', () => {
      const p = document.createElement('p');
      p.innerHTML = 'Read <a href="https://example.com">this guide</a> please';
      const originalLink = p.querySelector('a')!;

      applyBlockTranslation(p, '请阅读本指南');

      // Original link must still exist and be the same element (preserved).
      const linkAfter = p.querySelector('.fanyi-original a');
      expect(linkAfter).not.toBeNull();
      expect(linkAfter).toBe(originalLink);
      expect(linkAfter?.getAttribute('href')).toBe('https://example.com');
      expect(linkAfter?.textContent).toBe('this guide');

      // Translation must live in its own span alongside.
      const translation = p.querySelector('.fanyi-translation');
      expect(translation?.textContent).toBe('请阅读本指南');
    });

  });
});

describe('forum quote display', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('marks paragraph translations inside blockquote as lighter quote text', () => {
    document.body.innerHTML = `
      <div class="md">
        <blockquote><p>Quoted parent comment</p></blockquote>
        <p>My own reply</p>
      </div>
    `;
    const quoted = document.querySelector('blockquote p') as HTMLElement;
    const own = document.querySelector('.md > p') as HTMLElement;

    applyBlockTranslation(quoted, '被引用的原评论');
    applyBlockTranslation(own, '我自己的回复');

    expect(quoted.classList.contains('fanyi-quote')).toBe(true);
    expect(own.classList.contains('fanyi-quote')).toBe(false);
    expect(quoted.querySelector('.fanyi-translation')?.textContent).toBe('被引用的原评论');
  });

  it('styles a direct blockquote block as a quote', () => {
    const quote = document.createElement('blockquote');
    quote.textContent = 'A quoted line from a forum';
    applyBlockTranslation(quote, '论坛里的一句引文');

    expect(quote.classList.contains('fanyi-quote')).toBe(true);
    expect(quote.querySelector('.fanyi-translation')?.textContent).toBe('论坛里的一句引文');
  });

  it('splits Hacker News ">" quotes from the commenter own text', () => {
    const comment = document.createElement('div');
    comment.className = 'commtext c00';
    comment.innerHTML = '&gt; quoted paragraph from another user<p>My own reply paragraph.</p>';

    applyBlockTranslation(comment, '引用其他用户的段落\n\n我自己的回复段落。');

    const translation = comment.querySelector('.fanyi-translation') as HTMLElement;
    const quoteSpan = translation.querySelector('.fanyi-quote-text');
    expect(quoteSpan?.textContent).toBe('引用其他用户的段落');
    expect(translation.textContent).toBe('引用其他用户的段落\n\n我自己的回复段落。');
    expect(comment.classList.contains('fanyi-quote')).toBe(false);
  });

  it('uses preserved ">" markers in Hacker News translations', () => {
    const comment = document.createElement('div');
    comment.className = 'commtext c00';
    comment.innerHTML = '&gt; quoted text<p>own text</p>';

    applyBlockTranslation(comment, '> 引用的内容\n\n自己的内容');

    const translation = comment.querySelector('.fanyi-translation') as HTMLElement;
    expect(translation.querySelector('.fanyi-quote-text')?.textContent).toBe('> 引用的内容');
    expect(translation.textContent).toBe('> 引用的内容\n\n自己的内容');
  });

  it('marks an all-quote Hacker News comment as quote and restores cleanly', () => {
    const comment = document.createElement('div');
    comment.className = 'commtext c00';
    comment.innerHTML = '&gt; only quoted line';

    applyBlockTranslation(comment, '只有引用的一行');
    expect(comment.classList.contains('fanyi-quote')).toBe(true);

    restoreBlock(comment);
    expect(comment.classList.contains('fanyi-quote')).toBe(false);
    expect(comment.textContent).toBe('> only quoted line');
  });

  it('does not mark ordinary non-forum paragraphs that start with a comparison symbol', () => {
    const p = document.createElement('p');
    p.textContent = '> This is an ordinary article paragraph';
    applyBlockTranslation(p, '这是一段普通文章段落');
    expect(p.classList.contains('fanyi-quote')).toBe(false);
  });

  it('keeps newlines in forum comment translations and styles .fanyi-translation with pre-line', () => {
    const comment = document.createElement('div');
    comment.className = 'commtext c00';
    comment.innerHTML = 'First line of comment.<br><br>Second line with details.<p>Third paragraph of the comment body.</p>';
    const translated = '评论第一行。\n\n带细节的评论第二行。\n\n评论第三段正文。';
    applyBlockTranslation(comment, translated);

    const translation = comment.querySelector('.fanyi-translation') as HTMLElement;
    expect(translation.textContent).toBe(translated);
    expect(getStyles(false)).toMatch(/\.fanyi-translation\s*\{[^}]*white-space:\s*pre-line\s*!important/);
  });

  it('defines lighter quote colours in injected styles', () => {
    const css = getStyles(false);
    expect(css).toContain('.fanyi-quote .fanyi-translation');
    expect(css).toContain('.fanyi-quote-text');
    expect(css).toContain('color-mix(in srgb, currentColor 60%, transparent)');
  });
});

describe('restoreBlock', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('restores original text and removes spans', () => {
    const p = createP('Hello world');
    applyBlockTranslation(p, '你好世界');
    restoreBlock(p);

    expect(p.textContent).toBe('Hello world');
    expect(p.classList.contains('fanyi-translated')).toBe(false);
    expect(p.querySelector('.fanyi-translation')).toBeNull();
    expect(p.querySelector('.fanyi-original')).toBeNull();
  });

  it('restores Vocal Saga inline translation markup nested inside a link', () => {
    const p = document.createElement('p');
    p.classList.add('fanyi-translated');
    p.dataset.originalText = 'Repository';
    p.innerHTML = '<a href="https://example.com"><span class="fanyi-inline-original">Repository</span><span class="fanyi-inline-translation">代码仓库</span></a>';

    restoreBlock(p);

    expect(p.querySelector('a')?.textContent).toBe('Repository');
    expect(p.querySelector('a')?.getAttribute('href')).toBe('https://example.com');
    expect(p.querySelector('.fanyi-inline-original')).toBeNull();
    expect(p.querySelector('.fanyi-inline-translation')).toBeNull();
    expect(p.classList.contains('fanyi-translated')).toBe(false);
  });


  it('restores nested <a> links so they are clickable again', () => {
    const p = document.createElement('p');
    p.innerHTML = 'Read <a href="https://example.com">this guide</a> please';

    applyBlockTranslation(p, '请阅读本指南');
    restoreBlock(p);

    // After restore, the <a> should be a direct child of <p> again.
    const link = p.querySelector('a');
    expect(link).not.toBeNull();
    expect(link?.getAttribute('href')).toBe('https://example.com');
    expect(link?.textContent).toBe('this guide');
    expect(p.querySelector('.fanyi-original')).toBeNull();
    expect(p.querySelector('.fanyi-translation')).toBeNull();
  });

  it('restores nested children after restore', () => {
    const p = document.createElement('p');
    p.innerHTML = 'Hello <strong>world</strong>';

    applyBlockTranslation(p, '你好世界');
    restoreBlock(p);

    expect(p.querySelector('strong')?.textContent).toBe('world');
    expect(p.children.length).toBe(1);
    expect(p.children[0]!.tagName).toBe('STRONG');
  });
});

describe('toggleBlockTranslation', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('hides translation span when visible even with display:block !important stylesheet', () => {
    const styleTag = document.createElement('style');
    styleTag.textContent = getStyles(false);
    document.head.appendChild(styleTag);

    try {
      const p = createP('Hello world');
      document.body.appendChild(p);
      applyBlockTranslation(p, '你好世界');

      const translationSpan = p.querySelector('.fanyi-translation') as HTMLElement;
      expect(translationSpan.style.display).toBe('');
      expect(window.getComputedStyle(translationSpan).display).toBe('block');

      expect(toggleBlockTranslation(p)).toBe('hidden');
      expect(translationSpan.style.display).toBe('none');
      expect(translationSpan.style.getPropertyPriority('display')).toBe('important');
      expect(window.getComputedStyle(translationSpan).display).toBe('none');

      expect(toggleBlockTranslation(p)).toBe('shown');
      expect(translationSpan.style.display).toBe('');
      expect(translationSpan.style.getPropertyPriority('display')).toBe('');
      expect(window.getComputedStyle(translationSpan).display).toBe('block');
    } finally {
      styleTag.remove();
    }
  });

  it('does not double-toggle a nested .fanyi-translated child via its parent', () => {
    const outer = document.createElement('div');
    outer.className = 'fanyi-translated';
    const inner = document.createElement('p');
    inner.className = 'fanyi-translated';
    inner.innerHTML = '<span class="fanyi-translation">内层译文</span>';
    const ownSpan = document.createElement('span');
    ownSpan.className = 'fanyi-translation';
    ownSpan.textContent = '外层译文';
    outer.appendChild(ownSpan);
    outer.appendChild(inner);
    document.body.appendChild(outer);

    toggleBlockTranslation(outer);
    expect(ownSpan.style.getPropertyValue('display')).toBe('none');
    expect(inner.querySelector<HTMLElement>('.fanyi-translation')!.style.display).toBe('');
  });

  it('toggles Vocal Saga inline translation without hiding the original', () => {
    const p = document.createElement('p');
    p.classList.add('fanyi-translated');
    p.innerHTML = '<span class="fanyi-inline-original">Repository</span><span class="fanyi-inline-translation">代码仓库</span>';
    const original = p.querySelector('.fanyi-inline-original') as HTMLElement;
    const translated = p.querySelector('.fanyi-inline-translation') as HTMLElement;

    toggleBlockTranslation(p);
    expect(translated.style.display).toBe('none');
    expect(original.style.display).toBe('');

    toggleBlockTranslation(p);
    expect(translated.style.display).toBe('');
  });

});

