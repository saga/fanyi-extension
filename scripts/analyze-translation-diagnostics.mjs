#!/usr/bin/env node
/**
 * Summarize a privacy-filtered fanyi-extension diagnostics export.
 * This tool only aggregates counters, durations and enum metadata; it never reads source text.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const TERMINAL_STATUSES = new Set(['completed', 'warning', 'failed', 'info']);

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function unique(values) {
  return [...new Set(values.filter((value) => typeof value === 'string' && value.length > 0))].sort();
}

export function analyzeTranslationDiagnostics(payload) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.events)) {
    throw new Error('Invalid diagnostics export: expected an object with an events array.');
  }

  const runs = new Map();
  for (const event of payload.events) {
    if (!event || typeof event !== 'object') continue;
    const runId = typeof event.runId === 'string' && event.runId ? event.runId : 'legacy';
    let run = runs.get(runId);
    if (!run) {
      run = {
        runId,
        surfaces: new Set(),
        events: 0,
        firstAt: undefined,
        lastAt: undefined,
        providers: new Set(),
        models: new Set(),
        stages: new Map(),
        failedEvents: 0,
        warningEvents: 0,
        quality: {
          sourceSegments: undefined,
          translatedSegments: undefined,
          missingSegments: undefined,
          reviewedSegments: undefined,
          reviewFindings: 0,
          missingInResponses: 0,
          failedBatches: undefined,
          noOp: false,
        },
        terminalRunStatus: undefined,
        terminalAt: undefined,
        runDurationMs: undefined,
        runSourceSegments: undefined,
        runTranslatedSegments: undefined,
        runMissingSegments: undefined,
        runReviewedSegments: undefined,
        runReviewFindings: undefined,
        observedMissingSegments: 0,
        observedReviewFindings: 0,
        batchTranslatedSegments: 0,
      };
      runs.set(runId, run);
    }

    run.events++;
    if (typeof event.surface === 'string') run.surfaces.add(event.surface);
    const timestamp = typeof event.at === 'string' ? Date.parse(event.at) : NaN;
    if (Number.isFinite(timestamp)) {
      run.firstAt = run.firstAt === undefined ? timestamp : Math.min(run.firstAt, timestamp);
      run.lastAt = run.lastAt === undefined ? timestamp : Math.max(run.lastAt, timestamp);
    }
    if (event.status === 'failed') run.failedEvents++;
    if (event.status === 'warning') run.warningEvents++;

    const details = event.details && typeof event.details === 'object' ? event.details : {};
    if (typeof details.provider === 'string') run.providers.add(details.provider);
    if (typeof details.model === 'string') run.models.add(details.model);

    const stage = typeof event.stage === 'string' ? event.stage : 'unknown';
    let stageSummary = run.stages.get(stage);
    if (!stageSummary) {
      stageSummary = { stage, events: 0, started: 0, completed: 0, warning: 0, failed: 0, info: 0, durations: [] };
      run.stages.set(stage, stageSummary);
    }
    stageSummary.events++;
    if (event.status === 'started') stageSummary.started++;
    if (TERMINAL_STATUSES.has(event.status)) stageSummary[event.status]++;
    const duration = finiteNumber(event.durationMs);
    if (duration !== undefined && duration >= 0) stageSummary.durations.push(duration);

    // Different surfaces use different terminal stage names. Prefer the latest
    // terminal event from the logical run/recovery lifecycle, not just stage === "run".
    const isTerminalStage = ['run', 'server-run', 'translate', 'render', 'retry-failed'].includes(stage);
    if (isTerminalStage && TERMINAL_STATUSES.has(event.status)) {
      const candidateStatus = event.status === 'info' && details.outcome === 'already-translated'
        ? 'skipped'
        : event.status;
      if (run.terminalAt === undefined || !Number.isFinite(timestamp) || timestamp >= run.terminalAt) {
        run.terminalRunStatus = candidateStatus;
        if (Number.isFinite(timestamp)) run.terminalAt = timestamp;
        if (duration !== undefined && stage !== 'retry-failed') run.runDurationMs = stage === 'render' ? (finiteNumber(details.totalDurationMs) ?? duration) : duration;
      }
    }

    if (stage === 'run' || stage === 'server-run' || stage === 'translate' || stage === 'render') {
      const sourceSegments = finiteNumber(details.sourceSegments) ?? finiteNumber(details.blockCount) ?? finiteNumber(details.paragraphs);
      const translatedSegments = finiteNumber(details.translatedSegments) ?? finiteNumber(details.translatedCount) ??
        finiteNumber(details.translatedBlocks) ?? finiteNumber(details.translatedParagraphs) ?? finiteNumber(details.rendered);
      if (sourceSegments !== undefined) run.runSourceSegments = sourceSegments;
      if (translatedSegments !== undefined) run.runTranslatedSegments = translatedSegments;
      if (finiteNumber(details.missing) !== undefined) run.runMissingSegments = details.missing;
      if (finiteNumber(details.reviewedSegments) !== undefined) run.runReviewedSegments = details.reviewedSegments;
      if (finiteNumber(details.findings) !== undefined) run.runReviewFindings = details.findings;
      if (finiteNumber(details.failedBatches) !== undefined) run.quality.failedBatches = details.failedBatches;
      if (details.noOp === true) run.quality.noOp = true;
    }
    if (stage === 'review-batch' && event.status !== 'started') {
      run.observedReviewFindings += finiteNumber(details.findingCount) ?? 0;
      run.quality.reviewedSegments = Math.max(
        run.quality.reviewedSegments ?? 0,
        finiteNumber(details.reviewedCount) ?? 0,
      );
    }
    if (stage === 'provider-request') {
      run.quality.missingInResponses += finiteNumber(details.missingInResponseCount) ?? 0;
    }
    if (stage === 'chunk-result') {
      run.observedMissingSegments += finiteNumber(details.stillMissingCount) ?? 0;
    }
    if (stage === 'batch' && event.status !== 'started') {
      run.batchTranslatedSegments = Math.max(run.batchTranslatedSegments, finiteNumber(details.translatedCount) ?? 0);
    }
  }

  const normalizedRuns = [...runs.values()].map((run) => {
    const stages = [...run.stages.values()].map((stage) => {
      const durations = stage.durations;
      return {
        stage: stage.stage,
        events: stage.events,
        started: stage.started,
        completed: stage.completed,
        warning: stage.warning,
        failed: stage.failed,
        info: stage.info,
        ...(durations.length ? {
          minDurationMs: Math.min(...durations),
          avgDurationMs: Math.round(durations.reduce((sum, value) => sum + value, 0) / durations.length),
          maxDurationMs: Math.max(...durations),
        } : {}),
      };
    }).sort((a, b) => a.stage.localeCompare(b.stage));

    run.quality.sourceSegments = run.runSourceSegments;
    run.quality.translatedSegments = run.runTranslatedSegments ?? (run.batchTranslatedSegments || undefined);
    run.quality.missingSegments = run.runMissingSegments ?? (
      run.runSourceSegments !== undefined && run.quality.translatedSegments !== undefined
        ? Math.max(0, run.runSourceSegments - run.quality.translatedSegments)
        : run.observedMissingSegments || undefined
    );
    run.quality.reviewedSegments = run.runReviewedSegments ?? run.quality.reviewedSegments;
    run.quality.reviewFindings = run.runReviewFindings ?? run.observedReviewFindings;
    const status = run.terminalRunStatus === 'failed'
      ? 'failed'
      : run.terminalRunStatus === 'warning'
        ? 'warning'
        : run.terminalRunStatus === 'completed'
          ? 'completed'
          : run.terminalRunStatus === 'skipped'
            ? 'skipped'
            : run.failedEvents > 0
              ? 'failed'
              : run.warningEvents > 0
                ? 'warning'
                : 'incomplete';
    const durationMs = run.runDurationMs ??
      (run.firstAt !== undefined && run.lastAt !== undefined ? Math.max(0, run.lastAt - run.firstAt) : undefined);

    return {
      runId: run.runId,
      surface: unique([...run.surfaces]).join(',') || 'unknown',
      status,
      eventCount: run.events,
      ...(durationMs !== undefined ? { durationMs } : {}),
      providers: unique([...run.providers]),
      models: unique([...run.models]),
      failedEvents: run.failedEvents,
      warningEvents: run.warningEvents,
      quality: run.quality,
      stages,
    };
  });

  return {
    sourceSchemaVersion: finiteNumber(payload.schemaVersion) ?? null,
    exportedAt: typeof payload.exportedAt === 'string' ? payload.exportedAt : null,
    runCount: normalizedRuns.length,
    eventCount: payload.events.length,
    runs: normalizedRuns,
  };
}

export function renderDiagnosticsMarkdown(summary) {
  const lines = [
    '# Translation diagnostics summary',
    '',
    `Runs: ${summary.runCount} | Events: ${summary.eventCount} | Export schema: ${summary.sourceSchemaVersion ?? 'unknown'}`,
    '',
    '| Run ID | Surface | Status | Duration | Events | Failed | Warnings |',
    '|---|---|---:|---:|---:|---:|---:|',
  ];
  for (const run of summary.runs) {
    lines.push(`| ${run.runId} | ${run.surface} | ${run.status} | ${run.durationMs ?? '—'} ms | ${run.eventCount} | ${run.failedEvents} | ${run.warningEvents} |`);
  }

  for (const run of summary.runs) {
    lines.push('', `## Run ${run.runId}`, '');
    lines.push(`Provider: ${run.providers.join(', ') || '—'}; Model: ${run.models.join(', ') || '—'}`, '');
    lines.push('| Stage | Started | Completed | Warning | Failed | Avg ms | Max ms |');
    lines.push('|---|---:|---:|---:|---:|---:|---:|');
    for (const stage of run.stages) {
      lines.push(`| ${stage.stage} | ${stage.started} | ${stage.completed} | ${stage.warning} | ${stage.failed} | ${stage.avgDurationMs ?? '—'} | ${stage.maxDurationMs ?? '—'} |`);
    }
    const q = run.quality;
    lines.push('', `Quality signals: source segments=${q.sourceSegments ?? '—'}, translated segments=${q.translatedSegments ?? '—'}, missing=${q.missingSegments ?? '—'}, reviewed=${q.reviewedSegments ?? '—'}, review findings=${q.reviewFindings}, missing-in-response observations=${q.missingInResponses}, failed batches=${q.failedBatches ?? '—'}.`);
  }
  lines.push('', '> These are client-side operational signals, not an automatic translation-quality score. Review findings and missing-segment counts need contextual interpretation.');
  return lines.join('\n');
}

function main() {
  const args = process.argv.slice(2);
  const inputPath = args.find((arg) => !arg.startsWith('--'));
  if (!inputPath) {
    process.stderr.write('Usage: pnpm diagnostics:analyze <export.json> [--json]\n');
    process.exitCode = 2;
    return;
  }
  try {
    const payload = JSON.parse(readFileSync(resolve(inputPath), 'utf8'));
    const summary = analyzeTranslationDiagnostics(payload);
    process.stdout.write(args.includes('--json')
      ? JSON.stringify(summary, null, 2) + '\n'
      : renderDiagnosticsMarkdown(summary) + '\n');
  } catch (error) {
    process.stderr.write(`Diagnostics analysis failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
