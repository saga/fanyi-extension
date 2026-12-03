import { describe, it, expect, beforeEach } from 'vitest';
import {
  createOverlayHider,
  prepareDocument,
  revealPaywall,
} from '../entrypoints/utils/contentHelper';

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('订阅墙自动解除', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('翻译前隐藏遮挡层并恢复被 .paywall 藏起的正文', () => {
    document.body.innerHTML = `
      <div class="paywall-modal">
        <span>The Big Story is exclusive to subscribers.</span>
      </div>
      <div class="paywall-bar"><button>START FREE TRIAL</button></div>
      <main>
        <article>
          <p>When the cyberattack against Hugging Face became public, it seemed to bring AI angst to bear.</p>
          <div class="PaywallInlineBarrierWithWrapperGrid">
            <aside data-testid="PaywallInlineBarrierWrapper">The Big Story is exclusive to subscribers.</aside>
          </div>
          <p class="paywall" style="display:none;visibility:hidden;filter:blur(4px)">A lot of people find Altman's remark self-interested and annoying.</p>
          <aside aria-hidden="true" class="pullquote-paywall">
            <span class="paywall" style="display:none">If you have anything that has a shred of importance, do not use cloud AI.</span>
          </aside>
          <p class="paywall" style="display:none">In fact, there's only one LLM that says yes.</p>
        </article>
      </main>
    `;

    const { fullText } = prepareDocument(
      document,
      'https://www.wired.com/story/ai-has-so-many-problems-local-ai-might-solve-them-all/',
    );

    expect(fullText).toContain('A lot of people find Altman');
    expect(fullText).toContain("In fact, there's only one LLM");
    expect(fullText).not.toContain('exclusive to subscribers');

    expect(
      document.querySelectorAll('[data-fanyi-remove="true"]').length,
    ).toBeGreaterThanOrEqual(3);

    const revealed = document.querySelector('p.paywall') as HTMLElement;
    expect(revealed.getAttribute('data-fanyi-paywall-revealed')).toBe('true');
    expect(revealed.style.display).toBe('block');
    expect(revealed.style.visibility).toBe('visible');
    expect(revealed.style.filter).toBe('none');

    // 祖先上的 aria-hidden 会让 walker 剪枝，必须一并清掉。
    expect(document.querySelector('.pullquote-paywall')?.hasAttribute('aria-hidden')).toBe(false);

    // 重复执行不应反复改写样式。
    const before = revealed.getAttribute('style');
    revealPaywall(document);
    expect(revealed.getAttribute('style')).toBe(before);
  });

  it('动态注入的订阅墙卡片也会被 overlay hider 隐藏', async () => {
    document.body.innerHTML = '<main><article><p>正文段落内容保持可见。</p></article></main>';
    const article = document.querySelector('article');
    const hider = createOverlayHider(article);
    hider.start();

    const card = document.createElement('div');
    card.className = 'PaywallInlineBarrierWithWrapperGrid';
    card.innerHTML =
      '<aside data-testid="PaywallInlineBarrierWrapper">The Big Story is exclusive to subscribers.</aside>';
    article?.appendChild(card);
    await tick();

    expect(card.getAttribute('data-fanyi-remove')).toBe('true');
    hider.stop();
  });
});
