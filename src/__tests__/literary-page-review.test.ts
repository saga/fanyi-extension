import { describe, expect, it } from 'vitest';
import { hasGroundedLiteraryPageFinding } from '../entrypoints/utils/literaryReview';
import { buildLiteraryPageReviewInstructions } from '../entrypoints/service/prompt-style';

describe('literary page review', () => {
  const source = 'The gentle grazing touch of the cloaks wore the stone away.';
  const draft = '斗篷轻轻擦过的触碰磨损了石头。';

  it('requires exact source and draft evidence plus a valid category priority', () => {
    expect(hasGroundedLiteraryPageFinding([{
      category: 'style', priority: 'optional',
      sourceExcerpt: 'gentle grazing touch',
      draftExcerpt: '擦过的触碰',
      reason: '“擦过”与“触碰”语义重复。',
      suggestion: '改用一个准确表达轻微接触的动词。',
    }], source, draft)).toBe(true);
  });

  it('rejects ungrounded, incomplete, and incorrectly prioritized findings', () => {
    expect(hasGroundedLiteraryPageFinding([{
      category: 'style', priority: 'optional',
      sourceExcerpt: 'gentle grazing touch',
      draftExcerpt: '轻轻触碰',
      reason: '问题',
      suggestion: '修改',
    }], source, draft)).toBe(false);
    expect(hasGroundedLiteraryPageFinding([{
      category: 'accuracy', priority: 'optional',
      sourceExcerpt: 'gentle grazing touch',
      draftExcerpt: '擦过的触碰',
      reason: '问题',
      suggestion: '修改',
    }], source, draft)).toBe(false);
    expect(hasGroundedLiteraryPageFinding([{ category: 'style', priority: 'optional' }], source, draft)).toBe(false);
  });

  it('does not treat a changed finalTranslation without findings as an actionable edit', () => {
    expect(hasGroundedLiteraryPageFinding([], source, draft)).toBe(false);
  });

  it('provides operational literary review criteria and exact evidence requirements', () => {
    const prompt = buildLiteraryPageReviewInstructions();
    expect(prompt).toContain('连续隐喻、象征和感官描写');
    expect(prompt).toContain('sourceExcerpt 必须是 source 中逐字连续');
    expect(prompt).toContain('没有可核验问题时 findings=[]');
    expect(prompt).toContain('区分相近的器物、建筑部件和艺术形式');
  });
});
