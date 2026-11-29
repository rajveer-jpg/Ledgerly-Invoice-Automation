import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'invoice-agent-smoke-'));
const samplePath = filename => path.join(root, 'samples', filename);
const assert = (condition, message) => { if (!condition) throw new Error(message); };
const port = await new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.once('error', reject);
  probe.listen(0, '127.0.0.1', () => { const chosen = probe.address().port; probe.close(() => resolve(chosen)); });
});
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, [path.join(root, 'server', 'index.js')], {
  cwd: root,
  env: { ...process.env, PORT: String(port), DATABASE_PATH: path.join(temp, 'smoke.sqlite'), UPLOAD_DIR: path.join(temp, 'uploads'), PERSISTENCE_MODE: 'demo', EXTRACTION_PROVIDER: 'demo', DEMO_MODE: 'true' },
  stdio: 'ignore', windowsHide: true
});

async function waitForServer() {
  for (let attempt = 0; attempt < 80; attempt++) {
    if (child.exitCode !== null) throw new Error(`Smoke API exited early (${child.exitCode}).`);
    try { const response = await fetch(`${base}/api/health`); if (response.ok) return response.json(); }
    catch { /* The server may still be starting; retry until the bounded wait ends. */ }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Temporary smoke API did not start.');
}
const upload = async (filename, emailAttachmentKey) => {
  const form = new FormData();
  form.append('document', new Blob([fs.readFileSync(samplePath(filename))], { type: 'application/pdf' }), filename);
  if (emailAttachmentKey) form.append('emailAttachmentKey', emailAttachmentKey);
  const response = await fetch(`${base}/api/invoices`, { method: 'POST', body: form });
  const result = await response.json();
  if (!response.ok) throw new Error(`${filename}: ${result.error || response.status}`);
  return result;
};
const postAction = (id, action, body = {}) => fetch(`${base}/api/invoices/${id}/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

try {
  const health = await waitForServer();
  assert(health.ok && health.mode === 'demo', 'Demo API is not available.');
  const malformed = await fetch(`${base}/api/invoices/test/approve`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' });
  const malformedBody = await malformed.json();
  assert(malformed.status === 400 && malformed.headers.get('x-request-id') === malformedBody.requestId, 'Client errors should include a matching request ID.');
  const baseline = await upload('northstar-invoice-NS-2048.pdf');
  assert(baseline.source === 'demo-fixture' && baseline.issues.length === 0, `Baseline fixture did not match or validate: ${baseline.source} ${JSON.stringify(baseline.issues)}`);
  assert(baseline.data.supplier === 'Northstar Paper Co.' && baseline.data.paymentStatus === 'unpaid', 'Unpaid supplier invoice fields are incorrect.');
  const approved = await postAction(baseline.id, 'approve');
  assert(approved.ok, 'Baseline invoice could not be approved.');
  const posts = await Promise.all([postAction(baseline.id, 'post'), postAction(baseline.id, 'post')]);
  const posted = await Promise.all(posts.map(response => response.json()));
  assert(posts.every(response => response.ok) && posted[0].ledger_ref === posted[1].ledger_ref, 'Concurrent posting was not idempotent.');

  const byteDuplicate = await upload('northstar-invoice-NS-2048.pdf');
  assert(byteDuplicate.issues.some(issue => issue.duplicateKind === 'identical_file'), 'Identical file bytes were not detected.');
  const numberDuplicate = await upload('northstar-invoice-NS-2048-different-file.pdf');
  assert(numberDuplicate.issues.some(issue => issue.duplicateKind === 'supplier_invoice_number'), 'Normalized supplier and invoice number were not detected.');

  const discounted = await upload('fictional-discounted-invoice.pdf');
  assert(discounted.issues.length === 0 && discounted.data.grossAmount === 99, 'Included discount did not reconcile exactly once.');
  const charge = await upload('fictional-delivery-charge-invoice.pdf');
  assert(charge.issues.length === 0 && charge.data.grossAmount === 115, 'Separate charge did not reconcile exactly once.');
  const unreadable = await upload('fictional-unreadable-tax-receipt.pdf');
  assert(unreadable.data.vatBreakdown[0].tax === null && unreadable.issues.some(issue => issue.reason.includes('remains unknown')), 'Unreadable tax was not preserved as unknown.');
  const wrongTotal = await upload('fictional-wrong-total-invoice.pdf');
  assert(wrongTotal.issues.some(issue => issue.reason.includes('differs by +USD 2.00')), 'Gross difference was not reported exactly.');
  const unclear = await upload('fictional-unclear-document.pdf');
  assert(unclear.issues.some(issue => issue.field === 'documentType') && unclear.issues.some(issue => issue.field === 'paymentStatus'), 'Unknown type or payment status was not sent to review.');

  await upload('fictional-receipt-same-amount-a.pdf');
  const possibleReceipt = await upload('fictional-receipt-same-amount-b.pdf');
  assert(possibleReceipt.issues.some(issue => issue.severity === 'warning' && issue.duplicateKind === 'receipt_amount_match'), 'Possible equal-amount receipt was not flagged.');
  const blocked = await postAction(possibleReceipt.id, 'approve');
  assert(blocked.status === 409, 'Possible receipt match was approved without confirmation.');
  const confirmed = await postAction(possibleReceipt.id, 'approve', { confirmPossibleDuplicate: true });
  assert(confirmed.ok, 'Separate-purchase confirmation did not allow approval.');

  const emailKey = `smoke-${Date.now()}:attachment-1`;
  const delivered = await upload('northstar-invoice-NS-2048.pdf', emailKey);
  const repeated = await upload('northstar-invoice-NS-2048.pdf', emailKey);
  assert(delivered.id === repeated.id && repeated.duplicateDelivery, 'Email attachment retry created a second invoice.');
  const entries = await fetch(`${base}/api/ledger`).then(response => response.json());
  assert(entries.filter(entry => entry.invoice_id === baseline.id).length === 1, 'Concurrent posting created multiple ledger rows.');

  console.log(JSON.stringify({ health, fixture: baseline.data.supplier, duplicateChecks: ['identical bytes', 'normalized invoice number', 'email attachment'], currencyAndAdjustmentCases: ['included discount', 'separate charge', 'unreadable tax', 'exact difference'], receiptConfirmation: 'required', concurrentLedgerPosting: 'one reference' }, null, 2));
} finally {
  if (child.exitCode === null) child.kill();
  await new Promise(resolve => child.exitCode !== null ? resolve() : child.once('exit', resolve));
  fs.rmSync(temp, { recursive: true, force: true });
}
