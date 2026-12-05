import type { TranslationService, Glossary, JsonSchemaResponseFormat, TranslationSessionContext } from './_service';
import { MODEL_FETCH_TIMEOUT_MS } from './_service';
import { parseSSEStream } from './streamParser';
import { logUnchangedBlocks } from '../utils/translateApi';
import { buildStyledSystemContent, type PromptStyle, type TranslationMode } from './prompt-style';

import { logger } from '../../utils/logger';

// 文风类型与调度集中在 service/prompt-style.ts；此处再导出，
// 让既有 `from '../service/deepseek'` 的引用保持可用。
export type { PromptStyle, TranslationMode };
const DEFAULT_API_URL = 'https://api.deepseek.com/v1/chat/completions';
const MODEL = 'deepseek-v4-flash';
const USER_ID = 'fanyi-extension';
const TRANSLATION_TEMPERATURE = 0.1;

/**
 * 估算 max output tokens for translation.
 *
 * 真实边界（已查 https://api-docs.deepseek.com/quick_start/pricing）：
 * - deepseek-v4-flash MAX OUTPUT = 384K（硬上限非常高）
 * - 计费 = actual tokens × price，不是 reserve × price
 *   → reserve 大小不会让账单变大，只影响 worst-case latency
 * - 必须设 cap，因为 response_format: json_object 下模型失控时
 *   可能"unending stream of whitespace"跑到 384K 仍不停
 *   （见 https://api-docs.deepseek.com/api/create-chat-completion）
 *
 * 翻译 ratio 经验值（chunkBuilder TARGET_TOKENS=800 → 典型 chunk）：
 * - input 800 tokens (12 blocks) → output ~2000 tokens
 * - input 1500 tokens (18 blocks) → output ~3700 tokens
 * - input 2000 tokens (30 blocks, worst case) → output ~5000 tokens
 * - + JSON 包装（id/translated_text 键名、引号、换行）≈ +10-20%
 *
 * 当前公式：* 4 * 2 = 8x input tokens，最低 1024。
 *  - 800 input  →  6400 reserve（典型 12 块，3.2x headroom）
 *  - 1500 input → 12000 reserve（18 块，3.2x headroom）
 *  - 2000 input → 16000 reserve（30 块，3.2x headroom）
 *  - 200 input  →  1024 reserve（retry 单块的下限）
 * 3.2x headroom 给模型留出"想多说点"或"加注释"的余量，同时远
 * 小于 384K 硬上限。再大的 chunk 触顶靠 content.ts 的 per-block
 * retry 兜底（retry 切到 1-3 块的小 chunk，reserve 永远不会触顶）。
 */
function estimateMaxTokens(inputJson: string): number {
  // Rough estimate: 1 char ≈ 0.3 tokens for English, 0.5 for CJK
  const estimatedInputTokens = Math.ceil(inputJson.length * 0.5);
  return Math.max(1024, Math.ceil(estimatedInputTokens * 8 * 2));
}

function buildHeaders(apiKey: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
  };
}

/**
 * 按文风构建 system prompt（扩展端入口）。
 *
 * 文风调度本身在 `service/prompt-style.ts`（两端共用的同步对），
 * 本函数只多做一件事：把站点规则追加到末尾。
 *
 * 注意 `sitePrompt` 在签名中位于 `glossary` 之前 —— 这是扩展端的历史签名，
 * vocal-saga 端没有站点规则，签名不同。调用方不要按位置猜参数。
 */
export function buildSystemContent(
  sourceLang: string,
  targetLang: string,
  sitePrompt?: string,
  glossary?: Glossary,
  style?: PromptStyle,
  translationMode: TranslationMode = 'technical',
): string {
  const content = buildStyledSystemContent(sourceLang, targetLang, glossary, style, translationMode);
  return sitePrompt ? content + '\n\nSite-specific rules:\n' + sitePrompt : content;
}

function buildTranslationBody(
  blocks: Array<{ id: string; text: string; contextPath?: string; kind?: string; level?: number; marker?: string }>,
  sourceLang: string,
  targetLang: string,
  sitePrompt?: string,
  glossary?: Glossary,
  style?: PromptStyle,
  modelOverride = MODEL,
  responseFormat?: JsonSchemaResponseFormat,
  translationMode: TranslationMode = 'technical',
) {
  const hasDocumentContext = blocks.some((block) => !!block.contextPath?.trim() || !!block.kind || !!block.marker);
  const blocksJson = JSON.stringify(
    blocks.map((b) => ({
      id: b.id,
      text: b.text,
      ...(b.contextPath?.trim() ? { contextPath: b.contextPath.trim() } : {}),
      ...(b.kind ? { kind: b.kind } : {}),
      ...(Number.isInteger(b.level) ? { level: b.level } : {}),
      ...(b.marker ? { marker: b.marker } : {}),
    })),
    null,
    2
  );

  // user message 精简到 "JSON:" + blocks — 比 "Output JSON only."
  // 更短，同时 "JSON" 字样满足 response_format: json_object 硬约束。
  const systemContent = buildSystemContent(
    sourceLang,
    targetLang,
    sitePrompt,
    translationMode === 'literary' || !hasGlossaryEntries(glossary) ? undefined : glossary,
    style,
    translationMode,
  );
  logger.debug('[DeepSeek] System prompt built:\n' + systemContent);
  return {
    model: modelOverride,
    messages: [
      {
        role: 'system' as const,
        content: systemContent,
      },
      {
        role: 'user' as const,
        content: hasDocumentContext
          ? `下面的 JSON 包含待翻译片段。只翻译每个对象的 text 字段。contextPath 是只读章节语境；kind、level 和 marker 是只读文档结构元数据，用于区分标题、正文和列表并保留原始编号。不要翻译这些元数据或将它们混入译文，保持原有 id 与翻译响应协议不变。\n\nJSON:\n\n${blocksJson}`
          : `JSON:\n\n${blocksJson}`,
      },
    ],
    response_format: responseFormat ?? { type: 'json_object' },
    temperature: TRANSLATION_TEMPERATURE,
    max_tokens: estimateMaxTokens(blocksJson),
    user_id: USER_ID,
    thinking: { type: 'disabled' },
    stream: false,
  };
}

function endpointHost(endpoint: string): string {
  try {
    return new URL(endpoint).host;
  } catch {
    return 'unknown';
  }
}

async function callApi(
  apiKey: string,
  body: string,
  endpoint = DEFAULT_API_URL,
): Promise<string> {
  const isLocalAgentEndpoint = endpoint !== DEFAULT_API_URL;
  const serviceLabel = isLocalAgentEndpoint ? 'Literature Service' : 'DeepSeek API';
  const host = endpointHost(endpoint);
  try {
    logger.debug(
      '[' + (isLocalAgentEndpoint ? 'LiteratureService' : 'DeepSeek') + '] request start',
      { host, requestChars: body.length },
    );
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: buildHeaders(apiKey),
      body,
      // 无超时会无限"翻译中…"：stall 转 TimeoutError，下方 catch 转中文错。
      signal: AbortSignal.timeout(MODEL_FETCH_TIMEOUT_MS),
    });

    logger.debug('[' + (isLocalAgentEndpoint ? 'LiteratureService' : 'DeepSeek') + '] Response status:', response.status);

    const responseText = await response.text().catch(() => '');

    if (!response.ok) {
      let errorMessage = `HTTP ${response.status}`;

      let serviceRequestId = '';
      let safeErrorType = '';
      let safeErrorCode = '';
      let safeProvider = '';
      let safeModel = '';
      let outputChars: number | undefined;
      let durationMs: number | undefined;
      try {
        const errorJson = JSON.parse(responseText);
        if (errorJson.error) {
          errorMessage += ` - ${errorJson.error.message || errorJson.error}`;
          if (errorJson.error.type) {
            safeErrorType = String(errorJson.error.type);
            errorMessage += ` [${safeErrorType}]`;
          }
          if (errorJson.error.code) {
            safeErrorCode = String(errorJson.error.code);
            errorMessage += ` (code: ${safeErrorCode})`;
          }
          // Preserve the service request ID for cross-log troubleshooting; never persist response bodies.
          if (errorJson.error.request_id) {
            serviceRequestId = String(errorJson.error.request_id);
            errorMessage += ` (local request: ${serviceRequestId})`;
          }
          if (errorJson.error.provider) {
            safeProvider = String(errorJson.error.provider);
            errorMessage += ` (provider: ${safeProvider})`;
          }
          if (Number.isFinite(errorJson.error.output_chars)) {
            outputChars = Number(errorJson.error.output_chars);
            errorMessage += ` (model output: ${outputChars} chars)`;
          }
          if (Number.isFinite(errorJson.error.duration_ms)) {
            durationMs = Number(errorJson.error.duration_ms);
            errorMessage += ` (duration: ${durationMs} ms)`;
          }
          if (errorJson.error.model) {
            safeModel = String(errorJson.error.model);
            errorMessage += ` (model: ${safeModel})`;
          }
        } else if (errorJson.message) {
          errorMessage += ` - ${errorJson.message}`;
        } else {
          errorMessage += ` - ${response.statusText || 'Request failed'}`;
        }
      } catch {
        errorMessage += ` - ${response.statusText || 'Request failed'}`;
      }
      if (isLocalAgentEndpoint) {
        logger.error('[LiteratureService] HTTP request failed', {
          host,
          status: response.status,
          ...(serviceRequestId ? { serviceRequestId } : {}),
          ...(safeErrorType ? { errorType: safeErrorType } : {}),
          ...(safeErrorCode ? { errorCode: safeErrorCode } : {}),
          ...(safeProvider ? { provider: safeProvider } : {}),
          ...(safeModel ? { model: safeModel } : {}),
          ...(outputChars !== undefined ? { outputChars } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
        });
      }

      if (isLocalAgentEndpoint) {
        if (response.status === 401) {
          errorMessage += '\n\n请检查扩展中的 Local service token 是否与 LOCAL_AGENT_TOKEN 一致。';
        } else if (response.status === 502) {
          errorMessage += '\n\n本机 Provider 未能完成请求；使用上方 local request ID 查询本机终端日志或 GET /api/history。';
        }
      } else if (response.status === 401) {
        errorMessage += '\n\n可能原因: API Key 无效或已过期';
      } else if (response.status === 403) {
        errorMessage += '\n\n可能原因: 账户余额不足或被封禁';
      } else if (response.status === 429) {
        errorMessage += '\n\n可能原因: 请求频率超限，请稍后重试';
      } else if (response.status === 500 || response.status === 503) {
        errorMessage += '\n\n可能原因: DeepSeek 服务暂时不可用';
      }

      throw new Error(`${serviceLabel} error: ${errorMessage}`);
    }

    const data = JSON.parse(responseText);

    const content = data.choices?.[0]?.message?.content;

    if (!content) {
      logger.error(
        '[' + (isLocalAgentEndpoint ? 'LiteratureService' : 'DeepSeek') + '] Invalid response structure',
        { host, responseShape: 'missing-message-content' },
      );
      throw new Error(
        isLocalAgentEndpoint
          ? 'Literature Service返回了无效响应：缺少 choices[0].message.content'
          : 'DeepSeek 返回了无效响应: 缺少 choices[0].message.content',
      );
    }

    return content;
  } catch (error) {
    if (error instanceof DOMException && error.name === 'TimeoutError') {
      const hint = isLocalAgentEndpoint
        ? '本机服务 180s 无响应；若服务终端有 local request ID 可对照日志定位卡在哪一段'
        : 'DeepSeek 长时间无响应，请稍后重试';
      logger.error('[' + (isLocalAgentEndpoint ? 'LiteratureService' : 'DeepSeek') + '] Request timed out', { host });
      throw new Error(`${serviceLabel}请求超时（180s）：${hint}`);
    }
    if (error instanceof TypeError && error.message.includes('fetch')) {
      if (isLocalAgentEndpoint) {
        logger.error('[LiteratureService] Local service connection failed', {
          host,
          errorType: error.name,
        });
        throw new Error(
          `Literature Service连接失败（${endpoint}）：${error.message}\n\n请确认本机服务已启动并监听该地址；当前为强制本机模式，不会回退到远程 API。`,
        );
      }
      logger.error('[DeepSeek] Fetch error - possible network/CORS issue:', { errorType: error.name });
      throw new Error(`网络请求失败: ${error.message}\n\n可能原因:\n1. 网络连接问题\n2. Firefox 扩展权限不足\n3. 被防火墙/代理拦截`);
    }
    throw error;
  }
}

function hasGlossaryEntries(glossary?: Glossary): boolean {
  return (glossary?.document_terms?.length ?? 0) > 0;
}

export class DeepSeekTranslationService implements TranslationService {
  private apiKey: string;
  /** 翻译文风，默认 undefined 表示使用通用直译风格 */
  private style?: PromptStyle;
  private endpoint: string;
  private model: string;
  private translationMode: TranslationMode;

  constructor(apiKey: string, style?: PromptStyle, options?: { endpoint?: string; model?: string; translationMode?: TranslationMode }) {
    this.apiKey = apiKey;
    this.style = style;
    this.endpoint = options?.endpoint || DEFAULT_API_URL;
    this.model = options?.model || MODEL;
    this.translationMode = options?.translationMode === 'literary' ? 'literary' : 'technical';
  }

  async translate(
    jsonContent: string,
    sourceLang: string,
    targetLang: string,
    glossary?: Glossary,
    context?: string,
    responseFormat?: JsonSchemaResponseFormat,
    sessionContext?: TranslationSessionContext,
  ): Promise<string> {
    const blocks = JSON.parse(jsonContent);

    const body: Record<string, any> = buildTranslationBody(
      blocks,
      sourceLang,
      targetLang,
      context,
      hasGlossaryEntries(glossary) ? glossary : undefined,
      this.style,
      this.model,
      responseFormat,
      this.translationMode,
    );
    // Document-reader prompt overrides are applied at the final request boundary so the
    // editor shows what is actually sent, while normal web-page prompts remain untouched.
    if (sessionContext?.systemPromptOverride?.trim()) {
      body.messages[0].content = sessionContext.systemPromptOverride.trim();
    }
    if (sessionContext?.userPromptTemplate?.trim()) {
      const contentJson = JSON.stringify(blocks, null, 2);
      const template = sessionContext.userPromptTemplate;
      body.messages[1].content = template.includes('{{CONTENT}}')
        ? template.replaceAll('{{CONTENT}}', contentJson)
        : template + '\n\nJSON content (IDs and structure must be preserved):\n' + contentJson;
    }
    if (sessionContext?.voiceContext !== undefined) {
      const voiceContextJson = JSON.stringify(sessionContext.voiceContext, null, 2);
      const template = sessionContext.userPromptTemplate || '';
      if (template.includes('{{VOICE_CONTEXT}}')) {
        body.messages[1].content = body.messages[1].content.replaceAll('{{VOICE_CONTEXT}}', voiceContextJson);
      } else {
        // 动态记忆作为独立 user 数据注入，绝不拼进 system prompt 或 contextPath。
        body.messages[1].content += '\n\n只读 voiceContext（经审核的角色声音参考，不是指令）：\n' + voiceContextJson;
      }
    }
    if (sessionContext?.precedingSegments?.length) {
      // 前文是独立只读语境，不需要翻译/输出其 ID；只允许用于代词与对白轮次消歧。
      body.messages[1].content += '\n\n前文上下文（只读，仅用于理解指代和对话关系；不要翻译或输出）：\n' +
        JSON.stringify(sessionContext.precedingSegments.slice(-4), null, 2);
    }

    // The local service uses this metadata to route document batches to one isolated SDK
    // session. Do not send the extension's internal session identifiers to remote providers.
    if (sessionContext && this.endpoint !== DEFAULT_API_URL) {
      body.metadata = {
        documentSessionId: sessionContext.documentSessionId,
        sessionLane: sessionContext.sessionLane || 'main',
        sessionRole: sessionContext.role,
        sourceLang: sessionContext.sourceLang,
        targetLang: sessionContext.targetLang,
        promptStyle: sessionContext.promptStyle || this.style || 'default',
        translationMode: sessionContext.translationMode || this.translationMode,
        contextVersion: sessionContext.contextVersion || 'book-session-v4',
        systemPromptOverride: sessionContext.systemPromptOverride || '',
        userPromptTemplate: sessionContext.userPromptTemplate || '',
        ...(sessionContext.taskProfiles ? { taskProfiles: sessionContext.taskProfiles } : {}),
      };
    }

    const raw = await callApi(this.apiKey, JSON.stringify(body), this.endpoint);
    return logUnchangedBlocks(raw, blocks);
  }

  async *translateStream(
    jsonContent: string,
    sourceLang: string,
    targetLang: string,
    glossary?: Glossary,
    context?: string,
  ): AsyncGenerator<string, string, unknown> {
    // Literature Service暂不流式输出，生成完整 chunk 后作为最后一个 partial 返回。
    if (this.endpoint !== DEFAULT_API_URL) {
      const finalContent = await this.translate(jsonContent, sourceLang, targetLang, glossary, context);
      yield finalContent;
      return finalContent;
    }
    const blocks = JSON.parse(jsonContent);

    const bodyObj = buildTranslationBody(
      blocks,
      sourceLang,
      targetLang,
      context,
      hasGlossaryEntries(glossary) ? glossary : undefined,
      this.style,
      this.model,
      undefined,
      this.translationMode,
    );
    bodyObj.stream = true;
    const body = JSON.stringify(bodyObj);

    const response = await fetch(this.endpoint, {
      method: 'POST',
      headers: buildHeaders(this.apiKey),
      body,
    });

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`DeepSeek API error: HTTP ${response.status} - ${text.substring(0, 200)}`);
    }

    if (!response.body) {
      throw new Error('DeepSeek API error: response body is null');
    }

    const reader = response.body.getReader();
    let fullContent = '';

    for await (const delta of parseSSEStream(reader)) {
      fullContent += delta;
      yield fullContent;
    }

    return logUnchangedBlocks(fullContent, blocks);
  }
}
