import browser from 'webextension-polyfill';

export type TranslationDiagnosticStatus = 'started' | 'completed' | 'warning' | 'failed' | 'info';

export interface TranslationDiagnosticEvent {
  id: string;
  runId: string;
  at: string;
  surface: 'web' | 'pdf' | 'document';
  stage: string;
  status: TranslationDiagnosticStatus;
  durationMs?: number;
  details: Record<string, string | number | boolean>;
}

const STORAGE_KEY = 'translationDiagnostics.v1';
const MAX_EVENTS = 1000;
const MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
let writeQueue: Promise<void> = Promise.resolve();
const pendingEvents: TranslationDiagnosticEvent[] = [];

export function createTranslationRunId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return 'run-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }
}

const SAFE_STRING_FIELDS = new Set([
  'sourceLang', 'targetLang', 'route', 'format', 'provider', 'model', 'qualityMode',
  'errorType', 'outcome', 'statusLabel', 'cacheSource', 'translationMode', 'responseFormat', 'serviceRequestId',
]);

function safeDetails(input: Record<string, unknown> = {}): Record<string, string | number | boolean> {
  const output: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(input)) {
    // Keep aggregate counters/timings and a small set of non-sensitive enum fields only.
    if (/api.?key|authorization|secret|prompt|source.?text|translated.?text|payload|cookie|body|chunk.?id/i.test(key) || /^(content|html|url|contentHash|htmlContent)$/i.test(key)) continue;
    if (typeof value === 'boolean' && /^(fullyOk|warmupSkipped|noOp|cssSnapshot|mobile|cacheHit|jsonParseFailed)$/.test(key)) {
      output[key] = value;
    } else if (typeof value === 'number' && Number.isFinite(value) &&
      /^(durationMs|totalDurationMs|httpStatus|requestBytes|responseBytes|inputBytes|outputBytes|reservedMaxTokens|outputBlocks|missingInResponseCount|htmlBytes|sourceChars|targetChars|blockCount|chunkCount|batchIndex|attempt|inputCount|recoveredCount|stillMissingCount|translatedDelta|translatedCount|translatedBlocks|mismatchedBlocks|requestedBlocks|sourceSegments|pendingSegments|translatedSegments|completedBatches|totalWorkBatches|failedBatches|reviewedSegments|findings|failedBatchCount|remainingFailedBatches|segmentCount|reviewedCount|findingCount|lineCount|lines|paragraphs|translatable|skipped|pages|chunks|requestedParagraphs|translatedParagraphs|rendered|missing|page)$/.test(key)) {
      output[key] = value;
    } else if (typeof value === 'string' && SAFE_STRING_FIELDS.has(key) &&
      /^[a-zA-Z0-9_.:-]{1,80}$/.test(value)) {
      output[key] = value;
    }
  }
  return output;
}

export async function recordTranslationDiagnostic(
  event: Omit<TranslationDiagnosticEvent, 'id' | 'at' | 'details'> & { details?: Record<string, unknown> },
): Promise<void> {
  const entry: TranslationDiagnosticEvent = {
    ...event,
    id: createTranslationRunId(),
    at: new Date().toISOString(),
    details: safeDetails(event.details),
  };
  pendingEvents.push(entry);
  writeQueue = writeQueue.then(async () => {
    // Calls made in the same turn are coalesced into one storage read/write.
    // The queued follow-up callbacks drain events that arrive while a flush is in flight.
    const batch = pendingEvents.splice(0);
    if (!batch.length) return;
    try {
      const stored = await browser.storage.local.get(STORAGE_KEY);
      const previous = Array.isArray(stored[STORAGE_KEY])
        ? stored[STORAGE_KEY] as TranslationDiagnosticEvent[]
        : [];
      const cutoff = Date.now() - MAX_AGE_MS;
      const retained = previous.filter((item) =>
        item && typeof item.at === 'string' && Date.parse(item.at) >= cutoff,
      );
      retained.push(...batch);
      await browser.storage.local.set({ [STORAGE_KEY]: retained.slice(-MAX_EVENTS) });
    } catch {
      // Diagnostics are best-effort and must never affect translation execution.
    }
  }).catch(() => undefined);
  await writeQueue;
}

export async function readTranslationDiagnostics(): Promise<TranslationDiagnosticEvent[]> {
  await writeQueue;
  try {
    const stored = await browser.storage.local.get(STORAGE_KEY);
    const rows = stored[STORAGE_KEY];
    return Array.isArray(rows) ? rows as TranslationDiagnosticEvent[] : [];
  } catch {
    return [];
  }
}

/** Returns a portable, privacy-filtered JSON export; callers decide how to present/download it. */
export async function exportTranslationDiagnostics(): Promise<string> {
  const events = await readTranslationDiagnostics();
  // Re-sanitize on export so older stored rows cannot leak fields after a schema change.
  const cutoff = Date.now() - MAX_AGE_MS;
  const safeEvents = events.filter((event) => typeof event.at === 'string' && Date.parse(event.at) >= cutoff).slice(-MAX_EVENTS).map((event) => ({
    id: typeof event.id === 'string' ? event.id : '',
    runId: typeof event.runId === 'string' ? event.runId : 'legacy',
    at: typeof event.at === 'string' ? event.at : '',
    surface: event.surface,
    stage: typeof event.stage === 'string' ? event.stage.slice(0, 80) : 'unknown',
    status: event.status,
    ...(typeof event.durationMs === 'number' && Number.isFinite(event.durationMs) ? { durationMs: event.durationMs } : {}),
    details: safeDetails(event.details as Record<string, unknown>),
  }));
  return JSON.stringify({
    schemaVersion: 2,
    exportedAt: new Date().toISOString(),
    eventCount: safeEvents.length,
    events: safeEvents,
  }, null, 2);
}

export async function clearTranslationDiagnostics(): Promise<void> {
  await writeQueue;
  try {
    await browser.storage.local.remove(STORAGE_KEY);
  } catch {
    // Clearing diagnostics must remain best-effort across browser storage implementations.
  }
}
