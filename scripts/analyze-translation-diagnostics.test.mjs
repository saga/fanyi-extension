import { describe, expect, it } from 'vitest';
import { analyzeTranslationDiagnostics, renderDiagnosticsMarkdown } from './analyze-translation-diagnostics.mjs';

describe('translation diagnostics analyzer', () => {
  it('groups events by run and summarizes latency and failure signals', () => {
    const summary = analyzeTranslationDiagnostics({
      schemaVersion: 2,
      exportedAt: '2026-12-05T00:00:00.000Z',
      events: [
        { runId: 'run-1', at: '2026-12-05T00:00:00.000Z', surface: 'web', stage: 'run', status: 'started', details: {} },
        { runId: 'run-1', at: '2026-12-05T00:00:01.000Z', surface: 'web', stage: 'provider-request', status: 'completed', durationMs: 900, details: { provider: 'deepseek', model: 'deepseek-chat', missingInResponseCount: 1 } },
        { runId: 'run-1', at: '2026-12-05T00:00:02.000Z', surface: 'web', stage: 'chunk-result', status: 'warning', durationMs: 1200, details: { stillMissingCount: 1 } },
        { runId: 'run-1', at: '2026-12-05T00:00:03.000Z', surface: 'web', stage: 'run', status: 'warning', durationMs: 3000, details: { blockCount: 8, translatedCount: 7, missing: 1 } },
      ],
    });
    expect(summary.runCount).toBe(1);
    expect(summary.runs[0]?.status).toBe('warning');
    expect(summary.runs[0]?.durationMs).toBe(3000);
    expect(summary.runs[0]?.providers).toEqual(['deepseek']);
    expect(summary.runs[0]?.models).toEqual(['deepseek-chat']);
    expect(summary.runs[0]?.quality.missingInResponses).toBe(1);
    expect(summary.runs[0]?.quality.missingSegments).toBe(1);
    const markdown = renderDiagnosticsMarkdown(summary);
    expect(markdown).toContain('provider-request');
    expect(markdown).toContain('missing=1');
    expect(markdown).not.toContain('source text');
  });

  it('rejects malformed exports', () => {
    expect(() => analyzeTranslationDiagnostics({ schemaVersion: 2 })).toThrow(/events array/);
  });
});
