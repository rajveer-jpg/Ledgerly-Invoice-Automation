import { createClient } from '@supabase/supabase-js';
import fs from 'node:fs';
import { accountingAmounts, normalizeText, validateInvoice } from '../domain.js';

const unwrap = ({ data, error }) => { if (error) throw error; return data; };
const mapped = (row, document) => ({
  id: row.id,
  filename: document?.storage_path || '',
  mime_type: document?.mime_type || 'application/octet-stream',
  original_name: document?.original_name || 'invoice document',
  sha256: row.sha256,
  data: row.data,
  status: row.status,
  source: row.source,
  issues: row.issues || [],
  ledger_ref: row.ledger_ref,
  email_attachment_key: row.email_attachment_key,
  created_at: row.created_at,
  updated_at: row.updated_at,
  document
});

export function createSupabaseRuntime({ url, serverKey, bucket = 'invoice-originals' }) {
  if (!url || !serverKey) throw new Error('Supabase mode needs SUPABASE_URL and SUPABASE_SECRET_KEY in the backend environment.');
  const client = createClient(url, serverKey, { auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false } });

  const getDocument = async invoiceId => {
    const result = unwrap(await client.from('documents').select('*').eq('invoice_id', invoiceId).maybeSingle());
    return result || null;
  };
  const repo = {
    async list() {
      const rows = [];
      const pageSize = 500;
      for (let offset = 0; ; offset += pageSize) {
        const page = unwrap(await client.from('invoices').select('*').order('created_at', { ascending: false }).range(offset, offset + pageSize - 1));
        rows.push(...page);
        if (page.length < pageSize) break;
      }
      if (!rows.length) return [];
      const byInvoice = new Map();
      for (let offset = 0; offset < rows.length; offset += 500) {
        const ids = rows.slice(offset, offset + 500).map(row => row.id);
        const documents = unwrap(await client.from('documents').select('*').in('invoice_id', ids));
        for (const document of documents) byInvoice.set(document.invoice_id, document);
      }
      return rows.map(row => mapped(row, byInvoice.get(row.id)));
    },
    async listWithHistory() {
      const invoices = await this.list();
      const events = [];
      for (let offset = 0; offset < invoices.length; offset += 500) {
        const ids = invoices.slice(offset, offset + 500).map(invoice => invoice.id);
        if (!ids.length) continue;
        events.push(...unwrap(await client.from('review_events').select('*').in('invoice_id', ids).order('created_at', { ascending: false })));
      }
      const byInvoice = new Map();
      for (const event of events) {
        const entries = byInvoice.get(event.invoice_id) || [];
        entries.push(event);
        byInvoice.set(event.invoice_id, entries);
      }
      return invoices.map(invoice => ({ ...invoice, history: byInvoice.get(invoice.id) || [] }));
    },
    async get(id) {
      const row = unwrap(await client.from('invoices').select('*').eq('id', id).maybeSingle());
      return row ? mapped(row, await getDocument(id)) : null;
    },
    async findByEmailAttachmentKey(key) {
      if (!key) return null;
      const row = unwrap(await client.from('invoices').select('*').eq('email_attachment_key', key).maybeSingle());
      return row ? mapped(row, await getDocument(row.id)) : null;
    },
    async save(invoice) {
      const data = invoice.data || {};
      const row = unwrap(await client.from('invoices').upsert({
        id: invoice.id, data, status: invoice.status, source: invoice.source,
        issues: invoice.issues || [], sha256: invoice.sha256,
        supplier_key: normalizeText(data.supplier), invoice_number_key: normalizeText(data.invoiceNumber),
        email_attachment_key: invoice.email_attachment_key || null,
        ledger_ref: invoice.ledger_ref || null,
        created_at: invoice.created_at, updated_at: invoice.updated_at || new Date().toISOString()
      }, { onConflict: 'id' }).select().single());
      if (invoice.document) {
        unwrap(await client.from('documents').upsert({
          invoice_id: invoice.id, bucket_name: invoice.document.bucket_name || bucket,
          storage_path: invoice.document.storage_path, original_name: invoice.document.original_name,
          mime_type: invoice.document.mime_type, sha256: invoice.document.sha256
        }, { onConflict: 'invoice_id' }));
      }
      return mapped(row, invoice.document || await getDocument(invoice.id));
    },
    async log(id, action, details = {}, reviewerId = null) {
      unwrap(await client.from('review_events').insert({ invoice_id: id, reviewer_id: reviewerId, action, details }));
    },
    async recordExtraction(id, source, result) {
      unwrap(await client.from('extraction_results').insert({ invoice_id: id, source, result }));
    },
    async history(id) {
      return unwrap(await client.from('review_events').select('*').eq('invoice_id', id).order('created_at', { ascending: false }));
    },
    async ledger(id) {
      return unwrap(await client.from('demo_ledger').select('*').eq('invoice_id', id).maybeSingle());
    },
    async entries() {
      return unwrap(await client.from('demo_ledger').select('*').order('posted_at', { ascending: false }));
    },
    async approve(id, confirmPossibleDuplicate = false, reviewerId = null) {
      const invoice = await this.get(id);
      if (!invoice) return { missing: true };
      const check = validateInvoice({ ...invoice.data, id, sha256: invoice.sha256 }, await this.list());
      if (!check.valid) return { invoice, check };
      if (check.warnings.length && !confirmPossibleDuplicate) return { invoice, check, confirmationRequired: true };
      unwrap(await client.rpc('approve_invoice', { p_invoice_id: id, p_reviewer_id: reviewerId }));
      return { invoice: await this.get(id), check };
    },
    async post(invoice, reviewerId = null) {
      const current = await this.get(invoice.id);
      if (!current) throw new Error('Invoice no longer exists.');
      const check = validateInvoice({ ...current.data, id: current.id, sha256: current.sha256 }, await this.list());
      if (!check.valid) throw new Error('Invoice no longer passes validation; review it again before posting.');
      const totals = accountingAmounts(current.data);
      const result = unwrap(await client.rpc('post_approved_invoice', {
        p_invoice_id: current.id,
        p_net_minor: totals.netMinor,
        p_tax_minor: totals.taxMinor,
        p_gross_minor: totals.grossMinor,
        p_reviewer_id: reviewerId
      }));
      return { ...result, ref: result.ledger_ref };
    }
  };

  const storage = {
    async put(file, invoiceId, sha256) {
      const storagePath = `${invoiceId}/${file.filename}`;
      unwrap(await client.storage.from(bucket).upload(storagePath, fs.readFileSync(file.path), { contentType: file.mimetype, upsert: false }));
      return { bucket_name: bucket, storage_path: storagePath, original_name: file.originalname, mime_type: file.mimetype, sha256 };
    },
    async signedPreview(invoiceId, expiresIn = 60) {
      const document = await getDocument(invoiceId);
      if (!document) throw new Error('Original document not found.');
      const result = unwrap(await client.storage.from(document.bucket_name).createSignedUrl(document.storage_path, expiresIn));
      return { signedUrl: result.signedUrl, expiresIn };
    },
    async download(invoiceId) {
      const document = await getDocument(invoiceId);
      if (!document) throw new Error('Original document is unavailable for retry.');
      const result = unwrap(await client.storage.from(document.bucket_name).download(document.storage_path));
      return { buffer: Buffer.from(await result.arrayBuffer()), originalname: document.original_name, mimetype: document.mime_type, filename: document.storage_path };
    },
    async remove(document) {
      if (!document?.storage_path) return;
      unwrap(await client.storage.from(document.bucket_name || bucket).remove([document.storage_path]));
    }
  };

  return { client, repo, storage, bucket };
}

export function createReviewerMiddleware(client) {
  return async (req, res, next) => {
    const authorization = req.get('authorization') || '';
    const match = authorization.match(/^Bearer\s+(.+)$/i);
    if (!match) return res.status(401).json({ error: 'Sign in with an authorized reviewer account.' });
    try {
      const { data: { user }, error: authError } = await client.auth.getUser(match[1]);
      if (authError || !user) return res.status(401).json({ error: 'Access token is invalid or expired. Sign in again.' });
      const { data: membership, error: membershipError } = await client.from('reviewer_memberships')
        .select('user_id,role,active').eq('user_id', user.id).maybeSingle();
      if (membershipError) return res.status(503).json({ error: 'Reviewer membership could not be verified.' });
      if (!membership || !membership.active || !['reviewer', 'admin'].includes(membership.role)) {
        return res.status(403).json({ error: 'This account is not an active invoice reviewer.' });
      }
      req.reviewer = { id: user.id, email: user.email, role: membership.role };
      return next();
    } catch { return res.status(503).json({ error: 'Reviewer access could not be verified.' }); }
  };
}
