import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  findProjectConfigDifferences,
  projectPromptTaskProfiles,
} from '../entrypoints/document/projectConfigMismatch';
import { DEFAULT_DOCUMENT_CODEBUDDY_TASK_PROFILES, type Config } from '../entrypoints/utils/config';

function uiConfig(): Config {
  return {
    documentSourceLang: 'en',
    documentTargetLang: 'zh',
    documentPromptStyle: 'default',
    documentLocalAgentProvider: 'workbuddy',
    documentLocalAgentModel: '',
    documentTranslationMode: 'literary',
    documentReviewStrength: 'medium',
    documentBatchMaxSegments: 16,
    documentBatchMaxSourceChars: 8000,
    documentTranslationConcurrency: 4,
    documentReviewConcurrency: 2,
    documentPrecedingContextSegments: 4,
    documentContextBudgetChars: 18000,
    documentMaxModelAttempts: 2,
    documentCodeBuddyTaskProfiles: JSON.parse(JSON.stringify(DEFAULT_DOCUMENT_CODEBUDDY_TASK_PROFILES)),
  } as Config;
}

function savedPrompt(overrides: Record<string, any> = {}) {
  return {
    config: {
      sourceLang: 'en',
      targetLang: 'zh',
      promptStyle: 'default',
      provider: 'workbuddy',
      model: 'auto',
      translationMode: 'literary',
      literaryReview: true,
      translationStrategy: {
        maxBatchSegments: 16,
        maxBatchSourceChars: 8000,
        translationConcurrency: 4,
        reviewConcurrency: 2,
        reviewStrength: 'medium',
        precedingContextSegments: 4,
        contextBudgetChars: 18000,
        maxModelAttempts: 2,
      },
      taskProfiles: JSON.parse(JSON.stringify(DEFAULT_DOCUMENT_CODEBUDDY_TASK_PROFILES)),
      ...overrides,
    },
  };
}

describe('project config mismatch', () => {
  it('reports the exact task model and config drift instead of staying silent', () => {
    const prompt = savedPrompt();
    prompt.config.taskProfiles.contextGraph.model = 'minimax-m3.1-flash';
    prompt.config.taskProfiles.contextGraph.thinkingMode = 'disabled';
    prompt.config.translationStrategy.maxBatchSegments = 32;

    const differences = findProjectConfigDifferences(prompt, uiConfig());
    expect(differences.some((item) => item.includes('全书预处理 · 模型'))).toBe(true);
    expect(differences.some((item) => item.includes('minimax-m3.1-flash'))).toBe(true);
    expect(differences.some((item) => item.includes('全书预处理 · 思考方式'))).toBe(true);
    expect(differences.some((item) => item.includes('单批最大段数'))).toBe(true);
  });

  it('stays quiet when the saved project config matches the UI', () => {
    expect(findProjectConfigDifferences(savedPrompt(), uiConfig())).toEqual([]);
  });

  it('normalizes saved task profiles for load-back', () => {
    const prompt = savedPrompt();
    prompt.config.taskProfiles.contextGraph.model = 'minimax-m3.1-flash';
    prompt.config.taskProfiles.contextGraph.promptCacheRetention = 'short';
    delete prompt.config.taskProfiles.contextGraph.contextWindow;

    const profiles = projectPromptTaskProfiles(prompt)!;
    expect(profiles.contextGraph.model).toBe('minimax-m3.1-flash');
    expect(profiles.contextGraph.promptCacheRetention).toBe('short');
    expect(profiles.contextGraph.contextWindow).toBeUndefined();
    expect(profiles.translation.model).toBe(DEFAULT_DOCUMENT_CODEBUDDY_TASK_PROFILES.translation.model);
  });

  it('wires an explicit two-choice prompt into the reader', () => {
    const source = readFileSync(
      resolve(process.cwd(), 'src/entrypoints/document/App.vue'),
      'utf8',
    );
    expect(source).toContain('findProjectConfigDifferences(prompt, readerConfig.value)');
    expect(source).toContain('configMismatch.value = {');
    expect(source).toContain('resolveConfigMismatch(\'load\')');
    expect(source).toContain('resolveConfigMismatch(\'overwrite\')');
    expect(source).toContain('载入项目配置');
    expect(source).toContain('用当前界面配置覆盖');
    // load back 必须包含任务级配置，否则 UI 显示的模型仍会和真正运行的模型不一致。
    const applyStart = source.indexOf('async function applyWorkspacePromptConfig(');
    const applyEnd = source.indexOf('/** 用户二选一', applyStart);
    expect(source.slice(applyStart, applyEnd)).toContain('documentCodeBuddyTaskProfiles: savedProfiles');
  });
});
