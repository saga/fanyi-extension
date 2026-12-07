import browser from 'webextension-polyfill';
import Highlighter from 'web-highlighter';
import { logger } from '@/utils/logger';
import {
  createHighlightRepository,
  createHighlightStorageKey,
  highlightTextMatches,
  isExtensionContextInvalidated,
  mergeHighlightRecords,
  toHighlightListItem,
  type HighlightListItem,
  type PersistedHighlightSource,
} from './highlightStore';
import {
  isDuplicateSelection,
  isSelectionInsideHighlight,
  isSelectionRangeUsable,
  normalizeSelectionText,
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
// 右键菜单打开时部分浏览器会折叠选区；缓存保留一小段时间供菜单消息取用。
const SELECTION_CACHE_TTL_MS = 60_000;
// 同一次划词的 pointerup/mouseup 接连触发，成功高亮后冷却期内不再提交。
const COMMIT_COOLDOWN_MS = 500;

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
  /** Auto-highlight when a selection ends; explicit right-click highlight stays available either way. */
  setEnabled(enabled: boolean): void;
  /** Highlight the current (or last cached) selection; used by the right-click menu. */
  highlightSelection(expectedText?: string): Promise<boolean>;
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

/**
 * restored — wrapper present and text matches; stale — content changed, wrapper discarded;
 * pending — the referenced node is not in the current DOM yet (virtualized feed etc.).
 */
export type RestoreOutcome = 'restored' | 'stale' | 'pending';

export function restoreOne(
  highlighter: Highlighter,
  record: PersistedHighlightSource,
  discardStale: (id: string) => void,
): RestoreOutcome {
  try {
    const existing = highlighter.getDoms(record.id);
    if (existing.length > 0) {
      if (highlightTextMatches(existing, record.text)) return 'restored';
      discardStale(record.id);
      return 'stale';
    }
    highlighter.fromStore(record.startMeta, record.endMeta, record.text, record.id, record.extra);
    const doms = highlighter.getDoms(record.id);
    if (doms.length === 0) return 'pending';
    if (!highlightTextMatches(doms, record.text)) {
      discardStale(record.id);
      return 'stale';
    }
    return 'restored';
  } catch (error) {
    logger.debug('[Highlighter] A saved highlight could not be restored yet:', error);
    return 'pending';
  }
}

export function createPersistentHighlighter(): PersistentHighlighterController {
  const repository = createHighlightRepository(browser.storage.local);
  let instance: Highlighter | null = null;
  let storageKey: string | null = null;
  let detachSelectionCapture: (() => void) | null = null;
  let highlightFromSelection: ((expectedText?: string) => boolean) | null = null;
  let cancelPendingSelectionCommit: (() => void) | null = null;
  let autoHighlightEnabled = false;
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
  // 本页已删除的 id；保存时用于阻止其他标签页的旧快照把它复活。
  const tombstones = new Set<string>();
  // 上次读/写存储时看到的 id 集合，用于识别其他标签页的删除。
  let lastStoredIds: Set<string> | null = null;
  // 主动持久化入口：库对不在 DOM 中的高亮不发 REMOVE 事件，删除必须显式落盘。
  let persistCurrent: (() => void) | null = null;

  /** 内容已变化的历史高亮不重新绘制；保留存储记录，侧栏会以 inDom=false 显示。 */
  function removeStaleHighlight(highlighter: Highlighter, id: string): void {
    const previous = suppressEvents;
    suppressEvents = true;
    try {
      highlighter.remove(id);
      logger.debug('[Highlighter] 跳过内容已变化的历史高亮。', id);
    } catch {
      /* 包装已不存在，无需处理 */
    } finally {
      suppressEvents = previous;
    }
  }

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
    highlightFromSelection = null;
    cancelPendingSelectionCommit = null;
    persistCurrent = null;
    tombstones.clear();
    lastStoredIds = null;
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

  /** 静默移除 DOM 包装（不发 REMOVE，避免被当成用户删除再次持久化）。 */
  function removeWrapperQuietly(id: string): void {
    const previous = suppressEvents;
    suppressEvents = true;
    try {
      instance?.remove(id);
    } catch {
      /* 包装已不存在，无需处理 */
    } finally {
      suppressEvents = previous;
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
      .then(async () => {
        if (storageUnavailable) return;
        if (storageKey !== key) {
          // 已离开该页面：按原样写完这次快照，不改动新页面的状态。
          await repository.save(key, snapshot);
          return;
        }
        const stored = await repository.load(key);
        const { merged, externalDeletedIds } = mergeHighlightRecords(
          stored, snapshot, tombstones, lastStoredIds,
        );
        for (const id of externalDeletedIds) {
          pageRecords.delete(id);
          removeWrapperQuietly(id);
        }
        lastStoredIds = new Set(merged.map((record) => record.id));
        await repository.save(key, merged);
      })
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
        // 用户可能已在侧栏删除该高亮（甚至就在等待 DOM 静止期间）：
        // 不再为已删除的记录重建 DOM 包装。
        if (tombstones.has(id) || !pageRecords.has(id)) {
          pending.delete(id);
          continue;
        }
        // stale records are kept in storage but shown as inDom=false; they must not
        // stay in the retry queue or produce a warning 15 seconds later.
        if (restoreOne(target, record, (staleId) => removeStaleHighlight(target, staleId)) !== 'pending') {
          pending.delete(id);
        }
      }
      if (pending.size === 0 || attempts >= RESTORE_RETRY_LIMIT) {
        stopRestoreRetry();
        if (pending.size > 0) {
          logger.debug('[Highlighter] 部分历史高亮暂未出现在当前 DOM。', { count: pending.size });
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
        // 虚拟列表/动态 feed 中被滚出的段落本来就不在 DOM。记录仍在存储中，
        // 侧栏以 inDom=false 显示，属于预期状态，不是需要用户处理的错误。
        logger.debug('[Highlighter] 页面动态内容加载后仍有高亮不在当前 DOM。', { count: pending.size });
      }
    }, RESTORE_RETRY_WINDOW_MS);
  }

  /**
   * 自己接管选区：捕获阶段读取 Selection，避开站点在冒泡阶段 stopPropagation()。
   * 自动提交只在「高亮模式」开启时发生；关闭时仍缓存最近一次有效选区，供右键菜单显式高亮。
   * 刻意不调用 highlighter.run()——它绑定的是冒泡 mouseup，正是失效的根源。
   * 提交只在 pointerup / 松开 Shift / Ctrl+A 这些「选区已确定」的时刻发生。
   */
  function installSelectionCapture(
    highlighter: Highlighter,
    onHighlightCreated: (source: unknown) => void,
  ): () => void {
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    let lastSelection: { signature: string; at: number } | null = null;
    // pointerup 与 mouseup 会在同一次划词中接连触发；高亮成功后设冷却时间，
    // 避免第二个事件对刚重建的选区再提交一次（签名会因包装节点改变而失效）。
    let committedAt = 0;
    // 右键"高亮"时选区可能已被折叠；缓存 Range 让菜单仍能命中刚才选中的文字。
    let cachedRange: Range | null = null;
    let cachedText = '';
    let cachedAt = 0;

    const currentSelection = () => typeof window.getSelection === 'function'
      ? window.getSelection()
      : null;

    const remember = () => {
      const valid = validateSelection(currentSelection(), document, EXCEPT_SELECTORS);
      // 选区被右键/失焦折叠时不清除缓存：菜单消息随后还要用它。
      if (!valid) return;
      cachedRange = valid.range.cloneRange();
      cachedText = valid.text;
      cachedAt = Date.now();
    };

    /** fromRange 会拆文本节点，浏览器会把原选区清空；用高亮包装节点重建同一段选区。 */
    const restoreSelection = (doms: HTMLElement[]) => {
      const first = doms[0];
      const last = doms[doms.length - 1];
      if (!first || !last) return;
      const selection = currentSelection();
      if (!selection) return;
      const restored = document.createRange();
      restored.setStartBefore(first);
      restored.setEndAfter(last);
      selection.removeAllRanges();
      selection.addRange(restored);
    };

    const safeCloneRange = (range: Range): Range | null => {
      try {
        return range.cloneRange();
      } catch {
        return null;
      }
    };

    /** 高亮失败时把用户原选区还回去，避免「点了高亮反而选不中了」。 */
    const restoreClonedSelection = (snapshot: Range | null) => {
      if (!snapshot) return;
      try {
        if (!document.contains(snapshot.startContainer) || !document.contains(snapshot.endContainer)) return;
        const selection = currentSelection();
        if (!selection) return;
        selection.removeAllRanges();
        selection.addRange(snapshot);
      } catch {
        // 节点已被库拆分且无法恢复时放弃，不让它影响后续选择。
      }
    };

    const applyRange = (range: Range, text: string, dedupe: boolean): boolean => {
      if (instance !== highlighter) return false;
      // 选区已完全落在某条高亮内时跳过：库对部分重叠已有 wrapper 的选区会抛错，
      // 且重复高亮同一段文字没有意义。选区仍然保留给用户复制。
      if (isSelectionInsideHighlight(range, `.${HIGHLIGHT_CLASS}`, document)) return false;
      const signature = selectionSignature(text, range);
      const now = Date.now();
      if (dedupe && (now - committedAt < COMMIT_COOLDOWN_MS
        || isDuplicateSelection(signature, lastSelection, now))) return false;
      if (dedupe) lastSelection = { signature, at: now };
      // 保留一份 Range 快照：库包装/拆分文本节点时会清空原生选区，
      // 无论成功或失败都要把选区还给用户，选择功能不能因高亮而丢失。
      const snapshot = safeCloneRange(range);
      try {
        // keep 而不是 clear：库在包装文本时会清掉原生选区，随后由我们按包装节点重建。
        const source = highlighter.fromRange(range, { selection: 'keep' });
        if (!source) {
          if (dedupe) lastSelection = null;
          logger.debug('[Highlighter] 选区未能转换为高亮。');
          restoreClonedSelection(snapshot);
          return false;
        }
        // 不依赖库的 CREATE 事件：它在动态页面上可能丢失或被站点事件干扰。
        // DOM 已经高亮成功后立即记录并持久化，保证侧栏列表与页面可见状态一致。
        onHighlightCreated(source);
        const doms = highlighter.getDoms(source.id);
        if (doms.length === 0) {
          restoreClonedSelection(snapshot);
          return false;
        }
        restoreSelection(doms);
        committedAt = Date.now();
        return true;
      } catch (error) {
        if (dedupe) lastSelection = null;
        logger.debug('[Highlighter] 选区未能转换为高亮:', error);
        restoreClonedSelection(snapshot);
        return false;
      }
    };

    const commit = () => {
      if (!autoHighlightEnabled) return;
      const valid = validateSelection(currentSelection(), document, EXCEPT_SELECTORS);
      if (!valid) return;
      applyRange(valid.range, valid.text, true);
    };

    highlightFromSelection = (expectedText?: string): boolean => {
      const valid = validateSelection(currentSelection(), document, EXCEPT_SELECTORS);
      if (valid && isSelectionRangeUsable(valid.range, document, expectedText)) {
        return applyRange(valid.range, valid.text, false);
      }
      // 只有右键带回了 selectionText 才用缓存；避免无选区右键时误标上次选中的文字。
      const wanted = normalizeSelectionText(expectedText || '');
      if (wanted && Date.now() - cachedAt < SELECTION_CACHE_TTL_MS
        && isSelectionRangeUsable(cachedRange, document, wanted)) {
        return applyRange(cachedRange, normalizeSelectionText(cachedText), false);
      }
      return false;
    };

    const cancelPending = () => {
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = undefined;
    };
    cancelPendingSelectionCommit = cancelPending;

    const scheduleCommit = () => {
      cancelPending();
      settleTimer = setTimeout(commit, 180);
    };
    const onPointerDown = () => {
      cancelPending();
    };
    const onPointerEnd = () => {
      remember();
      queueMicrotask(commit);
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (!shouldCommitOnKeyUp(event)) return;
      remember();
      scheduleCommit();
    };
    // selectionchange 只用于缓存选区（右键菜单要读）。
    // 提交必须由 pointerup / keyup 这类「选区已确定」的事件触发：
    // restoreSelection() 重建选区本身会触发 selectionchange，
    // 如果这里也提交，就会形成「高亮→恢复选区→再高亮」的循环。
    const onSelectionChange = () => {
      remember();
    };

    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('pointerup', onPointerEnd, true);
    document.addEventListener('pointercancel', onPointerEnd, true);
    document.addEventListener('mouseup', onPointerEnd, true);
    document.addEventListener('touchend', onPointerEnd, true);
    document.addEventListener('keyup', onKeyUp as EventListener, true);
    document.addEventListener('selectionchange', onSelectionChange, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('pointerup', onPointerEnd, true);
      document.removeEventListener('pointercancel', onPointerEnd, true);
      document.removeEventListener('mouseup', onPointerEnd, true);
      document.removeEventListener('touchend', onPointerEnd, true);
      document.removeEventListener('keyup', onKeyUp as EventListener, true);
      document.removeEventListener('selectionchange', onSelectionChange, true);
      cancelPending();
      highlightFromSelection = null;
      cancelPendingSelectionCommit = null;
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
    tombstones.clear();
    lastStoredIds = new Set(saved.map((record) => record.id));
    const writeQueue = { current: Promise.resolve() };
    const persist = () => {
      if (storageKey) schedulePersist(storageKey, pageRecords, writeQueue);
    };

    highlighter.on(Highlighter.event.CREATE, (data: { sources: unknown[]; type: string }) => {
      if (suppressEvents || data.type !== 'from-input' || !Array.isArray(data.sources)) return;
      for (const source of data.sources) {
        const record = sourceToRecord(source);
        if (record) pageRecords.set(record.id, record);
      }
      persist();
    });
    highlighter.on(Highlighter.event.REMOVE, (data: { ids: string[] }) => {
      if (suppressEvents || !Array.isArray(data.ids)) return;
      for (const id of data.ids) pageRecords.delete(id);
      persist();
    });

    instance = highlighter;
    storageKey = key;
    persistCurrent = persist;
    // 立即开放划词，不等 DOM 静止（最长 1.8s），否则页面刚加载时用户划词无反应。
    detachSelectionCapture = installSelectionCapture(highlighter, (source) => {
      const record = sourceToRecord(source);
      if (!record || pageRecords.has(record.id)) return;
      pageRecords.set(record.id, record);
      persist();
    });

    await waitForDomToSettle();
    if (currentGeneration !== generation || requestedPageUrl !== pageUrl) return;

    let restoredCount = 0;
    for (const record of saved) {
      if (tombstones.has(record.id) || !pageRecords.has(record.id)) continue;
      if (restoreOne(highlighter, record, (id) => removeStaleHighlight(highlighter, id)) === 'restored') {
        restoredCount += 1;
      }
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
          for (const [id, record] of pageRecords) {
            if (!byId.has(id) && !tombstones.has(id)) byId.set(id, record);
          }
          return Array.from(byId.values()).map((record) =>
            toHighlightListItem(record, (instance?.getDoms(record.id).length ?? 0) > 0));
        } catch (error) {
          if (!handleStorageError(error)) {
            logger.debug('[Highlighter] 读取高亮列表失败，改用内存记录。', error);
          }
        }
      }
      return Array.from(pageRecords.values())
        .filter((record) => !tombstones.has(record.id))
        .map((record) => toHighlightListItem(record, (instance?.getDoms(record.id).length ?? 0) > 0));
    },
    async remove(id: string): Promise<void> {
      const existed = (instance?.getDoms(id).length ?? 0) > 0;
      tombstones.add(id);
      pageRecords.delete(id);
      // instance.remove() 只在包装仍存在时发 REMOVE，其 handler 会持久化；
      // 不在 DOM 中的陈旧高亮没有事件，必须显式保存，否则删除只停留在内存里。
      instance?.remove(id);
      if (!existed) persistCurrent?.();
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
    setEnabled(enabled: boolean): void {
      autoHighlightEnabled = enabled;
      if (!enabled) cancelPendingSelectionCommit?.();
    },
    async highlightSelection(expectedText?: string): Promise<boolean> {
      return highlightFromSelection?.(expectedText) ?? false;
    },
    dispose(): void {
      generation += 1;
      requestedPageUrl = null;
      disposeCurrentPage(true);
    },
  };
}
