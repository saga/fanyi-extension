import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// 长篇翻译与网页翻译必须在 UI 上明确分开：入口、页面标题、设置文案都使用「文学」。
// 服务端 local-agent-service 的错误文案（如「找不到文档项目或项目已归档」）不是本扩展的
// UI 文案，不在此约束内。
const repoRoot = process.cwd();
const read = (relative: string): string =>
  fs.readFileSync(path.join(repoRoot, relative), 'utf-8');

describe('文学翻译 UI 命名', () => {
  it('popup 入口与本机服务路径标签都标为文学', () => {
    const popup = read('src/entrypoints/popup/App.vue');
    expect(popup).toContain('>文学</button>');
    expect(popup).toContain('文学项目 / 原文');
    expect(popup).toContain('EPUB/PDF 文学小说翻译在文学页单独配置');
    expect(popup).not.toContain('>文档</button>');
  });

  it('文学页标题和分区标题不再叫文档翻译', () => {
    const html = read('src/entrypoints/document/index.html');
    const reader = read('src/entrypoints/document/App.vue');
    expect(html).toContain('<title>文学小说翻译 - 简简单单翻译</title>');
    expect(reader).toContain('<h1>文学小说翻译</h1>');
    expect(reader).toContain('aria-label="文学功能分区"');
    expect(reader).not.toContain('<h1>文档翻译</h1>');
  });

  it('设置与 Agent 工作区的用户可见文案使用文学/作品', () => {
    const settings = read('src/entrypoints/document/DocumentTranslationSettings.vue');
    const workspace = read('src/entrypoints/document/DocumentAgentWorkspace.vue');
    expect(settings).toContain('仅影响文学翻译，不改变网页翻译。');
    expect(settings).toContain("label: '文学初译'");
    // 高级选项默认收起，避免首屏被几十个配置项淹没。
    expect(settings).toContain('<details class="settings-more">');
    expect(settings).toContain('<summary>更多设置</summary>');
    expect(settings).not.toContain('<details v-if="config.documentUseServerTranslation" class="settings-subpanel server-settings" open>');
    expect(workspace).toContain('正在恢复文学翻译进度');
    expect(workspace).toContain('这部作品的原文已经变化');
  });
});
