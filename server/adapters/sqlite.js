import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { validateInvoice, accountingAmounts, fromMinorUnits } from '../domain.js';

const dbPath = path.resolve(process.env.DATABASE_PATH || './data/invoices.sqlite');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
export const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
initializeSchema(db);
export const repo = createRepository(db);

export function initializeSchema(database) {
  database.pragma('foreign_keys = ON');
  database.exec(`CREATE TABLE IF NOT EXISTS invoices(
    id TEXT PRIMARY KEY, filename TEXT NOT NULL, mime_type TEXT NOT NULL, original_name TEXT NOT NULL,
    sha256 TEXT NOT NULL, data TEXT NOT NULL, status TEXT NOT NULL, source TEXT NOT NULL,
    issues TEXT NOT NULL DEFAULT '[]', ledger_ref TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    email_attachment_key TEXT
  );
  CREATE TABLE IF NOT EXISTS history(id INTEGER PRIMARY KEY AUTOINCREMENT, invoice_id TEXT NOT NULL, action TEXT NOT NULL, details TEXT NOT NULL, created_at TEXT NOT NULL, FOREIGN KEY(invoice_id) REFERENCES invoices(id));
  CREATE TABLE IF NOT EXISTS ledger(ref TEXT PRIMARY KEY, invoice_id TEXT UNIQUE NOT NULL, supplier TEXT NOT NULL, invoice_number TEXT NOT NULL, currency TEXT NOT NULL, net REAL NOT NULL, vat REAL NOT NULL, gross REAL NOT NULL, posted_at TEXT NOT NULL, net_minor INTEGER, vat_minor INTEGER, gross_minor INTEGER);`);
  const columns = new Set(database.pragma('table_info(invoices)').map(column => column.name));
  if (!columns.has('email_attachment_key')) database.exec('ALTER TABLE invoices ADD COLUMN email_attachment_key TEXT');
  database.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_invoice_email_attachment ON invoices(email_attachment_key) WHERE email_attachment_key IS NOT NULL AND email_attachment_key <> '';
    CREATE INDEX IF NOT EXISTS idx_invoice_created_at ON invoices(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_history_invoice_id ON history(invoice_id, id DESC);
  `);
  const ledgerColumns = new Set(database.pragma('table_info(ledger)').map(column => column.name));
  for (const column of ['net_minor', 'vat_minor', 'gross_minor']) if (!ledgerColumns.has(column)) database.exec(`ALTER TABLE ledger ADD COLUMN ${column} INTEGER`);
}

export function createRepository(database) {
  return {
    list() { return database.prepare('SELECT * FROM invoices ORDER BY created_at DESC').all().map(parse); },
    listWithHistory() {
      const invoices = this.list();
      if (!invoices.length) return [];
      const historyRows = [];
      for (let offset = 0; offset < invoices.length; offset += 500) {
        const ids = invoices.slice(offset, offset + 500).map(invoice => invoice.id);
        const placeholders = ids.map(() => '?').join(',');
        historyRows.push(...database.prepare(`SELECT * FROM history WHERE invoice_id IN (${placeholders}) ORDER BY id DESC`).all(...ids));
      }
      const byInvoice = new Map();
      for (const row of historyRows) {
        const entries = byInvoice.get(row.invoice_id) || [];
        entries.push({ ...row, details: JSON.parse(row.details) });
        byInvoice.set(row.invoice_id, entries);
      }
      return invoices.map(invoice => ({ ...invoice, history: byInvoice.get(invoice.id) || [] }));
    },
    get(id) { const row = database.prepare('SELECT * FROM invoices WHERE id=?').get(id); return row ? parse(row) : null; },
    findByEmailAttachmentKey(key) { if (!key) return null; const row = database.prepare('SELECT * FROM invoices WHERE email_attachment_key=?').get(key); return row ? parse(row) : null; },
    save(invoice) {
      database.prepare(`INSERT INTO invoices(id,filename,mime_type,original_name,sha256,data,status,source,issues,ledger_ref,created_at,updated_at,email_attachment_key)
        VALUES(@id,@filename,@mime_type,@original_name,@sha256,@data,@status,@source,@issues,@ledger_ref,@created_at,@updated_at,@email_attachment_key)
        ON CONFLICT(id) DO UPDATE SET data=excluded.data,status=excluded.status,source=excluded.source,issues=excluded.issues,ledger_ref=excluded.ledger_ref,updated_at=excluded.updated_at,email_attachment_key=COALESCE(excluded.email_attachment_key,invoices.email_attachment_key)`)
        .run({ ...invoice, data: JSON.stringify(invoice.data), issues: JSON.stringify(invoice.issues), ledger_ref: invoice.ledger_ref || null, email_attachment_key: invoice.email_attachment_key || null });
      return this.get(invoice.id);
    },
    log(id, action, details = {}) { database.prepare('INSERT INTO history(invoice_id,action,details,created_at) VALUES(?,?,?,?)').run(id, action, JSON.stringify(details), new Date().toISOString()); },
    history(id) { return database.prepare('SELECT * FROM history WHERE invoice_id=? ORDER BY id DESC').all(id).map(row => ({ ...row, details: JSON.parse(row.details) })); },
    ledger(id) { return database.prepare('SELECT * FROM ledger WHERE invoice_id=?').get(id) || null; },
    entries() { return database.prepare('SELECT * FROM ledger ORDER BY posted_at DESC').all(); },
    approve(id, confirmPossibleDuplicate = false) {
      const tx = database.transaction(() => {
        const invoice = this.get(id);
        if (!invoice) return { missing: true };
        if (invoice.status === 'posted') return { invoice, alreadyPosted: true };
        const check = validateInvoice({ ...invoice.data, id: invoice.id, sha256: invoice.sha256 }, this.list());
        if (!check.valid) return { invoice, check };
        if (check.warnings.length && !confirmPossibleDuplicate) return { invoice, check, confirmationRequired: true };
        const approved = this.save({ ...invoice, status: 'approved', issues: [], updated_at: new Date().toISOString() });
        this.log(id, 'approved', { confirmedPossibleDuplicate: check.warnings.length > 0 });
        return { invoice: approved, check };
      });
      return tx();
    },
    post(invoice) {
      const tx = database.transaction(() => {
        const old = database.prepare('SELECT * FROM ledger WHERE invoice_id=?').get(invoice.id);
        if (old) return old;
        const current = this.get(invoice.id);
        if (!current) throw new Error('Invoice no longer exists.');
        const validation = validateInvoice({ ...current.data, id: current.id, sha256: current.sha256 }, this.list());
        if (!validation.valid) throw new Error('Invoice no longer passes validation; review it again before posting.');
        const totals = accountingAmounts(current.data);
        const ref = `DEMO-${Date.now()}-${invoice.id.slice(0, 6)}`;
        database.prepare('INSERT INTO ledger(ref,invoice_id,supplier,invoice_number,currency,net,vat,gross,posted_at,net_minor,vat_minor,gross_minor) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
          .run(ref, invoice.id, current.data.supplier, current.data.invoiceNumber || '', current.data.currency, Number(fromMinorUnits(totals.netMinor, current.data.currency)), Number(fromMinorUnits(totals.taxMinor, current.data.currency)), Number(fromMinorUnits(totals.grossMinor, current.data.currency)), new Date().toISOString(), totals.netMinor, totals.taxMinor, totals.grossMinor);
        return database.prepare('SELECT * FROM ledger WHERE invoice_id=?').get(invoice.id);
      });
      return tx.immediate();
    }
  };
}

function parse(row) { return { ...row, data: JSON.parse(row.data), issues: JSON.parse(row.issues) }; }
