import { describe, expect, it } from 'vitest';
import { getStyles } from '../entrypoints/content/styles';

describe('content styles', () => {
  it('does not globally hide site notification or subscriber elements', () => {
    const styles = getStyles(false);
    expect(styles).not.toContain('[class*="notification"]');
    expect(styles).not.toContain('[id*="notification"]');
    expect(styles).not.toContain('[class*="subscribers"]');
    expect(styles).not.toContain('[class*="push-notification"]');
  });

  it('keeps the explicit overlay marker rule used by the lifecycle-managed hider', () => {
    expect(getStyles(false)).toContain('[data-fanyi-remove="true"]');
  });
});
