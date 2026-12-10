export interface LiteraryPageReviewFinding {
  category?: unknown;
  priority?: unknown;
  sourceExcerpt?: unknown;
  draftExcerpt?: unknown;
  reason?: unknown;
  suggestion?: unknown;
}

/**
 * A page-level reviewer may only replace a draft when at least one finding is
 * grounded in exact, contiguous source and draft excerpts and follows the
 * category/priority contract. A changed finalTranslation alone is not evidence.
 */
export function hasGroundedLiteraryPageFinding(
  findings: unknown,
  source: string,
  draft: string,
): boolean {
  if (!Array.isArray(findings)) return false;
  return findings.some((finding: LiteraryPageReviewFinding) => {
    if (!finding || typeof finding !== 'object') return false;
    const category = finding.category;
    const priority = finding.priority;
    if (!['accuracy', 'terminology', 'style'].includes(String(category))) return false;
    if (category === 'style' ? priority !== 'optional' : priority !== 'must_fix') return false;
    const sourceExcerpt = typeof finding.sourceExcerpt === 'string' ? finding.sourceExcerpt.trim() : '';
    const draftExcerpt = typeof finding.draftExcerpt === 'string' ? finding.draftExcerpt.trim() : '';
    const reason = typeof finding.reason === 'string' ? finding.reason.trim() : '';
    const suggestion = typeof finding.suggestion === 'string' ? finding.suggestion.trim() : '';
    return !!sourceExcerpt && !!draftExcerpt &&
      source.includes(sourceExcerpt) && draft.includes(draftExcerpt) &&
      !!reason && !!suggestion;
  });
}
