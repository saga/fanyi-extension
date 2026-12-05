import { beforeEach, describe, expect, it, vi } from 'vitest';

const storage = vi.hoisted(() => {
  const state = { data: {} as Record<string, unknown> };
  return {
    state,
    get: vi.fn(async (key: string) => ({ [key]: state.data[key] })),
    set: vi.fn(async (value: Record<string, unknown>) => { Object.assign(state.data, value); }),
    remove: vi.fn(async (key: string) => { delete state.data[key]; }),
  };
});

vi.mock('webextension-polyfill', () => ({
  default: { storage: { local: storage } },
}));

import {
  clearTranslationDiagnostics,
  exportTranslationDiagnostics,
  readTranslationDiagnostics,
  recordTranslationDiagnostic,
} from './translationDiagnostics';

describe('translation diagnostics', () => {
  beforeEach(async () => {
    storage.state.data = {};
    vi.clearAllMocks();
  });

  it('persists structured events while redacting content and credentials', async () => {
    await recordTranslationDiagnostic({
      runId: 'run-1', surface: 'pdf', stage: 'extract', status: 'completed', durationMs: 42,
      details: { pages: 3, sourceChars: 1200, apiKey: 'secret', sourceText: 'private', url: 'https://private.test' },
    });
    const events = await readTranslationDiagnostics();
    expect(events).toHaveLength(1);
    expect(events[0]?.durationMs).toBe(42);
    expect(events[0]?.details).toEqual({ pages: 3, sourceChars: 1200 });
    expect(JSON.stringify(events)).not.toContain('secret');
    expect(JSON.stringify(events)).not.toContain('private');
  });

  it('exports a versioned JSON document and can clear it', async () => {
    await recordTranslationDiagnostic({
      runId: 'run-2', surface: 'web', stage: 'translate', status: 'started',
    });
    const exported = JSON.parse(await exportTranslationDiagnostics()) as { schemaVersion: number; eventCount: number };
    expect(exported.schemaVersion).toBe(1);
    expect(exported.eventCount).toBe(1);
    await clearTranslationDiagnostics();
    expect(await readTranslationDiagnostics()).toEqual([]);
  });
});
