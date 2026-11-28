import { describe, it, expect, beforeEach } from 'vitest';
import { extractBlocks } from '../entrypoints/utils/blockExtractor';
import { matchSiteRule } from '../rules';

const COOKBOOK_URL = 'https://platform.claude.com/cookbook/skills-notebooks-02-skills-financial-applications';

/** 与 platform.claude.com cookbook 真实 DOM 一致的代码单元格结构。 */
const COOKBOOK_HTML = `
  <article>
    <p>Install dependencies with <code>pip install -r requirements.txt</code> first.</p>
    <div class="my-6">
      <div class="group relative flex flex-col overflow-hidden rounded-lg">
        <div tabindex="0" class="code-scroll-region max-h-[inherit] min-h-0 flex-1 overflow-auto">
          <div class="font-mono text-primary text-code leading-relaxed" style="tab-size:4">
            <div data-code-line="" class="min-h-[1lh] whitespace-pre-wrap">import json</div>
            <div data-code-line="" class="min-h-[1lh] whitespace-pre-wrap">client = Anthropic(api_key=API_KEY)</div>
            <div data-code-line="" class="min-h-[1lh] whitespace-pre-wrap">reader["lead"] = create</div>
          </div>
        </div>
      </div>
    </div>
    <p>The presentation will include charts and formatted tables.</p>
  </article>
`;

describe('Claude cookbook code cells', () => {
  beforeEach(() => {
    document.body.innerHTML = COOKBOOK_HTML;
  });

  it('matches the rule on platform.claude.com and claude.com but not other hosts', () => {
    expect(matchSiteRule(COOKBOOK_URL)?.siteRule.hostPattern).toBe('*.claude.com');
    expect(matchSiteRule('https://claude.com/blog/example')?.siteRule.hostPattern).toBe('*.claude.com');
    expect(matchSiteRule('https://example.com/cookbook/example')).toBeNull();
  });

  it('does not mark cookbook code lines as translation blocks', () => {
    const blocks = extractBlocks(document, COOKBOOK_URL);
    const texts = blocks.map((block) => block.text);

    expect(texts.some((text) => text.includes('import json'))).toBe(false);
    expect(texts.some((text) => text.includes('Anthropic(api_key'))).toBe(false);
    expect(texts.some((text) => text.includes('reader["lead"]'))).toBe(false);
    expect(texts.some((text) => text.includes('charts and formatted tables'))).toBe(true);
  });

  it('keeps inline code text inside its containing paragraph', () => {
    const blocks = extractBlocks(document, COOKBOOK_URL);
    const installBlock = blocks.find((block) => block.text.includes('Install dependencies'));
    expect(installBlock?.text).toContain('pip install -r requirements.txt');
  });

  it('leaves code-line extraction unchanged on unrelated sites', () => {
    const blocks = extractBlocks(document, 'https://example.com/cookbook/example');
    expect(blocks.some((block) => block.text === 'import json')).toBe(true);
  });
});
