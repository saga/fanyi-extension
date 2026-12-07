/**
 * Local, URL-scoped persistence for web-highlighter.
 * Only serializable range metadata is stored; the page URL is hashed and is not
 * copied into extension storage as plaintext.
 */
export interface HighlightDomMeta {
  parentTagName: string;
  parentIndex: number;
  textOffset: number;
  extra?: unknown;
}
export interface PersistedHighlightSource {
  id: string;
  text: string;
  startMeta: HighlightDomMeta;
  endMeta: HighlightDomMeta;
  extra?: unknown;
}
interface PersistedPageHighlights {
  version: 1;
  updatedAt: string;
  highlights: PersistedHighlightSource[];
}
export interface HighlightStorageArea {
  get(keys: string | string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
}
export const HIGHLIGHT_STORAGE_PREFIX = 'fanyi:page-highlights:v1:';
/** Sidepanel listens to storage changes to refresh its list immediately after a highlight is added/removed. */
export function isHighlightStorageChange(changes: Record<string, unknown>, areaName: string): boolean {
  return areaName === 'local'
    && Object.keys(changes).some((key) => key.startsWith(HIGHLIGHT_STORAGE_PREFIX));
}
export const MAX_HIGHLIGHT_PAGE_BYTES = 768 * 1024;
export const HIGHLIGHT_LIST_TEXT_LIMIT = 160;

/** One page highlight as shown in the sidepanel manager. Text is clipped for display only. */
export interface HighlightListItem {
  id: string;
  text: string;
  /** Whether the highlight wrapper is currently present in this page's DOM. */
  inDom: boolean;
}

/** Collapse whitespace so a saved highlight can be compared with current DOM text. */
export function normalizeHighlightText(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/**
 * 恢复前/后的内容一致性校验。只比对规范化后的文本，不比对 DOM 结构：
 * 页面结构轻微变化但文字一致时仍可恢复；文字变了则拒绝标到错误位置。
 */
export function highlightTextMatches(
  doms: ArrayLike<{ textContent: string | null }>,
  expected: string,
): boolean {
  const wanted = normalizeHighlightText(expected);
  if (!wanted || doms.length === 0) return false;
  let actual = '';
  for (let index = 0; index < doms.length; index += 1) {
    actual += doms[index]?.textContent ?? '';
  }
  return normalizeHighlightText(actual) === wanted;
}

/** Clip stored text for sidepanel display; the full text is never sent to the UI. */
export function toHighlightListItem(
  record: PersistedHighlightSource,
  presentInDom: boolean,
): HighlightListItem {
  return {
    id: record.id,
    text: record.text.length > HIGHLIGHT_LIST_TEXT_LIMIT
      ? record.text.slice(0, HIGHLIGHT_LIST_TEXT_LIMIT) + '…'
      : record.text,
    inDom: presentInDom,
  };
}

/**
 * 扩展重载后，页面里的旧 content script 仍存活，但它持有的扩展 API 上下文已被销毁。
 * 此时所有 chrome.* 调用都会抛这个错误，且在同一页面生命周期内不会自行恢复——
 * 只有重新加载页面、让新 content script 注入才能重建上下文。
 *
 * 因此这不是可重试的临时故障：识别出来后应停止后续存储调用，避免每次高亮操作
 * 都抛同一个错误并刷屏日志。
 */
export function isExtensionContextInvalidated(error: unknown): boolean {
  const message = error instanceof Error
    ? error.message
    : typeof error === 'string' ? error : '';
  return /extension context invalidated/i.test(message);
}

/** Anchor fragments share one document key; query parameters remain significant for SPA routes. */
export function normalizeHighlightPageUrl(rawUrl: string): string {
  const url = new URL(rawUrl);
  url.hash = '';
  return url.href;
}
function fallbackHash(value: string): string {
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193);
    second = Math.imul(second ^ (code + index), 0x85ebca6b);
  }
  return [first, second].map((part) => (part >>> 0).toString(16).padStart(8, '0')).join('');
}
export async function createHighlightStorageKey(rawUrl: string): Promise<string> {
  const normalizedUrl = normalizeHighlightPageUrl(rawUrl);
  if (typeof crypto !== 'undefined' && crypto.subtle && typeof TextEncoder !== 'undefined') {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(normalizedUrl));
    const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
    return HIGHLIGHT_STORAGE_PREFIX + hash;
  }
  return HIGHLIGHT_STORAGE_PREFIX + fallbackHash(normalizedUrl);
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function normalizeMeta(value: unknown): HighlightDomMeta | null {
  if (!isRecord(value)
    || typeof value.parentTagName !== 'string'
    || !Number.isInteger(value.parentIndex)
    || !Number.isInteger(value.textOffset)
    || Number(value.parentIndex) < 0
    || Number(value.textOffset) < 0) return null;

  const meta: HighlightDomMeta = {
    parentTagName: value.parentTagName,
    parentIndex: Number(value.parentIndex),
    textOffset: Number(value.textOffset),
  };
  if (value.extra !== undefined) {
    try { meta.extra = JSON.parse(JSON.stringify(value.extra)) as unknown; } catch { return null; }
  }
  return meta;
}
/** Validate and JSON-clone one source emitted by web-highlighter. */
export function normalizePersistedHighlight(value: unknown): PersistedHighlightSource | null {
  if (!isRecord(value) || typeof value.id !== 'string' || !value.id.trim() || typeof value.text !== 'string') return null;
  const startMeta = normalizeMeta(value.startMeta);
  const endMeta = normalizeMeta(value.endMeta);
  if (!startMeta || !endMeta) return null;
  const result: PersistedHighlightSource = { id: value.id, text: value.text, startMeta, endMeta };
  if (value.extra !== undefined) {
    try { result.extra = JSON.parse(JSON.stringify(value.extra)) as unknown; } catch { return null; }
  }
  return result;
}
function readStoredHighlights(value: unknown): PersistedHighlightSource[] {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.highlights)) return [];
  return value.highlights
    .map(normalizePersistedHighlight)
    .filter((item): item is PersistedHighlightSource => item !== null);
}

/**
 * 同一 URL 可能同时开在多个标签页，而存储按 URL 共享。
 * 保存前把本地快照与最新存储合并，避免后保存的标签页抹掉别的标签页新增的高亮：
 * - stored 是权威基线，保留其中本地没有的记录；
 * - tombstones 是本标签页已删除的 id，必须过滤掉（不能复活）；
 * - baselineIds 是上次读写的存储 id 集合：其中的 id 现在从存储消失，
 *   说明是别的标签页删除的，返回给调用方同步移除本地 DOM。
 */
export function mergeHighlightRecords(
  stored: PersistedHighlightSource[],
  local: PersistedHighlightSource[],
  tombstones: ReadonlySet<string>,
  baselineIds: ReadonlySet<string> | null,
): { merged: PersistedHighlightSource[]; externalDeletedIds: string[] } {
  const storedById = new Map(stored.map((record) => [record.id, record]));
  const externalDeletedIds = baselineIds
    ? [...baselineIds].filter((id) => !storedById.has(id) && !tombstones.has(id))
    : [];
  const externallyDeleted = new Set(externalDeletedIds);
  const merged = new Map(storedById);
  for (const id of tombstones) merged.delete(id);
  for (const record of local) {
    if (tombstones.has(record.id) || externallyDeleted.has(record.id)) continue;
    merged.set(record.id, record);
  }
  return { merged: [...merged.values()], externalDeletedIds };
}
export function createHighlightRepository(storage: HighlightStorageArea) {
  return {
    async load(storageKey: string): Promise<PersistedHighlightSource[]> {
      const stored = await storage.get(storageKey);
      return readStoredHighlights(stored[storageKey]);
    },
    async save(storageKey: string, highlights: PersistedHighlightSource[]): Promise<void> {
      const normalized = highlights
        .map(normalizePersistedHighlight)
        .filter((item): item is PersistedHighlightSource => item !== null);
      if (normalized.length === 0) {
        await storage.remove(storageKey);
        return;
      }
      const pageStore: PersistedPageHighlights = {
        version: 1,
        updatedAt: new Date().toISOString(),
        highlights: normalized,
      };
      const serialized = JSON.stringify(pageStore);
      const byteLength = typeof TextEncoder !== 'undefined'
        ? new TextEncoder().encode(serialized).byteLength
        : serialized.length * 2;
      if (byteLength > MAX_HIGHLIGHT_PAGE_BYTES) {
        throw new Error('本页高亮数据超过本地单页存储上限，未覆盖已有记录');
      }
      await storage.set({ [storageKey]: pageStore });
    },
    async remove(storageKey: string): Promise<void> {
      await storage.remove(storageKey);
    },
  };
}
