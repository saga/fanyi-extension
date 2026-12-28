import { describe, it, expect } from 'vitest';
import { isRemoteChatProvider, resolveTranslationChatRoute, describeRemoteChatBackendError } from '../entrypoints/utils/chatRouting';

describe('resolveTranslationChatRoute', () => {
  it('本机模式始终走 Literature Service，不因 Provider 切到云端', () => {
    expect(resolveTranslationChatRoute({
      useLocalAgent: true,
      localAgentProvider: 'workbuddy',
      provider: 'deepseek',
    })).toEqual({ kind: 'local-agent', agentProvider: 'workbuddy' });
  });

  it('DeepSeek 使用客户端 Key 直连/代理由服务端 client-key 路由', () => {
    expect(resolveTranslationChatRoute({
      useLocalAgent: false,
      localAgentProvider: 'workbuddy',
      provider: 'deepseek',
    })).toEqual({ kind: 'deepseek' });
  });

  it.each(['openrouter', 'nvidia', 'cloudflare', 'gemini'] as const)('%s 复用网页翻译的服务端配置和 Key', (provider) => {
    expect(resolveTranslationChatRoute({
      useLocalAgent: false,
      localAgentProvider: 'workbuddy',
      provider,
    })).toEqual({ kind: 'translation-config', provider });
  });

  it('未知 Provider 明确标记 unsupported', () => {
    expect(resolveTranslationChatRoute({
      useLocalAgent: false,
      localAgentProvider: 'workbuddy',
      provider: 'unknown' as any,
    })).toEqual({ kind: 'unsupported', provider: 'unknown' });
  });
});

describe('isRemoteChatProvider', () => {
  it('只把真正有对话代理的 Provider 当作远端可用', () => {
    expect(isRemoteChatProvider('openrouter')).toBe(true);
    expect(isRemoteChatProvider('nvidia')).toBe(true);
    expect(isRemoteChatProvider('cloudflare')).toBe(true);
    expect(isRemoteChatProvider('gemini')).toBe(true);
    expect(isRemoteChatProvider('deepseek')).toBe(false);
  });
});

describe('describeRemoteChatBackendError', () => {
  it('服务端未部署时把英文错误转成可操作说明', () => {
    expect(describeRemoteChatBackendError('gemini', 'unknown _backend: gemini'))
      .toContain('服务端尚未支持 gemini 对话代理');
    expect(describeRemoteChatBackendError('gemini', 'unsupported provider for client API key'))
      .toContain('更新服务端部署');
  });

  it('其他错误不干预，沿用原始错误信息', () => {
    expect(describeRemoteChatBackendError('gemini', 'Authentication Fails')).toBeNull();
    expect(describeRemoteChatBackendError('gemini', '')).toBeNull();
  });
});
