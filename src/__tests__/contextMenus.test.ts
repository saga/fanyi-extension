import { describe, it, expect, vi } from 'vitest';
import {
  registerContextMenus,
  contextMenuItems,
  type ContextMenusApi,
  type ContextMenuCreateProperties,
} from '../entrypoints/utils/contextMenus';

/**
 * 模拟 Chrome contextMenus 的真实语义：同 id 重复 create 直接 reject
 * "Cannot create item with duplicate id …"。
 */
function createFakeMenusApi(existingIds: string[] = []) {
  const menus = new Map<string, ContextMenuCreateProperties>();
  for (const id of existingIds) menus.set(id, { id, title: 'stale', contexts: ['page'] });
  const api: ContextMenusApi = {
    removeAll: vi.fn(async () => {
      menus.clear();
    }),
    create: vi.fn(async (props: ContextMenuCreateProperties) => {
      if (menus.has(props.id)) {
        throw new Error(`Cannot create item with duplicate id ${props.id}`);
      }
      menus.set(props.id, props);
      return props.id;
    }),
  };
  return { api, menus };
}

describe('registerContextMenus', () => {
  it('removes stale menus and creates all items exactly once', async () => {
    const { api, menus } = createFakeMenusApi(['translate-page', 'obsolete-menu']);
    await registerContextMenus(api);
    expect([...menus.keys()].sort()).toEqual(contextMenuItems(false).map((i) => i.id).sort());
    expect(api.removeAll).toHaveBeenCalledTimes(1);
    expect(api.create).toHaveBeenCalledTimes(contextMenuItems(false).length);
  });

  it('并发调用合并为一次注册，不出现 duplicate id', async () => {
    const { api, menus } = createFakeMenusApi();
    const onCreateError = vi.fn();
    await Promise.all([
      registerContextMenus(api, { onCreateError }),
      registerContextMenus(api, { onCreateError }),
      registerContextMenus(api, { onCreateError }),
    ]);
    expect(api.removeAll).toHaveBeenCalledTimes(1);
    expect(onCreateError).not.toHaveBeenCalled();
    expect(menus.size).toBe(contextMenuItems(false).length);
  });

  it('removeAll 失效时重复 id 错误被逐项吞掉，其余菜单仍创建', async () => {
    const { api, menus } = createFakeMenusApi(contextMenuItems(false).map((i) => i.id));
    (api.removeAll as any).mockRejectedValue(new Error('removeAll unavailable'));
    const onCreateError = vi.fn();
    await expect(registerContextMenus(api, { onCreateError })).resolves.toBeUndefined();
    expect(onCreateError).not.toHaveBeenCalled();
    expect(menus.size).toBe(contextMenuItems(false).length);
  });

  it('单项非重复错误不阻断后续菜单创建', async () => {
    const { api, menus } = createFakeMenusApi();
    const baseCreate = api.create as any;
    (api.create as any) = vi.fn(async (props: ContextMenuCreateProperties) => {
      if (props.id === 'save-original') throw new Error('boom');
      return baseCreate(props);
    });
    const onCreateError = vi.fn();
    await registerContextMenus(api, { onCreateError });
    expect(onCreateError).toHaveBeenCalledWith('save-original', expect.any(Error));
    expect(menus.has('highlight-selection')).toBe(true);
    expect(menus.has('save-original')).toBe(false);
  });

  it('高亮模式已开启时重建的菜单标题为关闭高亮模式', async () => {
    const { api, menus } = createFakeMenusApi();
    await registerContextMenus(api, { highlightModeEnabled: true });
    expect(menus.get('toggle-highlight-mode')?.title).toBe('关闭高亮模式');
  });
});
