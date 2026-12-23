/**
 * content script 注入页面的全部 CSS。
 *
 * 之所以单独抽出：
 *  - 主文件减少 60+ 行模板字符串，专注业务逻辑
 *  - 改样式时不用在 1000 行文件里翻找
 *  - 移动/桌面分支（isMobile）只在一处集中处理
 *
 * 类名约定（避免与站点样式冲突，全部加 fanyi- 前缀）：
 *   fanyi-status-overlay  状态提示条
 *   fanyi-loading/success/error 状态条颜色
 *   fanyi-original/translation/missing  翻译渲染
 *   fanyi-config-panel   配置面板
 *   fanyi-btn-save/translate/restore 配置面板按钮
 */
export function getStyles(isMobile: boolean): string {
  return `
    .fanyi-status-overlay {
      position: fixed;
      bottom: ${isMobile ? '70px' : '24px'};
      left: 50%;
      transform: translateX(-50%);
      padding: ${isMobile ? '10px 20px' : '14px 28px'};
      background: rgba(0, 0, 0, 0.72);
      color: rgba(255, 255, 255, 0.96);
      border-radius: 24px;
      z-index: 999999;
      font-size: ${isMobile ? '14px' : '16px'};
      font-weight: 500;
      display: none;
      max-width: 80%;
      text-align: center;
      pointer-events: none;
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.3);
    }
    .fanyi-loading { border: 1px solid rgba(64, 158, 255, 0.3); }
    .fanyi-success { border: 1px solid rgba(103, 194, 58, 0.3); }
    .fanyi-error { border: 1px solid rgba(245, 108, 108, 0.3); }

    /*
     * 翻译渲染：原文和译文都是 block 级元素，垂直排列。
     * 用 !important + 高特异性选择器防止站点 CSS 覆盖。
     *
     * 已知冲突场景：
     * - Medium / Netflix Tech Blog 等 Medium 托管站点的全局 span 规则
     *   可能覆盖 display 属性或添加 position/float 导致重叠
     * - 某些 CMS 对 p/h2 子元素设 flex/grid 改变子元素排列顺序
     */
    .fanyi-original {
      display: block !important;
      position: static !important;
      float: none !important;
      clear: both !important;
      margin: 0 !important;
      padding: 0 !important;
      max-width: 100% !important;
      box-sizing: border-box !important;
      /* flex 容器内固定顺序：原文在前 */
      order: 0 !important;
    }
    .fanyi-translation {
      display: block !important;
      position: static !important;
      float: none !important;
      clear: both !important;
      margin: 0 !important;
      padding: 0 !important;
      max-width: 100% !important;
      box-sizing: border-box !important;
      /* flex 容器内固定顺序：译文在后 */
      order: 1 !important;
      /* 译文与原文之间留间距 */
      margin-top: 0.3em !important;
      /* 保留模型译文中的换行/空行（HN 列表项、论坛多段评论），不糊成一整段 */
      white-space: pre-line !important;
    }
    /*
     * 论坛引用（Reddit blockquote、Hacker News 的 ">" 引用段等）：
     * 自己的发言沿用正常前景色，引文用更浅的灰色。color-mix 以继承色为基准，
     * 在浅色/深色主题下都会比正文更淡；不支持时回退到浅灰。
     */
    .fanyi-quote .fanyi-original,
    .fanyi-quote .fanyi-translation,
    .fanyi-quote-text {
      color: #6b7280 !important;
      color: color-mix(in srgb, currentColor 60%, transparent) !important;
    }
    /* 未翻译成功的段落：黄色高亮 + help 光标，鼠标悬停时由 title 提示原因。 */
    .fanyi-missing {
      background: linear-gradient(transparent 60%, rgba(255, 215, 0, 0.35) 60%);
      cursor: help;
    }

    /* web-highlighter wrappers stay independent from translation spans and restoreOriginal(). */
    .fanyi-highlight-wrap {
      background: rgba(255, 220, 70, 0.42) !important;
      color: inherit !important;
      border-radius: 0.16em;
      box-decoration-break: clone;
      -webkit-box-decoration-break: clone;
      cursor: text;
    }

    /* 侧栏高亮列表点击定位时短暂强调，1.5 秒后由脚本移除。 */
    .fanyi-highlight-wrap.fanyi-highlight-focus {
      outline: 2px solid #fa8c16 !important;
      background: rgba(255, 156, 31, 0.6) !important;
    }

    /*
     * PDF.js viewer 译文覆盖层。
     * PDF.js 把 PDF 渲染为 canvas 位图，.textLayer span 是透明的文字选择层，
     * 普通的 inline 双语翻译对它无效（译文继承 color: transparent 不可见）。
     * 这里改为在每段下方渲染独立 div.fanyi-pdfjs-translation，作为可见的译文层。
     * inline style 已在 pdfjs/index.ts 的 renderOverlay 中设置，这里作为兜底，
     * 防止扩展 CSS 未加载时译文不可见。
     */
    .fanyi-pdfjs-translation {
      position: absolute;
      color: #1a73e8;
      background: rgba(255, 255, 255, 0.9);
      border-left: 2px solid #1a73e8;
      padding: 1px 6px;
      border-radius: 2px;
      line-height: 1.3;
      white-space: normal;
      word-break: break-word;
      pointer-events: none;
      z-index: 1;
      box-sizing: border-box;
    }

    /*
     * 移动端稳定入口：悬浮按钮。
     * 右下角放置，避开底部状态条；touch-action 交给浏览器默认（不拦截滚动）。
     */
    .fanyi-floating-btn {
      position: fixed;
      right: 12px;
      bottom: 16px;
      width: 36px;
      height: 36px;
      border: 1px solid rgba(255, 255, 255, 0.55);
      border-radius: 50%;
      background: rgba(55, 65, 81, 0.58);
      color: rgba(255, 255, 255, 0.92);
      box-shadow: 0 1px 5px rgba(0, 0, 0, 0.14);
      opacity: 0.68;
      z-index: 999998;
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      -webkit-user-select: none;
      user-select: none;
      -webkit-tap-highlight-color: transparent;
    }
    .fanyi-floating-btn[hidden] { display: none !important; }
    .fanyi-floating-btn:active { transform: scale(0.94); opacity: 1; }
    .fanyi-floating-btn:hover, .fanyi-floating-btn:focus-visible { opacity: 1; }
    .fanyi-floating-btn-label { font-size: 14px; font-weight: 600; line-height: 1; }

    /* 配置面板（长按悬浮按钮打开）。移动端宽度撑满，避免遮挡状态条。 */
    .fanyi-config-panel {
      position: fixed;
      left: 50%;
      bottom: 84px;
      transform: translateX(-50%);
      width: ${isMobile ? 'min(420px, calc(100vw - 32px))' : '420px'};
      max-height: 70vh;
      overflow-y: auto;
      background: #fff;
      color: #1f2328;
      border-radius: 12px;
      box-shadow: 0 6px 28px rgba(0, 0, 0, 0.28);
      z-index: 999999;
      font-size: 14px;
    }
    .fanyi-config-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 12px 16px;
      border-bottom: 1px solid #eaeef2;
      font-weight: 700;
    }
    .fanyi-config-close {
      border: none;
      background: transparent;
      font-size: 22px;
      line-height: 1;
      cursor: pointer;
      color: #57606a;
    }
    .fanyi-config-body { padding: 12px 16px; display: grid; gap: 10px; }
    .fanyi-config-row { display: grid; gap: 4px; }
    .fanyi-config-row label { font-size: 12px; color: #57606a; }
    .fanyi-config-row input,
    .fanyi-config-row select {
      width: 100%;
      padding: 8px 10px;
      border: 1px solid #d0d7de;
      border-radius: 8px;
      font-size: 14px;
      box-sizing: border-box;
    }
    .fanyi-config-switch label { display: flex; align-items: center; gap: 6px; font-size: 13px; }
    .fanyi-config-switch input { width: auto; }
    .fanyi-config-actions { display: flex; gap: 8px; }

    .fanyi-btn-save,
    .fanyi-btn-translate,
    .fanyi-btn-restore {
      flex: 1;
      padding: ${isMobile ? '8px 10px' : '10px 12px'};
      border: 1px solid #e0e0e0;
      border-radius: 10px;
      background: white;
      cursor: pointer;
      font-size: ${isMobile ? '12px' : '13px'};
      font-weight: 600;
      white-space: nowrap;
    }
    .fanyi-btn-save {
      background: linear-gradient(135deg, #409eff, #66b1ff);
      color: white;
      border: none;
    }
    .fanyi-btn-translate {
      background: linear-gradient(135deg, #67c23a, #85ce61);
      color: white;
      border: none;
    }
    .fanyi-btn-restore {
      background: linear-gradient(135deg, #e6a23c, #ebb563);
      color: white;
      border: none;
    }
    .fanyi-btn-save:active,
    .fanyi-btn-translate:active,
    .fanyi-btn-restore:active {
      opacity: 0.8;
      transform: scale(0.98);
    }

    /* 低优先级元素视觉弱化（保留 DOM，hover 恢复） */
    [data-fanyi-low-priority="true"] {
      opacity: 0.35 !important;
      filter: grayscale(60%) !important;
      transition: opacity 0.2s ease, filter 0.2s ease !important;
    }
    [data-fanyi-low-priority="true"]:hover {
      opacity: 1 !important;
      filter: none !important;
    }

    /* 弹窗 / overlay / cookie banner 直接隐藏 */
    [data-fanyi-remove="true"] {
      display: none !important;
      visibility: hidden !important;
      pointer-events: none !important;
    }

    /* 隐藏阻断弹窗后，解除它留下的页面滚动锁（overflow:hidden / body fixed）。
       提高选择器优先级，避免站点后注入的 !important 规则覆盖。 */
    html[data-fanyi-scroll-unlocked="true"]:root {
      overflow-y: auto !important;
      position: static !important;
      touch-action: auto !important;
    }
    html[data-fanyi-scroll-unlocked="true"]:root body {
      overflow: visible !important;
      position: static !important;
      touch-action: auto !important;
    }

    /* reveal 模式：付费外壳立即隐藏，不必等到翻译开始。 */
    [data-fanyi-paywall-hidden="true"] {
      display: none !important;
      visibility: hidden !important;
      opacity: 0 !important;
      pointer-events: none !important;
    }

    /* reveal 模式：站点脚本用 class/CSS（而非内联样式）隐藏已交付的正文时强制显示。 */
    [data-fanyi-paywall-body="true"] {
      display: block !important;
      visibility: visible !important;
      opacity: 1 !important;
      max-height: none !important;
      overflow: visible !important;
      filter: none !important;
      -webkit-mask-image: none !important;
      mask-image: none !important;
    }

    /* 站点用 ::after / ::before 的渐变遮罩做截断时一并移除。 */
    [data-fanyi-paywall-body="true"]::before,
    [data-fanyi-paywall-body="true"]::after {
      display: none !important;
      opacity: 0 !important;
      background: none !important;
    }

  `;
}
