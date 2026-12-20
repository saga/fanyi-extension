/**
 * Generic PDF source discovery.
 *
 * Web pages frequently wrap a PDF instead of being one:
 *   - IEEE `stamp.jsp` → full-screen <iframe src=".../paper.pdf?...">
 *   - institutional readers → <embed type="application/pdf" src="...">
 *   - nested wrapper iframes → PDF a few levels down
 *
 * The old translation entry only recognised arxiv.org/pdf/* in the popup, and the
 * content script only recognised PDF.js DOM markers. Neither matches a wrapper page,
 * so the user saw "No translatable content found" with no PDF route offered.
 *
 * This module is intentionally site-agnostic: it looks at URL shape, iframe/embed
 * attributes and accessible same-origin child documents only. No host allowlist.
 */

export interface PdfSource {
  url: string;
  via: 'self' | 'iframe' | 'embed' | 'object' | 'link';
}

const MAX_IFRAMES = 32;
const MAX_DEPTH = 4;

function absoluteUrl(value: string, base: string): string | null {
  if (!value) return null;
  try {
    const url = new URL(value, base);
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) {
      return null;
    }
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

/**
 * Local PDF opened directly from disk (`file:///.../book.pdf`, optionally with
 * a `#page=` fragment). Kept separate from `isPdfUrl` so webpage content can
 * never route a `file://` candidate into the PDF reader.
 */
export function isLocalPdfFileUrl(value: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'file:' || parsed.username || parsed.password) return false;
  let pathname = parsed.pathname;
  try {
    pathname = decodeURIComponent(pathname);
  } catch {
    // Keep the encoded path if it is malformed.
  }
  return /\.pdf$/i.test(pathname.replace(/\/+$/, ''));
}

/** URL-shape check. Covers `*.pdf`, `/pdf`, and `/pdf/<paper-id>` (arXiv style). */
export function isPdfUrl(value: string): boolean {
  const url = absoluteUrl(value, 'https://invalid.local/');
  if (!url) return false;
  const parsed = new URL(url);
  const path = parsed.pathname.replace(/\/+$/, '') || '/';
  if (/\.pdf$/i.test(path) || /\/pdf$/i.test(path)) return true;
  const lastSegment = path.split('/').pop() || '';
  if (/\/pdf\//i.test(path) && !/\.(?:html?|php|jsp|aspx?)$/i.test(lastSegment)) return true;
  const format = parsed.searchParams.get('type') || parsed.searchParams.get('format') || '';
  return /pdf/i.test(format);
}

/**
 * Binary download endpoints used by PDF viewer shells have no `.pdf` suffix
 * (e.g. `/uc?export=download&id=...`). They are only accepted as PDF candidates
 * when the embedding page identifies itself as a PDF; pdf.js validates the
 * actual bytes, so a wrong candidate fails explicitly instead of translating HTML.
 */
export function isPdfDownloadUrl(value: string): boolean {
  const url = absoluteUrl(value, 'https://invalid.local/');
  if (!url) return false;
  const parsed = new URL(url);
  const params = parsed.searchParams;
  if (params.get('export') === 'download') return true; // Drive
  if (params.get('dl') === '1') return true; // Dropbox-style force-download
  if (/download/i.test(params.get('rm') || '')) return true; // Box index.php?rm=...download...
  const path = parsed.pathname.replace(/\/+$/, '') || '/';
  if (/download$/i.test(path) || /\/uc$/i.test(path)) {
    const fileKeys = ['id', 'resid', 'authkey', 'file_id', 'shared_name', 'surl', 'cid'];
    return fileKeys.some((key) => !!params.get(key));
  }
  return false;
}

/**
 * Code-hosting file pages (GitHub/GitLab/Gitea `/blob/<ref>/<path>.pdf`) serve
 * an HTML viewer even though the URL looks like a PDF. Rewrite the file-page
 * route to its raw-bytes route. This is a path-shape rule, not a host allowlist;
 * callers must only use it after the original fetch returned HTML and must
 * validate the retried response.
 */
export function pdfRawUrlFromFilePage(value: string): string | null {
  const url = absoluteUrl(value, 'https://invalid.local/');
  if (!url) return null;
  const parsed = new URL(url);
  const rawPath = parsed.pathname.replace(/\/blob(?=\/)/i, '/raw');
  if (rawPath === parsed.pathname) return null;
  parsed.pathname = rawPath;
  parsed.search = '';
  parsed.hash = '';
  return isPdfUrl(parsed.href) ? parsed.href : null;
}

/**
 * A document-viewer shell is an HTML page whose own title is a PDF filename
 * and which embeds a viewer iframe (Google Drive `/file/d/<id>/view`, hosted
 * readers, etc.). Its visible DOM is toolbar chrome, not article text.
 */
export function isPdfViewerShell(doc: Document): boolean {
  const title = (doc.title || '').split(/\s+[-–—|]\s+/)[0]!.trim();
  return /\.pdf\b/i.test(title) && !!doc.querySelector('iframe, embed, object');
}

/**
 * Resolve a file-id viewer route to its download endpoint.
 * Route shapes are generic (`/file/d/<id>/view|preview|edit`, `/open?id=`,
 * `/view.aspx?resid=`); Drive/OneDrive are common cases, but no host allowlist
 * is involved. The caller gates this on `isPdfViewerShell`, so ordinary pages
 * are unaffected.
 */
function pdfDownloadFromViewerRoute(pageHref: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(pageHref);
  } catch {
    return null;
  }
  const params = parsed.searchParams;
  const fileMatch = /^\/file\/d\/([^/]+)\/(?:view|preview|edit)\/?$/i.exec(parsed.pathname);
  if (fileMatch?.[1] || (/^\/open\/?$/i.test(parsed.pathname) && params.get('id'))) {
    const id = fileMatch?.[1] || params.get('id')!;
    const download = new URL('/uc', parsed.origin);
    download.searchParams.set('export', 'download');
    download.searchParams.set('id', id);
    return download.href;
  }

  if (/^\/view\.aspx$/i.test(parsed.pathname) && params.get('resid')) {
    const download = new URL('/download', parsed.origin);
    download.searchParams.set('resid', params.get('resid')!);
    const authkey = params.get('authkey');
    if (authkey) download.searchParams.set('authkey', authkey);
    return download.href;
  }
  return null;
}

/**
 * Paper landing pages sometimes inject their inline PDF viewer only on wide,
 * hover-capable screens. On narrower/touch screens they leave only ordinary
 * `<a href="...pdf">Read the paper</a>` links. Treat such links as the PDF source
 * only when the page clearly presents them as the primary document.
 *
 * Avoid hijacking ordinary articles that merely have one "Download PDF" link:
 * require either two+ links to the same PDF with a paper/PDF action label, or
 * a primary label on a `/paper/`-style landing page.
 */
function findPdfLink(
  doc: Document,
  base: string,
  pageHref: string,
  pdfShell = false,
): PdfSource | null {
  const groups = new Map<string, { url: string; labels: string[] }>();

  for (const anchor of Array.from(doc.querySelectorAll('a[href]'))) {
    const url = absoluteUrl(anchor.getAttribute('href') || '', base);
    if (!url || (!isPdfUrl(url) && !(pdfShell && isPdfDownloadUrl(url)))) continue;
    const label = (anchor.textContent || '').replace(/\s+/g, ' ').trim();
    const group = groups.get(url) || { url, labels: [] };
    group.labels.push(label);
    groups.set(url, group);
  }

  let paperLandingPage = false;
  try {
    paperLandingPage = /(^|\/)papers?(\/|$)/i.test(new URL(pageHref).pathname);
  } catch {
    paperLandingPage = false;
  }

  const primaryLabel = /^(read|open|view|download|see)\s+(the\s+)?(paper|pdf|article|preprint|full\s+text|file)\b|^pdf$|^paper$/i;
  for (const group of groups.values()) {
    const hasPrimaryLabel = group.labels.some(
      (label) => primaryLabel.test(label) || (pdfShell && /^(download|save|get)\b/i.test(label)),
    );
    if (hasPrimaryLabel && (group.labels.length >= 2 || paperLandingPage || pdfShell)) {
      return { url: group.url, via: 'link' };
    }
  }
  return null;
}

/**
 * Find a public HTTP(S) PDF URL reachable from `doc`.
 *
 * Cross-origin iframes cannot be inspected; their `src` attribute is still checked,
 * which is enough for the common wrapper case. Same-origin child documents are
 * scanned recursively so nested wrappers work too.
 */
export function findPdfSource(doc: Document, href = doc.URL || ''): PdfSource | null {
  const self = absoluteUrl(href, 'https://invalid.local/');
  if (self && (isPdfUrl(self) || isPdfDownloadUrl(self))) return { url: self, via: 'self' };

  // Viewer shell (e.g. a Drive-hosted report.pdf): the viewer iframe is an HTML
  // document, so iframe mining finds nothing. Resolve the file id from the
  // viewer route before any DOM extraction/iframe fallback runs.
  const pdfShell = isPdfViewerShell(doc);
  if (pdfShell && self) {
    const downloadUrl = pdfDownloadFromViewerRoute(self);
    if (downloadUrl) return { url: downloadUrl, via: 'link' };
  }

  const visited = new Set<Document>();
  let framesSeen = 0;
  // srcdoc / detached documents have an `about:blank` baseURI; fall back to the
  // page URL so relative iframe src attributes still resolve to HTTP(S).
  const baseFor = (root: Document): string =>
    absoluteUrl(root.baseURI || '', 'https://invalid.local/') ||
    absoluteUrl(root.URL || '', 'https://invalid.local/') ||
    self ||
    'https://invalid.local/';

  const scan = (root: Document, depth: number): PdfSource | null => {
    if (depth > MAX_DEPTH || visited.has(root)) return null;
    visited.add(root);

    const base = baseFor(root);
    for (const el of Array.from(root.querySelectorAll('embed, object'))) {
      const attr = el.tagName.toLowerCase() === 'object' ? 'data' : 'src';
      const candidate = absoluteUrl(el.getAttribute(attr) || '', base);
      const type = el.getAttribute('type') || '';
      if (candidate && (isPdfUrl(candidate) || (pdfShell && isPdfDownloadUrl(candidate)) || /pdf/i.test(type))) {
        return { url: candidate, via: el.tagName.toLowerCase() === 'object' ? 'object' : 'embed' };
      }
    }

    for (const frame of Array.from(root.querySelectorAll('iframe, frame'))) {
      if (framesSeen++ >= MAX_IFRAMES) break;
      const candidate = absoluteUrl(frame.getAttribute('src') || '', base);
      if (candidate && (isPdfUrl(candidate) || (pdfShell && isPdfDownloadUrl(candidate)))) {
        return { url: candidate, via: 'iframe' };
      }

      let child: Document | null = null;
      try {
        child = (frame as HTMLIFrameElement).contentDocument ?? null;
      } catch {
        child = null; // Cross-origin: only the src attribute is available.
      }
      if (!child) continue;
      if (isPdfUrl(child.URL) || (pdfShell && isPdfDownloadUrl(child.URL))) {
        return { url: child.URL, via: 'iframe' };
      }
      // A wrapper iframe (including srcdoc/about:blank) can contain another iframe/embed.
      const nested = scan(child, depth + 1);
      if (nested) return nested;
    }
    return null;
  };

  const embedded = scan(doc, 0);
  if (embedded) return embedded;

  // Last resort: a paper landing page whose JS-driven viewer did not render.
  return findPdfLink(doc, baseFor(doc), self || '', pdfShell);
}
