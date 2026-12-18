import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// Vitest can expose a transformed URL rather than a file: URL in CI; resolve source paths
// from the repository root instead of relying on new URL(..., import.meta.url).
const app = readFileSync(resolve(process.cwd(), 'src/entrypoints/document/App.vue'), 'utf8');
const workspace = readFileSync(resolve(process.cwd(), 'src/entrypoints/document/DocumentAgentWorkspace.vue'), 'utf8');
const contextGraph = readFileSync(resolve(process.cwd(), 'src/entrypoints/document/useContextGraph.ts'), 'utf8');
const trajectory = readFileSync(resolve(process.cwd(), 'src/entrypoints/document/useAgentTrajectory.ts'), 'utf8');

describe('server-authoritative document project state', () => {
  it('does not disable normal translation controls based on client preprocessing readiness', () => {
    expect(workspace).not.toContain('preprocessingBlockedByPreprocessing');
    expect(workspace).not.toContain('preprocessingState.required && preprocessingState.ready === false && !!project');
    expect(app).not.toMatch(/:disabled="[^"]*translationPreprocessingNeedsAttention/);
  });

  it('keeps passive project open/restore/status refresh read-only', () => {
    // 打开、恢复和轮询只读取服务端状态；不能因页面挂载而启动昂贵的全书分析。
    expect(app).not.toMatch(/(?:await|void)\s+ensureContextGraphPreprocessing\s*\(/);
    expect(app).toContain('void refreshContextGraphStatus(refreshed.project, true)');
    expect(app).toContain('await refreshContextGraphStatus(refreshed.project, true)');
    expect(contextGraph).not.toContain('maybeAutoStartPreprocessing');
    expect(contextGraph).not.toContain('shouldAutoStartPreprocessing');
    const refreshStart = contextGraph.indexOf('async function refreshContextGraphStatus');
    const refreshEnd = contextGraph.indexOf('async function ensureContextGraphPreprocessing', refreshStart);
    expect(refreshStart).toBeGreaterThan(-1);
    expect(contextGraph.slice(refreshStart, refreshEnd)).not.toContain('ensureContextGraphPreprocessing(');
  });

  it('keeps Context Graph state server-projected instead of fabricating failures in App.vue', () => {
    expect(app).not.toContain('contextGraphState.value =');
    expect(app).toContain('persistenceMessage.value = \'无法准备全书预处理：\'');
  });

  it('discards stale Context Graph responses after the document changes', () => {
    expect(contextGraph).toContain('let contextGraphRequestGeneration = 0');
    expect(contextGraph).toContain('function isCurrentContextGraphRequest');
    expect(contextGraph).toContain('if (!isCurrentContextGraphRequest(requestGeneration, projectId)) return graph');
    expect(contextGraph).toContain('contextGraphRequestGeneration++');
    expect(contextGraph).toContain('if (!isCurrentContextGraphRequest(requestGeneration, String(project.projectId))) return');
  });

  it('clears project-scoped trajectory caches and ignores stale failure-detail responses', () => {
    expect(app).toContain('resetAgentTrajectory();');
    expect(trajectory).toContain('function resetAgentTrajectory()');
    expect(trajectory).toContain('agentTrajectoryContextGraphRuns.value = null');
    expect(trajectory).toContain('agentTrajectoryFailureDetails.value = {}');
    expect(trajectory).toContain('agentTrajectoryFailureErrors.value = {}');
    expect(trajectory).toContain('requestGeneration !== agentTrajectoryRequestGeneration');
  });

  it('keeps manual re-analysis as an explicit user command', () => {
    expect(app).toContain('@click="reanalyzeContextGraph"');
    expect(contextGraph).toContain('async function reanalyzeContextGraph()');
    expect(contextGraph).toContain('await ensureContextGraphPreprocessing(project, { force: true })');
  });

  it('shows preprocessing diagnostics without replacing the first-run or restore controls', () => {
    expect(workspace).toContain('v-if="preprocessingState.required && !preprocessingState.ready"');
    expect(workspace).toContain('v-if="restoringProject && !project"');
    expect(workspace).toContain('v-if="restorationError && !project"');
    expect(workspace).toContain('v-if="!project && !restoringProject && !restorationError"');
  });
});


describe('Local Agent document ingestion boundary', () => {
  it('routes selected EPUB/PDF originals to Local Agent for parsing', () => {
    expect(app).toContain('importDocumentFileViaLocalAgent(base, token, file)');
    expect(app).toContain('loadWorkspaceParsedDocument(base, token, imported.project)');
    expect(app).toContain('本机服务模式下 EPUB/PDF 必须通过原始文件导入');
  });

  it('stores reader-resume metadata as a project pointer instead of copying document, translations or LiteraryMemory', () => {
    const start = app.indexOf('async function persistDocumentCheckpointToLocalService');
    const end = app.indexOf('async function loadDocumentCheckpointFromLocalService', start);
    const checkpointWriter = app.slice(start, end);
    expect(checkpointWriter).toContain('projectBacked: true');
    expect(checkpointWriter).toContain('projectId,');
    expect(checkpointWriter).toContain('mergeExisting: false');
    expect(checkpointWriter).not.toContain('document: doc.value');
    expect(checkpointWriter).not.toContain('rawText,');
    expect(checkpointWriter).not.toContain('snapshot: input.snapshot');
    expect(checkpointWriter).not.toContain('literaryMemory:');
  });

  it('rehydrates a project-backed reader checkpoint from Local Agent project APIs', () => {
    const start = app.indexOf('async function loadDocumentCheckpointFromLocalService');
    const end = app.indexOf('async function persistCurrentSession', start);
    const checkpointReader = app.slice(start, end);
    expect(checkpointReader).toContain('payload.projectBacked === true');
    expect(checkpointReader).toContain('loadWorkspaceParsedDocument');
    expect(checkpointReader).toContain('loadWorkspaceAcceptedTranslations');
    expect(checkpointReader).toContain('/literary-memory');
  });

  it('does not send EPUB/PDF segment arrays to project resolution from Agent Workspace', () => {
    expect(workspace).toContain('const isLocalAgentBook = /^(epub|pdf)$/i.test(props.format)');
    expect(workspace).toContain('importDocumentFileViaLocalAgent');
    expect(workspace).toContain('Never send the parsed');
  });
});

describe('document settings language changes reach project preprocessing', () => {
  it('persists explicit settings edits to the project prompt and clears stale conflicts', () => {
    // 显式改设置（如把源语言切到日语）必须立即写回项目 Prompt，不能等下一次翻译才暴露旧配置。
    expect(app).toContain('function queueWorkspacePromptSync(): void');
    expect(app).toContain('async function flushWorkspacePromptSync(): Promise<boolean>');
    expect(app).toContain('pendingSettingsPromptOverwrite = true;');
    expect(app).toContain('queueWorkspacePromptSync();');
    // 设置页显式编辑后不能留下旧的冲突横幅阻断翻译/重分析。
    expect(app).toContain('if (configMismatch.value?.projectId === projectId) configMismatch.value = null;');
    // 水合时若设置编辑早于项目绑定，按当前界面配置覆盖，而不是弹旧冲突。
    expect(app).toContain('if (pendingSettingsPromptOverwrite) {');
  });

  it('syncs the current UI config before forced preprocessing analysis', () => {
    // 分析语言来自项目 Prompt；重新分析前必须同步，否则改了源语言仍按旧 Prompt 跑。
    expect(contextGraph).toContain('if (options.force && deps.syncPromptBeforeAnalysis)');
    expect(contextGraph).toContain('const synced = await deps.syncPromptBeforeAnalysis();');
    expect(app).toContain('syncPromptBeforeAnalysis: flushWorkspacePromptSync');
  });

  it('blocks translation while the project/UI config conflict is unresolved', () => {
    expect(app).toContain('项目配置与当前界面不一致，请先在上方选择');
  });
});
