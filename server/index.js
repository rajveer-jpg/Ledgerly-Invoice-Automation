import 'dotenv/config';
import express from 'express';
import multer from 'multer';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { validateInvoice } from './domain.js';
import { createExtractor, blankData } from './adapters/extraction.js';
import { ExtractionError } from './adapters/nvidia-client.js';
import { createLedger } from './adapters/ledger.js';
import { createEmailAttachmentIntake, registerEmailIngestionRoute, validateUploadedDocument } from './email-intake.js';
import { createInvoiceExtractionService } from './services/invoice-extraction.js';

const persistenceMode = process.env.PERSISTENCE_MODE === 'supabase' ? 'supabase' : 'demo';
let repo;
let storage;
let authMiddleware = (req, res, next) => next();
let bucketName = 'invoice-originals';
if (persistenceMode === 'supabase') {
  const { createSupabaseRuntime, createReviewerMiddleware } = await import('./adapters/supabase.js');
  const runtime = createSupabaseRuntime({ url: process.env.SUPABASE_URL, serverKey: process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY, bucket: process.env.SUPABASE_STORAGE_BUCKET });
  repo = runtime.repo; storage = runtime.storage; bucketName = runtime.bucket;
  authMiddleware = createReviewerMiddleware(runtime.client);
} else {
  const { repo: localRepo } = await import('./adapters/sqlite.js');
  repo = localRepo;
}

const uploadDir = path.resolve(process.env.UPLOAD_DIR || './uploads');
fs.mkdirSync(uploadDir, { recursive: true });
const app = express();
app.use((req, res, next) => {
  req.requestId = crypto.randomUUID();
  res.setHeader('X-Request-Id', req.requestId);
  next();
});
app.use(express.json({ limit: '1mb' }));
if (persistenceMode === 'demo') app.use('/documents', express.static(uploadDir));
const upload = multer({
  storage: multer.diskStorage({ destination: uploadDir, filename: (req, file, cb) => cb(null, `${crypto.randomUUID()}${path.extname(file.originalname).toLowerCase()}`) }),
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, /^(application\/pdf|image\/(png|jpeg|webp))$/.test(file.mimetype))
});
const extractor = createExtractor();
const ledger = createLedger(repo);
const now = () => new Date().toISOString();
const extractIntoRecord = createInvoiceExtractionService({ repo, extractor, now });
const fileHash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const view = async invoice => ({
  ...invoice,
  documentUrl: persistenceMode === 'demo' ? `/documents/${invoice.filename}` : null,
  documentId: invoice.id,
  history: await repo.history(invoice.id)
});
const localStorage = {
  async put(file, invoiceId, sha256) { return { bucket_name: 'local', storage_path: file.filename, original_name: file.originalname, mime_type: file.mimetype, sha256 }; },
  async signedPreview() { throw new Error('Private storage is enabled only in Supabase mode.'); },
  async download(invoiceId) { const invoice = await repo.get(invoiceId); if (!invoice) throw new Error('Invoice not found.'); return { buffer: fs.readFileSync(path.join(uploadDir, invoice.filename)), originalname: invoice.original_name, mimetype: invoice.mime_type, filename: invoice.filename }; },
  async remove(document) { if (document?.storage_path) { const localFile = path.join(uploadDir, document.storage_path); if (fs.existsSync(localFile)) fs.unlinkSync(localFile); } }
};
storage ||= localStorage;

const attachmentKey = body => {
  const raw = body.emailAttachmentKey || (body.emailMessageId && body.attachmentId ? `${body.emailMessageId}\n${body.attachmentId}` : '');
  return raw ? crypto.createHash('sha256').update(raw).digest('hex') : null;
};
const duplicateEmailDelivery = async (prior, req, res, tempFile) => {
  if (tempFile && fs.existsSync(tempFile)) fs.unlinkSync(tempFile);
  const reason = 'This email attachment was already received. The existing invoice was returned; no second invoice record was created.';
  const issue = { field: 'duplicate', reason, severity: 'error', duplicateKind: 'email_attachment', duplicateInvoiceId: prior.id };
  if (!prior.issues.some(item => item.duplicateKind === 'email_attachment')) prior.issues.push(issue);
  await repo.save({ ...prior, issues: prior.issues, status: prior.status === 'posted' ? prior.status : 'needs_review', updated_at: now() });
  await repo.log(prior.id, 'duplicate_delivery', { duplicateKind: 'email_attachment', attachmentId: req.body.attachmentId || null }, req.reviewer?.id);
  return res.status(200).json({ ...(await view(await repo.get(prior.id))), duplicateDelivery: true });
};

app.get('/api/health', (req, res) => res.json({ ok: true, mode: persistenceMode, authRequired: persistenceMode === 'supabase', storageBucket: persistenceMode === 'supabase' ? bucketName : null, extractionProvider: extractor.provider, extractionModel: extractor.provider === 'nvidia' ? process.env.NVIDIA_MODEL || 'nvidia/nemotron-3-ultra-550b-a55b' : null }));
const intakeEmailAttachment = createEmailAttachmentIntake({
  repo, storage, view, fileHash, now,
  preserveTempFile: persistenceMode === 'demo',
  extract: (invoice, file) => extractIntoRecord(invoice, file)
});
registerEmailIngestionRoute(app, { route: '/api/invoices/ingest', fileField: 'file', upload, secret: process.env.N8N_INGEST_SECRET, intake: intakeEmailAttachment, successStatus: 202 });
// Keep the earlier endpoint compatible with already-imported workflows.
registerEmailIngestionRoute(app, { route: '/api/ingest/email-attachment', fileField: 'attachment', upload, secret: process.env.N8N_INGEST_SECRET, intake: intakeEmailAttachment, successStatus: 201 });
app.use('/api', authMiddleware);
app.get('/api/invoices', async (req, res) => {
  const invoices = repo.listWithHistory ? await repo.listWithHistory() : await Promise.all((await repo.list()).map(view));
  return res.json(invoices);
});
app.get('/api/ledger', async (req, res) => res.json(await repo.entries()));

app.post('/api/invoices', upload.single('document'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Upload a PDF, PNG, JPEG, or WebP file.' });
  const fileError = validateUploadedDocument(req.file);
  if (fileError) {
    if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
    return res.status(400).json({ error: fileError });
  }
  const sha256 = fileHash(req.file.path);
  const emailKey = attachmentKey(req.body);
  if (emailKey) {
    const prior = await repo.findByEmailAttachmentKey(emailKey);
    if (prior) return duplicateEmailDelivery(prior, req, res, req.file.path);
  }

  const id = crypto.randomUUID();
  let document;
  let recordSaved = false;
  try {
    document = await storage.put(req.file, id, sha256);
    const initial = await repo.save({
      id, filename: document.storage_path, mime_type: req.file.mimetype, original_name: req.file.originalname,
      sha256, data: blankData(), status: 'needs_review', source: 'extracting', issues: [{ field: 'extraction', reason: 'Extraction is starting.', severity: 'error' }],
      ledger_ref: null, email_attachment_key: emailKey, document, created_at: now(), updated_at: now()
    });
    recordSaved = true;
    await repo.log(id, 'uploaded', { filename: req.file.originalname, source: extractor.provider }, req.reviewer?.id);
    const invoice = await extractIntoRecord(initial, req.file, req.reviewer?.id);
    if (persistenceMode === 'supabase' && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
    return res.status(201).json(await view(invoice));
  } catch (error) {
    // Keep the original if its invoice record exists so the reviewer can retry safely.
    if (document && !recordSaved) await storage.remove(document).catch(() => {});
    if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
    throw error;
  }
});

app.post('/api/invoices/:id/retry-extraction', async (req, res) => {
  if (extractor.provider !== 'nvidia') return res.status(409).json({ error: 'Retry is available when EXTRACTION_PROVIDER=nvidia.' });
  const invoice = await repo.get(req.params.id);
  if (!invoice) return res.status(404).json({ error: 'Invoice not found.' });
  if (invoice.status === 'posted') return res.status(409).json({ error: 'Posted invoices cannot be re-extracted.' });
  try {
    const file = await storage.download(invoice.id);
    const retrying = await repo.save({ ...invoice, source: 'extracting', issues: [], updated_at: now() });
    await repo.log(invoice.id, 'extraction_retry', { provider: 'nvidia' }, req.reviewer?.id);
    return res.json(await view(await extractIntoRecord(retrying, file, req.reviewer?.id)));
  } catch (error) {
    const reason = error instanceof ExtractionError ? error.message : error.message || 'Could not retrieve the original document for extraction retry.';
    const failed = await repo.save({ ...invoice, source: 'nvidia-error', issues: [{ field: 'extraction', reason, severity: 'error' }], updated_at: now() });
    await repo.log(invoice.id, 'extraction_failed', { provider: 'nvidia', reason }, req.reviewer?.id);
    return res.status(422).json({ ...(await view(failed)), error: reason });
  }
});

app.get('/api/invoices/:id/preview', async (req, res) => {
  if (!await repo.get(req.params.id)) return res.status(404).json({ error: 'Invoice not found.' });
  try { return res.json(await storage.signedPreview(req.params.id, 60)); }
  catch (error) { return res.status(404).json({ error: error.message || 'Private preview is unavailable.' }); }
});
app.get('/api/invoices/:id', async (req, res) => {
  const invoice = await repo.get(req.params.id);
  return invoice ? res.json(await view(invoice)) : res.status(404).json({ error: 'Invoice not found.' });
});

app.patch('/api/invoices/:id', async (req, res) => {
  const invoice = await repo.get(req.params.id);
  if (!invoice) return res.status(404).json({ error: 'Invoice not found.' });
  if (invoice.status === 'posted') return res.status(409).json({ error: 'Posted invoices are read-only.' });
  const nextData = { ...invoice.data, ...req.body };
  const checked = validateInvoice({ ...nextData, id: invoice.id, sha256: invoice.sha256 }, await repo.list());
  const status = invoice.status === 'approved' ? 'needs_review' : invoice.status;
  await repo.save({ ...invoice, data: nextData, issues: checked.issues, status, updated_at: now() });
  await repo.log(invoice.id, 'edited', { before: invoice.data, after: nextData }, req.reviewer?.id);
  await repo.log(invoice.id, 'validated', { valid: checked.valid, issues: checked.issues }, req.reviewer?.id);
  return res.json(await view(await repo.get(invoice.id)));
});

app.post('/api/invoices/:id/validate', async (req, res) => {
  const invoice = await repo.get(req.params.id);
  if (!invoice) return res.status(404).json({ error: 'Invoice not found.' });
  const checked = validateInvoice({ ...invoice.data, id: invoice.id, sha256: invoice.sha256 }, await repo.list());
  await repo.save({ ...invoice, issues: checked.issues, updated_at: now() });
  await repo.log(invoice.id, 'validated', { valid: checked.valid, issues: checked.issues }, req.reviewer?.id);
  return res.json({ ...(await view(await repo.get(invoice.id))), validation: checked });
});

app.post('/api/invoices/:id/:action', async (req, res) => {
  const invoice = await repo.get(req.params.id);
  if (!invoice) return res.status(404).json({ error: 'Invoice not found.' });
  const { action } = req.params;
  if (action === 'approve') {
    const result = await repo.approve(invoice.id, req.body.confirmPossibleDuplicate === true, req.reviewer?.id);
    if (result.missing) return res.status(404).json({ error: 'Invoice not found.' });
    if (result.confirmationRequired) return res.status(409).json({ error: 'Review the possible receipt match and confirm that it is a separate purchase.', issues: result.check.issues, confirmationRequired: true });
    if (result.check && !result.check.valid) {
      await repo.save({ ...result.invoice, issues: result.check.issues, updated_at: now() });
      return res.status(422).json({ error: 'Resolve validation issues before approval.', issues: result.check.issues });
    }
  } else if (action === 'reject' || action === 'duplicate') {
    await repo.save({ ...invoice, status: action, updated_at: now() });
    await repo.log(invoice.id, action, { reason: req.body.reason || '' }, req.reviewer?.id);
  } else if (action === 'post') {
    if (invoice.status !== 'approved' && invoice.status !== 'posted') return res.status(409).json({ error: 'Approve this invoice before posting.' });
    try {
      const entry = await ledger.post(invoice, req.reviewer?.id);
      await repo.save({ ...invoice, status: 'posted', ledger_ref: entry.ref, updated_at: now() });
      await repo.log(invoice.id, 'posted', { ledgerRef: entry.ref }, req.reviewer?.id);
    } catch (error) { return res.status(422).json({ error: error.message }); }
  } else return res.status(404).json({ error: 'Unknown action.' });
  return res.json(await view(await repo.get(invoice.id)));
});

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  const tooLarge = error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE';
  const status = tooLarge ? 413 : error instanceof multer.MulterError ? 400 : error.status && error.status < 500 ? error.status : 500;
  const message = status < 500 ? error.message || 'Request failed.' : 'The server could not complete this request.';
  return res.status(status).json({ error: message, requestId: req.requestId });
});
const port = Number(process.env.PORT || 3001);
if (process.env.NODE_ENV !== 'test') app.listen(port, '127.0.0.1', () => console.log(`Invoice API (${persistenceMode}) listening at http://127.0.0.1:${port}`));
export default app;
