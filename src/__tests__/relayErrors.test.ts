import { describe, expect, it } from 'vitest';
import {
  describeRelayFailure,
  isConnectionLostError,
  isInternalPageUrl,
} from '../utils/relayErrors';

const CONNECTION_LOST = 'Could not establish connection. Receiving end does not exist.';

describe('relayToContent friendly errors', () => {
  it('recognizes both Chrome connection-loss phrasings', () => {
    expect(isConnectionLostError(new Error(CONNECTION_LOST))).toBe(true);
    expect(isConnectionLostError(CONNECTION_LOST)).toBe(true);
    expect(isConnectionLostError(new Error('Receiving end does not exist.'))).toBe(true);
    expect(isConnectionLostError(new Error('QuotaExceededError'))).toBe(false);
  });

  it('identifies browser internal pages that cannot host a content script', () => {
    expect(isInternalPageUrl('chrome://extensions')).toBe(true);
    expect(isInternalPageUrl('about:blank')).toBe(true);
    expect(isInternalPageUrl('moz-extension://abc/sidepanel.html')).toBe(true);
    expect(isInternalPageUrl('https://example.com/article')).toBe(false);
  });

  it('never leaks the raw English browser error to the sidepanel', () => {
    for (const url of [
      'chrome://extensions',
      'https://example.com/article',
      'https://example.com/doc.pdf',
      null,
      undefined,
    ]) {
      const failure = describeRelayFailure(new Error(CONNECTION_LOST), url);
      expect(failure.message).not.toContain('Receiving end does not exist');
      expect(failure.message).not.toContain('Could not establish connection');
    }
  });

  it('distinguishes a closed tab from an internal page and a stale page', () => {
    expect(describeRelayFailure(CONNECTION_LOST, null).kind).toBe('missing-tab');
    expect(describeRelayFailure(CONNECTION_LOST, 'chrome://newtab').kind).toBe('internal-page');
    expect(describeRelayFailure(CONNECTION_LOST, 'https://example.com/doc.pdf').kind).toBe('pdf-viewer');
    expect(describeRelayFailure(CONNECTION_LOST, 'https://example.com/article').kind).toBe('stale-content-script');
    expect(describeRelayFailure(CONNECTION_LOST, 'https://example.com/article').message).toContain('刷新');
  });

  it('passes through unrelated failures without hiding their details', () => {
    const failure = describeRelayFailure(new Error('message channel closed unexpectedly'));
    expect(failure.kind).toBe('other');
    expect(failure.message).toContain('message channel closed');
  });
});
