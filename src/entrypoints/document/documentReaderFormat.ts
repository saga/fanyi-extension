/** 作品格式的展示名称（阅读页与恢复记录共用）。 */
export const FORMAT_LABEL: Record<string, string> = {
  txt: '纯文本',
  md: 'Markdown',
  html: 'HTML',
  srt: 'SRT 字幕',
  vtt: 'VTT 字幕',
  json: 'JSON',
  pdf: 'PDF',
  docx: 'Word',
  epub: 'EPUB',
};

/**
 * 文学小说初译的默认 User Prompt。主体质量要求由 fanyi-extension 维护；
 * Literature Service 只负责注入本批 JSON、执行模型并校验结构化输出。
 */
export const BUILT_IN_USER_PROMPT_TEMPLATE = [
  '请翻译下方 JSON 中 segments 数组的每个对象，将 text 翻译成指定目标语言。',
  '如果当前任务是文学小说翻译，请按成熟文学译者的标准完成：忠实传达原文事实、情节、逻辑、人物关系、叙述视角和潜台词，同时写出自然、准确、有文学质感的目标语言。保留作者的叙述声音、人物个性与对白差异，以及时代语域、语言节奏、停顿、重复、突兀和留白。',
  '避免生硬直译、翻译腔、套路化转折、机械润色、空泛解释和明显的 AI 腔。不要把所有人物写成同一种声音，不要把简洁改成华丽、把冷峻改成煽情、把含蓄改成直白。',
  '文学性不能以牺牲忠实度为代价：不得增删事实或情节，不得补写背景、动机、比喻、典故或原文没有表达的情绪；不得擅自解释歧义、消除悬念或改变人物立场。',
  '只翻译 text 字段。contextPath、kind、level、marker 等字段是只读元数据，只用于理解上下文，不能写入译文。必须保留每个 id、输入顺序、段落边界和片段数量，不得合并、拆分、漏译或新增片段。',
  '只返回与输入 ID 一一对应的 JSON 译文，遵守系统提供的结构化输出 Schema；不要输出 Markdown、前言、解释或额外字段。',
  '', 'JSON:', '', '{{CONTENT}}',
].join(String.fromCharCode(10));

export function languageFontClass(language: string, text: string): 'font-en' | 'font-zh' {
  const normalized = (language || 'auto').toLowerCase();
  if (normalized.startsWith('zh')) return 'font-zh';
  if (normalized.startsWith('en')) return 'font-en';
  if (normalized === 'auto') {
    // Use the Chinese font when CJK is a meaningful part of the segment, not for a lone
    // Chinese name embedded in an otherwise English paragraph.
    const cjk = (text.match(/[\u3400-\u9fff]/g) || []).length;
    const latin = (text.match(/[A-Za-z]/g) || []).length;
    return cjk > 0 && cjk >= latin * 0.25 ? 'font-zh' : 'font-en';
  }
  // This reader exposes separate English/Chinese typography; other scripts use the English fallback.
  return 'font-en';
}
