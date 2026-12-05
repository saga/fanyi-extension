import { describe, it, expect } from 'vitest';
import { buildChatModelChoices, defaultTranslationModel, isModelForOtherProvider, translationProviderModelChoices } from '../entrypoints/utils/chatModelChoices';

describe('buildChatModelChoices', () => {
  it('目录非空时按目录顺序给出下拉选项', () => {
    expect(buildChatModelChoices(
      [{ id: 'model-a' }, { id: 'model-b' }],
      '',
    )).toEqual(['model-a', 'model-b']);
  });

  it('把已保存但不在目录里的模型放到首位，避免保存的配置显示空白', () => {
    expect(buildChatModelChoices(
      [{ id: 'model-a' }, { id: 'model-b' }],
      'custom-model',
    )).toEqual(['custom-model', 'model-a', 'model-b']);
  });

  it('去重并忽略空白 ID', () => {
    expect(buildChatModelChoices(
      [{ id: 'model-a' }, { id: ' model-a ' }, { id: '   ' }],
      'model-a',
    )).toEqual(['model-a']);
  });

  it('目录为空且没有保存值时返回空数组，由调用方保留输入框', () => {
    expect(buildChatModelChoices([], '')).toEqual([]);
    expect(buildChatModelChoices([], 'saved-model')).toEqual(['saved-model']);
  });
});

describe('translation provider model choices', () => {
  it('按网页翻译 Provider 给出默认模型，而不是固定 DeepSeek', () => {
    expect(defaultTranslationModel('deepseek')).toBe('deepseek-v4-flash');
    expect(defaultTranslationModel('gemini')).toBe('gemini-3.1-flash-lite');
    expect(defaultTranslationModel('unknown-provider')).toBe('');
  });

  it('把当前手填模型放在建议列表首位，允许任意自定义 ID', () => {
    expect(translationProviderModelChoices('gemini', 'my-custom-gemini'))
      .toEqual(['my-custom-gemini', 'gemini-3.1-flash-lite', 'gemini-3.8-flash']);
  });

  it('能识别属于其他 Provider 的已保存模型，切换 Provider 时替换默认值', () => {
    expect(isModelForOtherProvider('deepseek-v4-pro', 'gemini')).toBe(true);
    expect(isModelForOtherProvider('gemini-3.8-flash', 'gemini')).toBe(false);
    expect(isModelForOtherProvider('custom-model', 'gemini')).toBe(false);
    expect(isModelForOtherProvider('', 'gemini')).toBe(false);
  });

  it('服务端托管但无已知目录的 Provider 仍允许保存手填模型', () => {
    expect(defaultTranslationModel('openrouter')).toBe('');
    expect(translationProviderModelChoices('openrouter', 'anthropic/claude-sonnet'))
      .toEqual(['anthropic/claude-sonnet']);
  });
});
