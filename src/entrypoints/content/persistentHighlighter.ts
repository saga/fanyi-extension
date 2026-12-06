import browser from 'webextension-polyfill';
import Highlighter from 'web-highlighter';
import { logger } from '@/utils/logger';
import {
  createHighlightRepository,
  createHighlightStorageKey,
  isExtensionContextInvalidated,
  toHighlightListItem,
  type HighlightListItem,
  type PersistedHighlightSource,
} from './highlightStore';
import {
  isDuplicateSelection,
  isKeyboardSelectionKey,
  selectionSignature,
  shouldCommitOnKeyUp,
  validateSelection,
} from './selectionCapture';

export { type HighlightListItem } from './highlightStore';

const HIGHLIGHT_CLASS = 'fanyi-highlight-wrap';
const EXCEPT_SELECTORS = [
  'script', 'style', 'noscript', 'input', 'textarea', 'select', 'option', 'button',
  '[contenteditable="true"]', '[contenteditable=""]',
  '.fanyi-status-overlay', '.fanyi-floating-btn', '.fanyi-config-panel', '.fanyi-pdfjs-translation',
];
const DOM_QUIET_MS = 250;
const DOM_SETTLE_MAX_MS = 1_800;
const RESTORE_RETRY_LIMIT = 8;
const RESTORE_RETRY_WINDOW_MS = 15_000;

export interface PersistentHighlighterController {
  start(): Promise<void>;
  /** Call after a same-document SPA route change. */
  navigate(): Promise<void>;
  /** List this page's persisted highlights. Works even when storage is unavailable (returns cached items). */
  list(): Promise<HighlightListItem[]>;
  /** Remove one highlight from the DOM and persisted storage. */
  remove(id: string): Promise<void>;
  /** Scroll the page to one highlight and flash it. */
  jumpTo(id: string): Promise<boolean>;
  dispose(): void;
}

function isSupportedPageUrl(value: string): boolean {
  return /^https?:\/\//i.test(value) || /^file:\/\//i.test(value);
}

/** Wait for the initial document render to become quiet before resolving DOM paths. */
function waitForDomToSettle(): Promise<void> {
  const root = document.body || document.documentElement;
  if (!root || typeof MutationObserver === 'undefined') {
    return new Promise((resolve) => setTimeout(resolve, DOM_QUIET_MS));
  }
  return new Promise((resolve) => {
    let quietTimer: ReturnType<typeof setTimeout> | undefined;
    let maxTimer: ReturnType<typeof setTimeout> | undefined;
    const observer = new MutationObserver(() => {
      if (quietTimer) clearTimeout(quietTimer);
      quietTimer = setTimeout(finish, DOM_QUIET_MS);
    });
    const finish = () => {
      observer.disconnect();
      if (quietTimer) clearTimeout(quietTimer);
      if (maxTimer) clearTimeout(maxTimer);
      resolve();
    };
    observer.observe(root, { childList: true, characterData: true, subtree: true });
    quietTimer = setTimeout(finish, DOM_QUIET_MS);
    maxTimer = setTimeout(finish, DOM_SETTLE_MAX_MS);
  });
}

function sourceToRecord(source: unknown): PersistedHighlightSource | null {
  if (!source || typeof source !== 'object') return null;
  const candidate = source as Record<string, unknown>;
  if (typeof candidate.id !== 'string' || typeof candidate.text !== 'string'
    || !candidate.startMeta || !candidate.endMeta) return null;
  // The repository performs strict metadata validation and JSON cloning.
  return {
    id: candidate.id,
    text: candidate.text,
    startMeta: candidate.startMeta as PersistedHighlightSource['startMeta'],
    endMeta: candidate.endMeta as PersistedHighlightSource['endMeta'],
    ...(candidate.extra !== undefined ? { extra: candidate.extra } : {}),
  };
}

function restoreOne(highlighter: Highlighter, record: PersistedHighlightSource): boolean {
  try {
    if (highlighter.getDoms(record.id).length > 0) return true;
    highlighter.fromStore(record.startMeta, record.endMeta, record.text, record.id, record.extra);
    return highlighter.getDoms(record.id).length > 0;
  } catch (error) {
    logger.debug('[Highlighter] A saved highlight could not be restored yet:', error);
    return false;
  }
}

export function createPersistentHighlighter(): PersistentHighlighterController {
  const repository = createHighlightRepository(browser.storage.local);
  let instance: Highlighter | null = null;
  let storageKey: string | null = null;
  let detachSelectionCapture: (() => void) | null = null;
  let restoreObserver: MutationObserver | null = null;
  let restoreTimer: ReturnType<typeof setTimeout> | undefined;
  let restoreDeadline: ReturnType<typeof setTimeout> | undefined;
  let suppressEvents = false;
  let started = false;
  let requestedPageUrl: string | null = null;
  let generation = 0;
  let transition: Promise<void> = Promise.resolve();
  // 扩展重载后旧 content script 的 storage 上下文永久失效；标记后短路所有读写，
  // 高亮退化为本页内存态，避免每次操作都抛 "Extension context invalidated." 刷屏。
  let storageUnavailable = false;
  let invalidationNoticeShown = false;
  // This page's highlight records, mirrored from the active highlighter's events.
  // Kept at controller scope so list()/remove() can serve the sidepanel manager.
  const pageRecords = new Map<string, PersistedHighlightSource>();

  function stopRestoreRetry(): void {
    restoreObserver?.disconnect();
    restoreObserver = null;
    if (restoreTimer) clearTimeout(restoreTimer);
    if (restoreDeadline) clearTimeout(restoreDeadline);
    restoreTimer = undefined;
    restoreDeadline = undefined;
  }

  /**
   * 扩展重载/更新后，本页的旧 content script 仍能操作 DOM，但 storage 上下文已失效。
   * 返回 true 表示本次错误属于该终态，调用方应立即停止后续存储调用。
   */
  function handleStorageError(error: unknown): boolean {
    if (!isExtensionContextInvalidated(error)) return false;
    storageUnavailable = true;
    if (!invalidationNoticeShown) {
      invalidationNoticeShown = true;
      logger.info('[Highlighter] 扩展已更新，本页历史高亮需刷新页面后恢复；期间仍可正常高亮。');
    }
    return true;
  }

  function disposeCurrentPage(removeWrappers: boolean): void {
    stopRestoreRetry();
    detachSelectionCapture?.();
    detachSelectionCapture = null;
    pageRecords.clear();
    if (!instance) {
      storageKey = null;
      return;
    }
    suppressEvents = true;
    try {
      instance.stop();
      if (removeWrappers) instance.removeAll();
      instance.dispose();
    } catch (error) {
      logger.debug('[Highlighter] Cleanup skipped an already-disposed instance:', error);
    } finally {
      suppressEvents = false;
      instance = null;
      storageKey = null;
    }
  }

  function schedulePersist(
    key: string,
    records: Map<string, PersistedHighlightSource>,
    queue: { current: Promise<void> },
  ): void {
    if (storageUnavailable) return;
    const snapshot = Array.from(records.values());
    queue.current = queue.current
      .catch(() => undefined)
      .then(() => (storageUnavailable ? undefined : repository.save(key, snapshot)))
      .catch((error: unknown) => {
        if (handleStorageError(error)) return;
        logger.warn('[Highlighter] 本地高亮保存失败；当前页面高亮仍保留在内存中。', error);
      });
  }

  function restoreWithRetry(target: Highlighter, records: PersistedHighlightSource[]): void {
    if (!records.length || typeof MutationObserver === 'undefined') return;
    const pending = new Map(records.map((record) => [record.id, record]));
    let attempts = 0;
    const retry = () => {
      for (const [id, record] of pending) {
        if (restoreOne(target, record)) pending.delete(id);
      }
      if (pending.size === 0 || attempts >= RESTORE_RETRY_LIMIT) {
        stopRestoreRetry();
        if (pending.size > 0) {
          logger.warn('[Highlighter] 部分历史高亮未能匹配当前页面结构。', { count: pending.size });
        }
      }
    };
    restoreObserver = new MutationObserver(() => {
      if (pending.size === 0 || attempts >= RESTORE_RETRY_LIMIT) return;
      if (restoreTimer) clearTimeout(restoreTimer);
      restoreTimer = setTimeout(() => {
        attempts += 1;
        retry();
      }, 350);
    });
    restoreObserver.observe(document.body || document.documentElement, {
      childList: true, characterData: true, subtree: true,
    });
    restoreDeadline = setTimeout(() => {
      stopRestoreRetry();
      if (pending.size > 0) {
        logger.warn('[Highlighter] 页面动态内容加载后仍有高亮无法恢复。', { count: pending.size });
      }
    }, RESTORE_RETRY_WINDOW_MS);
  }

  /**
   * 自己接管选区触发：捕获阶段的 pointerup/keyup/selectionchange 读取当前选区，
   * 交给 fromRange 渲染。这样站点在冒泡阶段 stopPropagation() 也拦不住划词。
   * 刻意不调用 highlighter.run()——它绑定的是冒泡 mouseup，正是失效的根源。
   * 键盘选区要等 Shift 松开或选区静默后才提交；中途提交会清空选区，把选词截断。
   */
  function installSelectionCapture(highlighter: Highlighter): () => void {
    let pointerActive = false;
    let keyboardSelecting = false;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    let lastSelection: { signature: string; at: number } | null = null;

    const commit = () => {
      if (instance !== highlighter) return;
      const selection = typeof window.getSelection === 'function' ? window.getSelection() : null;
      const valid = validateSelection(selection, document, EXCEPT_SELECTORS);
      if (!valid) return;
      const signature = selectionSignature(valid.text, valid.range);
      const now = Date.now();
      if (isDuplicateSelection(signature, lastSelection, now)) return;
      lastSelection = { signature, at: now };
      try {
        highlighter.fromRange(valid.range, { selection: 'clear' });
      } catch (error) {
        lastSelection = null;
        logger.debug('[Highlighter] 选区未能转换为高亮:', error);
      }
    };

    const scheduleCommit = () => {
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = setTimeout(commit, 180);
    };
    const onPointerDown = () => {
      pointerActive = true;
      keyboardSelecting = false;
      if (settleTimer) clearTimeout(settleTimer);
    };
    const onPointerEnd = () => {
      pointerActive = false;
      queueMicrotask(commit);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.shiftKey && isKeyboardSelectionKey(event.key)) keyboardSelecting = true;
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === 'Shift') {
        keyboardSelecting = false;
      } else if (!shouldCommitOnKeyUp(event)) {
        return;
      }
      scheduleCommit();
    };
    const onSelectionChange = () => {
      if (pointerActive || keyboardSelecting) return;
      scheduleCommit();
    };

    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('pointerup', onPointerEnd, true);
    document.addEventListener('pointercancel', onPointerEnd, true);
    document.addEventListener('mouseup', onPointerEnd, true);
    document.addEventListener('touchend', onPointerEnd, true);
    document.addEventListener('keydown', onKeyDown as EventListener, true);
    document.addEventListener('keyup', onKeyUp as EventListener, true);
    document.addEventListener('selectionchange', onSelectionChange, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('pointerup', onPointerEnd, true);
      document.removeEventListener('pointercancel', onPointerEnd, true);
      document.removeEventListener('mouseup', onPointerEnd, true);
      document.removeEventListener('touchend', onPointerEnd, true);
      document.removeEventListener('keydown', onKeyDown as EventListener, true);
      document.removeEventListener('keyup', onKeyUp as EventListener, true);
      document.removeEventListener('selectionchange', onSelectionChange, true);
      if (settleTimer) clearTimeout(settleTimer);
    };
  }

  async function activatePage(pageUrl: string, currentGeneration: number): Promise<void> {
    const key = await createHighlightStorageKey(pageUrl);
    if (currentGeneration !== generation || requestedPageUrl !== pageUrl) return;

    let saved: PersistedHighlightSource[] = [];
    if (!storageUnavailable) {
      try {
        saved = await repository.load(key);
      } catch (error) {
        if (!handleStorageError(error)) {
          logger.warn('[Highlighter] 无法读取本页历史高亮，将继续提供临时高亮。', error);
        }
      }
    }
    if (currentGeneration !== generation || requestedPageUrl !== pageUrl) return;

    const highlighter = new Highlighter({
      $root: document,
      exceptSelectors: EXCEPT_SELECTORS,
      style: { className: HIGHLIGHT_CLASS },
    });
    pageRecords.clear();
    for (const record of saved) pageRecords.set(record.id, record);
    const writeQueue = { current: Promise.resolve() };

    highlighter.on(Highlighter.event.CREATE, (data: { sources: unknown[]; type: string }) => {
      if (suppressEvents || data.type !== 'from-input' || !Array.isArray(data.sources)) return;
      for (const source of data.sources) {
        const record = sourceToRecord(source);
        if (record) pageRecords.set(record.id, record);
      }
      if (storageKey) schedulePersist(storageKey, pageRecords, writeQueue);
    });
    highlighter.on(Highlighter.event.REMOVE, (data: { ids: string[] }) => {
      if (suppressEvents || !Array.isArray(data.ids)) return;
      for (const id of data.ids) pageRecords.delete(id);
      if (storageKey) schedulePersist(storageKey, pageRecords, writeQueue);
    });

    instance = highlighter;
    storageKey = key;
    // 立即开放划词，不等 DOM 静止（最长 1.8s），否则页面刚加载时用户划词无反应。
    detachSelectionCapture = installSelectionCapture(highlighter);

    await waitForDomToSettle();
    if (currentGeneration !== generation || requestedPageUrl !== pageUrl) return;

    let restoredCount = 0;
    for (const record of saved) {
      if (restoreOne(highlighter, record)) restoredCount += 1;
    }
    restoreWithRetry(highlighter, saved.filter((record) => highlighter.getDoms(record.id).length === 0));
    logger.debug('[Highlighter] 已启动本页高亮。', { restored: restoredCount, saved: saved.length });
  }

  function navigate(): Promise<void> {
    let pageUrl: string;
    try {
      pageUrl = window.location.href;
      if (!isSupportedPageUrl(pageUrl)) {
        requestedPageUrl = null;
        generation += 1;
        disposeCurrentPage(true);
        return Promise.resolve();
      }
      const url = new URL(pageUrl);
      url.hash = '';
      pageUrl = url.href;
    } catch {
      return Promise.resolve();
    }

    if (pageUrl === requestedPageUrl) return transition;
    requestedPageUrl = pageUrl;
    generation += 1;
    const currentGeneration = generation;
    disposeCurrentPage(true);
    transition = transition
      .catch(() => undefined)
      .then(() => activatePage(pageUrl, currentGeneration))
      .catch((error: unknown) => {
        if (currentGeneration === generation) logger.error('[Highlighter] 本页高亮初始化失败。', error);
      });
    return transition;
  }

  return {
    start(): Promise<void> {
      if (started) return transition;
      started = true;
      return navigate();
    },
    navigate,
    async list(): Promise<HighlightListItem[]> {
      // Prefer persisted storage so the sidepanel sees this page's highlights even
      // before the highlighter finishes its DOM-settle startup. Fall back to the
      // in-memory mirror when storage is gone (extension reloaded in-place).
      if (!storageUnavailable && storageKey) {
        try {
          const saved = await repository.load(storageKey);
          const byId = new Map(saved.map((record) => [record.id, record]));
          for (const [id, record] of pageRecords) if (!byId.has(id)) byId.set(id, record);
          return Array.from(byId.values()).map((record) =>
            toHighlightListItem(record, (instance?.getDoms(record.id).length ?? 0) > 0));
        } catch (error) {
          if (!handleStorageError(error)) {
            logger.debug('[Highlighter] 读取高亮列表失败，改用内存记录。', error);
          }
        }
      }
      return Array.from(pageRecords.values()).map((record) =>
        toHighlightListItem(record, (instance?.getDoms(record.id).length ?? 0) > 0));
    },
    async remove(id: string): Promise<void> {
      pageRecords.delete(id);
      // instance.remove() emits REMOVE, whose handler already persists the change.
      instance?.remove(id);
    },
    async jumpTo(id: string): Promise<boolean> {
      const doms = instance?.getDoms(id) ?? [];
      const target = doms[0];
      if (!target) return false;
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      target.classList.add('fanyi-highlight-focus');
      window.setTimeout(() => target.classList.remove('fanyi-highlight-focus'), 1500);
      return true;
    },
    dispose(): void {
      generation += 1;
      requestedPageUrl = null;
      disposeCurrentPage(true);
    },
  };
}
