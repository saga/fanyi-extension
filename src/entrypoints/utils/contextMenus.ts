/**
 * 右键菜单注册：串行化、等待完成、容忍重复 id。
 *
 * background 启动（`void registerContextMenus()`）与 `runtime.onInstalled`
 * 会在安装/重载时并发触发两次注册。若两次 removeAll/create 交错执行，
 * 或 create 不等待返回值就结束注册，Chrome 会报
 * "Cannot create item with duplicate id …"（Unchecked runtime.lastError）。
 * 因此这里用模块级 promise 合并并发调用，并逐项 await create；
 * 即使浏览器侧已存在同 id 菜单（重复注册的残余竞态），也只吞掉该项
 * 重复错误，不影响其余菜单。
 */

export interface ContextMenuCreateProperties {
  id: string;
  title: string;
  contexts: string[];
}

export interface ContextMenusApi {
  removeAll: () => Promise<unknown> | unknown;
  create: (properties: ContextMenuCreateProperties) => Promise<unknown> | unknown;
}

export function contextMenuItems(highlightModeEnabled: boolean): ContextMenuCreateProperties[] {
  return [
    { id: 'translate-page', title: '翻译此页面', contexts: ['page'] },
    { id: 'restore-original', title: '恢复原文', contexts: ['page'] },
    { id: 'toggle-translation', title: '切换译文显示', contexts: ['page'] },
    { id: 'chat-page', title: '用本页内容对话', contexts: ['page'] },
    { id: 'save-original', title: '保存原文', contexts: ['page'] },
    { id: 'highlight-selection', title: '高亮选中文字', contexts: ['selection'] },
    {
      id: 'toggle-highlight-mode',
      title: highlightModeEnabled ? '关闭高亮模式' : '开启高亮模式',
      contexts: ['page'],
    },
  ];
}

let registrationInFlight: Promise<void> | null = null;

async function doRegisterContextMenus(
  api: ContextMenusApi,
  options: {
    highlightModeEnabled?: boolean;
    onCreateError?: (id: string, error: unknown) => void;
  },
): Promise<void> {
  try {
    if (typeof api.removeAll === 'function') await api.removeAll();
  } catch {
    /* removeAll 不可用/失败时继续逐项创建，重复 id 由下面兜底 */
  }
  for (const item of contextMenuItems(options.highlightModeEnabled === true)) {
    try {
      await api.create({ ...item, contexts: [...item.contexts] });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/duplicate/i.test(message)) continue;
      options.onCreateError?.(item.id, error);
    }
  }
}

/**
 * 注册全部右键菜单。并发调用直接复用同一次注册的 promise，
 * 避免 onInstalled 与启动路径交错重复创建。
 */
export function registerContextMenus(
  api: ContextMenusApi,
  options: { highlightModeEnabled?: boolean; onCreateError?: (id: string, error: unknown) => void } = {},
): Promise<void> {
  if (registrationInFlight) return registrationInFlight;
  registrationInFlight = doRegisterContextMenus(api, options).finally(() => {
    registrationInFlight = null;
  });
  return registrationInFlight;
}
