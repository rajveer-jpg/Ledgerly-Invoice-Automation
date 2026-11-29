import test from 'node:test';
import assert from 'node:assert/strict';
import { validateInvoice, toMinorUnits, fromMinorUnits } from './domain.js';

const good = {
  supplier: 'Northstar Paper Co.', invoiceNumber: 'NS-2048', date: '2026-03-14', currency: 'USD',
  documentType: 'supplier_invoice', paymentStatus: 'unpaid', netAmount: 120,
  vatBreakdown: [{ rate: 10, amount: 120, tax: 12 }], grossAmount: 132, adjustments: []
};

test('accepts a balanced unpaid supplier invoice', () => {
  assert.equal(validateInvoice(good).valid, true);
});

test('uses integer minor units for decimal sums without floating point drift', () => {
  const invoice = { ...good, netAmount: '0.10', vatBreakdown: [{ rate: 200, amount: '0.10', tax: '0.20' }], grossAmount: '0.30' };
  assert.equal(validateInvoice(invoice).valid, true);
  assert.equal(toMinorUnits('0.10', 'USD').value, 10);
  assert.equal(fromMinorUnits(30, 'USD'), '0.30');
});

test('uses the currency-specific decimal precision for zero and three-place currencies', () => {
  assert.deepEqual(toMinorUnits('1234', 'JPY'), { value: 1234, reason: null });
  assert.deepEqual(toMinorUnits('1.234', 'KWD'), { value: 1234, reason: null });
  assert.match(toMinorUnits('1.001', 'JPY').reason, /supports 0 decimal places/);
});

test('reports exact gross difference and missing supplier fields', () => {
  const checked = validateInvoice({ ...good, supplier: '', grossAmount: 132.03 });
  assert(checked.issues.some(issue => issue.field === 'supplier' && issue.reason.includes('missing')));
  assert(checked.issues.some(issue => issue.field === 'grossAmount' && issue.reason.includes('differs by +USD 0.03')));
});

test('counts an included discount in net once, then leaves gross calculation alone', () => {
  const discounted = { ...good, subtotalAmount: 100, netAmount: 90, vatBreakdown: [{ rate: 10, amount: 90, tax: 9 }], grossAmount: 99, adjustments: [{ type: 'discount', label: 'Trade discount', amount: 10, includedInNet: true }] };
  assert.equal(validateInvoice(discounted).valid, true);
  const doubleCounted = validateInvoice({ ...discounted, grossAmount: 89 });
  assert(doubleCounted.issues.some(issue => issue.reason.includes('expected USD 99.00')));
});

test('applies a separate charge once when it is not included in net', () => {
  const charged = { ...good, netAmount: 100, vatBreakdown: [{ rate: 10, amount: 100, tax: 10 }], grossAmount: 115, adjustments: [{ type: 'charge', label: 'Delivery', amount: 5, includedInNet: false }] };
  assert.equal(validateInvoice(charged).valid, true);
  assert(validateInvoice({ ...charged, grossAmount: 120 }).issues.some(issue => issue.reason.includes('expected USD 115.00')));
});

test('does not assume an unreadable VAT amount is zero', () => {
  const checked = validateInvoice({ ...good, vatBreakdown: [{ rate: 10, amount: 120, tax: null }] });
  assert.equal(checked.valid, false);
  assert(checked.issues.some(issue => issue.field.endsWith('.tax') && issue.reason.includes('remains unknown')));
  assert(checked.issues.some(issue => issue.field === 'grossAmount' && issue.reason.includes('No zero tax was assumed')));
  assert(!checked.issues.some(issue => issue.reason.includes('Gross total is off by')));
});

test('reconciles each VAT amount against its rate and taxable base', () => {
  const wrongRateMath = validateInvoice({
    ...good,
    vatBreakdown: [{ rate: '10', amount: '120.00', tax: '11.99' }],
    grossAmount: '131.99'
  });
  const issue = wrongRateMath.issues.find(item => item.field === 'vatBreakdown.0.tax');
  assert.equal(wrongRateMath.valid, false);
  assert.equal(issue.difference, '-0.01');
  assert.match(issue.reason, /expected USD 12\.00, found USD 11\.99/);

  const roundedRate = validateInvoice({
    ...good,
    netAmount: '0.05',
    vatBreakdown: [{ rate: '10', amount: '0.05', tax: '0.01' }],
    grossAmount: '0.06'
  });
  assert.equal(roundedRate.valid, true);
});

test('marks unknown document types and unclear payment status for review', () => {
  const checked = validateInvoice({ ...good, documentType: 'unknown', paymentStatus: 'unclear' });
  assert(checked.issues.some(issue => issue.field === 'documentType'));
  assert(checked.issues.some(issue => issue.field === 'paymentStatus'));
});

test('allows receipt without a receipt number but requires invoice numbers on supplier invoices', () => {
  assert.equal(validateInvoice({ ...good, documentType: 'receipt', invoiceNumber: '' }).valid, true);
  assert(validateInvoice({ ...good, invoiceNumber: '' }).issues.some(issue => issue.field === 'invoiceNumber'));
});

test('flags byte-identical documents', () => {
  const current = { ...good, id: 'new', sha256: 'same-hash' };
  const previous = { ...good, id: 'old', sha256: 'same-hash', status: 'posted', original_name: 'previous.pdf' };
  const checked = validateInvoice(current, [previous]);
  assert(checked.issues.some(issue => issue.duplicateKind === 'identical_file' && issue.reason.includes('previous.pdf')));
});

test('detects normalized supplier and invoice-number duplicates across different files', () => {
  const current = { ...good, id: 'new', supplier: 'NORTHSTAR Paper Co', invoiceNumber: 'ns 2048', sha256: 'different' };
  const previous = { id: 'old', sha256: 'original', status: 'needs_review', data: good };
  const checked = validateInvoice(current, [previous]);
  assert(checked.issues.some(issue => issue.duplicateKind === 'supplier_invoice_number'));
});

test('flags equal receipt amount as a warning for human review, not proof of a duplicate', () => {
  const receipt = { ...good, id: 'new', documentType: 'receipt', invoiceNumber: '', paymentStatus: 'paid', sha256: 'r2' };
  const previous = { id: 'old', sha256: 'r1', status: 'posted', data: receipt };
  const checked = validateInvoice(receipt, [previous]);
  assert.equal(checked.valid, true);
  assert.equal(checked.warnings[0].duplicateKind, 'receipt_amount_match');
  assert(checked.warnings[0].reason.includes('Two genuine purchases can have the same amount'));
});

test('does not flag a rejected invoice as a duplicate match', () => {
  const checked = validateInvoice(good, [{ id: 'old', status: 'rejected', data: good }]);
  assert.equal(checked.duplicateMatches.length, 0);
});
