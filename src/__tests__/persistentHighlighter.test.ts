import { describe, expect, it, vi, beforeEach } from 'vitest';
import type Highlighter from 'web-highlighter';
import {
  createHighlightRepository,
  createHighlightStorageKey,
  isExtensionContextInvalidated,
  isHighlightStorageChange,
  mergeHighlightRecords,
  HIGHLIGHT_STORAGE_PREFIX,
  MAX_HIGHLIGHT_PAGE_BYTES,
  normalizeHighlightPageUrl,
  normalizePersistedHighlight,
  toHighlightListItem,
  HIGHLIGHT_LIST_TEXT_LIMIT,
  highlightTextMatches,
  normalizeHighlightText,
  type HighlightStorageArea,
  type PersistedHighlightSource,
} from '../entrypoints/content/highlightStore';
import { createPersistentHighlighter, restoreOne } from '../entrypoints/content/persistentHighlighter';

function selectDomText(textNode: Node, start: number, end: number): void {
  const range = document.createRange();
  range.setStart(textNode, start);
  range.setEnd(textNode, end);
  const selection = window.getSelection();
  if (!selection) throw new Error('Selection API unavailable');
  selection.removeAllRanges();
  selection.addRange(range);
}

const controllerStorage = new Map<string, unknown>();
vi.mock('webextension-polyfill', () => ({
  default: {
    storage: {
      local: {
        get: vi.fn(async (key: string) => {
          const value = controllerStorage.get(key);
          return value === undefined ? {} : { [key]: value };
        }),
        set: vi.fn(async (items: Record<string, unknown>) => {
          for (const [key, value] of Object.entries(items)) controllerStorage.set(key, value);
        }),
        remove: vi.fn(async (key: string) => { controllerStorage.delete(key); }),
      },
    },
  },
}));

function makeHighlight(id = 'highlight-1'): PersistedHighlightSource {
  return {
    id,
    text: 'A saved passage.',
    startMeta: { parentTagName: 'P', parentIndex: 0, textOffset: 4 },
    endMeta: { parentTagName: 'P', parentIndex: 0, textOffset: 20 },
  };
}
function createMemoryStorage(): HighlightStorageArea & { values: Map<string, unknown> } {
  const values = new Map<string, unknown>();
  return {
    values,
    get: vi.fn(async (key: string | string[]) => {
      const keys = Array.isArray(key) ? key : [key];
      return Object.fromEntries(keys.filter((item) => values.has(item)).map((item) => [item, values.get(item)]));
    }),
    set: vi.fn(async (items: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(items)) values.set(key, value);
    }),
    remove: vi.fn(async (key: string | string[]) => {
      for (const item of Array.isArray(key) ? key : [key]) values.delete(item);
    }),
  };
}

describe('highlight storage change detection', () => {
  it('only reacts to highlight keys in local storage', () => {
    expect(isHighlightStorageChange({ [`${HIGHLIGHT_STORAGE_PREFIX}abc`]: {} }, 'local')).toBe(true);
    expect(isHighlightStorageChange({ [`${HIGHLIGHT_STORAGE_PREFIX}abc`]: {} }, 'session')).toBe(false);
    expect(isHighlightStorageChange({ 'local:config': {} }, 'local')).toBe(false);
  });
});

describe('extension context invalidation', () => {
  it('recognizes the reload-time storage error from an Error instance or a plain string', () => {
    expect(isExtensionContextInvalidated(new Error('Extension context invalidated.'))).toBe(true);
    expect(isExtensionContextInvalidated('Extension context invalidated.')).toBe(true);
    expect(isExtensionContextInvalidated(new Error('extension context INVALIDATED'))).toBe(true);
  });

  it('does not treat ordinary storage failures as a lost extension context', () => {
    expect(isExtensionContextInvalidated(new Error('QuotaExceededError'))).toBe(false);
    expect(isExtensionContextInvalidated(new Error('Failed to fetch'))).toBe(false);
    expect(isExtensionContextInvalidated(null)).toBe(false);
    expect(isExtensionContextInvalidated({ message: 'Extension context invalidated.' })).toBe(false);
  });
});

describe('highlight content consistency', () => {
  it('normalizes whitespace before comparing restored text', () => {
    expect(normalizeHighlightText('  a\n  b\t c ')).toBe('a b c');
    expect(highlightTextMatches([{ textContent: 'a\n b  c' }], 'a b c')).toBe(true);
  });

  it('rejects highlights whose DOM text no longer matches the saved text', () => {
    expect(highlightTextMatches([{ textContent: 'different text' }], 'a b c')).toBe(false);
    expect(highlightTextMatches([], 'a b c')).toBe(false);
    expect(highlightTextMatches([{ textContent: 'a b c' }], '')).toBe(false);
  });
});

describe('persisted highlight restore outcome', () => {
  const record = makeHighlight();

  function fakeHighlighter(initial: Array<{ textContent: string }>, stored: Array<{ textContent: string }>) {
    let doms = initial;
    return {
      getDoms: vi.fn(() => doms),
      fromStore: vi.fn(() => { doms = stored; }),
    };
  }

  it('restores when the existing wrapper still matches the saved text', () => {
    const fake = fakeHighlighter([{ textContent: record.text }], []);
    const discard = vi.fn();
    expect(restoreOne(fake as unknown as Highlighter, record, discard)).toBe('restored');
    expect(fake.fromStore).not.toHaveBeenCalled();
    expect(discard).not.toHaveBeenCalled();
  });

  it('marks changed text as stale without retrying fromStore', () => {
    const fake = fakeHighlighter([{ textContent: 'changed text' }], [{ textContent: record.text }]);
    const discard = vi.fn();
    expect(restoreOne(fake as unknown as Highlighter, record, discard)).toBe('stale');
    expect(fake.fromStore).not.toHaveBeenCalled();
    expect(discard).toHaveBeenCalledWith(record.id);
  });

  it('restores from stored metadata when the wrapper is not in the DOM', () => {
    const fake = fakeHighlighter([], [{ textContent: record.text }]);
    const discard = vi.fn();
    expect(restoreOne(fake as unknown as Highlighter, record, discard)).toBe('restored');
    expect(fake.fromStore).toHaveBeenCalledOnce();
    expect(discard).not.toHaveBeenCalled();
  });

  it('marks a restored wrapper with changed text as stale', () => {
    const fake = fakeHighlighter([], [{ textContent: 'changed text' }]);
    const discard = vi.fn();
    expect(restoreOne(fake as unknown as Highlighter, record, discard)).toBe('stale');
    expect(discard).toHaveBeenCalledWith(record.id);
  });

  it('stays pending when the saved node is absent from the current DOM', () => {
    const fake = fakeHighlighter([], []);
    const discard = vi.fn();
    expect(restoreOne(fake as unknown as Highlighter, record, discard)).toBe('pending');
    expect(discard).not.toHaveBeenCalled();
  });

  it('stays pending when fromStore throws', () => {
    const fake = fakeHighlighter([], []);
    fake.fromStore.mockImplementation(() => { throw new Error('not in DOM'); });
    expect(restoreOne(fake as unknown as Highlighter, record, vi.fn())).toBe('pending');
  });
});

describe('sidepanel highlight list items', () => {
  it('keeps short text intact and reports DOM presence', () => {
    const item = toHighlightListItem(makeHighlight(), true);
    expect(item).toEqual({ id: 'highlight-1', text: 'A saved passage.', inDom: true });
  });

  it('clips long text for display without exposing the full passage', () => {
    const long = '字'.repeat(HIGHLIGHT_LIST_TEXT_LIMIT + 40);
    const item = toHighlightListItem({ ...makeHighlight(), text: long }, false);
    expect(item.text).toBe('字'.repeat(HIGHLIGHT_LIST_TEXT_LIMIT) + '…');
    expect(item.text).toHaveLength(HIGHLIGHT_LIST_TEXT_LIMIT + 1);
    expect(item.inDom).toBe(false);
  });
});

describe('cross-tab highlight merge', () => {
  const a = makeHighlight('a');
  const b = makeHighlight('b');

  it('keeps highlights added by another tab while saving local ones', () => {
    const { merged } = mergeHighlightRecords([a], [b], new Set(), new Set(['a']));
    expect(merged.map((record) => record.id).sort()).toEqual(['a', 'b']);
  });

  it('never resurrects ids deleted in this tab', () => {
    const { merged } = mergeHighlightRecords([a, b], [a], new Set(['b']), new Set(['a', 'b']));
    expect(merged.map((record) => record.id)).toEqual(['a']);
  });

  it('reports ids deleted by another tab using the stored baseline', () => {
    const { merged, externalDeletedIds } = mergeHighlightRecords(
      [a], [a, b], new Set(), new Set(['a', 'b']),
    );
    expect(externalDeletedIds).toEqual(['b']);
    expect(merged.map((record) => record.id)).toEqual(['a']);
  });

  it('unions stored and local records on the first write without a baseline', () => {
    const { merged, externalDeletedIds } = mergeHighlightRecords([a], [b], new Set(), null);
    expect(externalDeletedIds).toEqual([]);
    expect(merged.map((record) => record.id).sort()).toEqual(['a', 'b']);
  });
});

describe('persistent highlight storage', () => {
  it('treats ordinary anchor fragments as the same document while preserving query identity', () => {
    expect(normalizeHighlightPageUrl('https://example.com/article?edition=1#section-a'))
      .toBe('https://example.com/article?edition=1');
    expect(normalizeHighlightPageUrl('https://example.com/article?edition=1#section-b'))
      .toBe('https://example.com/article?edition=1');
    expect(normalizeHighlightPageUrl('https://example.com/article?edition=2#section-a'))
      .not.toBe(normalizeHighlightPageUrl('https://example.com/article?edition=1#section-a'));
  });

  it('derives stable URL-specific keys without embedding the raw URL', async () => {
    const first = await createHighlightStorageKey('https://example.com/book/chapter-1?lang=en#top');
    const sameDocument = await createHighlightStorageKey('https://example.com/book/chapter-1?lang=en#bottom');
    const otherPage = await createHighlightStorageKey('https://example.com/book/chapter-2?lang=en');
    expect(first).toBe(sameDocument);
    expect(first).not.toBe(otherPage);
    expect(first).not.toContain('example.com');
  });

  it('rejects incomplete or malformed library sources', () => {
    expect(normalizePersistedHighlight(makeHighlight())).toEqual(makeHighlight());
    expect(normalizePersistedHighlight({ id: 'broken', text: 'x' })).toBeNull();
    expect(normalizePersistedHighlight({
      ...makeHighlight(),
      startMeta: { parentTagName: 'P', parentIndex: -1, textOffset: 0 },
    })).toBeNull();
  });

  it('persists by page key and restores only valid records', async () => {
    const storage = createMemoryStorage();
    const repository = createHighlightRepository(storage);
    const key = await createHighlightStorageKey('https://example.com/article');
    await repository.save(key, [makeHighlight(), { id: 'invalid' } as PersistedHighlightSource]);
    expect(await repository.load(key)).toEqual([makeHighlight()]);
    expect(storage.set).toHaveBeenCalledTimes(1);
  });

  it('removes the storage entry when the last highlight is removed', async () => {
    const storage = createMemoryStorage();
    const repository = createHighlightRepository(storage);
    const key = await createHighlightStorageKey('https://example.com/article');
    await repository.save(key, [makeHighlight()]);
    await repository.save(key, []);
    expect(await repository.load(key)).toEqual([]);
    expect(storage.remove).toHaveBeenCalledWith(key);
  });

  it('does not overwrite existing saved data when a page exceeds the storage guardrail', async () => {
    const storage = createMemoryStorage();
    const repository = createHighlightRepository(storage);
    const key = await createHighlightStorageKey('https://example.com/large');
    const existing = [makeHighlight()];
    await repository.save(key, existing);
    const oversized = makeHighlight('huge');
    oversized.text = 'x'.repeat(MAX_HIGHLIGHT_PAGE_BYTES);
    await expect(repository.save(key, [oversized])).rejects.toThrow('超过本地单页存储上限');
    expect(await repository.load(key)).toEqual(existing);
  });
});

describe('duplicate highlight prevention', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    controllerStorage.clear();
  });

  it('does not add a second record for the preserved selection', async () => {
    document.body.innerHTML = '<p>Organizing research</p>';
    const controller = createPersistentHighlighter();
    controller.setEnabled(true);
    await controller.start();

    selectDomText(document.querySelector('p')!.firstChild!, 0, 10);
    document.dispatchEvent(new Event('pointerup', { bubbles: true }));
    document.dispatchEvent(new Event('mouseup', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await controller.list()).toHaveLength(1);

    const added = await controller.highlightSelection('Organizing');
    expect(added).toBe(false);
    expect(await controller.list()).toHaveLength(1);
    controller.dispose();
  });
});
