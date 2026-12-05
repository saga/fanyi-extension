import { describe, it, expect } from 'vitest';
import { isRemoteChatProvider, resolveTranslationChatRoute } from '../entrypoints/utils/chatRouting';

describe('resolveTranslationChatRoute', () => {
  it('本机模式始终走 Literature Service，不因 Provider 切到云端', () => {
    expect(resolveTranslationChatRoute({
      useLocalAgent: true,
      localAgentProvider: 'opencode',
      provider: 'deepseek',
    })).toEqual({ kind: 'local-agent', agentProvider: 'opencode' });
  });

  it('DeepSeek 使用客户端 Key 直连/代理由服务端 client-key 路由', () => {
    expect(resolveTranslationChatRoute({
      useLocalAgent: false,
      localAgentProvider: 'workbuddy',
      provider: 'deepseek',
    })).toEqual({ kind: 'deepseek' });
  });

  it.each(['openrouter', 'nvidia', 'cloudflare'] as const)('%s 通过 Vocal Saga 远端服务', (provider) => {
    expect(resolveTranslationChatRoute({
      useLocalAgent: false,
      localAgentProvider: 'workbuddy',
      provider,
    })).toEqual({ kind: 'remote', provider });
  });

  it.each(['gemini', 'opencode'] as const)('%s 没有对话代理时明确标记 unsupported', (provider) => {
    expect(resolveTranslationChatRoute({
      useLocalAgent: false,
      localAgentProvider: 'workbuddy',
      provider,
    })).toEqual({ kind: 'unsupported', provider });
  });
});

describe('isRemoteChatProvider', () => {
  it('只把真正有对话代理的 Provider 当作远端可用', () => {
    expect(isRemoteChatProvider('openrouter')).toBe(true);
    expect(isRemoteChatProvider('nvidia')).toBe(true);
    expect(isRemoteChatProvider('cloudflare')).toBe(true);
    expect(isRemoteChatProvider('gemini')).toBe(false);
    expect(isRemoteChatProvider('deepseek')).toBe(false);
  });
});
