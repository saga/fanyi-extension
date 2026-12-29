import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock @wxt-dev/storage
const store: Record<string, any> = {};
vi.mock('@wxt-dev/storage', () => {
  return {
    storage: {
      getItem: vi.fn(async (key: string) => store[key] ?? null),
      setItem: vi.fn(async (key: string, value: any) => {
        store[key] = value;
      }),
    },
  };
});

import { getConfig, setConfig, resetConfig, needsLocalDeepSeekKey, DEFAULT_DOCUMENT_CODEBUDDY_TASK_PROFILES } from '../entrypoints/utils/config';
import type { Config } from '../entrypoints/utils/config';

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
  documentEnglishFontFamily: 'Georgia',
  documentChineseFontFamily: 'Noto Serif CJK SC',
  documentEnglishFontSize: 17,
  documentChineseFontSize: 18,
  documentSystemPromptOverride: '',
  documentUserPromptTemplate: '',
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
  documentSourceLang: 'auto',
  documentTargetLang: 'zh',
  documentDeepseekApiKey: '',
  documentProvider: 'deepseek',
  documentPromptStyle: 'default',
  documentTranslationMode: 'literary',
  documentUseServerTranslation: false,
  documentServerUrl: 'https://s.sunxiunan.com/fanyi/page',
  documentUseLocalAgent: false,
  documentAutoSelectLocalAgent: true,
  documentLocalAgentProvider: 'workbuddy',
  documentLocalAgentUrl: 'http://127.0.0.1:8789',
  documentLocalAgentModel: 'auto',
  documentLocalAgentToken: '',
  documentBatchMaxSegments: 16,
  documentBatchMaxSourceChars: 8000,
  documentTranslationConcurrency: 4,
  documentReviewConcurrency: 2,
  documentReviewStrength: 'medium',
  documentPrecedingContextSegments: 4,
  documentContextBudgetChars: 18000,
  documentMaxModelAttempts: 2,
  documentLiteraryReviewEnabled: true,
  // 任务级模型/思考配置整块来自默认表；这里只引用，不复制一份容易过期的手写副本。
  documentCodeBuddyTaskProfiles: DEFAULT_DOCUMENT_CODEBUDDY_TASK_PROFILES,
  documentModelComparisonPrompts: {
    sharedSystemPromptOverride: '', sharedSystemPromptAppendix: '', sharedUserPromptTemplate: '',
    modelA: { systemPromptOverride: '', systemPromptAppendix: '', userPromptTemplate: '' },
    modelB: { systemPromptOverride: '', systemPromptAppendix: '', userPromptTemplate: '' },
    modelC: { systemPromptOverride: '', systemPromptAppendix: '', userPromptTemplate: '' },
  },
};

describe('config', () => {
  beforeEach(() => {
    Object.keys(store).forEach((k) => delete store[k]);
  });

  describe('getConfig', () => {
    it('returns default config with literary translation thinking enabled at low effort', async () => {
      const config = await getConfig();
      expect(config).toEqual(defaultConfig);
      expect(config.documentCodeBuddyTaskProfiles.translation.thinkingMode).toBe('enabled');
      expect(config.documentCodeBuddyTaskProfiles.translation.effort).toBe('low');
      expect(config.translationMode).toBe('technical');
      expect(config.documentTranslationMode).toBe('literary');
    });

    it('persists shared and per-model comparison prompt settings', async () => {
      await setConfig({
        documentModelComparisonPrompts: {
          sharedSystemPromptOverride: '独立对比 System Prompt',
          sharedSystemPromptAppendix: '公共文学翻译要求',
          sharedUserPromptTemplate: '请处理 {{CONTENT}}',
          modelA: { systemPromptOverride: 'A 的完整 System Prompt', systemPromptAppendix: 'A 的风格约束', userPromptTemplate: '' },
          modelB: { systemPromptOverride: '', systemPromptAppendix: '', userPromptTemplate: 'B 专用模板 {{CONTENT}}' },
          modelC: { systemPromptOverride: '', systemPromptAppendix: '', userPromptTemplate: '' },
        },
      });
      const config = await getConfig();
      expect(config.documentModelComparisonPrompts.sharedSystemPromptOverride).toBe('独立对比 System Prompt');
      expect(config.documentModelComparisonPrompts.sharedSystemPromptAppendix).toBe('公共文学翻译要求');
      expect(config.documentModelComparisonPrompts.modelA.systemPromptOverride).toBe('A 的完整 System Prompt');
      expect(config.documentModelComparisonPrompts.modelA.systemPromptAppendix).toBe('A 的风格约束');
      expect(config.documentModelComparisonPrompts.modelB.userPromptTemplate).toBe('B 专用模板 {{CONTENT}}');
    });

    it('does not inherit the webpage technical mode when no document mode was saved', async () => {
      store['local:config'] = { translationMode: 'technical' };
      const config = await getConfig();
      expect(config.translationMode).toBe('technical');
      expect(config.documentTranslationMode).toBe('literary');
    });

    it('preserves an explicitly selected technical document mode', async () => {
      store['local:config'] = { documentTranslationMode: 'technical' };
      const config = await getConfig();
      expect(config.documentTranslationMode).toBe('technical');
    });

  });


  describe('document-specific translation config', () => {
    it('snapshots legacy global provider values into document settings during migration', async () => {
      store['local:config'] = {
        provider: 'openrouter',
        deepseekApiKey: 'page-key',
        useLocalAgent: true,
        localAgentProvider: 'workbuddy',
        localAgentUrl: 'http://127.0.0.1:9999',
        translationMode: 'literary',
        sourceLang: 'fr',
        targetLang: 'zh',
      };
      const config = await getConfig();
      expect(config.documentProvider).toBe('openrouter');
      expect(config.documentDeepseekApiKey).toBe('page-key');
      expect(config.documentUseLocalAgent).toBe(true);
      expect(config.documentAutoSelectLocalAgent).toBe(true);
      expect(config.documentLocalAgentProvider).toBe('workbuddy');
      expect(config.documentLocalAgentUrl).toBe('http://127.0.0.1:9999');
      expect(config.documentTranslationMode).toBe('literary');
      expect(config.documentSourceLang).toBe('auto');
      expect(Object.hasOwn(store['local:config'], 'documentSourceLang')).toBe(false);
      expect(store['local:config'].documentProvider).toBe('openrouter');
      expect(store['local:config'].documentLocalAgentUrl).toBe('http://127.0.0.1:9999');
    });

    it('preserves explicitly configured thinking modes for every document task', async () => {
      store['local:config'] = {
        documentCodeBuddyTaskProfiles: {
          translation: {
            ...DEFAULT_DOCUMENT_CODEBUDDY_TASK_PROFILES.translation,
            thinkingMode: 'disabled',
            effort: 'low',
          },
          accuracyReview: {
            ...DEFAULT_DOCUMENT_CODEBUDDY_TASK_PROFILES.accuracyReview,
            thinkingMode: 'adaptive',
          },
        },
      };
      const config = await getConfig();
      expect(config.documentCodeBuddyTaskProfiles.translation.thinkingMode).toBe('disabled');
      expect(config.documentCodeBuddyTaskProfiles.translation.effort).toBe('low');
      expect(config.documentCodeBuddyTaskProfiles.accuracyReview.thinkingMode).toBe('adaptive');
    });

    it('adds the Chinese editorial profile without changing existing task-specific settings', async () => {
      store['local:config'] = {
        documentCodeBuddyTaskProfiles: {
          accuracyReview: { ...DEFAULT_DOCUMENT_CODEBUDDY_TASK_PROFILES.accuracyReview, thinkingMode: 'enabled', effort: 'medium' },
          styleReview: { ...DEFAULT_DOCUMENT_CODEBUDDY_TASK_PROFILES.styleReview, thinkingMode: 'adaptive', effort: 'xhigh' },
        },
      };
      const config = await getConfig();
      expect(config.documentCodeBuddyTaskProfiles.accuracyReview.thinkingMode).toBe('enabled');
      expect(config.documentCodeBuddyTaskProfiles.accuracyReview.effort).toBe('medium');
      expect(config.documentCodeBuddyTaskProfiles.styleReview.thinkingMode).toBe('adaptive');
      expect(config.documentCodeBuddyTaskProfiles.styleReview.effort).toBe('xhigh');
      expect(config.documentCodeBuddyTaskProfiles.chineseEditorial.thinkingMode).toBe('adaptive');
      expect(config.documentCodeBuddyTaskProfiles.chineseEditorial.effort).toBe('high');
      expect(config.documentCodeBuddyTaskProfiles.chineseEditorial.model).toBe('hy4flash');
    });

    it('preserves an explicitly configured document source language', async () => {
      store['local:config'] = { sourceLang: 'en', documentSourceLang: 'fr' };
      const config = await getConfig();
      expect(config.sourceLang).toBe('en');
      expect(config.documentSourceLang).toBe('fr');
    });

    it('keeps document auto-selection independent of webpage Agent settings', async () => {
      store['local:config'] = { useLocalAgent: false, localAgentUrl: 'http://127.0.0.1:9999' };
      const config = await getConfig();
      expect(config.useLocalAgent).toBe(false);
      expect(config.documentUseLocalAgent).toBe(false);
      expect(config.documentAutoSelectLocalAgent).toBe(true);
      expect(config.documentLocalAgentUrl).toBe('http://127.0.0.1:9999');
    });

    it('keeps the migrated document provider unchanged when saving a global page provider change', async () => {
      store['local:config'] = { provider: 'deepseek', localAgentModel: 'global-model' };
      await setConfig({ provider: 'gemini' });
      expect(store['local:config'].provider).toBe('gemini');
      expect(Object.hasOwn(store['local:config'], 'documentProvider')).toBe(true);
      expect(Object.hasOwn(store['local:config'], 'documentLocalAgentModel')).toBe(true);
      expect((await getConfig()).documentProvider).toBe('deepseek');
    });

    it('normalizes removed remote translation providers to deepseek', async () => {
      store['local:config'] = { provider: 'cloudflare', documentProvider: 'opencode' };
      const config = await getConfig();
      expect(config.provider).toBe('deepseek');
      expect(config.documentProvider).toBe('deepseek');
    });

    it('normalizes removed local agent provider to workbuddy', async () => {
      store['local:config'] = { provider: 'cloudflare', localAgentProvider: 'opencode', documentLocalAgentProvider: 'opencode' };
      const config = await getConfig();
      expect(config.provider).toBe('deepseek');
      expect(config.localAgentProvider).toBe('workbuddy');
      expect(config.documentLocalAgentProvider).toBe('workbuddy');
    });

    it('keeps document provider independent once a document profile is saved', async () => {
      store['local:config'] = { provider: 'deepseek' };
      const inherited = await getConfig();
      await setConfig({
        documentProvider: 'openrouter',
        documentDeepseekApiKey: inherited.documentDeepseekApiKey,
        documentSourceLang: inherited.documentSourceLang,
        documentTargetLang: inherited.documentTargetLang,
        documentPromptStyle: inherited.documentPromptStyle,
        documentTranslationMode: inherited.documentTranslationMode,
        documentUseServerTranslation: inherited.documentUseServerTranslation,
        documentServerUrl: inherited.documentServerUrl,
        documentUseLocalAgent: inherited.documentUseLocalAgent,
        documentLocalAgentProvider: inherited.documentLocalAgentProvider,
        documentLocalAgentUrl: inherited.documentLocalAgentUrl,
        documentLocalAgentModel: inherited.documentLocalAgentModel,
        documentLocalAgentToken: inherited.documentLocalAgentToken,
      });
      await setConfig({ provider: 'gemini' });
      const config = await getConfig();
      expect(config.provider).toBe('gemini');
      expect(config.documentProvider).toBe('openrouter');
    });
  });

  describe('resetConfig', () => {

    it('works when storage was empty', async () => {
      await resetConfig();
      expect(store['local:config']).toEqual(defaultConfig);
    });
  });

});

describe('CodeBuddy context-window configuration', () => {
  it('keeps the default untouched unless a positive integer tier was explicitly saved', async () => {
    const defaults = await getConfig();
    expect(defaults.documentCodeBuddyTaskProfiles.translation.contextWindow).toBeUndefined();
    store['local:config'] = {
      documentCodeBuddyTaskProfiles: {
        translation: { ...DEFAULT_DOCUMENT_CODEBUDDY_TASK_PROFILES.translation, contextWindow: '1000000' },
        accuracyReview: { ...DEFAULT_DOCUMENT_CODEBUDDY_TASK_PROFILES.accuracyReview, contextWindow: '1M' },
      },
    };
    const normalized = await getConfig();
    expect(normalized.documentCodeBuddyTaskProfiles.translation.contextWindow).toBe(1_000_000);
    expect(normalized.documentCodeBuddyTaskProfiles.accuracyReview.contextWindow).toBeUndefined();
  });
});

describe('CodeBuddy prompt-cache retention configuration', () => {
  it('defaults to long and preserves an explicitly selected short tier', async () => {
    const defaults = await getConfig();
    expect(defaults.documentCodeBuddyTaskProfiles.translation.promptCacheRetention).toBe('long');

    store['local:config'] = {
      documentCodeBuddyTaskProfiles: {
        translation: { ...DEFAULT_DOCUMENT_CODEBUDDY_TASK_PROFILES.translation, promptCacheRetention: 'short' },
        accuracyReview: { ...DEFAULT_DOCUMENT_CODEBUDDY_TASK_PROFILES.accuracyReview, promptCacheRetention: 'forever' },
      },
    };
    const normalized = await getConfig();
    expect(normalized.documentCodeBuddyTaskProfiles.translation.promptCacheRetention).toBe('short');
    expect(normalized.documentCodeBuddyTaskProfiles.accuracyReview.promptCacheRetention).toBe('long');
  });
});

describe('needsLocalDeepSeekKey', () => {
  it('only requires a local DeepSeek key on direct or DeepSeek server routes', () => {
    expect(needsLocalDeepSeekKey({ useLocalAgent: false, useServerTranslation: false, provider: 'deepseek' })).toBe(true);
    expect(needsLocalDeepSeekKey({ useLocalAgent: false, useServerTranslation: true, provider: 'deepseek' })).toBe(true);
    expect(needsLocalDeepSeekKey({ useLocalAgent: false, useServerTranslation: true, provider: 'nvidia' })).toBe(false);
    expect(needsLocalDeepSeekKey({ useLocalAgent: false, useServerTranslation: true, provider: 'gemini' })).toBe(false);
    expect(needsLocalDeepSeekKey({ useLocalAgent: false, useServerTranslation: true, provider: 'openrouter' })).toBe(false);
    expect(needsLocalDeepSeekKey({ useLocalAgent: true, useServerTranslation: false, provider: 'deepseek' })).toBe(false);
  });
});
