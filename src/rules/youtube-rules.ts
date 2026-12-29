import type { SiteRule } from './types';

/**
 * YouTube 站点规则。
 *
 * - 整页翻译与字幕翻译均跟随当前 provider 配置（服务端或本机）。
 * - 跳过 glossary 提取 — YouTube 内容（标题/描述/评论）简单，术语表价值低。
 * - promptInstructions — YouTube 内容偏口语化、短文本，给模型简短指令即可。
 *
 * 字幕翻译是动态 DOM，需要实时监听视频时间轴，由字幕模块单独处理。
 */
export const youtubeRule: SiteRule = {
  hostPattern: 'www.youtube.com',
  skipGlossary: true,
  promptInstructions:
    'This is a YouTube page (title, description, comments). Translate concisely and naturally. Keep video IDs, channel names, and timestamps unchanged.',
};
