import test from 'node:test';
import assert from 'node:assert/strict';
import { createNvidiaClient, ExtractionError, NVIDIA_CHAT_COMPLETIONS_URL, normalizeExtraction } from './nvidia-client.js';
import { createExtractor } from './extraction.js';
import { hasUsableEmbeddedText, extractDocumentText } from './document-text.js';

const sample = {
  documentType: 'supplier_invoice', supplier: 'Fictional Paper Co', invoiceNumber: 'FPC-2026-11', date: '2026-11-12', currency: 'USD',
  netAmount: '100.00', vatBreakdown: [{ rate: '8', amount: '100.00', tax: '8.00', page: 1, evidence: 'Net 100.00 Tax 8.00' }], grossAmount: '108.00',
  paymentStatus: 'unpaid', subtotalAmount: null, adjustments: [], evidence: {
    netAmount: { page: 1, text: 'Net 100.00' }, grossAmount: { page: 1, text: 'Total 108.00' }
  }, reviewReasons: []
};

test('NVIDIA client posts non-streaming request to official endpoint and normalizes extraction', async () => {
  let request;
  const client = createNvidiaClient({ apiKey: 'mock-secret', fetchImpl: async (url, options) => {
    request = { url, options };
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(sample) } }] }) };
  } });
  const result = await client.extract('Page 1: fictional text');
  assert.equal(request.url, NVIDIA_CHAT_COMPLETIONS_URL);
  assert.equal(request.options.method, 'POST');
  assert.equal(request.options.headers.Authorization, 'Bearer mock-secret');
  const body = JSON.parse(request.options.body);
  assert.equal(body.model, 'nvidia/nemotron-3-ultra-550b-a55b');
  assert.equal(body.stream, false);
  assert.equal(result.data.supplier, 'Fictional Paper Co');
  assert.equal(result.data.vatBreakdown[0].tax, '8.00');
});

test('unknown and unreadable model values stay blank/null and request review', () => {
  const normalized = normalizeExtraction({ ...sample, netAmount: null, grossAmount: null, vatBreakdown: [{ rate: null, amount: null, tax: null }] });
  assert.equal(normalized.data.netAmount, '');
  assert.equal(normalized.data.grossAmount, '');
  assert.equal(normalized.data.vatBreakdown[0].tax, null);
  assert.ok(normalized.reviewReasons.some(x => x.field === 'vatBreakdown.0.tax'));
  assert.ok(normalized.reviewReasons.some(x => x.field === 'netAmount'));
});

test('amount evidence that cites text absent from its labelled page is sent to review', async () => {
  const client = createNvidiaClient({ apiKey: 'mock', fetchImpl: async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(sample) } }] }) }) });
  const result = await client.extract('Page 1 [embedded PDF text]: Net 100.00\nTotal 108.00');
  assert.ok(result.reviewReasons.some(issue => issue.field === 'vatBreakdown.0.tax' && issue.reason.includes('not found on page')));
});

test('empty key, rate limits, malformed and empty responses explain failures without logging secrets', async () => {
  await assert.rejects(createNvidiaClient({ apiKey: '' }).extract('text'), /NVIDIA_API_KEY is not configured/);
  for (const [response, message] of [
    [{ ok: false, status: 429 }, /rate limit or quota/],
    [{ ok: true, json: async () => ({ choices: [{ message: { content: 'not json' } }] }) }, /malformed JSON/],
    [{ ok: true, json: async () => ({ choices: [{ message: { content: '' } }] }) }, /empty extraction response/]
  ]) {
    const client = createNvidiaClient({ apiKey: 'secret-value-for-test', fetchImpl: async () => response });
    await assert.rejects(client.extract('text'), error => error instanceof ExtractionError && message.test(error.message) && !error.message.includes('secret-value-for-test'));
  }
});

test('NVIDIA extraction uses page-labelled text and includes local OCR warnings', async () => {
  let received;
  const extractor = createExtractor({ provider: 'nvidia', nvidiaClient: { extract: async text => { received = text; return { ...normalizeExtraction(sample), model: 'mock-model' }; } }, documentText: async () => ({ readable: true, pageText: 'Page 1 [embedded PDF text]: invoice', pages: [{ page: 1, method: 'embedded PDF text', confidence: null }], warnings: [{ field: 'document', page: 2, reason: 'Page 2 unreadable.' }] }) });
  const result = await extractor.extract({ mimetype: 'application/pdf', buffer: Buffer.from('demo') });
  assert.match(received, /Page 1/);
  assert.equal(result.source, 'live-nvidia');
  assert.equal(result.reviewReasons[0].reason, 'Page 2 unreadable.');
});

test('mixed PDF text extraction OCRs only pages without usable embedded text', async () => {
  const ocrCalls = [];
  const fakePdf = { numPages: 2, getPage: async number => ({ getTextContent: async () => ({ items: number === 1 ? Array.from({ length: 24 }, (_, i) => ({ str: `word${i}` })) : [] }), number }), destroy() {} };
  const result = await extractDocumentText({ mimetype: 'application/pdf', buffer: Buffer.from('pdf') }, {
    loadPdf: async () => fakePdf,
    renderPdfPage: async page => Buffer.from(`page${page.number}`),
    ocrImage: async image => { ocrCalls.push(image.toString()); return { text: 'Scanned invoice text read clearly', confidence: 88 }; }
  });
  assert.equal(hasUsableEmbeddedText(result.pages[0].text), true);
  assert.deepEqual(ocrCalls, ['page2']);
  assert.equal(result.pages[1].method, 'local OCR');
});
