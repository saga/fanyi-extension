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

  it('recognizes server and PDF terminal stages and avoids double-counting final quality totals', () => {
    const summary = analyzeTranslationDiagnostics({
      schemaVersion: 2,
      events: [
        { runId: 'server-run', at: '2026-12-05T00:00:00.000Z', surface: 'web', stage: 'server-run', status: 'started', details: {} },
        { runId: 'server-run', at: '2026-12-05T00:00:02.000Z', surface: 'web', stage: 'server-run', status: 'completed', durationMs: 2000, details: { blockCount: 10, translatedBlocks: 9, missing: 1 } },
        { runId: 'pdf-run', at: '2026-12-05T00:01:00.000Z', surface: 'pdf', stage: 'translate', status: 'completed', durationMs: 4000, details: { paragraphs: 12, translatedParagraphs: 12 } },
        { runId: 'pdf-run', at: '2026-12-05T00:01:02.000Z', surface: 'pdf', stage: 'render', status: 'warning', durationMs: 100, details: { paragraphs: 12, rendered: 11, missing: 1, totalDurationMs: 5000 } },
        { runId: 'doc-run', at: '2026-12-05T00:02:00.000Z', surface: 'document', stage: 'run', status: 'warning', durationMs: 5000, details: { sourceSegments: 20, translatedSegments: 20, missing: 0, findings: 3 } },
        { runId: 'doc-run', at: '2026-12-05T00:02:01.000Z', surface: 'document', stage: 'review-batch', status: 'completed', details: { reviewedCount: 20, findingCount: 3 } },
        { runId: 'doc-run', at: '2026-12-05T00:02:05.000Z', surface: 'document', stage: 'retry-failed', status: 'completed', durationMs: 4000, details: { remainingFailedBatches: 0 } },
      ],
    });
    const server = summary.runs.find((run) => run.runId === 'server-run');
    const pdf = summary.runs.find((run) => run.runId === 'pdf-run');
    const document = summary.runs.find((run) => run.runId === 'doc-run');
    expect(server?.status).toBe('completed');
    expect(server?.quality.sourceSegments).toBe(10);
    expect(server?.quality.translatedSegments).toBe(9);
    expect(server?.quality.missingSegments).toBe(1);
    expect(pdf?.status).toBe('warning');
    expect(pdf?.quality.sourceSegments).toBe(12);
    expect(pdf?.quality.missingSegments).toBe(1);
    expect(pdf?.durationMs).toBe(5000);
    expect(document?.status).toBe('completed');
    expect(document?.quality.reviewFindings).toBe(3);
    expect(document?.quality.reviewedSegments).toBe(20);
  });

  it('rejects malformed exports', () => {
    expect(() => analyzeTranslationDiagnostics({ schemaVersion: 2 })).toThrow(/events array/);
  });
});
