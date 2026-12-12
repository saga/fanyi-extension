import { describe, expect, it } from 'vitest';
import { buildStyledSystemContent } from '../entrypoints/service/prompt-style';

describe('literary translation prompt', () => {
  it('provides an operational method for complex literary prose', () => {
    const prompt = buildStyledSystemContent('en', 'zh', undefined, 'default', 'literary');

    expect(prompt).toContain('<文学翻译执行方法>');
    expect(prompt).toContain('主干、从属分句、修饰范围、指代对象');
    expect(prompt).toContain('连续隐喻、象征或感官描写');
    expect(prompt).toContain('动作、接触、感觉和结果');
    expect(prompt).toContain('文化、历史、宗教、建筑、艺术和日常器物');
    expect(prompt).toContain('默默对照原文复核');
  });

  it('does not inject literary-only instructions into technical translation', () => {
    const prompt = buildStyledSystemContent('en', 'zh', undefined, 'default', 'technical');
    expect(prompt).not.toContain('<文学翻译执行方法>');
  });
});

  it('checks idiom polarity, partitive scope and contextual cultural terms', () => {
    const prompt = buildStyledSystemContent('en', 'zh', undefined, 'default', 'literary');
    expect(prompt).toContain('not above doing');
    expect(prompt).toContain('不能误成“不屑于”');
    expect(prompt).toContain('part of A and B');
    expect(prompt).toContain('教会职务、建筑构件');
  });
