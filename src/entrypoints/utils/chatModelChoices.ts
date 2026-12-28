/**
 * 对话模型 ID 下拉选项。
 *
 * 目录来自服务端（remote）/ 本机能力接口（workbuddy），
 * 或直连模型 API 的默认值。目录里通常不含用户已有的自定义模型 ID；
 * 直接渲染目录会让保存过的配置在下拉里显示空白。这里把当前值补进去，
 * 并按「当前值优先 → 目录顺序」去重。
 */
export function buildChatModelChoices(models: Array<{ id: string }>, current: string): string[] {
  const choices: string[] = [];
  const currentId = current.trim();
  if (currentId) choices.push(currentId);
  for (const model of models) {
    const id = model.id.trim();
    if (id && !choices.includes(id)) choices.push(id);
  }
  return choices;
}

/**
 * 网页翻译 Provider 对应的对话模型建议。
 *
 * 服务端 /api/v1/models 只返回服务端 DeepSeek 目录，不能代表网页翻译正在使用的
 * Provider；沿用翻译配置时必须按 Provider 给建议，并始终允许用户手填模型 ID。
 */
export const TRANSLATION_PROVIDER_MODELS: Readonly<Record<string, readonly string[]>> = {
  deepseek: ['deepseek-v4-flash', 'deepseek-v4-pro'],
  gemini: ['gemini-3.1-flash-lite', 'gemini-3.8-flash'],
  openrouter: [],
  nvidia: ['thinkingmachines/inkling-2-mini', 'z-ai/glm-5.3-flash', 'qwen/qwen4-35b-a3b'],
  cloudflare: [],
};

export function defaultTranslationModel(provider: string): string {
  return TRANSLATION_PROVIDER_MODELS[provider]?.[0] || '';
}

/** 已保存的模型是否属于另一个 Provider 的默认模型（切换 Provider 后应替换）。 */
export function isModelForOtherProvider(model: string, provider: string): boolean {
  const id = model.trim();
  if (!id) return false;
  return Object.entries(TRANSLATION_PROVIDER_MODELS).some(([key, models]) =>
    key !== provider && models.includes(id));
}

export function translationProviderModelChoices(provider: string, current: string): string[] {
  const suggestions = TRANSLATION_PROVIDER_MODELS[provider] || [];
  return buildChatModelChoices(suggestions.map((id) => ({ id })), current);
}
