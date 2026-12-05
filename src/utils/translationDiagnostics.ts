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

export function createTranslationRunId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return 'run-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }
}

function safeDetails(input: Record<string, unknown> = {}): Record<string, string | number | boolean> {
  const output: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(input)) {
    if (/token|api.?key|authorization|secret|prompt|source.?text|translated.?text|content|payload|html|url|cookie|body/i.test(key)) continue;
    if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
      output[key] = value;
    } else if (typeof value === 'string') {
      output[key] = value.replace(/[\r\n\t]/g, ' ').slice(0, 160);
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
  writeQueue = writeQueue.then(async () => {
    try {
      const stored = await browser.storage.local.get(STORAGE_KEY);
      const previous = Array.isArray(stored[STORAGE_KEY])
        ? stored[STORAGE_KEY] as TranslationDiagnosticEvent[]
        : [];
      const cutoff = Date.now() - MAX_AGE_MS;
      const retained = previous.filter((item) =>
        item && typeof item.at === 'string' && Date.parse(item.at) >= cutoff,
      );
      retained.push(entry);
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
  return JSON.stringify({
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    eventCount: events.length,
    events,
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
