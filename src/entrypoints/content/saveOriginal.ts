/**
 * 「保存原文」：把当前页面的原始 HTML 存档到服务端，不走翻译流程。
 *
 * HTML 采集复用 translateViaServer 的同一条路径——如果页面已经翻译过，
 * clone 会先还原双语结构，服务端拿到的是原文而不是译文。
 */

import { getConfig } from '../utils/config';
import { logger } from '../../utils/logger';
import type { SaveOriginalResult } from '../../types/messages';
import { showStatus, hideStatus } from './statusOverlay';
import {
  prepareHtmlForServer,
  saveOriginalViaServer,
} from './serverTranslation';

export async function saveOriginalFromContent(): Promise<SaveOriginalResult> {
  try {
    showStatus('正在保存原文…', 'loading');
    const config = await getConfig();
    const html = await prepareHtmlForServer();
    const saved = await saveOriginalViaServer(
      config,
      html,
      window.location.href,
      document.title || '',
    );
    const message = `原文已保存（${saved.htmlChars ?? html.length} 字符）`;
    showStatus(message, 'success');
    window.setTimeout(hideStatus, 2500);
    return { success: true, message, contentHash: saved.contentHash };
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    const message = raw.startsWith('原文保存失败') ? raw : `原文保存失败：${raw}`;
    logger.error('[SaveOriginal]', message);
    showStatus(message, 'error');
    window.setTimeout(hideStatus, 4000);
    return { success: false, message };
  }
}
