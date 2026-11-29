import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { initializeSchema, createRepository } from './sqlite.js';

function setup() {
  const database = new Database(':memory:');
  initializeSchema(database);
  return { database, repo: createRepository(database) };
}
function invoice(id, emailKey = null) {
  return {
    id, filename: `${id}.pdf`, mime_type: 'application/pdf', original_name: `${id}.pdf`, sha256: `hash-${id}`,
    data: { supplier: 'Northstar Paper Co.', invoiceNumber: id, date: '2026-03-14', currency: 'USD', documentType: 'supplier_invoice', paymentStatus: 'unpaid', netAmount: 120, vatBreakdown: [{ rate: 10, amount: 120, tax: 12 }], grossAmount: 132, adjustments: [] },
    status: 'approved', source: 'demo-fixture', issues: [], ledger_ref: null, email_attachment_key: emailKey, created_at: new Date().toISOString(), updated_at: new Date().toISOString()
  };
}

test('a repeated email attachment key is protected by a unique database index', () => {
  const { database, repo } = setup();
  repo.save(invoice('first', 'message-attachment-hash'));
  assert.equal(repo.findByEmailAttachmentKey('message-attachment-hash').id, 'first');
  assert.throws(() => repo.save(invoice('second', 'message-attachment-hash')), /UNIQUE constraint failed/);
  database.close();
});

test('invoice queue history is loaded in a batch and ordered newest first', () => {
  const { database, repo } = setup();
  const candidate = invoice('with-history');
  repo.save(candidate);
  repo.log(candidate.id, 'uploaded', { sequence: 1 });
  repo.log(candidate.id, 'edited', { sequence: 2 });
  const result = repo.listWithHistory();
  assert.deepEqual(result[0].history.map(event => event.action), ['edited', 'uploaded']);
  assert.deepEqual(result[0].history[0].details, { sequence: 2 });
  assert.equal(database.pragma('foreign_keys', { simple: true }), 1);
  database.close();
});

test('approval rechecks duplicate supplier invoice numbers inside its transaction', () => {
  const { database, repo } = setup();
  const prior = invoice('NS-2048'); prior.status = 'posted'; repo.save(prior);
  const second = invoice('NS-2048-copy'); second.data.invoiceNumber = 'NS 2048'; second.status = 'needs_review'; repo.save(second);
  const result = repo.approve(second.id);
  assert.equal(result.check.valid, false);
  assert(result.check.issues.some(issue => issue.duplicateKind === 'supplier_invoice_number'));
  database.close();
});

test('posting refuses an invoice with unknown tax', () => {
  const { database, repo } = setup();
  const candidate = invoice('unknown-tax'); candidate.data.vatBreakdown[0].tax = null; repo.save(candidate);
  assert.throws(() => repo.post(candidate), /no longer passes validation/);
  assert.equal(database.prepare('SELECT COUNT(*) count FROM ledger').get().count, 0);
  database.close();
});

test('concurrent posting attempts return the same ledger entry and create only one row', async () => {
  const { database, repo } = setup();
  const candidate = invoice('NS-2048');
  repo.save(candidate);
  const [a, b, c] = await Promise.all([Promise.resolve().then(() => repo.post(candidate)), Promise.resolve().then(() => repo.post(candidate)), Promise.resolve().then(() => repo.post(candidate))]);
  assert.equal(a.ref, b.ref);
  assert.equal(b.ref, c.ref);
  assert.equal(database.prepare('SELECT COUNT(*) count FROM ledger WHERE invoice_id=?').get(candidate.id).count, 1);
  const exact = repo.ledger(candidate.id);
  assert.deepEqual([exact.net_minor, exact.vat_minor, exact.gross_minor], [12000, 1200, 13200]);
  database.close();
});

test('possible receipt match requires explicit human confirmation before approval', () => {
  const { database, repo } = setup();
  const receiptData = { supplier: 'Corner Shop', invoiceNumber: '', date: '2026-03-14', currency: 'USD', documentType: 'receipt', paymentStatus: 'paid', netAmount: 10, vatBreakdown: [{ rate: 0, amount: 10, tax: 0 }], grossAmount: 10, adjustments: [] };
  const first = invoice('receipt-a'); first.data = receiptData; first.status = 'posted'; repo.save(first);
  const second = invoice('receipt-b'); second.data = receiptData; second.status = 'needs_review'; repo.save(second);
  const blocked = repo.approve(second.id, false);
  assert.equal(blocked.confirmationRequired, true);
  const confirmed = repo.approve(second.id, true);
  assert.equal(confirmed.invoice.status, 'approved');
  database.close();
});
