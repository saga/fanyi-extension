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

  it('coalesces events produced in the same turn into one storage write', async () => {
    await Promise.all([
      recordTranslationDiagnostic({ runId: 'batch-run', surface: 'pdf', stage: 'chunk-a', status: 'completed' }),
      recordTranslationDiagnostic({ runId: 'batch-run', surface: 'pdf', stage: 'chunk-b', status: 'completed' }),
      recordTranslationDiagnostic({ runId: 'batch-run', surface: 'pdf', stage: 'chunk-c', status: 'warning' }),
    ]);
    expect(await readTranslationDiagnostics()).toHaveLength(3);
    expect(storage.set).toHaveBeenCalledTimes(1);
  });

  it('does not let diagnostic storage failures affect translation callers', async () => {
    storage.set.mockRejectedValueOnce(new Error('storage quota exceeded'));
    await expect(recordTranslationDiagnostic({
      runId: 'run-storage-failure', surface: 'web', stage: 'translate', status: 'started',
    })).resolves.toBeUndefined();
  });

  it('allows only aggregate metrics and known enum fields', async () => {
    await recordTranslationDiagnostic({
      runId: 'run-safe', surface: 'web', stage: 'server-request', status: 'completed', durationMs: 25,
      details: {
        provider: 'deepseek', model: 'deepseek-chat', route: 'server', cacheSource: 'model', translationMode: 'literary', serviceRequestId: 'local-req-502', httpStatus: 200, requestBytes: 512, inputBytes: 1024, outputBytes: 800, reservedMaxTokens: 2048, outputBlocks: 3, missingInResponseCount: 0, recoveredCount: 1, stillMissingCount: 0, batchIndex: 2, attempt: 1, sourceChars: 900, jsonParseFailed: false,
        errorMessage: 'must not persist', arbitrary: 'private text', chunkId: 'could-contain-source',
        apiKey: 'secret',
      },
    });
    const events = await readTranslationDiagnostics();
    expect(events[0]?.details).toEqual({
      provider: 'deepseek', model: 'deepseek-chat', route: 'server', cacheSource: 'model', translationMode: 'literary', serviceRequestId: 'local-req-502', httpStatus: 200, requestBytes: 512, inputBytes: 1024, outputBytes: 800, reservedMaxTokens: 2048, outputBlocks: 3, missingInResponseCount: 0, recoveredCount: 1, stillMissingCount: 0, batchIndex: 2, attempt: 1, sourceChars: 900, jsonParseFailed: false,
    });
  });

  it('re-sanitizes legacy stored events when exporting', async () => {
    storage.state.data['translationDiagnostics.v1'] = [{
      id: 'legacy-event', runId: 'legacy-run', at: new Date().toISOString(),
      surface: 'web', stage: 'legacy', status: 'completed', details: {
        provider: 'deepseek', responseBody: 'private response', url: 'https://private.test',
      },
    }];
    const exported = JSON.parse(await exportTranslationDiagnostics()) as {
      schemaVersion: number; events: Array<{ details: Record<string, unknown> }>;
    };
    expect(exported.schemaVersion).toBe(2);
    expect(exported.events[0]?.details).toEqual({ provider: 'deepseek' });
  });

  it('excludes expired events from the export', async () => {
    storage.state.data['translationDiagnostics.v1'] = [{
      id: 'expired-event', runId: 'old-run',
      at: new Date(Date.now() - 20 * 24 * 60 * 60 * 1000).toISOString(),
      surface: 'web', stage: 'legacy', status: 'completed', details: { provider: 'deepseek' },
    }];
    const exported = JSON.parse(await exportTranslationDiagnostics()) as { eventCount: number };
    expect(exported.eventCount).toBe(0);
  });

  it('exports a versioned JSON document and can clear it', async () => {
    await recordTranslationDiagnostic({
      runId: 'run-2', surface: 'web', stage: 'translate', status: 'started',
    });
    const exported = JSON.parse(await exportTranslationDiagnostics()) as { schemaVersion: number; eventCount: number };
    expect(exported.schemaVersion).toBe(2);
    expect(exported.eventCount).toBe(1);
    await clearTranslationDiagnostics();
    expect(await readTranslationDiagnostics()).toEqual([]);
  });
});
