/**
 * 对话模型 ID 下拉选项。
 *
 * 目录来自服务端（remote）/ 本机能力接口（workbuddy、opencode），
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
