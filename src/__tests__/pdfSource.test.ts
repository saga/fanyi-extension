import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  extractPdfUrlFromHtml,
  findPdfSource,
  isLocalPdfFileUrl,
  isPdfDownloadUrl,
  isPdfUrl,
  isPdfViewerShell,
  pdfRawUrlFromFilePage,
} from '../entrypoints/utils/pdfSource';

// Vitest runs with the repo as cwd.
const repoRoot = process.cwd();

describe('isPdfUrl', () => {
  it('accepts .pdf URLs with query strings', () => {
    expect(isPdfUrl('https://ieeexplore.ieee.org/ielx8/52/11679123/11679527.pdf?tp=&arnumber=11679527')).toBe(true);
  });

  it('accepts extension-less /pdf/<id> URLs (arXiv style) without naming the host', () => {
    expect(isPdfUrl('https://arxiv.org/pdf/2611.17323')).toBe(true);
    expect(isPdfUrl('https://example.org/pdfs/abc123')).toBe(false); // /pdfs/, not /pdf/
  });

  it('accepts /pdf and explicit pdf format hints', () => {
    expect(isPdfUrl('https://example.org/report/pdf')).toBe(true);
    expect(isPdfUrl('https://example.org/download?format=pdf')).toBe(true);
  });

  it('rejects HTML wrappers and non-HTTP protocols', () => {
    expect(isPdfUrl('https://ieeexplore.ieee.org/stamp/stamp.jsp?tp=&arnumber=11679527')).toBe(false);
    expect(isPdfUrl('https://example.org/pdf/index.html')).toBe(false);
    expect(isPdfUrl('chrome-extension://abc/index.html')).toBe(false);
  });
});

describe('isLocalPdfFileUrl', () => {
  it('accepts local PDF paths with encoding, query, and page fragments', () => {
    expect(isLocalPdfFileUrl('file:///Users/me/Downloads/Build%20a%20Reasoning%20Model%20(1).pdf')).toBe(true);
    expect(isLocalPdfFileUrl('file:///Users/me/paper.PDF#page=3')).toBe(true);
    expect(isLocalPdfFileUrl('file:///C:/Users/me/report.pdf?download=1')).toBe(true);
  });

  it('rejects non-file URLs, non-PDF local files, and malformed values', () => {
    expect(isLocalPdfFileUrl('https://example.org/paper.pdf')).toBe(false);
    expect(isLocalPdfFileUrl('file:///Users/me/notes.txt')).toBe(false);
    expect(isLocalPdfFileUrl('file:///Users/me/paper.pdf.exe')).toBe(false);
    expect(isLocalPdfFileUrl('javascript:alert(1)')).toBe(false);
    expect(isLocalPdfFileUrl('not a url')).toBe(false);
  });
});

describe('isPdfDownloadUrl', () => {
  it('accepts binary download endpoints without a .pdf suffix', () => {
    expect(isPdfDownloadUrl('https://drive.google.com/uc?export=download&id=abc123')).toBe(true);
    expect(isPdfDownloadUrl('https://files.example.com/download?id=abc123')).toBe(true);
    expect(isPdfDownloadUrl('https://app.box.com/index.php?rm=box_download_shared_file&file_id=f_1')).toBe(true);
    expect(isPdfDownloadUrl('https://onedrive.live.com/download?resid=ABC%21123')).toBe(true);
    expect(isPdfDownloadUrl('https://pan.baidu.com/disk/sharedownload?surl=abc123')).toBe(true);
  });

  it('accepts force-download links but not preview links', () => {
    expect(isPdfDownloadUrl('https://www.dropbox.com/s/abc/report.pdf?dl=1')).toBe(true);
    expect(isPdfDownloadUrl('https://www.dropbox.com/s/abc/report.pdf?dl=0')).toBe(false);
  });

  it('rejects viewer HTML and ordinary pages', () => {
    expect(isPdfDownloadUrl('https://drive.google.com/file/d/abc123/view')).toBe(false);
    expect(isPdfDownloadUrl('https://example.com/article')).toBe(false);
  });
});

describe('pdfRawUrlFromFilePage', () => {
  it('rewrites code-host blob pages to the raw file route', () => {
    expect(pdfRawUrlFromFilePage(
      'https://github.com/hehonghui/awesome-english-ebooks/blob/master/02_new_yorker/2026.12.07/new_yorker.2026.12.07.pdf',
    )).toBe(
      'https://github.com/hehonghui/awesome-english-ebooks/raw/master/02_new_yorker/2026.12.07/new_yorker.2026.12.07.pdf',
    );
    expect(pdfRawUrlFromFilePage(
      'https://gitlab.com/group/repo/-/blob/main/paper.pdf?ref_type=heads',
    )).toBe('https://gitlab.com/group/repo/-/raw/main/paper.pdf');
  });

  it('ignores non-file-page routes and non-PDF paths', () => {
    expect(pdfRawUrlFromFilePage('https://github.com/o/r/tree/main')).toBeNull();
    expect(pdfRawUrlFromFilePage('https://example.com/blob/main/report.html')).toBeNull();
    expect(pdfRawUrlFromFilePage('not a url')).toBeNull();
  });
});

describe('extractPdfUrlFromHtml', () => {
  it('mines the real PDF asset URL from an HTML viewer inline script', () => {
    const html = `<!doctype html><html><body>
      <div id="root"></div>
      <script>
        (function(){ (self.alphaxivFastPdfMap||=new Map,"https://pdfs.assets.alphaxiv.org/2604.03986v1.pdf") })
      </script>
    </body></html>`;
    expect(extractPdfUrlFromHtml(html, 'https://www.alphaxiv.org/pdf/2604.03986'))
      .toBe('https://pdfs.assets.alphaxiv.org/2604.03986v1.pdf');
  });

  it('prefers citation_pdf_url metadata and resolves HTML entities', () => {
    const html = `
      <meta content="/download/file.pdf?id=42&amp;token=abc" name="citation_pdf_url">
      <a href="/brochure.pdf">Brochure</a>
    `;
    expect(extractPdfUrlFromHtml(html, 'https://journal.example.org/article/123'))
      .toBe('https://journal.example.org/download/file.pdf?id=42&token=abc');
  });

  it('uses PDF iframe/embed declarations', () => {
    expect(extractPdfUrlFromHtml(
      '<iframe src="/viewer/paper.pdf"></iframe>',
      'https://papers.example.org/view/paper',
    )).toBe('https://papers.example.org/viewer/paper.pdf');
    expect(extractPdfUrlFromHtml(
      '<embed type="application/pdf" src="/stream?id=99">',
      'https://papers.example.org/view/99',
    )).toBe('https://papers.example.org/stream?id=99');
  });

  it('ranks document-related candidates above unrelated PDFs', () => {
    const html = `
      <a href="/marketing/brochure.pdf">Brochure</a>
      <script>window.__PAPER__="/assets/2604.03986v2.pdf"</script>
    `;
    expect(extractPdfUrlFromHtml(html, 'https://reader.example.org/pdf/2604.03986'))
      .toBe('https://reader.example.org/assets/2604.03986v2.pdf');
  });

  it('returns null when the HTML contains no PDF candidate', () => {
    expect(extractPdfUrlFromHtml('<html><body>Challenge</body></html>', 'https://example.org/x.pdf'))
      .toBeNull();
  });
});

describe('findPdfSource', () => {
  it('detects a direct PDF document', () => {
    const doc = document.implementation.createHTMLDocument();
    expect(findPdfSource(doc, 'https://example.org/a.pdf?x=1')).toEqual({
      url: 'https://example.org/a.pdf?x=1',
      via: 'self',
    });
  });

  it('mines a full-screen PDF iframe from an HTML wrapper', () => {
    const doc = document.implementation.createHTMLDocument();
    doc.body.innerHTML =
      '<iframe src="/ielx8/52/11679123/11679527.pdf?tp=&arnumber=11679527"></iframe>';
    const found = findPdfSource(doc, 'https://ieeexplore.ieee.org/stamp/stamp.jsp?tp=&arnumber=11679527');
    expect(found?.via).toBe('iframe');
    expect(found?.url).toContain('/ielx8/52/11679123/11679527.pdf');
  });

  it('mines PDFs nested in same-origin wrapper iframes', () => {
    const doc = document;
    document.body.innerHTML = '<iframe></iframe>';
    const outer = document.querySelector('iframe')!;
    const inner = document.createElement('iframe');
    inner.src = 'https://example.org/paper.pdf?download=1';
    outer.contentDocument!.body.appendChild(inner);

    const found = findPdfSource(doc, 'https://example.org/reader');
    expect(found?.via).toBe('iframe');
    expect(found?.url).toContain('/paper.pdf');
  });

  it('mines <embed type="application/pdf"> in native viewer shells', () => {
    const doc = document.implementation.createHTMLDocument();
    doc.body.innerHTML = '<embed name="plugin" type="application/pdf" src="/paper">';
    const found = findPdfSource(doc, 'https://example.org/viewer');
    expect(found?.via).toBe('embed');
    expect(found?.url).toContain('/paper');
  });

  it('mines the primary PDF link when a paper page has no rendered object/embed', () => {
    const doc = document.implementation.createHTMLDocument();
    doc.body.innerHTML = `
      <main>
        <a href="Solid-State.pdf?v=20261125a">Read the paper</a>
        <a href="Solid-State.pdf?v=20261125a" download>Download PDF</a>
        <a href="/benchmarks/">Replication kit</a>
      </main>`;
    const found = findPdfSource(doc, 'https://example.org/paper/');
    expect(found?.via).toBe('link');
    expect(found?.url).toBe('https://example.org/paper/Solid-State.pdf?v=20261125a');
  });

  it('accepts a single primary PDF link on a /paper/ landing page', () => {
    const doc = document.implementation.createHTMLDocument();
    doc.body.innerHTML = '<a href="/files/paper.pdf">Open the PDF</a>';
    const found = findPdfSource(doc, 'https://example.org/paper/');
    expect(found?.via).toBe('link');
    expect(found?.url).toBe('https://example.org/files/paper.pdf');
  });

  it('does not hijack ordinary articles with one incidental PDF link', () => {
    const doc = document.implementation.createHTMLDocument();
    doc.body.innerHTML = '<article><p>Article text.</p><a href="/appendix.pdf">Download PDF</a></article>';
    expect(findPdfSource(doc, 'https://example.org/blog/post')).toBeNull();
  });

  it('returns null for ordinary pages without a PDF source', () => {
    const doc = document.implementation.createHTMLDocument();
    doc.body.innerHTML = '<p>Hello world</p><iframe src="/related.html"></iframe>';
    expect(findPdfSource(doc, 'https://example.org/article')).toBeNull();
  });

  it('resolves a PDF viewer shell to the file download endpoint', () => {
    const doc = document.implementation.createHTMLDocument();
    doc.title = 'report.pdf - Google Drive';
    doc.body.innerHTML = '<iframe src="/file/d/abc123/preview"></iframe>';
    expect(isPdfViewerShell(doc)).toBe(true);
    expect(findPdfSource(
      doc,
      'https://drive.google.com/file/d/abc123/view?submissionGuid=56e15868',
    )).toEqual({
      url: 'https://drive.google.com/uc?export=download&id=abc123',
      via: 'link',
    });
  });

  it('resolves a OneDrive-style viewer shell to its download endpoint', () => {
    const doc = document.implementation.createHTMLDocument();
    doc.title = 'report.pdf - OneDrive';
    doc.body.innerHTML = '<iframe src="/view.aspx?resid=ABC!123"></iframe>';
    const found = findPdfSource(
      doc,
      'https://onedrive.live.com/view.aspx?resid=ABC!123&authkey=!XYZ&ithint=file%2cpdf',
    );
    expect(found?.via).toBe('link');
    const download = new URL(found!.url);
    expect(download.pathname).toBe('/download');
    expect(download.searchParams.get('resid')).toBe('ABC!123');
    expect(download.searchParams.get('authkey')).toBe('!XYZ');
  });

  it('does not hijack a non-PDF file viewer that shares the route shape', () => {
    const doc = document.implementation.createHTMLDocument();
    doc.title = 'Notes - Google Drive';
    doc.body.innerHTML = '<iframe src="/file/d/abc123/preview"></iframe>';
    expect(isPdfViewerShell(doc)).toBe(false);
    expect(findPdfSource(doc, 'https://drive.google.com/file/d/abc123/view')).toBeNull();
  });

  it('accepts a direct download endpoint as the PDF source itself', () => {
    const doc = document.implementation.createHTMLDocument();
    expect(findPdfSource(doc, 'https://drive.google.com/uc?export=download&id=abc123')).toEqual({
      url: 'https://drive.google.com/uc?export=download&id=abc123',
      via: 'self',
    });
  });
});

describe('PDF routing has no site hardcode', () => {
  it('popup discovers PDFs via iframe mining instead of an arxiv host check', () => {
    const popup = fs.readFileSync(
      path.join(repoRoot, 'src/entrypoints/popup/App.vue'),
      'utf-8',
    );
    expect(popup).not.toContain('arxiv.org');
    expect(popup).toContain("{ action: 'findPdfSource' }");
    expect(popup).toContain('isPdfUrl(currentUrl)');
    expect(popup).toContain('isLocalPdfFileUrl(currentUrl)');
  });

  it('pdf reader accepts arbitrary PDF URLs and fetches bytes through background', () => {
    const reader = fs.readFileSync(
      path.join(repoRoot, 'src/entrypoints/pdf-reader/main.ts'),
      'utf-8',
    );
    expect(reader).not.toContain('isArxivPdfUrl');
    expect(reader).toContain("action: 'fetchPdfBinary'");
    expect(reader).toContain('isPdfUrl(url)');
    expect(reader).toContain('!isPdfDownloadUrl(url)');
    expect(reader).toContain('isLocalPdfFileUrl(url)');
  });

  it('pdf reader reads local file:// PDFs when file URL access is enabled', () => {
    const reader = fs.readFileSync(
      path.join(repoRoot, 'src/entrypoints/pdf-reader/main.ts'),
      'utf-8',
    );
    const config = fs.readFileSync(path.join(repoRoot, 'wxt.config.ts'), 'utf-8');
    expect(reader).toContain('isAllowedFileSchemeAccess');
    expect(reader).toContain('允许访问文件网址');
    expect(config).toContain("'file:///*'");
  });

  it('routes viewer shells to the reader before DOM translation or iframe fallback', () => {
    const popup = fs.readFileSync(
      path.join(repoRoot, 'src/entrypoints/popup/App.vue'),
      'utf-8',
    );
    const background = fs.readFileSync(
      path.join(repoRoot, 'src/entrypoints/background.ts'),
      'utf-8',
    );
    const translation = fs.readFileSync(
      path.join(repoRoot, 'src/entrypoints/content/translation.ts'),
      'utf-8',
    );
    expect(popup).toContain('isPdfDownloadUrl(currentUrl)');
    expect(background).toContain('!isPdfDownloadUrl(message.url)');
    expect(background).toContain("retryUrl.searchParams.set('dl', '1')");
    expect(translation).toContain('tryOpenPdfReaderForViewerShell()');
  });

  it('retries HTML file pages via the raw route and rejects a second HTML response', () => {
    const background = fs.readFileSync(
      path.join(repoRoot, 'src/entrypoints/background.ts'),
      'utf-8',
    );
    expect(background).toContain('pdfRawUrlFromFilePage(url.href)');
    expect(background).toContain('extractPdfUrlFromHtml(html, response.url || url.href)');
    expect(background.match(/text\\\/html/g)?.length).toBeGreaterThanOrEqual(2);
  });
});
