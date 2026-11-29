import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import multer from 'multer';
import { createEmailAttachmentIntake, createIngestionAuth, emailAttachmentKey, registerEmailIngestionRoute, validateUploadedDocument } from './email-intake.js';

function fakeRuntime() {
  const invoices = new Map();
  const uploads = [];
  const removed = [];
  const repo = {
    async findByEmailAttachmentKey(key) { return [...invoices.values()].find(item => item.email_attachment_key === key) || null; },
    async save(item) {
      if ([...invoices.values()].some(old => old.email_attachment_key === item.email_attachment_key && old.id !== item.id)) throw new Error('unique email attachment key');
      invoices.set(item.id, item);
      return item;
    },
    async log() {}
  };
  const storage = {
    async put(file, id) {
      uploads.push(id);
      return { storage_path: `${id}/${file.originalname}`, bucket_name: 'private' };
    },
    async remove(document) { removed.push(document.storage_path); }
  };
  return { invoices, uploads, removed, repo, storage };
}

async function tempFile(name, contents = 'pdf bytes') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ledgerly-email-'));
  const filename = path.join(directory, name);
  fs.writeFileSync(filename, contents);
  return { path: filename, originalname: name, mimetype: 'application/pdf', filename: name };
}

const metadata = (attachmentId) => ({ mailboxId: 'gmail:billing@example.test', messageId: 'gmail-message-1', attachmentId });

test('email attachment identity is stable and scoped to its mailbox', () => {
  const first = emailAttachmentKey(metadata('part-0'));
  assert.equal(first, emailAttachmentKey(metadata('part-0')));
  assert.notEqual(first, emailAttachmentKey({ ...metadata('part-0'), mailboxId: 'gmail:other@example.test' }));
  assert.notEqual(first, emailAttachmentKey(metadata('part-1')));
  assert.equal(emailAttachmentKey({ ...metadata('part-0'), attachmentId: '' }), null);
});

test('upload validation checks file signatures instead of trusting the MIME header', async () => {
  const pdf = await tempFile('invoice.pdf', '%PDF-1.7 fictional');
  const disguised = await tempFile('invoice.pdf', 'not actually a PDF');
  try {
    assert.equal(validateUploadedDocument(pdf), null);
    assert.match(validateUploadedDocument(disguised), /do not match/);
    assert.match(validateUploadedDocument(pdf, 'text/plain'), /Upload a PDF/);
  } finally {
    fs.rmSync(path.dirname(pdf.path), { recursive: true, force: true });
    fs.rmSync(path.dirname(disguised.path), { recursive: true, force: true });
  }
});

test('intake authentication requires the dedicated header secret and never reflects it', () => {
  const middleware = createIngestionAuth('local-secret-value');
  const response = () => ({ statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } });
  const run = headerValue => {
    const res = response(); let nextCalled = false;
    middleware({ get: name => name.toLowerCase() === 'x-ledgerly-ingest-secret' ? headerValue : '' }, res, () => { nextCalled = true; });
    return { res, nextCalled };
  };
  assert.equal(run('').res.statusCode, 401);
  const denied = run('wrong');
  assert.equal(denied.res.statusCode, 401);
  assert.doesNotMatch(JSON.stringify(denied.res.body), /local-secret-value/);
  assert.equal(run('local-secret-value').nextCalled, true);
  const unconfigured = response();
  createIngestionAuth('')({ get: () => 'anything' }, unconfigured, () => {});
  assert.equal(unconfigured.statusCode, 503);
});

test('exact n8n multipart upload to /api/invoices/ingest is machine-authenticated and health remains public', async t => {
  const app = express();
  app.get('/api/health', (req, res) => res.status(200).json({ ok: true, service: 'ledgerly-api' }));
  const upload = multer({
    storage: multer.memoryStorage(),
    fileFilter: (req, file, cb) => cb(null, /^(application\/pdf|image\/(png|jpeg|webp))$/.test(file.mimetype))
  });
  const stored = new Map();
  const calls = [];
  registerEmailIngestionRoute(app, {
    route: '/api/invoices/ingest', fileField: 'file', upload, secret: 'test-only-ingest-secret',
    intake: async (file, metadata) => {
      calls.push({ file, metadata });
      const key = emailAttachmentKey(metadata);
      if (stored.has(key)) return { stored: true, duplicateDelivery: true, invoice: stored.get(key) };
      const invoice = { id: 'invoice-test-1' };
      stored.set(key, invoice);
      return { stored: true, duplicateDelivery: false, invoice };
    }
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const health = await fetch(`${base}/api/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, service: 'ledgerly-api' });

  const makeUpload = () => {
    const form = new FormData();
    form.set('file', new Blob(['%PDF-1.4 test bytes'], { type: 'application/pdf' }), 'gmail-binary-name.pdf');
    form.set('messageId', 'gmail-message-123');
    form.set('attachmentId', 'attachment_0');
    form.set('filename', 'invoice-from-gmail.pdf');
    form.set('mimeType', 'application/pdf');
    form.set('mailbox', 'billing@example.test');
    return form;
  };
  const headers = { 'X-Ledgerly-Ingest-Secret': 'test-only-ingest-secret' };
  const accepted = await fetch(`${base}/api/invoices/ingest`, { method: 'POST', headers, body: makeUpload() });
  assert.equal(accepted.status, 202);
  assert.deepEqual((await accepted.json()).invoice, { id: 'invoice-test-1' });
  assert.equal(calls[0].file.fieldname, 'file');
  assert.equal(calls[0].file.originalname, 'invoice-from-gmail.pdf');
  assert.equal(calls[0].file.mimetype, 'application/pdf');
  assert.deepEqual(calls[0].metadata, { mailboxId: 'billing@example.test', messageId: 'gmail-message-123', attachmentId: 'attachment_0', filename: 'invoice-from-gmail.pdf', mimeType: 'application/pdf' });
  const repeated = await fetch(`${base}/api/invoices/ingest`, { method: 'POST', headers, body: makeUpload() });
  assert.equal(repeated.status, 200);
  assert.equal((await repeated.json()).invoice.id, 'invoice-test-1');
  assert.equal(stored.size, 1);
  const missing = await fetch(`${base}/api/invoices/ingest`, { method: 'POST' });
  assert.equal(missing.status, 401);
  const incorrect = await fetch(`${base}/api/invoices/ingest`, { method: 'POST', headers: { 'X-Ledgerly-Ingest-Secret': 'wrong-secret' } });
  assert.equal(incorrect.status, 401);
  const authorizationOnly = await fetch(`${base}/api/invoices/ingest`, { method: 'POST', headers: { Authorization: 'Bearer test-only-ingest-secret' } });
  assert.equal(authorizationOnly.status, 401);
});

test('re-delivery returns the existing invoice without storing or extracting again', async () => {
  const rt = fakeRuntime(); let extractionCalls = 0;
  const intake = createEmailAttachmentIntake({
    ...rt, view: async invoice => invoice, fileHash: () => 'sha256', now: () => '2026-11-29T00:00:00Z',
    extract: async invoice => { extractionCalls++; return invoice; }
  });
  const first = await intake(await tempFile('invoice.pdf'), metadata('part-0'));
  const duplicateFile = await tempFile('invoice.pdf');
  const second = await intake(duplicateFile, metadata('part-0'));
  assert.equal(first.stored, true);
  assert.equal(first.duplicateDelivery, false);
  assert.equal(second.duplicateDelivery, true);
  assert.equal(second.invoice.id, first.invoice.id);
  assert.equal(rt.uploads.length, 1);
  assert.equal(extractionCalls, 1);
  assert.equal(fs.existsSync(duplicateFile.path), false);
});

test('a failed attachment can retry while an earlier attachment remains one record', async () => {
  const rt = fakeRuntime(); let failOnce = true;
  const basePut = rt.storage.put;
  rt.storage.put = async (file, id, sha) => {
    if (file.originalname === 'second.pdf' && failOnce) { failOnce = false; throw new Error('temporary storage failure'); }
    return basePut(file, id, sha);
  };
  const intake = createEmailAttachmentIntake({
    ...rt, view: async invoice => invoice, fileHash: file => fs.readFileSync(file).toString(), now: () => '2026-11-29T00:00:00Z',
    extract: async invoice => invoice
  });
  const first = await intake(await tempFile('first.pdf'), metadata('part-0'));
  const alreadySaved = await intake(await tempFile('first.pdf'), metadata('part-0'));
  await assert.rejects(intake(await tempFile('second.pdf'), metadata('part-1')), /temporary storage failure/);
  const retried = await intake(await tempFile('second.pdf'), metadata('part-1'));
  assert.equal(alreadySaved.invoice.id, first.invoice.id);
  assert.equal(retried.duplicateDelivery, false);
  assert.equal(rt.invoices.size, 2);
  assert.equal(rt.uploads.length, 2);
});

test('successful SQLite demo intake preserves the file used for local preview', async () => {
  const rt = fakeRuntime();
  const intake = createEmailAttachmentIntake({
    ...rt, view: async invoice => invoice, fileHash: () => 'sha256', now: () => '2026-11-29T00:00:00Z',
    preserveTempFile: true, extract: async invoice => invoice
  });
  const file = await tempFile('demo.pdf');
  await intake(file, metadata('demo-part'));
  assert.equal(fs.existsSync(file.path), true);
  fs.unlinkSync(file.path);
  fs.rmdirSync(path.dirname(file.path));
});
