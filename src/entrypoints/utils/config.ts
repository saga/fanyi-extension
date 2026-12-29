import { storage } from '@wxt-dev/storage';
import type { PromptStyle, TranslationMode } from '../service/deepseek';

export interface ShortcutConfig {
  translatePage: string;
  translateSelection: string;
  restoreOriginal: string;
  toggleTranslation: string;
}

export type Provider = 'deepseek' | 'cloudflare' | 'openrouter' | 'nvidia' | 'gemini';
export type LocalAgentProvider = 'workbuddy';
export type DocumentCodeBuddyTaskKey = 'translation' | 'accuracyReview' | 'styleReview' | 'chineseEditorial' | 'literaryAnalysis' | 'contextGraph';
export type DocumentCodeBuddyThinkingMode = 'disabled' | 'adaptive' | 'enabled';
export type DocumentCodeBuddyEffort = 'low' | 'medium' | 'high' | 'xhigh';
export type DocumentCodeBuddyPromptCacheRetention = 'short' | 'long';

export interface DocumentCodeBuddyTaskProfile {
  /** Empty means inherit the Literature Service's project/provider model. */
  model: string;
  fallbackModel: string;
  thinkingMode: DocumentCodeBuddyThinkingMode;
  effort: DocumentCodeBuddyEffort;
  /** Provider prompt cache TTL; omitted values are normalized to long. */
  promptCacheRetention?: DocumentCodeBuddyPromptCacheRetention;
  /** Supplemental instructions; built-in task contracts are retained. */
  systemPromptAppendix: string;
  /** Optional task-specific wrapper. {{CONTENT}} receives the built-in task input. */
  userPromptTemplate: string;
  /** Optional context-window tier in tokens; omitted keeps the model's defaultLength unchanged. */
  contextWindow?: number;
}
export type DocumentCodeBuddyTaskProfiles = Record<DocumentCodeBuddyTaskKey, DocumentCodeBuddyTaskProfile>;

/** Persisted prompt controls for the independent A/B/C initial-translation comparison. */
export interface DocumentModelComparisonPrompts {
  /** Empty inherits the project's production literary System Prompt; non-empty replaces its editable portion. */
  sharedSystemPromptOverride: string;
  sharedSystemPromptAppendix: string;
  sharedUserPromptTemplate: string;
  modelA: { systemPromptOverride: string; systemPromptAppendix: string; userPromptTemplate: string };
  modelB: { systemPromptOverride: string; systemPromptAppendix: string; userPromptTemplate: string };
  modelC: { systemPromptOverride: string; systemPromptAppendix: string; userPromptTemplate: string };
}

export type DocumentReviewStrength = 'strong' | 'medium' | 'weak' | 'off';

export const DOCUMENT_REVIEW_STRENGTH_OPTIONS: ReadonlyArray<{
  value: DocumentReviewStrength;
  label: string;
  hint: string;
}> = [
  {
    value: 'strong',
    label: '强',
    hint: '中文目标语言：中文文学编辑、人物声音/叙述风格审校、准确性终审，每批三次模型调用；其他目标语言执行后两项，两次调用。',
  },
  {
    value: 'medium',
    label: '中',
    hint: '每批先做独立的双语文学表达审校，再做准确性/术语终审，共两次模型调用；短句和对白也会审校。',
  },
  {
    value: 'weak',
    label: '弱',
    hint: '不发模型请求，只查数字、规范译名和英文残留。几乎零成本，只提示不修订。',
  },
  {
    value: 'off',
    label: '关闭',
    hint: '完全不审校，只保留初译。',
  },
];

export function normalizeDocumentReviewStrength(input: unknown): DocumentReviewStrength {
  const value = typeof input === 'string' ? input.trim().toLowerCase() : '';
  return DOCUMENT_REVIEW_STRENGTH_OPTIONS.some((option) => option.value === value)
    ? value as DocumentReviewStrength
    : 'medium';
}

export interface Config {
  sourceLang: string;
  targetLang: string;
  deepseekApiKey: string;
  /** 远程服务翻译使用的 LLM Provider；Literature Service 模式改用 localAgentProvider。 */
  provider: Provider;
  /** 翻译文风：default=通用自然翻译, jinyong=雅正从容, acheng=白描克制, wangxiaobo=理性口语。 */
  promptStyle: PromptStyle;
  /** 独立翻译目标：technical 精确技术翻译；literary 文学表达与实体一致性。 */
  translationMode: TranslationMode;
  /** Optional lightweight webpage context on the remote service; off by default. */
  webEnhancedQuality: boolean;
  floatingBallPosition?: { x: number; y: number };
  /** Show the quick translation button on mobile webpages. */
  mobileFloatingButtonEnabled: boolean;
  /** Auto-highlight text as soon as a selection ends. Off by default; right-click highlight still works. */
  highlightModeEnabled: boolean;
  /** Reveal article text that the site gates client-side but already delivered to the browser. */
  revealRestrictedContent: boolean;
  shortcuts: ShortcutConfig;
  /** 是否使用服务端翻译（发送到 /fanyi/page） */
  useServerTranslation: boolean;
  /** 服务端翻译地址，留空时使用默认地址 */
  serverUrl: string;
  /** 直接把翻译请求交给本机的 Workbuddy Provider。启用后优先于远程服务设置。 */
  useLocalAgent: boolean;
  localAgentProvider: LocalAgentProvider;
  /** 本机服务根地址，不包含 /v1/chat/completions。 */
  localAgentUrl: string;
  /** 可选模型覆盖；auto 表示使用本机服务的环境配置。 */
  localAgentModel: string;
  /** 可选共享令牌；本机服务未配置 LOCAL_AGENT_TOKEN 时留空即可。 */
  localAgentToken: string;

  /** 对话执行后端独立于翻译路由：remote 使用 Vocal Saga Cloud API；本地使用 Literature Service。 */
  chatBackend: 'remote' | 'translation' | 'workbuddy' | 'api';
  chatProvider: 'deepseek' | 'gemini' | 'openai' | 'compatible';
  chatApiBaseUrl: string;
  chatApiKey: string;
  chatModel: string;
  chatThinkingMode: 'disabled' | 'adaptive' | 'enabled';
  chatEffort: 'low' | 'medium' | 'high' | 'xhigh';
  chatSkillIds: string[];
  remoteServiceToken: string;

  /**
   * 文档翻译专用配置，与网页页面/选区翻译隔离。
   * 未显式设置过的字段会临时继承旧的全局值；首次修改文档设置时会保存独立配置。
   */
  documentSourceLang: string;
  documentTargetLang: string;
  documentDeepseekApiKey: string;
  documentProvider: Provider;
  documentPromptStyle: PromptStyle;
  documentTranslationMode: TranslationMode;
  documentUseServerTranslation: boolean;
  documentServerUrl: string;
  documentUseLocalAgent: boolean;
  /** Automatically select the document-Literature Service when health checks succeed; a manual opt-out disables this. */
  documentAutoSelectLocalAgent: boolean;
  documentLocalAgentProvider: LocalAgentProvider;
  documentLocalAgentUrl: string;
  documentLocalAgentModel: string;
  documentLocalAgentToken: string;
  /** Separate CodeBuddy reasoning/prompt profile for each local document task. */
  documentCodeBuddyTaskProfiles: DocumentCodeBuddyTaskProfiles;
  /** Shared + per-model prompt configuration for the three-model comparison. */
  documentModelComparisonPrompts: DocumentModelComparisonPrompts;

  /** Literature Service document translation strategy; all limits are validated again by the service. */
  documentBatchMaxSegments: number;
  documentBatchMaxSourceChars: number;
  documentTranslationConcurrency: number;
  documentReviewConcurrency: number;
  /**
   * 审校强度：strong=中文目标下中文编辑+人物声音/文风+准确性终审；其他目标下完整双语文风+准确性终审；
   * medium=双语文学表达+准确性两次独立调用；weak=仅本地确定性检查；off=不审校。
   */
  documentReviewStrength: DocumentReviewStrength;
  documentPrecedingContextSegments: number;
  documentContextBudgetChars: number;
  documentMaxModelAttempts: number;
  documentLiteraryReviewEnabled: boolean;

  /** Document reader typography; English and Chinese can be adjusted independently. */
  documentEnglishFontFamily: string;
  documentChineseFontFamily: string;
  documentEnglishFontSize: number;
  documentChineseFontSize: number;
  /** Empty means use the generated built-in prompt; non-empty replaces it for document translation. */
  documentSystemPromptOverride: string;
  /** Empty means use the built-in user-message wrapper; {{CONTENT}} receives this batch's JSON. */
  documentUserPromptTemplate: string;
}

export const DEFAULT_DOCUMENT_CODEBUDDY_TASK_PROFILES: DocumentCodeBuddyTaskProfiles = {
  translation: {
    model: 'hy4flash', fallbackModel: 'hy3', thinkingMode: 'enabled', effort: 'low',
    promptCacheRetention: 'long', systemPromptAppendix: '', userPromptTemplate: '',
  },
  accuracyReview: {
    model: 'hy4flash', fallbackModel: 'hy3', thinkingMode: 'adaptive', effort: 'medium', promptCacheRetention: 'long',
    systemPromptAppendix: '', userPromptTemplate: '',
  },
  styleReview: {
    model: 'hy4flash', fallbackModel: 'hy3', thinkingMode: 'adaptive', effort: 'high', promptCacheRetention: 'long',
    systemPromptAppendix: '', userPromptTemplate: '',
  },
  chineseEditorial: {
    model: 'hy4flash', fallbackModel: 'hy3', thinkingMode: 'adaptive', effort: 'high', promptCacheRetention: 'long',
    systemPromptAppendix: '', userPromptTemplate: '',
  },
  literaryAnalysis: {
    model: 'hy4flash', fallbackModel: 'hy3', thinkingMode: 'adaptive', effort: 'high', promptCacheRetention: 'long',
    systemPromptAppendix: '', userPromptTemplate: '',
  },
  contextGraph: {
    model: 'hy4flash', fallbackModel: 'hy3', thinkingMode: 'adaptive', effort: 'high', promptCacheRetention: 'long',
    systemPromptAppendix: '', userPromptTemplate: '',
  },
};

function normalizeDocumentCodeBuddyTaskProfiles(input: unknown): DocumentCodeBuddyTaskProfiles {
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, any> : {};
  const result = {} as DocumentCodeBuddyTaskProfiles;
  for (const task of Object.keys(DEFAULT_DOCUMENT_CODEBUDDY_TASK_PROFILES) as DocumentCodeBuddyTaskKey[]) {
    const value = raw[task] && typeof raw[task] === 'object' && !Array.isArray(raw[task]) ? raw[task] : {};
    const defaults = DEFAULT_DOCUMENT_CODEBUDDY_TASK_PROFILES[task];
    const thinkingMode = ['disabled', 'adaptive', 'enabled'].includes(value.thinkingMode)
      ? value.thinkingMode as DocumentCodeBuddyThinkingMode : defaults.thinkingMode;
    const effort = ['low', 'medium', 'high', 'xhigh'].includes(value.effort)
      ? value.effort as DocumentCodeBuddyEffort : defaults.effort;
    const promptCacheRetention = ['short', 'long'].includes(value.promptCacheRetention)
      ? value.promptCacheRetention as DocumentCodeBuddyPromptCacheRetention
      : defaults.promptCacheRetention || 'long';
    const model = typeof value.model === 'string' ? value.model.trim().slice(0, 200) : defaults.model;
    const fallbackModel = typeof value.fallbackModel === 'string' ? value.fallbackModel.trim().slice(0, 200) : defaults.fallbackModel;
    const contextWindowRaw = value.contextWindow;
    const contextWindowNumber = typeof contextWindowRaw === 'number'
      ? contextWindowRaw
      : typeof contextWindowRaw === 'string' && /^\d+$/.test(contextWindowRaw.trim())
        ? Number(contextWindowRaw.trim())
        : Number.NaN;
    const contextWindow = Number.isSafeInteger(contextWindowNumber) && contextWindowNumber > 0
      ? contextWindowNumber
      : undefined;
    result[task] = {
      model: model.toLowerCase() === 'auto' ? '' : model,
      fallbackModel: fallbackModel.toLowerCase() === 'auto' ? '' : fallbackModel,
      thinkingMode,
      effort,
      promptCacheRetention,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      systemPromptAppendix: typeof value.systemPromptAppendix === 'string' ? value.systemPromptAppendix.slice(0, 12000) : defaults.systemPromptAppendix,
      userPromptTemplate: typeof value.userPromptTemplate === 'string' ? value.userPromptTemplate.slice(0, 30000) : defaults.userPromptTemplate,
    };
  }
  return result;
}

/** 服务端翻译 Provider 的 UI 白名单；已移除的旧值归一到 DeepSeek。 */
const REMOTE_TRANSLATION_PROVIDERS = new Set<Provider>(['deepseek', 'openrouter', 'nvidia', 'gemini']);

export function normalizeRemoteTranslationProvider(value: unknown): Provider {
  return typeof value === 'string' && REMOTE_TRANSLATION_PROVIDERS.has(value as Provider)
    ? value as Provider
    : 'deepseek';
}

const VALID_PROMPT_STYLES = new Set<PromptStyle>(['default', 'jinyong', 'acheng', 'wangxiaobo']);

function normalizePromptStyle(value: unknown): PromptStyle {
  return typeof value === 'string' && VALID_PROMPT_STYLES.has(value as PromptStyle)
    ? value as PromptStyle
    : 'default';
}

const defaultConfig: Config = {
  sourceLang: 'auto',
  targetLang: 'zh',
  deepseekApiKey: '',
  provider: 'deepseek',
  promptStyle: 'default',
  translationMode: 'technical',
  webEnhancedQuality: false,
  mobileFloatingButtonEnabled: true,
  highlightModeEnabled: false,
  revealRestrictedContent: true,
  shortcuts: {
    translatePage: 'Alt+T',
    translateSelection: 'Alt+S',
    restoreOriginal: 'Alt+R',
    toggleTranslation: 'Alt+V',
  },
  useServerTranslation: false,
  serverUrl: 'https://s.sunxiunan.com/fanyi/page',
  useLocalAgent: false,
  localAgentProvider: 'workbuddy',
  localAgentUrl: 'http://127.0.0.1:8789',
  localAgentModel: 'auto',
  localAgentToken: '',

  chatBackend: 'translation',
  chatProvider: 'deepseek',
  chatApiBaseUrl: 'https://api.deepseek.com/v1',
  chatApiKey: '',
  chatModel: '',
  chatThinkingMode: 'adaptive',
  chatEffort: 'medium',
  chatSkillIds: [],
  remoteServiceToken: '',

  // Source language is intentionally independent from webpage/selection translation settings.
  documentSourceLang: 'auto',
  documentTargetLang: 'zh',
  documentDeepseekApiKey: '',
  documentProvider: 'deepseek',
  documentPromptStyle: 'default',
  // Literature Service document translations default to the literary workflow; web translation stays technical.
  documentTranslationMode: 'literary',
  documentUseServerTranslation: false,
  documentServerUrl: 'https://s.sunxiunan.com/fanyi/page',
  documentUseLocalAgent: false,
  documentAutoSelectLocalAgent: true,
  documentLocalAgentProvider: 'workbuddy',
  documentLocalAgentUrl: 'http://127.0.0.1:8789',
  documentLocalAgentModel: 'auto',
  documentLocalAgentToken: '',
  documentCodeBuddyTaskProfiles: DEFAULT_DOCUMENT_CODEBUDDY_TASK_PROFILES,
  documentModelComparisonPrompts: {
    sharedSystemPromptOverride: '', sharedSystemPromptAppendix: '', sharedUserPromptTemplate: '',
    modelA: { systemPromptOverride: '', systemPromptAppendix: '', userPromptTemplate: '' },
    modelB: { systemPromptOverride: '', systemPromptAppendix: '', userPromptTemplate: '' },
    modelC: { systemPromptOverride: '', systemPromptAppendix: '', userPromptTemplate: '' },
  },

  documentBatchMaxSegments: 16,
  documentBatchMaxSourceChars: 8000,
  documentTranslationConcurrency: 4,
  documentReviewConcurrency: 2,
  documentReviewStrength: 'medium',
  documentPrecedingContextSegments: 4,
  documentContextBudgetChars: 18000,
  documentMaxModelAttempts: 2,
  documentLiteraryReviewEnabled: true,

  documentEnglishFontFamily: 'Georgia',
  documentChineseFontFamily: 'Noto Serif CJK SC',
  documentEnglishFontSize: 17,
  documentChineseFontSize: 18,
  documentSystemPromptOverride: '',
  documentUserPromptTemplate: '',
};

const documentConfigFallbacks = {
  // Source language is document-specific. Never inherit the webpage/selection translation language.
  documentTargetLang: 'targetLang',
  documentDeepseekApiKey: 'deepseekApiKey',
  documentProvider: 'provider',
  documentPromptStyle: 'promptStyle',
  // Document mode is intentionally independent from the webpage translation mode.
  documentUseServerTranslation: 'useServerTranslation',
  documentServerUrl: 'serverUrl',
  documentUseLocalAgent: 'useLocalAgent',
  documentLocalAgentProvider: 'localAgentProvider',
  documentLocalAgentUrl: 'localAgentUrl',
  documentLocalAgentModel: 'localAgentModel',
  documentLocalAgentToken: 'localAgentToken',
} as const;

/**
 * Migrate legacy installs exactly once: copy the current global translation profile into
 * document-specific keys before either profile can be edited independently.
 */
export async function getConfig(): Promise<Config> {
  const stored = (await storage.getItem<Partial<Config>>('local:config')) || {};
  const merged: Config = { ...defaultConfig, ...stored };
  const migrated: Partial<Config> = {};
  for (const [documentKey, globalKey] of Object.entries(documentConfigFallbacks) as Array<[keyof typeof documentConfigFallbacks, (typeof documentConfigFallbacks)[keyof typeof documentConfigFallbacks]]>) {
    if (!Object.prototype.hasOwnProperty.call(stored, documentKey)) {
      const value = (stored as any)[globalKey] ?? (defaultConfig as any)[globalKey];
      (merged as any)[documentKey] = value;
      (migrated as any)[documentKey] = value;
    }
  }
  if (Object.keys(migrated).length) {
    // Write directly to storage; do not call setConfig() here and recurse back into getConfig().
    await storage.setItem('local:config', JSON.parse(JSON.stringify({ ...stored, ...migrated })));
  }
  merged.promptStyle = normalizePromptStyle(merged.promptStyle);
  merged.documentPromptStyle = normalizePromptStyle(merged.documentPromptStyle);
  merged.translationMode = merged.translationMode === 'literary' ? 'literary' : 'technical';
  merged.documentTranslationMode = merged.documentTranslationMode === 'literary' ? 'literary' : 'technical';
  merged.documentCodeBuddyTaskProfiles = normalizeDocumentCodeBuddyTaskProfiles(merged.documentCodeBuddyTaskProfiles);
  const comparisonPrompts = stored.documentModelComparisonPrompts && typeof stored.documentModelComparisonPrompts === 'object'
    ? stored.documentModelComparisonPrompts as Partial<DocumentModelComparisonPrompts>
    : {};
  const normalizeComparisonPrompt = (value: unknown) => {
    const raw = value && typeof value === 'object' ? value as Record<string, unknown> : {};
    return {
      systemPromptOverride: typeof raw.systemPromptOverride === 'string' ? raw.systemPromptOverride.slice(0, 30000) : '',
      systemPromptAppendix: typeof raw.systemPromptAppendix === 'string' ? raw.systemPromptAppendix.slice(0, 20000) : '',
      userPromptTemplate: typeof raw.userPromptTemplate === 'string' ? raw.userPromptTemplate.slice(0, 30000) : '',
    };
  };
  merged.documentModelComparisonPrompts = {
    sharedSystemPromptOverride: typeof comparisonPrompts.sharedSystemPromptOverride === 'string' ? comparisonPrompts.sharedSystemPromptOverride.slice(0, 30000) : '',
    sharedSystemPromptAppendix: typeof comparisonPrompts.sharedSystemPromptAppendix === 'string' ? comparisonPrompts.sharedSystemPromptAppendix.slice(0, 20000) : '',
    sharedUserPromptTemplate: typeof comparisonPrompts.sharedUserPromptTemplate === 'string' ? comparisonPrompts.sharedUserPromptTemplate.slice(0, 30000) : '',
    modelA: normalizeComparisonPrompt(comparisonPrompts.modelA),
    modelB: normalizeComparisonPrompt(comparisonPrompts.modelB),
    modelC: normalizeComparisonPrompt(comparisonPrompts.modelC),
  };
  merged.documentReviewStrength = normalizeDocumentReviewStrength(merged.documentReviewStrength);
  // 服务端翻译 Provider 白名单不含 Cloudflare / OpenCode；旧配置里残留的值归一到 DeepSeek。
  // 本机 Agent 仅支持 Workbuddy，旧配置里残留的 OpenCode 归一到 Workbuddy。
  merged.provider = normalizeRemoteTranslationProvider(merged.provider);
  merged.documentProvider = normalizeRemoteTranslationProvider(merged.documentProvider);
  merged.localAgentProvider = 'workbuddy';
  merged.documentLocalAgentProvider = 'workbuddy';
  // 文档翻译默认不指定源语言：空值或缺失一律按 auto 处理，由模型自行判断原文语言。
  // 显式选过具体语言的用户保持原值，这里只兜住空值，避免下拉框显示空白、请求里发出空字符串。
  merged.documentSourceLang = String(merged.documentSourceLang || '').trim() || 'auto';
  return merged;
}

/** Save a patch on top of the current profile after the one-time document-profile migration. */
export async function setConfig(config: Partial<Config>): Promise<void> {
  const currentConfig = await getConfig();
  // Preserve unspecified subfields when a caller patches one task profile only.
  const incomingProfiles = config.documentCodeBuddyTaskProfiles;
  const mergedProfiles = incomingProfiles
    ? normalizeDocumentCodeBuddyTaskProfiles(Object.fromEntries(
        (Object.keys(DEFAULT_DOCUMENT_CODEBUDDY_TASK_PROFILES) as DocumentCodeBuddyTaskKey[]).map((task) => [
          task,
          { ...currentConfig.documentCodeBuddyTaskProfiles[task], ...(incomingProfiles as any)[task] },
        ]),
      ))
    : currentConfig.documentCodeBuddyTaskProfiles;
  // Use JSON serialization to strip Proxy/reactive wrappers from Vue refs.
  const cleanConfig = JSON.parse(JSON.stringify({
    ...currentConfig, ...config, documentCodeBuddyTaskProfiles: mergedProfiles,
  }));
  await storage.setItem('local:config', cleanConfig);
}

export async function resetConfig(): Promise<void> {
  await storage.setItem('local:config', defaultConfig);
}

export async function hasApiKey(): Promise<boolean> {
  const config = await getConfig();
  return !!config.deepseekApiKey;
}

/** 当前翻译路由是否需要用户填写本地 DeepSeek API Key。 */
export function needsLocalDeepSeekKey(config: Pick<Config, 'useLocalAgent' | 'useServerTranslation' | 'provider'>): boolean {
  return !config.useLocalAgent && (!config.useServerTranslation || config.provider === 'deepseek');
}
