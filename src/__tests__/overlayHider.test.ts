import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createOverlayHider } from '../entrypoints/utils/contentHelper';

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function coverViewport(el: HTMLElement, widthRatio = 1, heightRatio = 1): void {
  const width = Math.max(1, window.innerWidth || 1024) * widthRatio;
  const height = Math.max(1, window.innerHeight || 768) * heightRatio;
  Object.defineProperty(el, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      x: 0, y: 0, top: 0, left: 0, right: width, bottom: height, width, height,
      toJSON: () => ({}),
    }),
  });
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

  it('hides a large fixed overlay without modal/popup class names', async () => {
    hider = createOverlayHider();
    hider.start();
    const overlay = document.createElement('div');
    overlay.style.position = 'fixed';
    overlay.style.zIndex = '9999';
    overlay.textContent = 'Support The Verge by allowing ads';
    coverViewport(overlay);
    document.body.appendChild(overlay);
    await tick();
    expect(overlay.getAttribute('data-fanyi-remove')).toBe('true');

    hider.stop();
    expect(overlay.hasAttribute('data-fanyi-remove')).toBe(false);
  });

  it('hides a large fixed iframe overlay', async () => {
    hider = createOverlayHider();
    hider.start();
    const frame = document.createElement('iframe');
    frame.style.position = 'fixed';
    frame.style.zIndex = '9999';
    coverViewport(frame);
    document.body.appendChild(frame);
    await tick();
    expect(frame.getAttribute('data-fanyi-remove')).toBe('true');
  });

  it('does not hide a large fixed wrapper that contains the article', async () => {
    const wrapper = document.createElement('div');
    wrapper.style.position = 'fixed';
    wrapper.style.zIndex = '9999';
    wrapper.innerHTML = '<article><p>正文</p></article>';
    coverViewport(wrapper);
    document.body.appendChild(wrapper);
    hider = createOverlayHider(wrapper.querySelector('article'));
    hider.start();
    await tick();
    expect(wrapper.hasAttribute('data-fanyi-remove')).toBe(false);
  });

  it('unlocks page scroll after hiding an overlay and restores on stop', async () => {
    document.body.style.overflow = 'hidden';
    hider = createOverlayHider();
    hider.start();
    const overlay = document.createElement('div');
    overlay.style.position = 'fixed';
    overlay.style.zIndex = '9999';
    overlay.textContent = 'Support The Verge by allowing ads';
    coverViewport(overlay);
    document.body.appendChild(overlay);
    await tick();
    expect(overlay.getAttribute('data-fanyi-remove')).toBe('true');
    expect(document.documentElement.getAttribute('data-fanyi-scroll-unlocked')).toBe('true');

    hider.stop();
    expect(document.documentElement.hasAttribute('data-fanyi-scroll-unlocked')).toBe(false);
    expect(document.body.style.overflow).toBe('hidden');
    document.body.style.overflow = '';
  });

  it('unlocks page scroll when the site applies the lock after hiding the overlay', async () => {
    hider = createOverlayHider();
    hider.start();
    const overlay = document.createElement('div');
    overlay.style.position = 'fixed';
    overlay.style.zIndex = '9999';
    overlay.textContent = 'Support The Verge by allowing ads';
    coverViewport(overlay);
    document.body.appendChild(overlay);
    await tick();
    expect(overlay.getAttribute('data-fanyi-remove')).toBe('true');
    expect(document.documentElement.hasAttribute('data-fanyi-scroll-unlocked')).toBe(false);

    // React/Base UI 等弹窗库会在弹层挂载后的下一帧才写入滚动锁。
    document.body.style.overflow = 'hidden';
    await new Promise((resolve) => setTimeout(resolve, 260));
    expect(document.documentElement.getAttribute('data-fanyi-scroll-unlocked')).toBe('true');
    expect(document.body.style.getPropertyValue('overflow-y')).toBe('visible');
    expect(document.body.style.getPropertyPriority('overflow-y')).toBe('important');

    hider.stop();
    expect(document.documentElement.hasAttribute('data-fanyi-scroll-unlocked')).toBe(false);
    expect(document.body.style.overflow).toBe('hidden');
    document.body.style.overflow = '';
  });

  it('unlocks a delayed body position:fixed scroll lock and restores scroll position', async () => {
    const scrollTo = vi.fn();
    const originalScrollTo = window.scrollTo;
    window.scrollTo = scrollTo as unknown as typeof window.scrollTo;
    try {
      hider = createOverlayHider();
      hider.start();
      const overlay = document.createElement('div');
      overlay.style.position = 'fixed';
      overlay.style.zIndex = '9999';
      coverViewport(overlay);
      document.body.appendChild(overlay);
      await tick();

      document.body.style.position = 'fixed';
      document.body.style.top = '-480px';
      await new Promise((resolve) => setTimeout(resolve, 260));
      expect(document.documentElement.getAttribute('data-fanyi-scroll-unlocked')).toBe('true');
      expect(scrollTo).toHaveBeenCalledWith(0, 480);

      hider.stop();
      expect(document.body.style.position).toBe('fixed');
      expect(document.body.style.top).toBe('-480px');
    } finally {
      window.scrollTo = originalScrollTo;
      document.body.style.position = '';
      document.body.style.top = '';
    }
  });

});
