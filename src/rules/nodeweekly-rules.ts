import type { SiteRule } from './types';

/**
 * Node Weekly 的单期页面是把整封邮件 HTML 嵌进网页：正文全部在
 * `table#main > tr > td > div#content` 的嵌套表格里（邮件排版惯例）。
 * 通用 walker 的 SKIP_SET 会整棵剪掉 table 子树，结果只抽出顶部
 * 导航外的隐藏 preheader 一行，正文完全漏译。
 *
 * 开启 translateTables 后 table 系标签走普通容器分支下钻，内部的
 * <p>/<li> 各自成块（与 Hacker News 同一机制）。
 */
export const nodeWeeklyRule: SiteRule = {
  hostPattern: 'nodeweekly.com',
  translateTables: true,
  // #preview 是邮件的隐藏 preheader（白字、0 高、overflow hidden），
  // 不是读者可见的正文，不应被当成唯一文本块送去翻译。
  skipSelectors: ['#preview'],
  promptInstructions:
    'This is a Node.js newsletter issue. Translate the editorial prose faithfully; keep code identifiers, package names, URLs, and sponsor brand names untranslated.',
};
