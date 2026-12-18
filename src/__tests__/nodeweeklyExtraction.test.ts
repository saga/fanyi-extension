// @vitest-environment-options { "url": "https://nodeweekly.com/issues/652" }
import { describe, it, expect, beforeEach } from 'vitest';
import { extractBlocks } from '../entrypoints/utils/blockExtractor';

const NODEWEEKLY_URL = 'https://nodeweekly.com/issues/652';

// Node Weekly 单期页面把整封邮件 HTML 嵌进网页：正文全部在
// table#main > tr > td > div#content 的嵌套表格里，顶部还有一个隐藏的
// 邮件 preheader（#preview）。站点规则（translateTables）必须放行表格
// 下钻，否则整篇正文 0 块、只剩 preheader 被误当正文。
describe('Node Weekly extraction regressions', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('extracts article paragraphs nested inside layout tables', () => {
    document.body.innerHTML = `
      <div class="issue-bar">
        <a href="/" class="bar-title">Node Weekly</a>
        <div class="bar-links"><a href="/latest">Latest Issue</a></div>
      </div>
      <div id="preview" class="preheader noarchive" style="color: white; height: 0px; overflow-y: hidden;">Hidden preview line here.</div>
      <table id="main" width="100%">
        <tr><td>
          <div id="content">
            <table class="el-splitbar"><tr>
              <td><p>#652 — December 17, 2026</p></td>
              <td><p><a href="https://nodeweekly.com/issues/652">Read on the Web</a></p></td>
            </tr></table>
            <table class="content el-content top"><tr><td>
              <p><strong>This is the final issue of 2026,</strong> so we are looking back at the Node world this year.</p>
              <p><strong>January:</strong> require(esm) was marked stable in Node 25.4 with a long story behind it.</p>
              <ul>
                <li>First linked story of the week for readers to enjoy.</li>
                <li>Second linked story with more detail to read through.</li>
              </ul>
            </td></tr></table>
          </div>
        </td></tr>
      </table>
    `;

    const blocks = extractBlocks(document, NODEWEEKLY_URL);
    const texts = blocks.map((b) => b.text);

    expect(texts.some((t) => t.includes('final issue of 2026'))).toBe(true);
    expect(texts.some((t) => t.includes('require(esm) was marked stable'))).toBe(true);
    expect(texts.some((t) => t.includes('First linked story of the week'))).toBe(true);
    expect(texts.some((t) => t.includes('#652 — December 17, 2026'))).toBe(true);
    // 隐藏 preheader 不是正文，不应成块
    expect(texts.some((t) => t.includes('Hidden preview line'))).toBe(false);
  });

  it('does not enable table translation on other hosts', () => {
    document.body.innerHTML = `
      <table><tr><td><p>Article paragraph inside a data table cell here.</p></td></tr></table>
      <p>Ordinary paragraph outside any table on this page.</p>
    `;

    const blocks = extractBlocks(document, 'https://example.com/some-article');
    const texts = blocks.map((b) => b.text);

    // 普通站点仍按默认策略跳过表格子树，只翻表格外的段落
    expect(texts).toContain('Ordinary paragraph outside any table on this page.');
    expect(texts.some((t) => t.includes('inside a data table cell'))).toBe(false);
  });
});
