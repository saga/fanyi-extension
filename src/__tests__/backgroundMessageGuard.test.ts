import { describe, it, expect } from 'vitest';
import { isBackgroundActionMessage } from '../entrypoints/utils/backgroundMessageGuard';

describe('isBackgroundActionMessage', () => {
  it('parseHtml 这类无 action 的消息交给 offscreen 独占响应', () => {
    expect(isBackgroundActionMessage({ type: 'parseHtml', html: '<p>x</p>' })).toBe(false);
  });

  it('带 action 的 background 消息正常处理', () => {
    expect(isBackgroundActionMessage({ action: 'getPageContext' })).toBe(true);
    expect(isBackgroundActionMessage({ action: 'proxyServerFetch' })).toBe(true);
  });

  it('空值与非法 action 不处理', () => {
    expect(isBackgroundActionMessage(null)).toBe(false);
    expect(isBackgroundActionMessage(undefined)).toBe(false);
    expect(isBackgroundActionMessage({ action: 42 })).toBe(false);
    expect(isBackgroundActionMessage({ action: '' })).toBe(true);
  });
});
