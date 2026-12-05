import type { LocalAgentProvider, Provider } from './config';

/** Vocal Saga `/api/v1/chat/completions` 对话代理支持的后端。 */
export const REMOTE_CHAT_PROVIDERS = ['openrouter', 'nvidia', 'cloudflare'] as const;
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
 * 注意：Gemini 等服务端托管 Provider 目前没有对话代理，必须明确标记为 unsupported，
 * 不能静默切换 Provider 或伪装成可用。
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
