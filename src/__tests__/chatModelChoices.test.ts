import { describe, it, expect } from 'vitest';
import { buildChatModelChoices } from '../entrypoints/utils/chatModelChoices';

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
