import fs from 'node:fs';
import crypto from 'node:crypto';
import fixtures from '../fixtures/invoices.json' with {type:'json'};
import { createNvidiaClient, ExtractionError } from './nvidia-client.js';
import { extractDocumentText } from './document-text.js';

export function createExtractor({ provider = process.env.EXTRACTION_PROVIDER || 'demo', nvidiaClient = createNvidiaClient(), documentText = extractDocumentText } = {}) {
  if (!['demo', 'nvidia'].includes(provider)) throw new Error('EXTRACTION_PROVIDER must be demo or nvidia.');
  return { provider, async extract(file) {
    if (provider === 'demo') {
      const bytes = file.buffer || fs.readFileSync(file.path);
      const hash = crypto.createHash('sha256').update(bytes).digest('hex');
      const match = fixtures[hash];
      if (!match) return { data: null, source: 'live-needed', message: 'No demo fixture matches this document. Live extraction is needed; no fields were guessed.' };
      return { data: structuredClone(match), source: 'demo-fixture', message: 'Matched an exact demo fixture using the uploaded file fingerprint.' };
    }
    try {
      const text = await documentText(file);
      if (!text.readable) return {
        data: blankData(), source: 'live-nvidia', evidence: {},
        reviewReasons: [...text.warnings, { field: 'document', reason: 'No readable text was found on any page. Retake the photo or upload a clearer PDF; extraction was not guessed.' }],
        message: 'NVIDIA was not called because local OCR found no readable page text.'
      };
      const extracted = await nvidiaClient.extract(text.pageText);
      return {
        ...extracted, source: 'live-nvidia',
        reviewReasons: [...text.warnings, ...extracted.reviewReasons],
        message: `Extracted with NVIDIA Nemotron (${extracted.model}); compare the fields with the original before approval.`,
        pageMethods: text.pages.map(({ page, method, confidence }) => ({ page, method, confidence }))
      };
    } catch (error) {
      if (error instanceof ExtractionError) throw error;
      throw new ExtractionError(error.message?.includes('OCR') || error.message?.includes('PDF')
        ? `Could not read the uploaded document: ${error.message}`
        : 'Local PDF/OCR processing failed. Check that the PDF or photo is readable, then retry.', 'document_read_error');
    }
  } };
}

export function blankData() {
  return { supplier: '', invoiceNumber: '', date: '', currency: '', netAmount: '', vatBreakdown: [], grossAmount: '', documentType: 'unknown', paymentStatus: 'unclear', subtotalAmount: '', adjustments: [] };
}
