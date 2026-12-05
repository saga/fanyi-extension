/**
 * 文档项目配置 vs 当前 UI 配置的差异检测。
 *
 * 背景：服务端 Prompt 修订里保存的是「上一次真正生效的配置」，包括每个任务的模型、
 * fallback、思考档位、Prompt Cache、批处理参数等。打开另一本书时，扩展的全局配置仍是
 * 上一本书的设置；如果静默把项目配置灌回 UI，用户会以为界面配置就是本次运行配置；
 * 反过来静默用 UI 覆盖项目配置，则会改掉这本书已经生效的设置。两者都不允许。
 */

import {
  DEFAULT_DOCUMENT_CODEBUDDY_TASK_PROFILES,
  type Config,
  type DocumentCodeBuddyTaskKey,
} from '../utils/config.ts';

const TASK_LABELS: Record<DocumentCodeBuddyTaskKey, string> = {
  translation: '文档初译',
  accuracyReview: '准确性审校',
  styleReview: '文风审校',
  chineseEditorial: '中文文学编辑',
  literaryAnalysis: '文学分析',
  contextGraph: '全书预处理',
};

const TASK_FIELDS = [
  'model', 'fallbackModel', 'thinkingMode', 'effort', 'promptCacheRetention',
  'contextWindow', 'systemPromptAppendix', 'userPromptTemplate',
] as const;

type TaskField = typeof TASK_FIELDS[number];

export type ProjectConfigMismatch = {
  projectId: string;
  projectTitle: string;
  documentKey: string;
  generation: number;
  baseUrl: string;
  token: string;
  prompt: any;
  differences: string[];
};

const FIELD_LABELS: Record<TaskField, string> = {
  model: '模型',
  fallbackModel: '备用模型',
  thinkingMode: '思考方式',
  effort: '推理强度',
  promptCacheRetention: 'Prompt Cache',
  contextWindow: '上下文窗口',
  systemPromptAppendix: '附加 System Prompt',
  userPromptTemplate: 'User Prompt 模板',
};

const VALID_THINKING = new Set(['disabled', 'adaptive', 'enabled']);
const VALID_EFFORT = new Set(['low', 'medium', 'high', 'xhigh']);
const VALID_CACHE = new Set(['short', 'long']);

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function display(value: unknown): string {
  if (value === undefined || value === null || value === '') return '空';
  return String(value);
}

function canonicalProfile(value: unknown, task: DocumentCodeBuddyTaskKey): Record<TaskField, string | number> {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {};
  const defaults = DEFAULT_DOCUMENT_CODEBUDDY_TASK_PROFILES[task];
  const contextWindow = Number(raw.contextWindow);
  return {
    model: text(raw.model).toLowerCase() === 'auto' ? '' : text(raw.model),
    fallbackModel: text(raw.fallbackModel).toLowerCase() === 'auto' ? '' : text(raw.fallbackModel),
    thinkingMode: VALID_THINKING.has(raw.thinkingMode) ? raw.thinkingMode : defaults.thinkingMode,
    effort: VALID_EFFORT.has(raw.effort) ? raw.effort : defaults.effort,
    promptCacheRetention: VALID_CACHE.has(raw.promptCacheRetention)
      ? raw.promptCacheRetention : (defaults.promptCacheRetention || 'long'),
    contextWindow: Number.isSafeInteger(contextWindow) && contextWindow > 0 ? contextWindow : 0,
    systemPromptAppendix: text(raw.systemPromptAppendix),
    userPromptTemplate: text(raw.userPromptTemplate),
  };
}

/** 把服务端 Prompt 修订里的任务配置规范化成 UI 可直接load back的形状。 */
export function projectPromptTaskProfiles(prompt: any): Config['documentCodeBuddyTaskProfiles'] | null {
  const saved = prompt?.config?.taskProfiles;
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return null;
  const result = {} as Config['documentCodeBuddyTaskProfiles'];
  for (const task of Object.keys(DEFAULT_DOCUMENT_CODEBUDDY_TASK_PROFILES) as DocumentCodeBuddyTaskKey[]) {
    const profile = canonicalProfile(saved[task], task);
    result[task] = {
      model: String(profile.model),
      fallbackModel: String(profile.fallbackModel),
      thinkingMode: profile.thinkingMode as Config['documentCodeBuddyTaskProfiles'][DocumentCodeBuddyTaskKey]['thinkingMode'],
      effort: profile.effort as Config['documentCodeBuddyTaskProfiles'][DocumentCodeBuddyTaskKey]['effort'],
      promptCacheRetention: profile.promptCacheRetention as Config['documentCodeBuddyTaskProfiles'][DocumentCodeBuddyTaskKey]['promptCacheRetention'],
      ...(Number(profile.contextWindow) > 0 ? { contextWindow: Number(profile.contextWindow) } : {}),
      systemPromptAppendix: String(profile.systemPromptAppendix),
      userPromptTemplate: String(profile.userPromptTemplate),
    };
  }
  return result;
}

/**
 * 返回人类可读的差异列表。空数组表示可以用项目配置静默补齐；非空时必须让用户选。
 * 只比较项目 Prompt 里确实存在的字段，旧项目不会因为没有新字段而被误报。
 */
export function findProjectConfigDifferences(prompt: any, ui: Config | null | undefined): string[] {
  if (!ui) return [];
  const config = prompt?.config && typeof prompt.config === 'object' ? prompt.config : {};
  const strategy = config.translationStrategy && typeof config.translationStrategy === 'object'
    ? config.translationStrategy : {};
  const differences: string[] = [];
  const compare = (label: string, projectValue: unknown, uiValue: unknown) => {
    if (String(projectValue) !== String(uiValue)) {
      differences.push(label + '：UI ' + display(uiValue) + ' → 项目 ' + display(projectValue));
    }
  };

  if (typeof config.sourceLang === 'string') compare('源语言', config.sourceLang, ui.documentSourceLang);
  if (typeof config.targetLang === 'string') compare('目标语言', config.targetLang, ui.documentTargetLang);
  if (typeof config.promptStyle === 'string') compare('文风', config.promptStyle, ui.documentPromptStyle);
  if (typeof config.provider === 'string') compare('本机 Provider', config.provider, ui.documentLocalAgentProvider);
  if (typeof config.model === 'string') {
    compare('全局任务模型', config.model || 'auto', ui.documentLocalAgentModel || 'auto');
  }
  if (typeof config.translationMode === 'string') {
    compare('翻译类型', config.translationMode, ui.documentTranslationMode);
  }
  if (config.literaryReview === true && typeof strategy.reviewStrength === 'string') {
    compare('审校强度', strategy.reviewStrength, ui.documentReviewStrength);
  }

  const strategyFields: Array<[string, keyof Config, unknown]> = [
    ['单批最大段数', 'documentBatchMaxSegments', strategy.maxBatchSegments],
    ['单批最大字符', 'documentBatchMaxSourceChars', strategy.maxBatchSourceChars],
    ['翻译并发', 'documentTranslationConcurrency', strategy.translationConcurrency],
    ['审校并发', 'documentReviewConcurrency', strategy.reviewConcurrency],
    ['前文片段', 'documentPrecedingContextSegments', strategy.precedingContextSegments],
    ['上下文预算', 'documentContextBudgetChars', strategy.contextBudgetChars],
    ['最大重试', 'documentMaxModelAttempts', strategy.maxModelAttempts],
  ];
  for (const [label, key, value] of strategyFields) {
    if (typeof value === 'number' && Number.isFinite(value)) compare(label, value, ui[key]);
  }

  const savedProfiles = projectPromptTaskProfiles(prompt);
  if (savedProfiles) {
    for (const task of Object.keys(DEFAULT_DOCUMENT_CODEBUDDY_TASK_PROFILES) as DocumentCodeBuddyTaskKey[]) {
      const project = canonicalProfile(savedProfiles[task], task);
      const uiProfile = canonicalProfile(ui.documentCodeBuddyTaskProfiles?.[task], task);
      for (const field of TASK_FIELDS) {
        if (project[field] !== uiProfile[field]) {
          differences.push(
            TASK_LABELS[task] + ' · ' + FIELD_LABELS[field] + '：UI '
            + display(uiProfile[field]) + ' → 项目 ' + display(project[field]),
          );
        }
      }
    }
  }
  return differences;
}
