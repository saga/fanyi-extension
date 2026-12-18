import { computed, ref, type Ref } from 'vue';
import { getConfig, type Config } from '@/entrypoints/utils/config';
import type { ParsedDocument } from '@/entrypoints/utils/document/types';
import { assessContextGraphReadiness, isContextGraphBusy } from './documentPreprocessing';
import { isServiceUnreachableError, workspaceApi } from './documentWorkspaceClient';

/** 预处理产出的文风基准（阅读页「全书文风基准」编辑区读取）。 */
export interface ContextGraphOverview {
  narrativeStyle: string;
  styleRegister: string;
  styleRhythm: string;
  styleDialogue: string;
  styleDiction: string;
  styleRules: string[];
  styleAvoid: string[];
  styleGuideReady: boolean;
  styleMissingFields: string[];
  analysisVersion: string;
  sourceRevisionId: string;
  styleGuideUpdatedAt: string | null;
}

export function createEmptyContextGraphOverview(): ContextGraphOverview {
  return {
    narrativeStyle: '', styleRegister: '', styleRhythm: '', styleDialogue: '',
    styleDiction: '', styleRules: [], styleAvoid: [], styleGuideReady: false,
    styleMissingFields: [], analysisVersion: '', sourceRevisionId: '',
    styleGuideUpdatedAt: null,
  };
}

export interface ContextGraphDeps {
  readerConfig: Ref<Config | null>;
  workspaceProject: Ref<any>;
  doc: Ref<ParsedDocument | null>;
  sourceLang: Ref<string>;
  targetLang: Ref<string>;
  effectiveDocumentTranslationMode: Ref<'technical' | 'literary'>;
  persistenceMessage: Ref<string>;
  activeTab: Ref<string>;
  ensureWorkspace: () => Promise<any | null>;
  /**
   * 启动分析前把当前界面配置（尤其源/目标语言）写入项目 Prompt。
   * 分析语言取自项目 Prompt；不同步就会在用户改语言后仍按旧语言重跑。
   */
  syncPromptBeforeAnalysis?: () => Promise<boolean>;
  /**
   * 由调用方创建并共享的 ref。
   *
   * 必须在 `useLiteraryMemoryEditor()` 之前创建：那边的 watcher 会在 setup 阶段
   * 立即读取一次，若这个 ref 由本 composable 内部 `const` 声明，而编辑器先执行，
   * 就会命中 TDZ（`Cannot access 'contextGraphOverview' before initialization`）。
   */
  contextGraphOverview: Ref<ContextGraphOverview>;
}

/**
 * 全书预处理（Context Graph）状态投影与用户命令。
 *
 * 状态刷新只读服务端；只有用户明确重新分析，或在一次明确的翻译动作中
 * 按 readiness 门禁启动首次预处理。Context Graph、证据和最终准入判断归 Literature Service。
 */
export function useContextGraph(deps: ContextGraphDeps) {
    const {
      readerConfig,
      workspaceProject,
      doc,
      sourceLang,
      targetLang,
      effectiveDocumentTranslationMode,
      persistenceMessage,
      activeTab,
      contextGraphOverview,
    } = deps;

  const contextGraphState = ref<any>({
    projectId: '', sourceRevisionId: '', segmentCount: 0, analysisVersion: '', currentAnalysisVersion: '',
    styleGuideReady: false, styleMissingFields: [], styleGuideUpdatedAt: null,
    counts: { characters: 0, entities: 0, relationships: 0, chapters: 0, evidencedNodes: 0 },
    status: 'not-started', phase: 'not-started', progress: {}, runId: '',
    startedAt: null, finishedAt: null, error: '', loading: false, checkedAt: '',
  });
  const contextGraphAnalyzing = ref(false);
  // 排队、运行和“正在提交启动请求”都算 busy；按钮与文案统一使用这个状态。
  const contextGraphBusy = computed(() =>
    isContextGraphBusy(contextGraphState.value.status, contextGraphAnalyzing.value));
  let contextGraphPollTimer: number | null = null;
  // 作废切换作品前尚未完成的状态读取，避免旧项目响应覆盖新项目的 UI 快照。
  let contextGraphRequestGeneration = 0;
  function isCurrentContextGraphRequest(generation: number, projectId: string): boolean {
    return generation === contextGraphRequestGeneration &&
      (!workspaceProject.value?.projectId || workspaceProject.value.projectId === projectId);
  }
  /** 服务不可达时的连续重连上限，避免本机服务长期离线时无限轮询。 */
  const CONTEXT_GRAPH_RECONNECT_MAX_ATTEMPTS = 20;
  let contextGraphReconnectAttempts = 0;
  const contextGraphStatusLabel = computed(() => {
    const status = contextGraphState.value.status;
    const labels: Record<string, string> = {
      'not-started': '尚未运行', queued: '等待执行', running: '运行中',
      completed: '已完成', failed: '失败',
    };
    return labels[String(status)] || status || '未知';
  });
  const contextGraphPhaseLabel = computed(() => {
    const run = contextGraphState.value;
    const phase = run.phase;
    const labels: Record<string, string> = {
      'not-started': '尚未预处理当前原文版本。',
      queued: '预处理已排队，等待开始。',
      sample: '阶段 1/2：扫描全书结构、对话密度和名称线索，规划代表性样本。',
      'model-analysis': '阶段 2/2：模型正在分析人物、规范译名、实体、关系、文风与章节摘要。',
      'workflow-style': 'B 方案 · 步骤 1/5：分析叙述声音、语域、节奏、对白与措辞。',
      'workflow-characters': 'B 方案 · 步骤 2/5：识别人物、规范译名与角色声音。',
      'workflow-entities': 'B 方案 · 步骤 3/5：识别重要实体并规范译名。',
      'workflow-relationships': 'B 方案 · 步骤 4/5：识别有原文证据支持的关系。',
      'workflow-chapters': 'B 方案 · 步骤 5/5：生成章节摘要与待人工确认的问题。',
      completed: '全书预处理完成。翻译批次会注入与当前原文匹配的规范专名和有时间边界的上下文。',
      failed: '预处理失败。错误详情已记录；修复配置后可以重新分析。',
    };
    if (typeof phase === 'string' && phase.startsWith('workflow-')) {
      const order: Record<string, number> = {
        'workflow-style': 1, 'workflow-characters': 2, 'workflow-entities': 3,
        'workflow-relationships': 4, 'workflow-chapters': 5,
      };
      const step = order[phase] || 1;
      const completed = Array.isArray(run.progress?.completedStages) ? run.progress.completedStages.length : 0;
      return 'B 方案工作流 · 步骤 ' + step + '/5；已保存 ' + completed + '/5 步。';
    }
    return labels[phase] || labels[run.status] || '读取预处理状态中。';
  });
  const contextGraphProgressPercent = computed(() => {
    const { status, phase, progress } = contextGraphState.value;
    if (status === 'completed' || status === 'failed') return 100;
    if (status === 'queued') return 4;
    if (phase === 'sample') return 32;
    if (phase === 'model-analysis') {
      const sampleCount = Number(progress?.sampleCount || progress?.scan?.samplePlan?.length || 0);
      return sampleCount > 0 ? 68 : 55;
    }
    if (typeof phase === 'string' && phase.startsWith('workflow-')) {
      const completedStages = Array.isArray(progress?.completedStages) ? progress.completedStages.length : 0;
      return Math.min(96, 55 + Math.round(((completedStages + 0.5) / 5) * 40));
    }
    if (status === 'running') return 12;
    return 0;
  });

  const translationPreprocessingRequired = computed(() =>
    readerConfig.value?.documentUseLocalAgent === true && effectiveDocumentTranslationMode.value === 'literary',
  );
  const translationPreprocessingReadiness = computed(() => assessContextGraphReadiness({
    required: translationPreprocessingRequired.value,
    loading: contextGraphState.value.loading || contextGraphAnalyzing.value,
    snapshot: contextGraphState.value,
    expectedProjectId: workspaceProject.value?.projectId || null,
    expectedSourceRevisionId: workspaceProject.value?.currentSourceRevisionId || null,
    sourceLang: sourceLang.value,
    targetLang: targetLang.value,
  }));
  // UI blocks translation until ready; Literature Service repeats the same check as the authoritative server-side gate.
  const translationPreprocessingNeedsAttention = computed(() =>
    translationPreprocessingRequired.value && !translationPreprocessingReadiness.value.ready,
  );
  const translationPreprocessingUiState = computed(() => ({
    ...contextGraphState.value,
    required: translationPreprocessingRequired.value,
    ready: translationPreprocessingReadiness.value.ready,
    reason: translationPreprocessingReadiness.value.reason,
    message: translationPreprocessingReadiness.value.message,
    // 阶段名由这里统一翻译成中文；面板不要再直接显示 phase 的英文内部值。
    phaseLabel: contextGraphPhaseLabel.value,
    progressPercent: contextGraphProgressPercent.value,
    expectedProjectId: workspaceProject.value?.projectId || '',
    expectedSourceRevisionId: workspaceProject.value?.currentSourceRevisionId || '',
    sourceLang: sourceLang.value,
    targetLang: targetLang.value,
  }));

  function clearContextGraphPoll() {
    if (contextGraphPollTimer !== null) window.clearTimeout(contextGraphPollTimer);
    contextGraphPollTimer = null;
  }

  function scheduleContextGraphPoll(projectId: string) {
    clearContextGraphPoll();
    contextGraphPollTimer = window.setTimeout(() => {
      contextGraphPollTimer = null;
      if (workspaceProject.value?.projectId !== projectId) return;
      void refreshContextGraphStatus(workspaceProject.value, true);
    }, 1200);
  }

  async function loadContextGraph(project: any, schedulePoll = true): Promise<any> {
    const requestGeneration = contextGraphRequestGeneration;
    const config = readerConfig.value || await getConfig();
    const base = config.documentLocalAgentUrl || 'http://127.0.0.1:8789';
    const token = config.documentLocalAgentToken || '';
    const projectId = String(project?.projectId || '');
    if (!projectId) throw new Error('无法查询预处理状态：缺少作品 projectId。');
    const result = await workspaceApi<{ contextGraph: any }>(
      base, token, '/api/documents/projects/' + encodeURIComponent(projectId) + '/context-graph/status',
    );
    const graph = result.contextGraph || {};
    if (!isCurrentContextGraphRequest(requestGeneration, projectId)) return graph;
    contextGraphOverview.value = {
      narrativeStyle: typeof graph.overview?.narrativeStyle === 'string' ? graph.overview.narrativeStyle : '',
      styleRegister: typeof graph.overview?.styleRegister === 'string' ? graph.overview.styleRegister : '',
      styleRhythm: typeof graph.overview?.styleRhythm === 'string' ? graph.overview.styleRhythm : '',
      styleDialogue: typeof graph.overview?.styleDialogue === 'string' ? graph.overview.styleDialogue : '',
      styleDiction: typeof graph.overview?.styleDiction === 'string' ? graph.overview.styleDiction : '',
      styleRules: Array.isArray(graph.overview?.styleRules) ? graph.overview.styleRules.filter((item: unknown): item is string => typeof item === 'string') : [],
      styleAvoid: Array.isArray(graph.overview?.styleAvoid) ? graph.overview.styleAvoid.filter((item: unknown): item is string => typeof item === 'string') : [],
      styleGuideReady: graph.styleGuideReady === true,
      styleMissingFields: Array.isArray(graph.styleMissingFields) ? graph.styleMissingFields.filter((item: unknown): item is string => typeof item === 'string') : [],
      analysisVersion: typeof graph.analysisVersion === 'string' ? graph.analysisVersion : '',
      sourceRevisionId: typeof graph.sourceRevisionId === 'string' ? graph.sourceRevisionId : '',
      styleGuideUpdatedAt: typeof graph.styleGuideUpdatedAt === 'string' ? graph.styleGuideUpdatedAt : null,
    };
    const run = Array.isArray(graph.runs) ? graph.runs[0] : null;
    const status = run?.status || 'not-started';
    contextGraphState.value = {
      projectId,
      sourceRevisionId: graph.sourceRevisionId || '',
      segmentCount: Number(graph.segmentCount || 0),
      analysisVersion: typeof graph.analysisVersion === 'string' ? graph.analysisVersion : '',
      // 服务端当前的预处理版本；与上面这条记录自身的版本比较，扩展不再保存版本号副本。
      currentAnalysisVersion: typeof graph.currentAnalysisVersion === 'string' ? graph.currentAnalysisVersion : '',
      styleGuideReady: graph.styleGuideReady === true,
      styleMissingFields: Array.isArray(graph.styleMissingFields) ? graph.styleMissingFields : [],
      styleGuideUpdatedAt: graph.styleGuideUpdatedAt || null,
      counts: {
        characters: Number(graph.counts?.characters || 0),
        entities: Number(graph.counts?.entities || 0),
        relationships: Number(graph.counts?.relationships || 0),
        chapters: Number(graph.counts?.chapters || 0),
        evidencedNodes: Number(graph.counts?.evidencedNodes || 0),
      },
      status,
      phase: run?.phase || 'not-started',
      progress: run?.progress || {},
      runId: run?.runId || '',
      startedAt: run?.startedAt || null,
      finishedAt: run?.finishedAt || null,
      error: run?.error || '',
      loading: false,
      checkedAt: new Date().toISOString(),
    };
    if (schedulePoll && ['queued', 'running'].includes(status)) scheduleContextGraphPoll(projectId);
    else if (!['queued', 'running'].includes(status)) clearContextGraphPoll();
    return graph;
  }

  async function refreshContextGraphStatus(projectOverride?: any, schedulePoll = true) {
    const requestGeneration = contextGraphRequestGeneration;
    const config = readerConfig.value || await getConfig();
    readerConfig.value = config;
    if (!config.documentUseLocalAgent) return;
    let project = projectOverride || workspaceProject.value;
    if (!project?.projectId && doc.value) project = await deps.ensureWorkspace();
    if (!project?.projectId || !isCurrentContextGraphRequest(requestGeneration, String(project.projectId))) return;
    contextGraphState.value = { ...contextGraphState.value, loading: true, error: '' };
    try {
      await loadContextGraph(project, schedulePoll);
      if (!isCurrentContextGraphRequest(requestGeneration, String(project.projectId))) return;
      contextGraphReconnectAttempts = 0;
      // 状态刷新只读取服务端状态，不产生任务副作用；分析只能来自明确的用户动作。
    } catch (error) {
      if (!isCurrentContextGraphRequest(requestGeneration, String(project.projectId))) return;
      contextGraphState.value = {
        ...contextGraphState.value,
        projectId: project.projectId,
        checkedAt: new Date().toISOString(),
        error: error instanceof Error ? error.message : String(error),
      };
      // 服务重启期间的单次失败不该终止状态刷新，否则服务恢复后预处理面板永远停在错误上。
      if (schedulePoll && isServiceUnreachableError(error) &&
          contextGraphReconnectAttempts < CONTEXT_GRAPH_RECONNECT_MAX_ATTEMPTS) {
        contextGraphReconnectAttempts++;
        scheduleContextGraphPoll(project.projectId);
      }
    } finally {
      // loading 一旦置起就必须在所有路径清掉；否则 translationPreprocessingReadiness 会永远
      // 停在 checking，点击翻译时只闪一下、从不创建 Run。
      contextGraphState.value = { ...contextGraphState.value, loading: false };
    }
  }

  /**
   * 启动服务端预处理任务。
   *
   * 仅由明确的用户动作调用：用户点「重新分析全书」，或在一次明确的翻译动作中
   * 为从未分析的原文版本启动首次预处理。普通状态读取和页面打开不得触发任务。
   */
  async function ensureContextGraphPreprocessing(project: any, options: { force?: boolean } = {}) {
    if (!project?.projectId ||
        effectiveDocumentTranslationMode.value !== 'literary' ||
        readerConfig.value?.documentUseLocalAgent !== true) return;
    // 已有启动请求在途时直接忽略，避免重复 POST analyze。
    if (contextGraphAnalyzing.value) return;
    const requestGeneration = contextGraphRequestGeneration;
    const config = readerConfig.value || await getConfig();
    if (!isCurrentContextGraphRequest(requestGeneration, String(project.projectId))) return;
    readerConfig.value = config;
    const base = config.documentLocalAgentUrl || 'http://127.0.0.1:8789';
    const token = config.documentLocalAgentToken || '';
    contextGraphAnalyzing.value = true;
    contextGraphState.value = { ...contextGraphState.value, loading: true, error: '' };
    try {
      const graph = await loadContextGraph(project, false);
      if (!isCurrentContextGraphRequest(requestGeneration, String(project.projectId))) return;
      const currentStatus = String(graph.status || contextGraphState.value.status || 'not-started');
      if (!options.force && ['queued', 'running'].includes(currentStatus)) {
        scheduleContextGraphPoll(project.projectId);
        return;
      }
      if (!options.force && translationPreprocessingReadiness.value.ready) return;
      // 强制分析/重分析前先把界面语言与配置写入项目 Prompt，避免“按当前语言重新分析”
      // 实际仍使用旧项目 Prompt 的源语言，导致分析语言与当前设置永远不一致。
      if (options.force && deps.syncPromptBeforeAnalysis) {
        const synced = await deps.syncPromptBeforeAnalysis();
        if (synced === false) {
          contextGraphState.value = {
            ...contextGraphState.value,
            error: persistenceMessage.value || '无法把当前界面配置写入项目，尚未开始重新分析。',
          };
          return;
        }
      }
      const response = await workspaceApi<{ preprocessing?: { runId?: string; alreadyRunning?: boolean } }>(
        base,
        token,
        '/api/documents/projects/' + encodeURIComponent(project.projectId) + '/context-graph/analyze',
        { method: 'POST', body: JSON.stringify({}) },
      );
      // 服务端已接受请求就先进入 queued/running；即使随后状态刷新失败，按钮也不会重新可点。
      if (!isCurrentContextGraphRequest(requestGeneration, String(project.projectId))) return;
      const acceptedRunId = String(response?.preprocessing?.runId || '');
      if (acceptedRunId) {
        contextGraphState.value = {
          ...contextGraphState.value,
          status: response?.preprocessing?.alreadyRunning ? 'running' : 'queued',
          phase: response?.preprocessing?.alreadyRunning ? 'running' : 'queued',
          runId: acceptedRunId,
          error: '',
        };
      }
      await loadContextGraph(project, true);
      if (isCurrentContextGraphRequest(requestGeneration, String(project.projectId))) {
        contextGraphState.value = { ...contextGraphState.value, error: '' };
      }
    } catch (error) {
      if (!isCurrentContextGraphRequest(requestGeneration, String(project.projectId))) return;
      const message = error instanceof Error ? error.message : String(error);
      contextGraphState.value = {
        ...contextGraphState.value,
        loading: false,
        checkedAt: new Date().toISOString(),
        error: message,
      };
    } finally {
      // 作品切换会让 generation 失效，但 analyzing 是组件级标志：不在这里无条件清掉，
      // 之后每次翻译就绪判断都会被它钉在 checking。
      contextGraphAnalyzing.value = false;
    }
  }

  async function handlePreprocessingStatusRefreshRequested(project?: any) {
    if (project?.projectId) workspaceProject.value = project;
    await refreshContextGraphStatus(project || workspaceProject.value || undefined, true);
  }

  async function openPreprocessingAndEnsure() {
    activeTab.value = 'characters';
    try {
      const project = workspaceProject.value || await deps.ensureWorkspace();
      if (project?.projectId) await refreshContextGraphStatus(project, true);
    } catch (error) {
      persistenceMessage.value = '无法读取全书预处理状态：' +
        (error instanceof Error ? error.message : String(error));
    }
  }

  async function reanalyzeContextGraph() {
    const project = workspaceProject.value || await deps.ensureWorkspace();
    if (!project?.projectId) return;
    await ensureContextGraphPreprocessing(project, { force: true });
  }

  /**
   * Called only after the user explicitly starts a literary translation.
   * It waits for the service-owned readiness gate and returns a blocking reason instead of
   * asking the user to click Start again.
   *
   * `allowAutoStart=false` 用于页面级动作（翻译当前页、预翻译章节）：这些动作的语义是翻几页，
   * 不替用户启动一次整本重算。已经在跑的分析仍会等待；语言变了、版本旧了、上次失败这类
   * 需要重算的情况原样返回，由调用方提示用户去「人物与预处理」明确点一次重新分析。
   */
  async function prepareContextGraphForTranslation(
    project: any,
    timeoutMs = 60 * 60 * 1000,
    shouldContinue: () => boolean = () => true,
    options: { allowAutoStart?: boolean } = {},
  ): Promise<ReturnType<typeof assessContextGraphReadiness>> {
    const projectId = String(project?.projectId || '');
    if (!projectId) return translationPreprocessingReadiness.value;
    await refreshContextGraphStatus(project, true);
    if (workspaceProject.value?.projectId !== projectId) return translationPreprocessingReadiness.value;
    let readiness = translationPreprocessingReadiness.value;
    if (!readiness.required || readiness.ready) return readiness;

    const retryReasons = ['failed', 'missing', 'version', 'language', 'incomplete'];
    if (retryReasons.includes(readiness.reason)) {
      if (options.allowAutoStart === false) return readiness;
      // A single user-started request gets one bounded preprocessing retry, never an unbounded loop.
      await ensureContextGraphPreprocessing(project, { force: true });
    }

    const deadline = Date.now() + Math.max(1_000, timeoutMs);
    // `checking` 是本地 UI 标志（loading / analyzing）造成的暂态，不是服务端任务状态。
    // 旧实现会为它轮询整整一小时：点击翻译后按钮闪一下、没有任何任务被创建，用户只能点停止。
    // 服务端状态已经成功读取却仍停留在 checking，说明本地标志卡住；最多再确认几轮就明确返回，
    // 由调用方给出可操作的提示，绝不静默等待。
    let checkingStreak = 0;
    const maxCheckingStreak = 3;
    while (!readiness.ready && Date.now() < deadline && shouldContinue()) {
      if (workspaceProject.value?.projectId !== projectId || !doc.value) {
        return translationPreprocessingReadiness.value;
      }
      if (readiness.reason === 'failed') break;
      await new Promise((resolve) => window.setTimeout(resolve, 1200));
      await refreshContextGraphStatus(project, true);
      readiness = translationPreprocessingReadiness.value;
      if (readiness.reason === 'checking') checkingStreak++;
      if (checkingStreak >= maxCheckingStreak) break;
    }
    if (readiness.reason === 'checking') {
      return {
        required: true,
        ready: false,
        reason: 'checking',
        message: '全书预处理状态一直显示为“正在确认”，未创建翻译任务。请到「人物与预处理」点刷新状态，确认“已完成”后再点翻译。',
      };
    }
    return readiness;
  }

    /** 切换作品时清空预处理状态与轮询；服务端项目不会被删除。 */
    function resetContextGraph(): void {
      contextGraphRequestGeneration++;
      contextGraphReconnectAttempts = 0;
      contextGraphAnalyzing.value = false;
      if (contextGraphPollTimer !== null) window.clearTimeout(contextGraphPollTimer);
      contextGraphPollTimer = null;
      contextGraphState.value = {
        projectId: '', sourceRevisionId: '', segmentCount: 0, analysisVersion: '', styleGuideReady: false, styleMissingFields: [], styleGuideUpdatedAt: null,
        counts: { characters: 0, entities: 0, relationships: 0, chapters: 0, evidencedNodes: 0 },
        status: 'not-started', phase: 'not-started', progress: {}, runId: '',
        startedAt: null, finishedAt: null, error: '', loading: false, checkedAt: '',
      };
      contextGraphOverview.value = { narrativeStyle: '', styleRegister: '', styleRhythm: '', styleDialogue: '', styleDiction: '', styleRules: [], styleAvoid: [], styleGuideReady: false, styleMissingFields: [], analysisVersion: '', sourceRevisionId: '', styleGuideUpdatedAt: null };
    }

  return {
    contextGraphState,
    contextGraphAnalyzing,
    contextGraphBusy,
    contextGraphOverview,
    contextGraphStatusLabel,
    contextGraphPhaseLabel,
    contextGraphProgressPercent,
    translationPreprocessingRequired,
    translationPreprocessingReadiness,
    translationPreprocessingNeedsAttention,
    translationPreprocessingUiState,
    clearContextGraphPoll,
    loadContextGraph,
    refreshContextGraphStatus,
    ensureContextGraphPreprocessing,
    handlePreprocessingStatusRefreshRequested,
    openPreprocessingAndEnsure,
    reanalyzeContextGraph,
    prepareContextGraphForTranslation,
    resetContextGraph,
  };
}
