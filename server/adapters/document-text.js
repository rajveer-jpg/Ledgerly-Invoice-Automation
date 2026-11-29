import { createWorker } from 'tesseract.js';

let workerPromise;
const maxRenderDimension = 2400;

export function hasUsableEmbeddedText(text) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  const words = (value.match(/[\p{L}\p{N}]/gu) || []).length;
  return value.length >= 32 && words >= 20;
}

async function getOcrWorker() {
  if (!workerPromise) {
    workerPromise = createWorker('eng', 1, { logger: () => {} }).catch(error => {
      workerPromise = undefined;
      throw error;
    });
  }
  return workerPromise;
}

async function recognizeImage(imageBuffer) {
  const worker = await getOcrWorker();
  const { data } = await worker.recognize(imageBuffer);
  return { text: data.text || '', confidence: Number(data.confidence || 0) };
}

async function canvasModules() {
  const canvas = await import('@napi-rs/canvas');
  globalThis.DOMMatrix ||= canvas.DOMMatrix;
  globalThis.ImageData ||= canvas.ImageData;
  globalThis.Path2D ||= canvas.Path2D;
  return canvas;
}

async function loadPdf(buffer) {
  await canvasModules();
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  return pdfjs.getDocument({ data: new Uint8Array(buffer), useSystemFonts: true, isEvalSupported: false }).promise;
}

async function renderPdfPage(page) {
  const { createCanvas } = await canvasModules();
  const scaleBase = page.getViewport({ scale: 1 });
  const scale = Math.min(1.8, maxRenderDimension / Math.max(scaleBase.width, scaleBase.height));
  const viewport = page.getViewport({ scale });
  const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
  const context = canvas.getContext('2d');
  await page.render({ canvasContext: context, viewport, background: '#ffffff' }).promise;
  return canvas.toBuffer('image/png');
}

async function normalizePhoto(buffer) {
  const { createCanvas, loadImage } = await canvasModules();
  const image = await loadImage(buffer);
  const scale = Math.min(1, maxRenderDimension / Math.max(image.width, image.height));
  const canvas = createCanvas(Math.max(1, Math.round(image.width * scale)), Math.max(1, Math.round(image.height * scale)));
  canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas.toBuffer('image/png');
}

// These control codes are stripped from arbitrary PDF/OCR text before provider calls.
function cleanText(text) { return String(text || '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim(); } // eslint-disable-line no-control-regex

function pageResult(page, method, text, confidence = null) {
  const clean = cleanText(text);
  const warnings = [];
  if (clean.length < 8) warnings.push({ field: 'document', reason: `Page ${page} could not be read by local OCR. Check this page manually.`, page });
  else if (confidence !== null && confidence < 35) warnings.push({ field: 'document', reason: `OCR confidence on page ${page} is low (${Math.round(confidence)}%). Check the extracted fields against the original.`, page });
  return { page, method, text: clean, confidence, warnings };
}

export async function extractDocumentText(file, dependencies = {}) {
  const buffer = file.buffer || (await import('node:fs')).readFileSync(file.path);
  const ocr = dependencies.ocrImage || recognizeImage;
  const pages = [];
  if (file.mimetype === 'application/pdf') {
    const pdf = await (dependencies.loadPdf || loadPdf)(buffer);
    try {
      for (let number = 1; number <= pdf.numPages; number++) {
        const page = await pdf.getPage(number);
        const content = await page.getTextContent();
        const embedded = content.items.map(item => typeof item.str === 'string' ? item.str : '').filter(Boolean).join(' ');
        if (hasUsableEmbeddedText(embedded)) {
          pages.push(pageResult(number, 'embedded PDF text', embedded));
          continue;
        }
        const image = await (dependencies.renderPdfPage || renderPdfPage)(page);
        const result = await ocr(image);
        pages.push(pageResult(number, 'local OCR', result.text, result.confidence));
      }
    } finally {
      await pdf.destroy?.();
    }
  } else if (/^image\//.test(file.mimetype || '')) {
    const image = await (dependencies.normalizePhoto || normalizePhoto)(buffer);
    const result = await ocr(image);
    pages.push(pageResult(1, 'local OCR photo', result.text, result.confidence));
  } else {
    throw new Error('Live extraction accepts PDF, JPG, PNG, or WebP documents.');
  }
  const warnings = pages.flatMap(page => page.warnings);
  const pageText = pages.map(page => `Page ${page.page} [${page.method}${page.confidence === null ? '' : `, OCR confidence ${Math.round(page.confidence)}%`}]:\n${page.text || '[no readable text]'}`).join('\n\n');
  return { pages, pageText, warnings, readable: pages.some(page => page.text.length >= 8) };
}

export async function terminateOcrWorker() {
  const worker = await workerPromise?.catch(() => null);
  workerPromise = undefined;
  await worker?.terminate();
}
