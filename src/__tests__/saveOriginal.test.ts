import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  getSaveOriginalServerUrl,
  saveOriginalViaServer,
} from '../entrypoints/content/serverTranslation';
import type { Config } from '../entrypoints/utils/config';

vi.mock('webextension-polyfill', () => ({
  default: { runtime: { sendMessage: vi.fn() } },
}));

const baseConfig = {
  serverUrl: 'https://s.sunxiunan.com/fanyi/page',
  sourceLang: 'auto',
  targetLang: 'zh',
} as Config;

describe('getSaveOriginalServerUrl', () => {
  it('未配置 serverUrl 时用默认 only-save 地址', () => {
    expect(getSaveOriginalServerUrl({ ...baseConfig, serverUrl: '' }))
      .toBe('https://s.sunxiunan.com/fanyi/save-original');
  });

  it('把 /fanyi/page 换成 /fanyi/save-original', () => {
    expect(getSaveOriginalServerUrl(baseConfig))
      .toBe('https://s.sunxiunan.com/fanyi/save-original');
    expect(getSaveOriginalServerUrl({ ...baseConfig, serverUrl: 'https://example.com/fanyi/page/' }))
      .toBe('https://example.com/fanyi/save-original');
  });

  it('自定义地址只配到域名时追加路径', () => {
    expect(getSaveOriginalServerUrl({ ...baseConfig, serverUrl: 'https://example.com/api?x=1' }))
      .toBe('https://example.com/api/fanyi/save-original');
  });
});

describe('saveOriginalViaServer', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('POST 原文到 only-save 接口，请求体不带翻译凭据', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true, contentHash: 'original-v1:abc', htmlChars: 14 }),
    });

    const result = await saveOriginalViaServer(
      { ...baseConfig, deepseekApiKey: 'sk-secret' } as Config,
      '<html>raw</html>',
      'https://example.com/a',
      'A title',
    );

    expect(result).toEqual({ ok: true, contentHash: 'original-v1:abc', htmlChars: 14 });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://s.sunxiunan.com/fanyi/save-original');
    expect(init.method).toBe('POST');
    const body = JSON.parse(init.body as string);
    expect(body.html).toBe('<html>raw</html>');
    expect(body.url).toBe('https://example.com/a');
    expect(body.title).toBe('A title');
    expect(body.source).toBe('auto');
    expect(body.target).toBe('zh');
    expect(body.provider).toBeUndefined();
    expect(body.apiKey).toBeUndefined();
    expect(body.blocks).toBeUndefined();
  });

  it('HTTP 失败时抛出可读错误', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      text: async () => 'D1 write failed',
    });
    await expect(
      saveOriginalViaServer(baseConfig, '<html>x</html>', 'https://example.com/a', ''),
    ).rejects.toThrow(/原文保存失败: 500.*D1 write failed/);
  });

  it('服务端未确认时抛出错误', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: false, error: 'D1 not available' }),
    });
    await expect(
      saveOriginalViaServer(baseConfig, '<html>x</html>', 'https://example.com/a', ''),
    ).rejects.toThrow(/原文保存失败: D1 not available/);
  });
});
