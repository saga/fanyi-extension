import { describe, expect, it } from 'vitest';
import { canAutoAcceptRun } from '@/entrypoints/document/documentAgentPresentation';

describe('canAutoAcceptRun', () => {
  it.each(['awaiting_acceptance', 'partial', 'completed', 'paused', 'failed'])(
    'allows %s runs that still have candidates',
    (status) => {
      expect(canAutoAcceptRun({ status, counts: { candidate: 1 } })).toBe(true);
    },
  );

  it('ignores runs without candidates', () => {
    expect(canAutoAcceptRun({ status: 'failed', counts: { candidate: 0 } })).toBe(false);
    expect(canAutoAcceptRun({ status: 'completed', counts: {} })).toBe(false);
  });

  it('does not try to accept from live or cancelled runs', () => {
    expect(canAutoAcceptRun({ status: 'queued', counts: { candidate: 1 } })).toBe(false);
    expect(canAutoAcceptRun({ status: 'running', counts: { candidate: 1 } })).toBe(false);
    expect(canAutoAcceptRun({ status: 'cancelled', counts: { candidate: 1 } })).toBe(false);
    expect(canAutoAcceptRun(null)).toBe(false);
  });
});

  it('does not auto-accept candidates when the literary review gate blocked acceptance', () => {
    expect(canAutoAcceptRun({
      status: 'awaiting_acceptance',
      automaticAcceptanceBlocked: true,
      counts: { candidate: 2 },
    })).toBe(false);
  });
