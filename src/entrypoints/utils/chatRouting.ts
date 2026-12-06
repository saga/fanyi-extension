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

/**
 * 服务端尚未部署某 Provider 的对话代理时，扩展端路由会先于服务端上线，
 * 只把上游原始错误（unknown _backend / unsupported provider）转成可操作的中文说明，
 * 避免用户只看到英文内部错误码。
 */
export function describeRemoteChatBackendError(provider: string, detail: string): string | null {
  if (!detail) return null;
  if (/unknown\s+_backend/i.test(detail) || /unsupported\s+provider/i.test(detail)) {
    return `Vocal Saga 服务端尚未支持 ${provider} 对话代理（${detail}）：请更新服务端部署，或改用 DeepSeek、本机服务。`;
  }
  return null;
}
