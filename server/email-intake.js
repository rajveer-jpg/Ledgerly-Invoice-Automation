import crypto from 'node:crypto';
import fs from 'node:fs';
import { blankData } from './adapters/extraction.js';

export function emailAttachmentKey({ mailboxId, messageId, attachmentId }) {
  if (![mailboxId, messageId, attachmentId].every(value => typeof value === 'string' && value.trim())) return null;
  return crypto.createHash('sha256').update(`${mailboxId.trim()}\n${messageId.trim()}\n${attachmentId.trim()}`).digest('hex');
}

export function createIngestionAuth(secret) {
  return (req, res, next) => {
    if (!secret) return res.status(503).json({ error: 'Email ingestion is not configured on the backend.' });
    const provided = req.get('X-Ledgerly-Ingest-Secret') || '';
    if (!provided) return res.status(401).json({ error: 'A valid Ledgerly ingestion secret is required.' });
    const received = Buffer.from(provided);
    const expected = Buffer.from(secret);
    if (received.length !== expected.length || !crypto.timingSafeEqual(received, expected)) {
      return res.status(401).json({ error: 'A valid Ledgerly ingestion secret is required.' });
    }
    return next();
  };
}

export function validateUploadedDocument(file, declaredMimeType = file?.mimetype) {
  if (!file || (!file.path && !Buffer.isBuffer(file.buffer))) return 'The uploaded document could not be read.';
  const allowed = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/webp']);
  if (!allowed.has(declaredMimeType)) return 'Upload a PDF, PNG, JPEG, or WebP file.';
  const header = Buffer.alloc(16);
  let bytesRead;
  if (Buffer.isBuffer(file.buffer)) {
    bytesRead = Math.min(file.buffer.length, header.length);
    file.buffer.copy(header, 0, 0, bytesRead);
  } else {
    if (!fs.existsSync(file.path)) return 'The uploaded document could not be read.';
    const descriptor = fs.openSync(file.path, 'r');
    try { bytesRead = fs.readSync(descriptor, header, 0, header.length, 0); }
    finally { fs.closeSync(descriptor); }
  }
  const bytes = header.subarray(0, bytesRead);
  const signatures = {
    'application/pdf': bytes.subarray(0, 5).toString('ascii') === '%PDF-',
    'image/png': bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
    'image/jpeg': bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff,
    'image/webp': bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  };
  return signatures[declaredMimeType] ? null : `The uploaded file contents do not match the declared ${declaredMimeType} type.`;
}

export function createEmailAttachmentIntake({ repo, storage, view, extract, fileHash, now, preserveTempFile = false }) {
  return async (file, metadata) => {
    const key = emailAttachmentKey(metadata);
    if (!key) throw Object.assign(new Error('Mailbox ID, Gmail message ID, and attachment ID are required.'), { status: 400 });
    if (!file) throw Object.assign(new Error('Attach one PDF, PNG, JPEG, or WebP file.'), { status: 400 });

    const existing = await repo.findByEmailAttachmentKey(key);
    if (existing) {
      if (fs.existsSync(file.path)) fs.unlinkSync(file.path);
      return { stored: true, duplicateDelivery: true, invoice: await view(existing) };
    }

    const sha256 = fileHash(file.path);
    const id = crypto.randomUUID();
    let document;
    let recordSaved = false;
    try {
      document = await storage.put(file, id, sha256);
      const initial = await repo.save({
        id, filename: document.storage_path, mime_type: file.mimetype, original_name: file.originalname,
        sha256, data: blankData(), status: 'needs_review', source: 'extracting',
        issues: [{ field: 'extraction', reason: 'Email attachment received; extraction is starting.', severity: 'error' }],
        ledger_ref: null, email_attachment_key: key, document, created_at: now(), updated_at: now()
      });
      recordSaved = true;
      await repo.log(id, 'email_attachment_received', {
        mailboxId: metadata.mailboxId, messageId: metadata.messageId, attachmentId: metadata.attachmentId,
        filename: file.originalname, source: 'email'
      });
      const invoice = await extract(initial, file, null);
      return { stored: true, duplicateDelivery: false, invoice: await view(invoice) };
    } catch (error) {
      // A unique-key race is expected when n8n retries while another delivery is still saving.
      if (!recordSaved) {
        const prior = await repo.findByEmailAttachmentKey(key).catch(() => null);
        if (prior) {
          if (document) await storage.remove(document).catch(() => {});
          return { stored: true, duplicateDelivery: true, invoice: await view(prior) };
        }
        if (document) await storage.remove(document).catch(() => {});
      }
      throw error;
    } finally {
      if ((!preserveTempFile || !recordSaved) && fs.existsSync(file.path)) fs.unlinkSync(file.path);
    }
  };
}

export function emailAttachmentMetadataFromRequest(body) {
  return {
    mailboxId: body.mailbox || body.mailboxId,
    messageId: body.messageId,
    attachmentId: body.attachmentId,
    filename: body.filename,
    mimeType: body.mimeType
  };
}

export function registerEmailIngestionRoute(app, { route, fileField, upload, secret, intake, successStatus = 202 }) {
  app.post(route, createIngestionAuth(secret), upload.single(fileField), async (req, res) => {
    if (req.file && req.body.filename) req.file.originalname = String(req.body.filename).replace(/[\\/]/g, '_');
    if (req.file && req.body.mimeType) {
      if (!/^(application\/pdf|image\/(png|jpeg|webp))$/.test(req.body.mimeType)) {
        if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
        return res.status(400).json({ error: 'mimeType must be application/pdf, image/png, image/jpeg, or image/webp.' });
      }
      req.file.mimetype = req.body.mimeType;
    }
    const fileError = validateUploadedDocument(req.file);
    if (fileError) {
      if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
      return res.status(400).json({ error: fileError });
    }
    const result = await intake(req.file, emailAttachmentMetadataFromRequest(req.body));
    return res.status(result.duplicateDelivery ? 200 : successStatus).json(result);
  });
}
