import type { LocalAgentProvider, Provider } from './config';

/** Vocal Saga 对话代理支持的后端（含 Gemini 的 OpenAI 兼容层）。 */
export const REMOTE_CHAT_PROVIDERS = ['openrouter', 'nvidia', 'cloudflare', 'gemini'] as const;
export type RemoteChatProvider = typeof REMOTE_CHAT_PROVIDERS[number];

export type TranslationChatRoute =
  | { kind: 'local-agent'; agentProvider: LocalAgentProvider }
  | { kind: 'deepseek' }
  | { kind: 'remote'; provider: RemoteChatProvider }
  | { kind: 'unsupported'; provider: Provider };

export function isRemoteChatProvider(provider: string): provider is RemoteChatProvider {
  return (REMOTE_CHAT_PROVIDERS as readonly string[]).includes(provider);
}

/**
 * 决定“沿用网页翻译配置”的对话实际走哪条链路。
 *
 * 与 background.ts 的真实请求路由共用同一份判断，避免 UI 声称可用而后端拒绝。
 * Gemini 走服务端托管的 GEMINI_API_KEY（与网页翻译一致），通过远端服务调用。
 * OpenCode 只有在 useLocalAgent 时可用；否则明确标记 unsupported。
 */
export function resolveTranslationChatRoute(args: {
  useLocalAgent: boolean;
  localAgentProvider: LocalAgentProvider;
  provider: Provider;
}): TranslationChatRoute {
  if (args.useLocalAgent) {
    return { kind: 'local-agent', agentProvider: args.localAgentProvider };
  }
  if (args.provider === 'deepseek') {
    return { kind: 'deepseek' };
  }
  if (isRemoteChatProvider(args.provider)) {
    return { kind: 'remote', provider: args.provider };
  }
  return { kind: 'unsupported', provider: args.provider };
}
