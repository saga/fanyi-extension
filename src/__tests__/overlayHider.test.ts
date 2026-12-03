import { describe, it, expect, beforeEach } from 'vitest';
import { createOverlayHider } from '../entrypoints/utils/contentHelper';

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('createOverlayHider (Poptins 等动态弹层隐藏)', () => {
  let hider: ReturnType<typeof createOverlayHider> | undefined;

  beforeEach(() => {
    document.body.innerHTML = '<main id="main-content" role="main"><p>正文</p></main>';
    if (hider) hider.stop();
    hider = undefined;
  });

  it('动态注入的 poptin 弹层被标记 data-fanyi-remove', async () => {
    hider = createOverlayHider();
    hider.start();
    const popup = document.createElement('div');
    popup.className = 'poptin-modal';
    document.body.appendChild(popup);
    await tick();
    expect(popup.getAttribute('data-fanyi-remove')).toBe('true');
  });

  it('扩展自身 UI（class 以 fanyi- 开头）不被隐藏', async () => {
    hider = createOverlayHider();
    hider.start();
    const ui = document.createElement('div');
    ui.className = 'fanyi-status-overlay';
    document.body.appendChild(ui);
    await tick();
    expect(ui.hasAttribute('data-fanyi-remove')).toBe(false);
  });

  it('不会隐藏普通通知中心和订阅状态组件', async () => {
    hider = createOverlayHider();
    hider.start();
    const notification = document.createElement('div');
    notification.className = 'notification-center';
    const subscribers = document.createElement('div');
    subscribers.id = 'subscribers-count';
    document.body.append(notification, subscribers);
    await tick();
    expect(notification.hasAttribute('data-fanyi-remove')).toBe(false);
    expect(subscribers.hasAttribute('data-fanyi-remove')).toBe(false);
  });

  it('会识别真正的通知弹层，但不会隐藏付费访问门禁', async () => {
    hider = createOverlayHider();
    hider.start();
    const prompt = document.createElement('div');
    prompt.className = 'browser-notification-prompt';
    const paywall = document.createElement('div');
    paywall.className = 'paywall-modal';
    document.body.append(prompt, paywall);
    await tick();
    expect(prompt.getAttribute('data-fanyi-remove')).toBe('true');
    expect(paywall.hasAttribute('data-fanyi-remove')).toBe(false);
  });

  it('stop() restores only markers added by this hider', async () => {
    hider = createOverlayHider();
    hider.start();
    const popup = document.createElement('div');
    popup.className = 'poptin-modal';
    document.body.appendChild(popup);
    await tick();
    expect(popup.getAttribute('data-fanyi-remove')).toBe('true');
    hider.stop();
    expect(popup.hasAttribute('data-fanyi-remove')).toBe(false);
  });

  it('does not remove a pre-existing site-owned marker', () => {
    const siteMarker = document.createElement('div');
    siteMarker.className = 'poptin-modal';
    siteMarker.setAttribute('data-fanyi-remove', 'true');
    document.body.appendChild(siteMarker);

    hider = createOverlayHider();
    hider.start();
    hider.stop();

    expect(siteMarker.getAttribute('data-fanyi-remove')).toBe('true');
  });



});
