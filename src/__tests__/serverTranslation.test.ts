import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  translateViaServer,
  translateBlocksViaServer,
  checkServerCache,
  applyServerTranslatedHtml,
  computeBlocksFingerprint,
  getBlocksServerUrl,
  splitBlocksIntoBatches,
} from '../entrypoints/content/serverTranslation';
import type { Config } from '../entrypoints/utils/config';
import type { TextBlock } from '../entrypoints/utils/blockExtractor';
import type { TranslationState } from '../entrypoints/content/translationTypes';
import { matchSiteRule } from '../rules';

const diagnosticStorage = vi.hoisted(() => {
  const state = { rows: [] as unknown[] };
  return {
    state,
    get: vi.fn(async () => ({ 'translationDiagnostics.v1': state.rows })),
    set: vi.fn(async (value: Record<string, unknown>) => {
      state.rows = value['translationDiagnostics.v1'] as unknown[];
    }),
    remove: vi.fn(async () => { state.rows = []; }),
  };
});

vi.mock('webextension-polyfill', () => ({
  default: {
    runtime: { sendMessage: vi.fn() },
    storage: { local: diagnosticStorage },
  },
}));

import browser from 'webextension-polyfill';
import { readTranslationDiagnostics } from '../utils/translationDiagnostics';

// Mock translationDisplay to avoid actual DOM manipulation side effects
vi.mock('../entrypoints/utils/translationDisplay', () => ({
  applyBlockTranslation: vi.fn(),
}));

// The test covers translation/cache behavior, not the browser-only CSS bridge.
vi.mock('../entrypoints/content/inlineStylesheets', () => ({
  inlineStylesheetsInClone: vi.fn().mockResolvedValue({ inlined: 0, bytes: 0, complete: true, failed: 0 }),
}));

import { applyBlockTranslation } from '../entrypoints/utils/translationDisplay';

const baseConfig = {
  sourceLang: 'en',
  targetLang: 'zh',
  deepseekApiKey: 'sk-test-api-key',
  provider: 'deepseek',
  promptStyle: 'default',
  shortcuts: {
    translatePage: 'Alt+T',
    translateSelection: 'Alt+S',
    restoreOriginal: 'Alt+R',
    toggleTranslation: 'Alt+V',
  },
  useServerTranslation: true,
  serverUrl: 'https://s.sunxiunan.com/fanyi/page',
} as Config;

describe('translateViaServer', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.clearAllMocks();
    diagnosticStorage.state.rows = [];

    // Provide a minimal document so document.documentElement.outerHTML works
    document.documentElement.innerHTML = `
      <html><body>
        <article>
          <h1 data-fanyi-block-id="b1">Hello World</h1>
          <p data-fanyi-block-id="b2">This is a test paragraph.</p>
        </article>
      </body></html>
    `;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends HTML to /fanyi/page and applies bilingual translations', async () => {
    const translatedHtml = `
      <html><body>
        <article>
          <h1 data-fanyi-block-id="b1" class="fanyi-translated">
            <span class="fanyi-original">Hello World</span>
            <span class="fanyi-translation">你好世界</span>
          </h1>
          <p data-fanyi-block-id="b2" class="fanyi-translated">
            <span class="fanyi-original">This is a test paragraph.</span>
            <span class="fanyi-translation">这是一个测试段落。</span>
          </p>
        </article>
      </body></html>
    `;
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => translatedHtml,
    });

    const blocks: TextBlock[] = [
      { id: 'b1', xpath: '/html/body/article/h1', tag: 'h1', text: 'Hello World' },
      { id: 'b2', xpath: '/html/body/article/p', tag: 'p', text: 'This is a test paragraph.' },
    ];

    const nodeMap = new Map<string, Node>([
      ['b1', document.querySelector('h1')!],
      ['b2', document.querySelector('p')!],
    ]);

    const result = await translateViaServer(baseConfig, blocks, nodeMap, 'web-test-run');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, options] = fetchMock.mock.calls[0]!;
    expect(url).toBe(baseConfig.serverUrl);
    expect(options.method).toBe('POST');
    expect(options.headers['Content-Type']).toBe('application/json');
    // 单次翻译会话标识随请求发出，用于服务端关联 check→page→报错 日志
    expect(typeof options.headers['X-Session-Id']).toBe('string');
    expect(options.headers['X-Session-Id'].length).toBeGreaterThan(0);
    const body = JSON.parse(options.body);
    expect(body.sessionId).toBe(options.headers['X-Session-Id']);
    expect(body.html).toContain('data-fanyi-block-id="b1"');
    expect(body.url).toBe(window.location.href);
    expect(body.apiKey).toBe('sk-test-api-key');
    expect(body.source).toBe('en');
    expect(body.target).toBe('zh');
    expect(body.mode).toBe('bilingual');
    expect(body.provider).toBe('deepseek');
    // promptStyle 端到端传递：config.promptStyle 应原样写入请求 body
    expect(body.promptStyle).toBe('default');
    // 结构指纹随 POST 发出：服务端把它存进 content_hash，下次 check 时用它判断
    // 缓存里的 block id 映射是否仍与当前页面一致（不一致就 410 重译，避免译文错位）。
    expect(body.contentHash).toMatch(/^v2:2:/);
    expect(body.contentHash.length).toBeLessThan(64);
    expect(body.blocks).toEqual([
      { id: 'b1', tag: 'h1', text: 'Hello World' },
      { id: 'b2', tag: 'p', text: 'This is a test paragraph.' },
    ]);

    expect(result.translatedIds.size).toBe(2);
    expect(result.translatedIds.has('b1')).toBe(true);
    expect(result.translatedIds.has('b2')).toBe(true);
    expect(result.mismatched).toBe(0);
    const diagnosticEvents = await readTranslationDiagnostics();
    expect(diagnosticEvents.length).toBeGreaterThan(0);
    expect(diagnosticEvents.every((event) => event.runId === 'web-test-run')).toBe(true);
    expect(diagnosticEvents.map((event) => event.stage)).toEqual(expect.arrayContaining([
      'server-run', 'prepare-html', 'server-request', 'server-response', 'apply-html',
    ]));
    expect(JSON.stringify(diagnosticEvents)).not.toContain('sk-test-api-key');
    expect(applyBlockTranslation).toHaveBeenCalledWith(nodeMap.get('b1'), '你好世界');
    expect(applyBlockTranslation).toHaveBeenCalledWith(nodeMap.get('b2'), '这是一个测试段落。');
  });

  it('unwraps inline Vocal Saga markup before resubmitting the page', async () => {
    document.documentElement.innerHTML = `
      <html><body><article>
        <p data-fanyi-block-id="b1" class="fanyi-translated">
          <a href="https://example.com"><span class="fanyi-inline-original">Hello world</span><span class="fanyi-inline-translation">你好世界</span></a>
        </p>
      </article></body></html>
    `;
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => '<html><body><p data-fanyi-block-id="b1"><span class="fanyi-original">Hello world</span><span class="fanyi-translation">你好世界</span></p></body></html>',
    });
    const blocks: TextBlock[] = [
      { id: 'b1', xpath: '/html/body/article/p', tag: 'p', text: 'Hello world' },
    ];
    const nodeMap = new Map<string, Node>([['b1', document.querySelector('p')!]]);

    await translateViaServer(baseConfig, blocks, nodeMap);

    const body = JSON.parse(fetchMock.mock.calls[0]![1].body);
    expect(body.html).toContain('Hello world');
    expect(body.html).not.toContain('fanyi-inline-original');
    expect(body.html).not.toContain('fanyi-inline-translation');
    expect(body.html).not.toContain('你好世界');
  });



  // 站点（如 sigarch.org 的 FeedBlitz 订阅表单）可能在运行时被 JS 把
  // form action 改成 http://，这会触发 Mixed Content 警告并污染发往服务端
  // 的 HTML。prepareHtmlForServer 应把 http:// 升级为 https://。


  it('removes oversized executable scripts but preserves JSON data scripts and the stylesheet head', async () => {
    const translatedHtml = '<html><body><p data-fanyi-block-id="b1">' +
      '<span class="fanyi-original">Hello World</span>' +
      '<span class="fanyi-translation">你好世界</span></p></body></html>';
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => translatedHtml,
    });

    document.head.innerHTML = '<style id="source-css">body{color:red}</style>';
    document.body.innerHTML = '<article><p data-fanyi-block-id="b1">Hello World</p></article>';
    const oversizedScript = document.createElement('script');
    oversizedScript.type = 'text/javascript';
    oversizedScript.id = 'oversized-test-script';
    oversizedScript.textContent = '/*' + 'oversized-payload-'.repeat(240_000) + '*/';
    document.body.appendChild(oversizedScript);

    const jsonData = document.createElement('script');
    jsonData.type = 'application/json';
    jsonData.id = '__NEXT_DATA__';
    jsonData.textContent = JSON.stringify({ props: { articleBody: 'Structured page data must survive snapshot compression.' } });
    document.body.appendChild(jsonData);

    const jsonLd = document.createElement('script');
    jsonLd.type = 'application/ld+json';
    jsonLd.textContent = JSON.stringify({ '@type': 'NewsArticle', headline: 'Structured article metadata' });
    document.body.appendChild(jsonLd);

    const blocks: TextBlock[] = [
      { id: 'b1', xpath: '/html/body/article/p', tag: 'p', text: 'Hello World' },
    ];
    const nodeMap = new Map<string, Node>([['b1', document.querySelector('p')!]]);
    const result = await translateViaServer(baseConfig, blocks, nodeMap);

    const body = JSON.parse(fetchMock.mock.calls[0]![1].body);
    expect(body.html).toContain('<style id="source-css">body{color:red}</style>');
    expect(body.html).toContain('data-fanyi-block-id="b1"');
    expect(body.html).not.toContain('oversized-test-script');
    expect(body.html).toContain('id="__NEXT_DATA__"');
    expect(body.html).toContain('Structured page data must survive snapshot compression.');
    expect(body.html).toContain('application/ld+json');
    expect(body.html).toContain('Structured article metadata');
    expect(document.querySelector('#oversized-test-script')).not.toBeNull();
    expect(document.querySelector('#__NEXT_DATA__')).not.toBeNull();
    expect(document.querySelector('script[type="application/ld+json"]')).not.toBeNull();
    expect(result.translatedIds.has('b1')).toBe(true);
  });
  it('sends complete HTML larger than 4 MB without truncating CSS or block mappings', async () => {
    const translatedHtml =
      '<html><body><p data-fanyi-block-id="b1">' +
      '<span class="fanyi-original">Hello World</span>' +
      '<span class="fanyi-translation">你好世界</span></p></body></html>';
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => translatedHtml,
    });

    document.head.innerHTML = '<style id="source-css">article{color:red}</style>';
    document.body.innerHTML =
      '<article><p data-fanyi-block-id="b1">Hello World</p>' +
      '<div id="large-content">' + 'x'.repeat(4_100_000) + '</div></article>';

    const blocks: TextBlock[] = [
      { id: 'b1', xpath: '/html/body/article/p', tag: 'p', text: 'Hello World' },
    ];
    const nodeMap = new Map<string, Node>([['b1', document.querySelector('p')!]]);

    const result = await translateViaServer(baseConfig, blocks, nodeMap);
    const requestBody = JSON.parse(fetchMock.mock.calls[0]![1].body);

    expect(new TextEncoder().encode(requestBody.html).byteLength).toBeGreaterThan(4_000_000);
    expect(requestBody.html).toContain('<style id="source-css">article{color:red}</style>');
    expect(requestBody.html).toContain('data-fanyi-block-id="b1"');
    expect(requestBody.html).toContain('id="large-content"');
    expect(requestBody.html).toContain('x'.repeat(1024));
    expect(result.translatedIds.has('b1')).toBe(true);
  });

  it('skips blocks whose translation span is missing', async () => {
    const translatedHtml = `
      <html><body>
        <article>
          <h1 data-fanyi-block-id="b1" class="fanyi-translated">
            <span class="fanyi-original">Hello World</span>
            <span class="fanyi-translation">你好世界</span>
          </h1>
          <p data-fanyi-block-id="b2">
            <span class="fanyi-original">This is a test paragraph.</span>
          </p>
        </article>
      </body></html>
    `;
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => translatedHtml,
    });

    const blocks: TextBlock[] = [
      { id: 'b1', xpath: '/html/body/article/h1', tag: 'h1', text: 'Hello World' },
      { id: 'b2', xpath: '/html/body/article/p', tag: 'p', text: 'This is a test paragraph.' },
    ];

    const nodeMap = new Map<string, Node>([
      ['b1', document.querySelector('h1')!],
      ['b2', document.querySelector('p')!],
    ]);

    const result = await translateViaServer(baseConfig, blocks, nodeMap);

    expect(result.translatedIds.size).toBe(1);
    expect(result.translatedIds.has('b1')).toBe(true);
    expect(applyBlockTranslation).toHaveBeenCalledTimes(1);
  });



  it('does not require apiKey when provider is not deepseek', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => '<html><body></body></html>',
    });

    const config: Config = { ...baseConfig, deepseekApiKey: '', provider: 'openrouter' };
    const blocks: TextBlock[] = [];
    const nodeMap = new Map<string, Node>();

    await translateViaServer(config, blocks, nodeMap);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(fetchMock.mock.calls[0]![1].body);
    // provider 直接复用本地 provider 配置，服务端据此选择 LLM
    expect(body.provider).toBe('openrouter');
    expect(body.apiKey).toBeUndefined();
  });






  it('throws when server responds with non-OK status', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      text: async () => 'error',
    });

    const blocks: TextBlock[] = [
      { id: 'b1', xpath: '/html/body/article/h1', tag: 'h1', text: 'Hello World' },
    ];

    const nodeMap = new Map<string, Node>([['b1', document.querySelector('h1')!]]);

    await expect(translateViaServer(baseConfig, blocks, nodeMap)).rejects.toThrow(
      '服务端翻译失败: 500 Internal Server Error',
    );
  });


  it('surfaces structured parking-page rejection details from Vocal Saga', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 422,
      statusText: 'Unprocessable Content',
      text: async () => JSON.stringify({
        code: 'DOMAIN_PARKING_PAGE',
        error: 'Refusing to translate/cache a likely domain-parking page',
      }),
    });

    const blocks: TextBlock[] = [
      { id: 'b1', xpath: '/html/body/article/h1', tag: 'h1', text: 'Hello World' },
    ];
    const nodeMap = new Map<string, Node>([['b1', document.querySelector('h1')!]]);

    await expect(translateViaServer(baseConfig, blocks, nodeMap)).rejects.toThrow(
      'Refusing to translate/cache a likely domain-parking page',
    );
  });

  it('页面 CSP 拦掉直连 fetch 时改走 background 通道重试', async () => {
    const sendMessage = vi.mocked(browser.runtime.sendMessage);
    sendMessage.mockReset();
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const translatedHtml = `
      <html><body><article>
        <h1 data-fanyi-block-id="b1" class="fanyi-translated">
          <span class="fanyi-original">Hello World</span>
          <span class="fanyi-translation">你好世界</span>
        </h1>
      </article></body></html>`;
    sendMessage.mockResolvedValueOnce({
      success: true, status: 200, statusText: 'OK', body: translatedHtml,
    } as never);

    const blocks: TextBlock[] = [
      { id: 'b1', xpath: '/html/body/article/h1', tag: 'h1', text: 'Hello World' },
    ];
    const nodeMap = new Map<string, Node>([['b1', document.querySelector('h1')!]]);

    const result = await translateViaServer(baseConfig, blocks, nodeMap);

    expect(sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'proxyServerFetch', method: 'POST' }),
    );
    expect(result.translatedIds.has('b1')).toBe(true);
  });

  it('background 通道也失败时保留网络错误语义', async () => {
    const sendMessage = vi.mocked(browser.runtime.sendMessage);
    sendMessage.mockReset();
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    sendMessage.mockResolvedValueOnce({ success: false, error: 'network down' } as never);

    const blocks: TextBlock[] = [
      { id: 'b1', xpath: '/html/body/article/h1', tag: 'h1', text: 'Hello World' },
    ];
    const nodeMap = new Map<string, Node>([['b1', document.querySelector('h1')!]]);

    await expect(translateViaServer(baseConfig, blocks, nodeMap)).rejects.toMatchObject({
      name: 'ServerTranslationError',
      statusCode: 0,
    });
  });
});

describe('checkServerCache', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns cached HTML when server responds 200', async () => {
    const cachedHtml = '<html><body>cached</body></html>';
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => cachedHtml,
    });

    const blocks: TextBlock[] = [
      { id: 'b1', xpath: '/html/body/h1', tag: 'h1', text: 'Hello World' },
    ];
    const result = await checkServerCache(baseConfig, blocks);

    expect(result).toBe(cachedHtml);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = fetchMock.mock.calls[0]![0] as string;
    expect(url).toContain('/fanyi/page/check');
    expect(url).toContain(`url=${encodeURIComponent(window.location.href)}`);
    expect(url).toContain('source=en');
    expect(url).toContain('target=zh');
  });



  it('throws when server responds non-OK', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
    });

    const blocks: TextBlock[] = [
      { id: 'b1', xpath: '/html/body/h1', tag: 'h1', text: 'Hello World' },
    ];
    await expect(checkServerCache(baseConfig, blocks)).rejects.toThrow(
      '服务端缓存检查失败: 500 Internal Server Error',
    );
  });

  it('直连被页面 CSP 拦掉时通过 background 拿到缓存', async () => {
    const sendMessage = vi.mocked(browser.runtime.sendMessage);
    sendMessage.mockReset();
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    sendMessage.mockResolvedValueOnce({
      success: true, status: 200, statusText: 'OK', body: '<html>cached</html>',
    } as never);

    const result = await checkServerCache(baseConfig, [
      { id: 'b1', xpath: '/html/body/h1', tag: 'h1', text: 'Hello World' },
    ]);

    expect(result).toBe('<html>cached</html>');
    expect(sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'proxyServerFetch', method: 'GET' }),
    );
  });
});


describe('translateBlocksViaServer — PDF D1 cache path', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const blocks: TextBlock[] = [
    { id: 'pdfjs-p0', xpath: '', tag: 'p', text: 'Hello PDF world.' },
  ];

  it('posts extracted PDF text to /fanyi/page using the canonical source URL', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers(),
      text: async () => (
        '<html><body><div data-fanyi-block-id="pdfjs-p0">' +
        '<span class="fanyi-original">Hello PDF world.</span>' +
        '<span class="fanyi-translation">你好，PDF 世界。</span>' +
        '</div></body></html>'
      ),
    });

    const result = await translateBlocksViaServer(
      baseConfig,
      blocks,
      'https://arxiv.org/pdf/2601.12345v2.pdf#page=3',
      'arXiv paper',
      { sourceLang: 'en', targetLang: 'zh' },
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, options] = fetchMock.mock.calls[0]!;
    expect(url).toBe(baseConfig.serverUrl);
    expect(options.method).toBe('POST');
    const body = JSON.parse(options.body);
    expect(body.url).toBe('https://arxiv.org/pdf/2601.12345v2.pdf');
    expect(body.source).toBe('en');
    expect(body.target).toBe('zh');
    expect(body.contentHash).toBe(computeBlocksFingerprint(blocks));
    expect(body.blocks).toEqual([{ id: 'pdfjs-p0', tag: 'p', text: 'Hello PDF world.' }]);
    expect(body.html).toContain('data-fanyi-block-id="pdfjs-p0"');
    expect(body.html).toContain('data-vs-pdf-text-cache="true"');
    expect(body.html).toContain('data-vs-pdf-text-layout');
    expect(body.html).not.toContain('%PDF-');
    expect(result.get('pdfjs-p0')).toBe('你好，PDF 世界。');
  });

  it('surfaces D1 save failures without discarding the returned translation', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'X-Translate-Warning': 'D1 write failed' }),
      text: async () => (
        '<html><body><p data-fanyi-block-id="pdfjs-p0">' +
        '<span class="fanyi-original">Hello PDF world.</span>' +
        '<span class="fanyi-translation">你好，PDF 世界。</span>' +
        '</p></body></html>'
      ),
    });
    const onWarning = vi.fn();
    const result = await translateBlocksViaServer(
      baseConfig, blocks, 'https://arxiv.org/pdf/2601.12345.pdf', 'Paper',
      { sourceLang: 'en', targetLang: 'zh' }, onWarning,
    );
    expect(result.get('pdfjs-p0')).toBe('你好，PDF 世界。');
    expect(onWarning).toHaveBeenCalledWith(expect.stringContaining('D1 write failed'));
  });

  it('preserves D1 warning headers when the content-script request falls back to background', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Blocked by page CSP'));
    const sendMessage = vi.mocked(browser.runtime.sendMessage);
    sendMessage.mockReset();
    sendMessage.mockResolvedValueOnce({
      success: true,
      status: 200,
      statusText: 'OK',
      headers: { 'x-translate-warning': 'D1 write failed' },
      body: (
        '<html><body><p data-fanyi-block-id="pdfjs-p0">' +
        '<span class="fanyi-original">Hello PDF world.</span>' +
        '<span class="fanyi-translation">你好，PDF 世界。</span>' +
        '</p></body></html>'
      ),
    } as never);
    const onWarning = vi.fn();
    const result = await translateBlocksViaServer(
      baseConfig, blocks, 'https://arxiv.org/pdf/2601.12345.pdf', 'Paper',
      { sourceLang: 'en', targetLang: 'zh' }, onWarning,
    );
    expect(result.get('pdfjs-p0')).toBe('你好，PDF 世界。');
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      action: 'proxyServerFetch',
      method: 'POST',
    }));
    expect(onWarning).toHaveBeenCalledWith(expect.stringContaining('D1 write failed'));
  });

  it('rejects local file URLs instead of writing ambiguous cache entries', async () => {
    await expect(
      translateBlocksViaServer(baseConfig, blocks, 'file:///Users/me/paper.pdf', 'Paper'),
    ).rejects.toThrow('公开的 HTTP(S)');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('applyServerTranslatedHtml', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    document.documentElement.innerHTML = `
      <html><body>
        <article>
          <h1 data-fanyi-block-id="b1">Hello World</h1>
          <p data-fanyi-block-id="b2">This is a test paragraph.</p>
        </article>
      </body></html>
    `;
  });

  it('applies translations from server HTML to current DOM', () => {
    const translatedHtml = `
      <html><body>
        <article>
          <h1 data-fanyi-block-id="b1" class="fanyi-translated">
            <span class="fanyi-original">Hello World</span>
            <span class="fanyi-translation">你好世界</span>
          </h1>
          <p data-fanyi-block-id="b2" class="fanyi-translated">
            <span class="fanyi-original">This is a test paragraph.</span>
            <span class="fanyi-translation">这是一个测试段落。</span>
          </p>
        </article>
      </body></html>
    `;

    const blocks: TextBlock[] = [
      { id: 'b1', xpath: '/html/body/article/h1', tag: 'h1', text: 'Hello World' },
      { id: 'b2', xpath: '/html/body/article/p', tag: 'p', text: 'This is a test paragraph.' },
    ];

    const nodeMap = new Map<string, Node>([
      ['b1', document.querySelector('h1')!],
      ['b2', document.querySelector('p')!],
    ]);

    const result = applyServerTranslatedHtml(translatedHtml, blocks, nodeMap);

    expect(result.translatedIds.size).toBe(2);
    expect(result.translatedIds.has('b1')).toBe(true);
    expect(result.translatedIds.has('b2')).toBe(true);
    expect(applyBlockTranslation).toHaveBeenCalledWith(nodeMap.get('b1'), '你好世界');
    expect(applyBlockTranslation).toHaveBeenCalledWith(nodeMap.get('b2'), '这是一个测试段落。');
  });

  it('records server translations in shared state so reader re-renders can restore them', () => {
    const translatedHtml = `
      <html><body><article>
        <p data-fanyi-block-id="b1" class="fanyi-translated">
          <span class="fanyi-original">PART ONE</span>
          <span class="fanyi-translation">第一部</span>
        </p>
      </article></body></html>
    `;
    const blocks: TextBlock[] = [
      { id: 'b1', xpath: '/html/body/article/p', tag: 'p', text: 'PART ONE' },
    ];
    const nodeMap = new Map<string, Node>([['b1', document.querySelector('p')!]]);
    const state: TranslationState = {
      originalTexts: new Map([['b1', 'PART ONE']]),
      translatedBlocks: new Set(),
      translatedTexts: new Map(),
    };

    applyServerTranslatedHtml(translatedHtml, blocks, nodeMap, state);

    expect(state.translatedTexts.get('b1')).toBe('第一部');
    expect(state.translatedBlocks.has('b1')).toBe(true);
  });


  it('strips <base> tag from server HTML to avoid CSP base-uri violation (regression: aws.amazon.com)', () => {
    // 服务端返回的 HTML 可能包含 <base href="...">，但某些站点 CSP 设置
    // base-uri 'none'，DOMParser 解析 <base> 会触发违例。应移除后再解析。
    const translatedHtml = `
      <html><head>
        <base href="https://aws.amazon.com/blogs/machine-learning/multi-agent-social-intelligence-with-strands-agents-and-amazon-bedrock/">
      </head><body>
        <h1 data-fanyi-block-id="b1" class="fanyi-translated">
          <span class="fanyi-original">Hello World</span>
          <span class="fanyi-translation">你好世界</span>
        </h1>
      </body></html>
    `;

    const blocks: TextBlock[] = [
      { id: 'b1', xpath: '/html/body/h1', tag: 'h1', text: 'Hello World' },
    ];

    const nodeMap = new Map<string, Node>([['b1', document.querySelector('h1')!]]);

    // jsdom 不会触发 CSP 违例，这里验证 <base> 被移除后仍能正常提取译文
    const result = applyServerTranslatedHtml(translatedHtml, blocks, nodeMap);

    expect(result.translatedIds.size).toBe(1);
    expect(result.translatedIds.has('b1')).toBe(true);
    expect(applyBlockTranslation).toHaveBeenCalledWith(nodeMap.get('b1'), '你好世界');
  });


  it('invalidates server cache for changed prose but ignores short counters', () => {
    const base: [TextBlock, TextBlock, TextBlock] = [
      { id: 'b1', xpath: '', tag: 'p', text: 'This paragraph describes a stable implementation detail.' },
      { id: 'b2', xpath: '', tag: 'span', text: '73%' },
      { id: 'b3', xpath: '', tag: 'span', text: '73 views' },
    ];
    const changedProse: TextBlock[] = [
      { ...base[0], text: 'This paragraph describes a changed implementation detail.' },
      base[1],
      base[2],
    ];
    const changedPercentage: TextBlock[] = [
      base[0],
      { ...base[1], text: '81%' },
      base[2],
    ];
    const changedCounter: TextBlock[] = [
      base[0],
      base[1],
      { ...base[2], text: '81 views' },
    ];
    expect(computeBlocksFingerprint(base)).not.toBe(computeBlocksFingerprint(changedProse));
    expect(computeBlocksFingerprint(base)).not.toBe(computeBlocksFingerprint(changedPercentage));
    expect(computeBlocksFingerprint(base)).toBe(computeBlocksFingerprint(changedCounter));
  });
});

describe('translateViaServer (batched blocks)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.clearAllMocks();
    diagnosticStorage.state.rows = [];
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function makeLargePage(blockCount: number) {
    const blocks: TextBlock[] = [];
    const parts: string[] = [];
    for (let i = 0; i < blockCount; i++) {
      const id = `b${i + 1}`;
      const text = `Paragraph ${i + 1}: ${'content '.repeat(20)}`;
      blocks.push({ id, xpath: '', tag: 'p', text });
      parts.push(`<p data-fanyi-block-id="${id}">${text}</p>`);
    }
    document.documentElement.innerHTML = `<html><body><main>${parts.join('')}</main></body></html>`;
    const nodeMap = new Map<string, Node>(
      blocks.map((block) => [block.id, document.querySelector(`[data-fanyi-block-id="${block.id}"]`)!]),
    );
    return { blocks, nodeMap };
  }

  it('splits blocks by both text budget and block count', () => {
    const small = Array.from({ length: 10 }, (_, i) => ({ id: `b${i}`, xpath: '', tag: 'p', text: 'x'.repeat(100) }));
    expect(splitBlocksIntoBatches(small)).toHaveLength(1);

    const many = Array.from({ length: 301 }, (_, i) => ({ id: `b${i}`, xpath: '', tag: 'p', text: 'x' }));
    const batches = splitBlocksIntoBatches(many);
    expect(batches.map((b) => b.length)).toEqual([150, 150, 1]);

    const long = Array.from({ length: 20 }, (_, i) => ({ id: `b${i}`, xpath: '', tag: 'p', text: 'y'.repeat(3000) }));
    expect(splitBlocksIntoBatches(long).every((b) => b.reduce((n, x) => n + x.text.length, 0) <= 40_000)).toBe(true);
  });

  it('derives /fanyi/blocks from a custom serverUrl', () => {
    expect(getBlocksServerUrl(baseConfig)).toBe('https://s.sunxiunan.com/fanyi/blocks');
    expect(getBlocksServerUrl({ ...baseConfig, serverUrl: 'https://example.com/fanyi/page?x=1' }))
      .toBe('https://example.com/fanyi/blocks');
  });

  it('sends blocks-only batches to /fanyi/blocks and applies all translations', async () => {
    const { blocks, nodeMap } = makeLargePage(160);
    fetchMock.mockImplementation(async (_url: string, init: any) => {
      const payload = JSON.parse(init.body);
      const translations: Record<string, string> = {};
      for (const block of payload.blocks) translations[block.id] = `译:${block.text.slice(0, 12)}`;
      return new Response(JSON.stringify({ translations, missingIds: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const result = await translateViaServer(baseConfig, blocks, nodeMap);
    expect(result.translatedIds.size).toBe(160);
    expect(applyBlockTranslation).toHaveBeenCalledTimes(160);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [firstUrl, firstInit] = fetchMock.mock.calls[0]!;
    expect(firstUrl).toBe('https://s.sunxiunan.com/fanyi/blocks');
    const firstBody = JSON.parse(firstInit.body);
    expect(firstBody.html).toBeUndefined();
    expect(firstBody.blocks).toHaveLength(150);
    expect(firstBody.batchCount).toBe(2);
    expect(firstBody.batchIndex).toBe(1);
    expect(JSON.parse(fetchMock.mock.calls[1]![1].body).blocks).toHaveLength(10);
  });

  it('reports the failing batch and does not apply partial translations', async () => {
    const { blocks, nodeMap } = makeLargePage(160);
    fetchMock.mockImplementation(async (_url: string, init: any) => {
      const payload = JSON.parse(init.body);
      if (payload.batchIndex === 2) {
        return new Response(JSON.stringify({ error: 'Translation produced no results' }), { status: 500 });
      }
      const translations: Record<string, string> = {};
      for (const block of payload.blocks) translations[block.id] = `译:${block.text.slice(0, 12)}`;
      return new Response(JSON.stringify({ translations, missingIds: [] }), { status: 200 });
    });

    await expect(translateViaServer(baseConfig, blocks, nodeMap)).rejects.toThrow('第 2/2 批服务端翻译失败: 500');
    expect(applyBlockTranslation).not.toHaveBeenCalled();
  });
});

describe('YouTube 整页翻译路由', () => {
  it('不强制直连 DeepSeek，跟随用户配置的 provider', () => {
    const matched = matchSiteRule('https://www.youtube.com/watch?v=l2NDzgAdMqg');
    expect(matched?.siteRule.forceDirectTranslation).not.toBe(true);
    expect(matched?.siteRule.skipGlossary).toBe(true);
  });
});
