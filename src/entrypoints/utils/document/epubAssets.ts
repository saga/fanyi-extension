import type { DocumentImage } from './types';

const IMAGE_MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  avif: 'image/avif',
};

export interface EpubAssetUrls {
  urls: Map<string, string>;
  dispose(): void;
}

/**
 * 用原始 EPUB 文件按需解包插图并转成 blob URL。
 *
 * 图片二进制不进入 ParsedDocument / IndexedDB 会话快照，只在当前页面内存存活；
 * 切换文件或卸载页面时调用 dispose() 释放。
 */
export async function loadEpubImageUrls(
  file: File,
  images: DocumentImage[],
): Promise<EpubAssetUrls> {
  const urls = new Map<string, string>();
  const dispose = () => {
    for (const url of urls.values()) URL.revokeObjectURL(url);
    urls.clear();
  };
  if (!images.length) return { urls, dispose };

  try {
    const { default: JSZip } = await import('jszip');
    const zip = await JSZip.loadAsync(await file.arrayBuffer());
    for (const image of images) {
      if (urls.has(image.path)) continue;
      const entry = zip.file(image.path);
      if (!entry) continue;
      const bytes = await entry.async('arraybuffer');
      const ext = image.path.split('.').pop()?.toLowerCase() ?? '';
      const blob = new Blob([bytes], { type: IMAGE_MIME[ext] ?? 'application/octet-stream' });
      urls.set(image.path, URL.createObjectURL(blob));
    }
  } catch {
    // 源文件不可读时静默退化为纯文本阅读，不阻塞翻译。
  }
  return { urls, dispose };
}
