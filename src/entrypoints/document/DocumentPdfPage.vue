<template>
  <div ref="containerRef" class="pdf-page-render">
    <p v-if="error" class="pdf-page-error">原页渲染失败：{{ error }}</p>
    <p v-else-if="loading" class="pdf-page-loading">正在渲染原页…</p>
    <canvas
      ref="canvasRef"
      class="pdf-page-canvas"
      :class="{ 'is-hidden': loading || !!error }"
    ></canvas>
  </div>
</template>

<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

const props = defineProps<{
  file: File;
  pageNumber: number;
}>();

const containerRef = ref<HTMLElement | null>(null);
const canvasRef = ref<HTMLCanvasElement | null>(null);
const loading = ref(true);
const error = ref('');

interface PdfPageLike {
  getViewport(params: { scale: number }): { width: number; height: number };
  render(params: {
    canvas: HTMLCanvasElement | null;
    canvasContext: CanvasRenderingContext2D;
    viewport: unknown;
  }): { promise: Promise<void>; cancel(): void };
}

interface PdfDocumentLike {
  getPage(pageNumber: number): Promise<PdfPageLike>;
}

const documentCache = new WeakMap<File, Promise<PdfDocumentLike>>();

function loadDocument(file: File): Promise<PdfDocumentLike> {
  let cached = documentCache.get(file);
  if (!cached) {
    cached = file.arrayBuffer()
      .then((buffer) => pdfjs.getDocument({ data: new Uint8Array(buffer) }).promise)
      .then((doc) => doc as unknown as PdfDocumentLike);
    documentCache.set(file, cached);
  }
  return cached;
}

let renderToken = 0;
let activeTask: { cancel(): void; promise: Promise<void> } | null = null;

async function renderPage(): Promise<void> {
  const token = ++renderToken;
  const canvas = canvasRef.value;
  const container = containerRef.value;
  if (!canvas || !container) return;
  loading.value = true;
  error.value = '';
  activeTask?.cancel();
  activeTask = null;
  try {
    const doc = await loadDocument(props.file);
    const page = await doc.getPage(props.pageNumber);
    if (token !== renderToken) return;
    const baseViewport = page.getViewport({ scale: 1 });
    const width = container.clientWidth || 900;
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    const viewport = page.getViewport({ scale: (width / baseViewport.width) * dpr });
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('无法创建 canvas 上下文');
    const task = page.render({ canvas: null, canvasContext: context, viewport });
    activeTask = task;
    await task.promise;
    if (token !== renderToken) return;
    loading.value = false;
  } catch (cause) {
    if ((cause as { name?: string } | null)?.name === 'RenderingCancelledException') return;
    if (token !== renderToken) return;
    error.value = cause instanceof Error ? cause.message : String(cause);
    loading.value = false;
  }
}

function scheduleRender(): void {
  void nextTick(() => void renderPage());
}

watch(() => [props.file, props.pageNumber], scheduleRender);
onMounted(scheduleRender);
onBeforeUnmount(() => {
  renderToken++;
  activeTask?.cancel();
  activeTask = null;
});
</script>

<style scoped>
.pdf-page-render { width: 100%; padding: .75rem; box-sizing: border-box; }
.pdf-page-canvas { display: block; width: 100%; height: auto; border-radius: 4px; background: #fff; }
.pdf-page-canvas.is-hidden { display: none; }
.pdf-page-loading, .pdf-page-error { margin: 0; padding: .75rem 0; font-size: .85rem; color: #57606a; }
.pdf-page-error { color: #b42318; }
</style>
