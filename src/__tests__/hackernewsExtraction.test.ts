// @vitest-environment-options { "url": "https://news.ycombinator.com/item?id=50908326" }
import { describe, it, expect, beforeEach } from 'vitest';
import { extractBlocks } from '../entrypoints/utils/blockExtractor';
import { isAdBySize } from '../entrypoints/utils/blockExtractor/rules';
import { extractBlocksWithinScope } from '../entrypoints/utils/contentHelper';

const HN_URL = 'https://news.ycombinator.com/item?id=50908326';

function mockRect(el: Element, width: number, height: number): void {
  Object.defineProperty(el, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      width,
      height,
      top: 0,
      left: 0,
      right: width,
      bottom: height,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }),
  });
}

describe('Hacker News extraction regressions', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('extracts div.toptext as one block without nested paragraph blocks', () => {
    document.body.innerHTML = `
      <table>
        <tr><td class="title"><span class="titleline"><a href="item?id=1">Ask HN: A story title</a></span></td></tr>
        <tr><td>
          <div class="toptext" style="margin-top:4px">First paragraph of the story body.<p>Second paragraph with more detail.</p><p>Third paragraph closing it out.</p></div>
        </td></tr>
        <tr><td>
          <div class="comment"><div class="commtext c00">Short three line comment that used to be rejected as an ad box.<p>Second paragraph of that comment.</p></div><div class="reply"><p><font size="1"><u><a href="reply?id=1">reply</a></u></font></p></div></div>
        </td></tr>
      </table>
    `;

    const blocks = extractBlocks(document, HN_URL);
    const toptextBlocks = blocks.filter((b) => b.text.includes('First paragraph of the story body'));
    expect(toptextBlocks).toHaveLength(1);
    expect(toptextBlocks[0]!.text).toBe(
      'First paragraph of the story body.\n\nSecond paragraph with more detail.\n\nThird paragraph closing it out.',
    );
    // 子 <p> 不能再被单独抽成嵌套块
    expect(blocks.some((b) => b.text === 'Second paragraph with more detail.')).toBe(false);
    // 短评论（浏览器里 div.comment 尺寸约 469×61，曾命中 468×60 广告尺寸）
    expect(blocks.some((b) => b.text.startsWith('Short three line comment'))).toBe(true);
    expect(blocks).toHaveLength(3);
  });

  it('does not classify text-bearing containers as ads by bounding box alone', () => {
    const content = document.createElement('div');
    content.className = 'comment';
    content.innerHTML = '<div class="commtext">This is a real comment with enough text to translate.</div>';
    mockRect(content, 469, 61);
    expect(isAdBySize(content)).toBe(false);

    const emptyAdSlot = document.createElement('div');
    mockRect(emptyAdSlot, 468, 60);
    expect(isAdBySize(emptyAdSlot)).toBe(true);
  });

  it('writes block ids back for scoped extraction including multi-paragraph comments', () => {
    document.body.innerHTML = `
      <div id="root">
        <div id="story">
          <div class="toptext">Story intro paragraph.<p>Story second paragraph.</p></div>
        </div>
        <div id="comments">
          <div class="commtext c00">Multi paragraph comment body here.<p>Second paragraph of the comment.</p></div>
          <div class="commtext c00">Ok</div>
        </div>
        <div id="noise">Unrelated sidebar links and promotions.</div>
      </div>
    `;
    const root = document.getElementById('root')!;
    const scope = [document.getElementById('story')!, document.getElementById('comments')!];
    const blocks = extractBlocksWithinScope(root, scope, HN_URL);

    expect(blocks.length).toBeGreaterThan(0);
    for (const block of blocks) {
      const marked = root.querySelector(`[data-fanyi-block-id="${block.id}"]`);
      expect(marked, `missing data-fanyi-block-id for ${block.id}`).not.toBeNull();
    }
    const comment = blocks.find((b) => b.text.startsWith('Multi paragraph comment body'));
    expect(comment).toBeDefined();
    expect(root.querySelector(`[data-fanyi-block-id="${comment!.id}"]`)?.className).toContain('commtext');
    expect(root.querySelector('#noise [data-fanyi-block-id]')).toBeNull();
  });
  it('preserves <br> line breaks and <p> paragraph breaks inside div.commtext', () => {
    document.body.innerHTML = `
      <table>
        <tr><td>
          <div class="comment"><div class="commtext c00">I don't think this is a comprehensive list. Other low hanging fruit I can think of would include:<br><br>- Warring States period: distributed AI capabilities destabilize current hegemons and autonomous weapons proliferate.<p>- Empire: a single power uses its superior AI capabilities to dominate a large portion of the globe.<br>Continues on the next line after a single break.</p></div></div>
        </td></tr>
      </table>
    `;

    const blocks = extractBlocks(document, HN_URL);
    const comment = blocks.find((b) => b.text.includes('comprehensive list'));
    expect(comment).toBeDefined();
    expect(comment!.text).toContain('would include:\n\n- Warring States period:');
    expect(comment!.text).toContain('proliferate.\n\n- Empire:');
    expect(comment!.text).toContain('globe.\nContinues on the next line');
  });
});
