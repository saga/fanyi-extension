import { describe, it, expect, beforeEach } from 'vitest';
import { prepareDocument, extractFromDataIsland } from '../entrypoints/utils/contentHelper';
import { extractBlocks, buildNodeMap } from '../entrypoints/utils/blockExtractor';

describe('prepareDocument', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('extracts the full State of Devs dashboard instead of only its overview metric', () => {
    document.body.innerHTML = `
      <nav>Site navigation that should not be translated</nav>
      <main>
        <section class="overview">
          <article>
            <p>Percentage of U.S. respondents who cited rising authoritarianism as a concern.</p>
          </article>
        </section>
        <section class="survey-section">
          <h2>Global Issues</h2>
          <p>European countries that experienced a violent heatwave cited climate change as a top concern.</p>
          <p>Another concern is rising authoritarianism, especially in countries such as Sweden, the U.S., France, and Germany.</p>
        </section>
        <section class="survey-section">
          <h2>Political Expression</h2>
          <p>While free speech is protected in most countries, that does not always mean people feel comfortable expressing opinions.</p>
        </section>
      </main>
      <footer>Footer boilerplate that should not be translated</footer>
    `;

    const { blocks, fullText } = prepareDocument(
      document,
      'https://2026.stateofdevs.com/en-US/worldview/',
    );

    expect(fullText).toContain('Percentage of U.S. respondents');
    expect(fullText).toContain('Global Issues');
    expect(fullText).toContain('climate change as a top concern');
    expect(fullText).toContain('rising authoritarianism, especially');
    expect(fullText).toContain('Political Expression');
    expect(fullText).toContain('comfortable expressing opinions');
    expect(fullText).not.toContain('Site navigation');
    expect(fullText).not.toContain('Footer boilerplate');
    expect(blocks.length).toBeGreaterThan(4);
  });

  it('aggregates sibling content regions on multi-section pages', () => {
    document.body.innerHTML = `
      <nav>Site navigation and unrelated links</nav>
      <main>
        <section>
          <h2>Climate Change</h2>
          <p>European countries that experienced the recent heatwave cited climate change as a major public concern across the region.</p>
        </section>
        <section>
          <h2>Rising Authoritarianism</h2>
          <p>Respondents in several countries are increasingly concerned about authoritarianism and the weakening of democratic institutions.</p>
        </section>
        <aside>Unrelated sidebar promotions and account links.</aside>
      </main>
      <footer>Site footer boilerplate</footer>
    `;

    const { blocks, fullText } = prepareDocument(document, 'https://example.com/results');

    expect(fullText).toContain('Climate Change');
    expect(fullText).toContain('Rising Authoritarianism');
    expect(fullText).toContain('weakening of democratic institutions');
    expect(fullText).not.toContain('Site navigation');
    expect(fullText).not.toContain('Unrelated sidebar');
    expect(fullText).not.toContain('Site footer boilerplate');
    expect(blocks.length).toBeGreaterThan(3);
  });

  it('should use article element as root when present', () => {
    document.body.innerHTML = `
      <nav>Navigation content</nav>
      <article>
        <h1>Article Title</h1>
        <p>Article paragraph one.</p>
        <p>Article paragraph two.</p>
      </article>
      <footer>Footer content</footer>
    `;

    const { blocks, fullText } = prepareDocument(document);

    // 应该只提取 article 内的内容
    expect(fullText).toContain('Article Title');
    expect(fullText).toContain('Article paragraph one');
    expect(fullText).toContain('Article paragraph two');
    expect(fullText).not.toContain('Navigation content');
    expect(fullText).not.toContain('Footer content');
    expect(blocks.length).toBeGreaterThan(0);
  });


  it('should use main element when available', () => {
    document.body.innerHTML = `
      <header>Header</header>
      <main>
        <h1>Main Element Content</h1>
        <p>Paragraph in main.</p>
      </main>
    `;

    const { fullText } = prepareDocument(document);

    expect(fullText).toContain('Main Element Content');
    expect(fullText).not.toContain('Header');
  });

  it('should use class-based article container', () => {
    document.body.innerHTML = `
      <div class="article-content">
        <h1>Class Article</h1>
        <p>Content here.</p>
      </div>
    `;

    const { fullText } = prepareDocument(document);

    expect(fullText).toContain('Class Article');
    expect(fullText).toContain('Content here');
  });

  it('tries another root when the highest-priority selector points at an editor, not article content', () => {
    const editorText = 'EDITOR_ONLY_TEXT '.repeat(70);
    const articleParagraph = 'The actual article describes the design and explains the implementation trade-offs. '.repeat(6);
    document.body.innerHTML = `
      <main>
        <section class="article-body" contenteditable="true">
          <h1>Editor workspace</h1>
          <p>${editorText}</p>
        </section>
        <article class="post-content">
          <h1>Real article headline</h1>
          <p>${articleParagraph}</p>
          <p>A second real paragraph contains additional details for the reader.</p>
        </article>
      </main>
    `;

    const { blocks, fullText } = prepareDocument(document);
    expect(blocks.length).toBeGreaterThan(0);
    expect(fullText).toContain('Real article headline');
    expect(fullText).toContain('actual article describes the design');
    expect(fullText).not.toContain('EDITOR_ONLY_TEXT');
  });
  it('tries another root when the first selector contains mostly filtered boilerplate', () => {
    const sidebarNoise = 'This sidebar paragraph is unrelated boilerplate that should not be translated. '.repeat(30);
    const actualArticle = 'The actual article describes a reliable architecture for processing documents, handling incomplete responses, and preserving the order and meaning of each paragraph. '.repeat(4);
    document.body.innerHTML = `
      <main>
        <section class="article-body">
          <div class="sidebar"><p>${sidebarNoise}</p></div>
          <p>Short intro.</p>
        </section>
        <article class="post-content">
          <h1>Actual article headline</h1>
          <p>${actualArticle}</p>
        </article>
      </main>
    `;

    const { fullText } = prepareDocument(document);
    expect(fullText).toContain('Actual article headline');
    expect(fullText).toContain('reliable architecture for processing documents');
    expect(fullText).not.toContain('unrelated boilerplate');
  });
  it('should fallback to body when no article container found', () => {
    document.body.innerHTML = `
      <div>
        <h1>Plain Page</h1>
        <p>Some content.</p>
      </div>
    `;

    const { fullText } = prepareDocument(document);

    expect(fullText).toContain('Plain Page');
    expect(fullText).toContain('Some content');
  });


  it('should keep <article> root when heading lives outside .article-body (bankingdive-style)', () => {
    // bankingdive.com 用 <article> 包裹整页：标题在 .first-page-pdf，
    // 正文在 .article-body。如果直接用 .article-body 作为范围，会把
    // 标题丢掉；如果直接用 <article>，分享菜单/署名等噪声又会污染
    // chunk。当前策略：保留 <article>，但 SKIP_CLASS_PATTERNS 会
    // 过滤掉 share-menu / byline / branding 等，标题和正文都进翻译。
    document.body.innerHTML = `
      <article>
        <div class="first-page-pdf">
          <h1>Page wrapper title (should be translated)</h1>
          <ul class="social-icon-list--inner">
            <li>Copy link (should be filtered)</li>
            <li>Email (should be filtered)</li>
          </ul>
        </div>
        <div class="row">
          <div class="article-body">
            <p>Real article body paragraph one.</p>
            <p>Real article body paragraph two.</p>
          </div>
        </div>
      </article>
    `;

    const { fullText } = prepareDocument(document);

    expect(fullText).toContain('Page wrapper title (should be translated)');
    expect(fullText).toContain('Real article body paragraph one');
    expect(fullText).toContain('Real article body paragraph two');
    expect(fullText).not.toContain('Copy link (should be filtered)');
    expect(fullText).not.toContain('Email (should be filtered)');
  });

  it('should refine to .article-body when heading is inside it (generic CMS)', () => {
    // Generic CMS 把 <article> 标题和正文都放在 .article-body 内时，
    // 仍然下钻到 .article-body 减少噪声。
    document.body.innerHTML = `
      <article>
        <div class="row">
          <div class="article-body">
            <h1>Real article heading</h1>
            <p>Real article body paragraph one.</p>
            <p>Real article body paragraph two.</p>
          </div>
        </div>
      </article>
    `;

    const { fullText } = prepareDocument(document);

    expect(fullText).toContain('Real article heading');
    expect(fullText).toContain('Real article body paragraph one');
  });


  it('should throw when no translatable content found', () => {
    document.body.innerHTML = '<div></div>';

    expect(() => prepareDocument(document)).toThrow('No translatable content found');
  });

  // PDF.js viewer pages render content as <canvas> bitmaps via JavaScript.
  // Server-side (vocal-saga) fetches only the HTML shell (#viewer.pdfViewer),
  // which has no translatable text. The error message should be specific and
  // actionable, telling the user to use the browser extension instead.
  it('throws PDF.js-specific error for PDF.js viewer pages with no translatable content', () => {
    document.body.innerHTML = `
      <div id="outerContainer">
        <div id="mainContainer">
          <div class="toolbar"></div>
          <div id="viewerContainer">
            <div id="viewer" class="pdfViewer"></div>
          </div>
        </div>
      </div>
    `;

    expect(() => prepareDocument(document)).toThrow('PDF.js viewer pages render content client-side');
  });


  // Regression: databricks.com blog. A consent/cookie SDK banner that gets picked as
  // the article root yields 0 blocks (every descendant is pruned by overlay/cookie
  // rules). prepareDocument must fall back to <body> so the real article still gets
  // translated, rather than throwing "No translatable content found".
  it('falls back to body when the detected root yields 0 translatable blocks', () => {
    // Simulate the failure mode: a candidate root (here the banner) whose entire
    // subtree is pruned by the walker, plus a real article elsewhere in <body>.
    document.body.innerHTML = `
      <div id="onetrust-consent-sdk">
        <div id="onetrust-pc-sdk" class="otPcTab ot-hide ot-sdk-not-webkit">
          <div id="ot-pc-content" class="ot-pc-scrollbar ot-sdk-row">
            <p>Cookie banner text that the walker should never translate.</p>
          </div>
        </div>
      </div>
      <div class="text-blog-body">
        <h1>Introducing the product</h1>
        <p>This is the real article body with multiple paragraphs of genuine content.</p>
        <p>Second paragraph of the actual article continues here with more detail.</p>
      </div>
    `;

    const { blocks, fullText } = prepareDocument(document);

    expect(blocks.length).toBeGreaterThan(0);
    expect(fullText).toContain('real article body');
    expect(fullText).not.toContain('Cookie banner text');
  });

  it('should use .u-rich-text-blog for Webflow sites (claude.com)', () => {
    // claude.com/blog 使用 Webflow，文章内容在 .u-rich-text-blog.w-richtext 内
    document.body.innerHTML = `
      <nav>Navigation</nav>
      <div class="hero">Hero section</div>
      <div class="u-rich-text-blog u-margin-trim w-richtext">
        <h2>Types of skills</h2>
        <p>After cataloging all of our internal skills at Anthropic, we noticed they cluster into nine categories.</p>
        <h3>Research skills</h3>
        <p>Research skills help Claude find and synthesize information.</p>
      </div>
      <footer>Footer</footer>
    `;

    const { fullText } = prepareDocument(document);

    expect(fullText).toContain('Types of skills');
    expect(fullText).toContain('After cataloging');
    expect(fullText).toContain('Research skills');
    expect(fullText).not.toContain('Navigation');
    expect(fullText).not.toContain('Hero section');
    expect(fullText).not.toContain('Footer');
  });


  it('should reach main.page_main through 7-layer nesting (claude.com real structure)', () => {
    // claude.com 真实 DOM：.u-rich-text-blog 到 main.page_main 有 7 层嵌套，
    // h1 在兄弟 section.hero_blog_post_wrap 内。
    // chooseBestRoot 必须向上扫描到含 h1 的 main.page_main，而非停在 3 层内的 .blog_post_wrap。
    document.body.innerHTML = `
      <main class="page_main">
        <section class="hero_blog_post_wrap u-section">
          <div class="hero_stories_heading_wrap">
            <h1>The advisor strategy: Give agents an intelligence boost</h1>
            <p>Pair Opus as an advisor with Sonnet or Haiku as an executor, and get near Opus-level intelligence in your agents at a fraction of the cost.</p>
          </div>
        </section>
        <section class="blog_post_section_wrap u-section u-zindex-2">
          <div class="blog_post_contain u-container">
            <div class="blog_post_component">
              <div class="blog_post_wrap u-grid-custom">
                <div class="blog_post_layout u-column-custom">
                  <div class="blog_post_content_wrap">
                    <div class="u-rich-text-blog u-margin-trim w-richtext">
                      <h2>Types of skills</h2>
                      <p>After cataloging all of our internal skills at Anthropic, we noticed they cluster into nine categories.</p>
                      <h3>Research skills</h3>
                      <p>Research skills help Claude find and synthesize information.</p>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>
        <section class="blog_related_section_wrap u-section">
          <p>Related article link that should be filtered</p>
        </section>
      </main>
    `;

    const { fullText } = prepareDocument(document);

    // h1 标题必须进入翻译（在 hero section，不在 .u-rich-text-blog 内）
    expect(fullText).toContain('The advisor strategy');
    // 导语（第一段）必须进入翻译
    expect(fullText).toContain('Pair Opus as an advisor');
    // 正文也进入翻译
    expect(fullText).toContain('After cataloging');
    // 相关文章 class 是 LOW_PRIORITY（降权）非 SKIP，不在此断言范围
  });

  it('should keep <article> with h1 via h1 guard (openai.com real structure)', () => {
    // openai.com 真实 DOM：<article> 用 Tailwind CSS（class 含 @md:gap-16 等），
    // article 自带 h1。h1 守卫应直接返回 article，无需向上评分。
    // Tailwind class 的 : 和 [ 不应干扰选择。
    document.body.innerHTML = `
      <main class="@container relative z-1 outline-none">
        <article class="flex min-w-0 flex-col gap-12 @md:gap-16 mt-10">
          <div class="relative z-10 flex w-full flex-col gap-5 md:gap-6">
            <h1 class="text-h2 text-white-100 w-full text-balance">Introducing Sora</h1>
            <p>All videos on this page are directly generated by Sora without modification.</p>
          </div>
          <div class="prose prose-invert max-w-none">
            <p>Sora is a text-to-video model that understands the physical world in motion.</p>
            <p>It can create videos up to a minute long with high visual quality.</p>
            <h2>Capabilities</h2>
            <p>The model can generate complex scenes with multiple characters.</p>
          </div>
        </article>
      </main>
    `;

    const { fullText } = prepareDocument(document);

    // h1 标题进入翻译（h1 守卫保留 article）
    expect(fullText).toContain('Introducing Sora');
    // 导语进入翻译
    expect(fullText).toContain('directly generated by Sora');
    // 正文进入翻译
    expect(fullText).toContain('text-to-video model');
    expect(fullText).toContain('complex scenes');
  });

  it('should reach container with h1 when article.prose lacks h1 (tailwindcss.com real structure)', () => {
    // tailwindcss.com 真实 DOM：<article class="prose prose-blog"> 有正文但无 h1，
    // h1 在外的 hero div。article 和 h1 同在 DIV.grid 内。
    // chooseBestRoot 应向上找到含 h1 的 DIV.grid（类似 claude.com 但层级浅）。
    document.body.innerHTML = `
      <div class="text-gray-950 dark:text-white">
        <div class="grid grid-cols-1 xl:grid-cols-[22rem_2.5rem_auto]">
          <div class="mb-6 px-4 lg:px-2 xl:mb-16 relative">
            <h1 class="inline-block max-w-(--breakpoint-md) text-[2.5rem]">Tailwind CSS v4.0</h1>
          </div>
          <article class="prose prose-blog max-w-(--breakpoint-md)">
            <p>Holy shit it's actually done — we just tagged Tailwind CSS v4.0.</p>
            <p>This is the first major version of Tailwind CSS since the initial release.</p>
            <h2>What's new</h2>
            <p>A new high-performance build engine.</p>
            <p>Updated design tokens and CSS-first configuration.</p>
          </article>
        </div>
      </div>
    `;

    const { fullText } = prepareDocument(document);

    // h1 标题进入翻译（在 article 外，chooseBestRoot 向上找到含 h1 的 container）
    expect(fullText).toContain('Tailwind CSS v4.0');
    // 正文进入翻译
    expect(fullText).toContain("Holy shit it's actually done");
    expect(fullText).toContain('high-performance build engine');
  });

  it('should use Layer 2 smart detection when selectors fail', () => {
    // 没有标准选择器的页面，靠评分识别正文
    document.body.innerHTML = `
      <div class="nav-bar">
        <a href="/home">Home</a>
        <a href="/about">About</a>
        <a href="/blog">Blog</a>
      </div>
      <div class="custom-wrapper">
        <h1>Welcome to Our Site</h1>
        <p>This is the main content with multiple paragraphs of text.</p>
        <p>More content here to increase the text density score.</p>
        <p>Even more content to ensure detection works properly.</p>
      </div>
    `;

    const { fullText } = prepareDocument(document);

    expect(fullText).toContain('Welcome to Our Site');
    expect(fullText).toContain('main content');
    expect(fullText).not.toContain('Home');
  });

  it('should use .blog-content for Ghost CMS sites (commoncog.com)', () => {
    // commoncog.com 使用 Ghost CMS：没有 <article>/<main>，正文在 .blog-content 内
    document.body.innerHTML = `
      <header class="site-header">Commoncog</header>
      <div class="relative">
        <div class="col-span-12 md:col-span-8 blog-content font-serif">
          <h1>How to Improve at Sensemaking AI?</h1>
          <p>Note: This is Part 3 of a short series on sensemaking.</p>
          <p>In Part 1 we discussed one way to make sense of AI.</p>
        </div>
        <aside class="sidebar">
          <p>Subscribe to the newsletter</p>
        </aside>
      </div>
      <footer class="site-footer">Footer content</footer>
    `;

    const { fullText } = prepareDocument(document);

    expect(fullText).toContain('How to Improve at Sensemaking AI');
    expect(fullText).toContain('Part 3 of a short series');
    expect(fullText).toContain('make sense of AI');
    expect(fullText).not.toContain('Commoncog');
    expect(fullText).not.toContain('Subscribe to the newsletter');
    expect(fullText).not.toContain('Footer content');
  });

  it('should extract body paragraphs from 404media.co (Ghost BEM: .post__content, h1 in sibling .post-hero)', () => {
    // 404media.com 使用 Ghost CMS + 自定义主题：
    //   - H1 在 .post-hero（<article> 的兄弟节点），不在 <article> 内
    //   - 正文 <p> 在 <article> > .post__content > .post-sneak-peek 内
    //   - 使用 BEM 命名 .post__content（双下划线），不是 .post-content
    // 必须同时提取到 hero 区域（标题/图片说明）和正文段落。
    document.body.innerHTML = `
      <header class="header">Site Header</header>
      <main class="main">
        <div class="post-hero">
          <div class="post-hero__header">
            <h1 class="post-hero__title">The Tokenpocalypse Is Here</h1>
          </div>
          <div class="post-hero__excerpt">Leaked audio from Accenture says...</div>
          <figure class="post-hero__image">
            <figcaption>Photo by Sebastian Herrmann on Unsplash</figcaption>
          </figure>
        </div>
        <article class="post tag-ai featured post-access-paid has-sidebar">
          <div class="post__content no-overflow">
            <div class="post-sneak-peek fading">
              <p>Consulting giant Accenture is trying to figure out how to stop non-technical workers from blowing through companies' AI token budget on trivial tasks like converting PDFs to presentation slides.</p>
              <p>The news highlights a major shift in the tech industry and other companies that use AI: the wave of uninhibited AI growth is over.</p>
              <p>It also undercuts the narrative that superpowered engineers generating mountains of code are behind the AI boom.</p>
            </div>
            <div class="post-access-cta paid">
              <h2>This post is for paid members only</h2>
              <div class="description">Become a paid member for unlimited access.</div>
            </div>
          </div>
        </article>
        <aside class="sidebar">
          <h6>More like this</h6>
          <div>Related article card</div>
        </aside>
      </main>
      <footer>Site Footer</footer>
    `;

    const { blocks, fullText } = prepareDocument(document);

    // 标题必须被提取到（在 .post-hero 中）
    expect(fullText).toContain('The Tokenpocalypse Is Here');
    // 图片说明必须被提取到
    expect(fullText).toContain('Photo by Sebastian Herrmann');
    // 正文段落必须被提取到（在 .post__content > .post-sneak-peek 中）—— 这是 bug 所在
    expect(fullText).toContain('Consulting giant Accenture');
    expect(fullText).toContain('wave of uninhibited AI growth');
    expect(fullText).toContain('superpowered engineers generating mountains');
    // 不应包含侧边栏/页眉/页脚噪声
    expect(fullText).not.toContain('More like this');
    expect(fullText).not.toContain('Site Header');
    expect(fullText).not.toContain('Site Footer');
    // 不应包含付费墙 CTA（或至少不应只有 CTA 而没有正文）
    expect(blocks.length).toBeGreaterThanOrEqual(4); // 至少：h1 + figcaption + 3个 p
  });

  it('should extract blocks from <article> directly for 404media.co (walker-level test)', () => {
    // 独立测试 walker：确认 extractBlocks 本身能从 <article> 内提取 <p>
    document.body.innerHTML = `
      <main class="main">
        <div class="post-hero">
          <h1 class="post-hero__title">The Tokenpocalypse Is Here</h1>
          <figcaption>Photo by Sebastian Herrmann</figcaption>
        </div>
        <article class="post tag-ai featured post-access-paid has-sidebar">
          <div class="post__content no-overflow">
            <div class="post-sneak-peek fading">
              <p>Consulting giant Accenture is trying to figure out workers.</p>
              <p>The news highlights a major shift in the tech industry.</p>
              <p>It also undercuts the narrative about superpowered engineers.</p>
            </div>
          </div>
        </article>
      </main>
    `;

    const article = document.querySelector('article')!;
    const blocks = extractBlocks(article, 'https://www.404media.co/test');

    // DEBUG: 输出所有提取到的块，帮助定位 walker 跳过了什么
    console.log('[DEBUG] Total blocks:', blocks.length);
    for (const b of blocks) {
      console.log(`[DEBUG]   [${b.tag}] ${b.text.slice(0, 80)}`);
    }

    const texts = blocks.map((b) => b.text);
    // 正文段落必须被提取到
    expect(texts.some((t) => t.includes('Consulting giant Accenture'))).toBe(true);
    expect(texts.some((t) => t.includes('major shift in the tech industry'))).toBe(true);
    expect(texts.some((t) => t.includes('superpowered engineers'))).toBe(true);
    // 应该有至少 3 个 p 块
    expect(blocks.filter((b) => b.tag === 'p').length).toBeGreaterThanOrEqual(3);
  });
});

// =============================================================================
// Data Island fallback —— SPA 站点（Next.js / Nuxt / SvelteKit）首屏 DOM 是
// 骨架，正文塞在 __NEXT_DATA__ / __NUXT_DATA__ / application/json 里。
// 这些测试覆盖 extractFromDataIsland 的核心路径 + prepareDocument 集成。
// =============================================================================


describe('prepareDocument data island integration', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('does not extract hidden SPA data when the page contains a subscription gate', () => {
    const hiddenArticleBody =
      'This is a restricted article body stored only in page JSON and not authorized for display.';
    document.body.innerHTML = `
      <div class="paywall-modal" role="dialog">
        <h2>Members only</h2>
        <p>Subscribe to read the full article.</p>
      </div>
      <div id="__next"></div>
      <script id="__NEXT_DATA__" type="application/json">
        ${JSON.stringify({ props: { pageProps: { articleBody: hiddenArticleBody } } })}
      </script>
    `;

    expect(() => prepareDocument(document)).toThrow('检测到订阅或访问门禁');
    expect(extractFromDataIsland(document)).toEqual([]);
  });

  it('falls back to data island when DOM is empty skeleton', () => {
    // SPA 首屏：DOM 是空骨架，正文全在 __NEXT_DATA__
    const articleBody =
      'This is a long article body that lives only in __NEXT_DATA__ and is not rendered to DOM skeleton.';
    document.body.innerHTML = `
      <div id="__next"></div>
      <script id="__NEXT_DATA__" type="application/json">
        ${JSON.stringify({ props: { pageProps: { articleBody } } })}
      </script>
    `;

    const { blocks, fullText } = prepareDocument(document);

    expect(blocks.length).toBeGreaterThan(0);
    expect(fullText).toContain(articleBody);
    expect(blocks.every((b) => b.xpath.startsWith('/data-island/'))).toBe(true);
  });

  it('does NOT trigger data island when DOM has content', () => {
    // DOM 有内容时正常走 DOM 提取，不读 data island
    const domContent = 'This is DOM-rendered content that should be extracted normally.';
    const islandContent =
      'This is data island content that should NOT be extracted when DOM has content.';
    document.body.innerHTML = `
      <article>
        <h1>Real Article</h1>
        <p>${domContent}</p>
      </article>
      <script id="__NEXT_DATA__" type="application/json">
        ${JSON.stringify({ props: { articleBody: islandContent } })}
      </script>
    `;

    const { fullText } = prepareDocument(document);

    expect(fullText).toContain(domContent);
    expect(fullText).not.toContain(islandContent);
  });

  it('ignores chart config JSON whose long strings are CSS values', () => {
    // treasure-deck 幻灯片把 ECharts 配置放在 <script type="application/json"> 里，
    // color-mix(...) 这类 CSS 值不是正文，不能抽成无法回填 DOM 的 data-island 块。
    document.body.innerHTML = `
      <div id="__next"></div>
      <script type="application/json">
        ${JSON.stringify({
          itemStyle: { color: 'color-mix(in srgb, var(--deck-fg) 18%, var(--deck-bg))' },
          series: [{ name: '原著から日本語版の発売まで', type: 'bar', data: [28, 9] }],
        })}
      </script>
    `;

    expect(extractFromDataIsland(document)).toEqual([]);
  });
});

describe('prepareDocument slide deck extraction', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('extracts only the active slide from a has-toc slide deck and maps blocks to DOM', () => {
    document.body.innerHTML = `
      <div class="deck">
        <section class="slide layout-columns has-toc active" style="visibility: visible">
          <nav class="slide-toc"><a href="#slide-2">Contents link list</a></nav>
          <div class="slide-body">
            <header><h1>Active slide title</h1></header>
            <p>The visible slide paragraph that should be translated.</p>
          </div>
          <aside class="notes" hidden><p>Speaker notes should not be translated.</p></aside>
        </section>
        <section class="slide layout-columns has-toc" style="visibility: hidden">
          <div class="slide-body">
            <h1>Hidden next slide</h1>
            <p>Hidden next slide paragraph should not be translated.</p>
          </div>
        </section>
      </div>
    `;

    const { blocks, fullText } = prepareDocument(
      document,
      'https://xerial.org/slides/2026-12-17-ddia2-in-30min/',
    );

    expect(fullText).toContain('Active slide title');
    expect(fullText).toContain('visible slide paragraph');
    expect(fullText).not.toContain('Contents link list');
    expect(fullText).not.toContain('Speaker notes');
    expect(fullText).not.toContain('Hidden next slide');
    expect(buildNodeMap(blocks, document).size).toBe(blocks.length);
  });

  it('accepts a prose root even when most of its text sits in skipped code blocks', () => {
    // 代码密集页面：<pre> 文本被 walker 按规则跳过，不应因此把根候选判成“抽取稀疏”。
    const code = 'const value = computeSomething(42);\n'.repeat(400);
    document.body.innerHTML = `
      <main>
        <h1>Documentation Title</h1>
        <p>This documentation page explains how the configuration loader works in practice.</p>
        <pre><code>${code}</code></pre>
      </main>
    `;

    const { blocks, fullText } = prepareDocument(document, 'https://example.com/docs');

    expect(fullText).toContain('Documentation Title');
    expect(fullText).toContain('configuration loader works in practice');
    expect(fullText).not.toContain('computeSomething');
    expect(buildNodeMap(blocks, document).size).toBe(blocks.length);
  });
});
