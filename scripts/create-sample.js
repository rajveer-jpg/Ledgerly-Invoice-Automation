import fs from 'node:fs';
import crypto from 'node:crypto';

const samples = [
  {
    file: 'northstar-invoice-NS-2048.pdf', variation: '',
    data: { supplier: 'Northstar Paper Co.', invoiceNumber: 'NS-2048', date: '2026-03-14', currency: 'USD', documentType: 'supplier_invoice', paymentStatus: 'unpaid', netAmount: 120, vatBreakdown: [{ rate: 10, amount: 120, tax: 12 }], grossAmount: 132, adjustments: [] }
  },
  {
    file: 'northstar-invoice-NS-2048-different-file.pdf', variation: 'Duplicate fixture: print layout changed; transaction details are unchanged.',
    data: { supplier: 'NORTHSTAR PAPER CO', invoiceNumber: 'NS 2048', date: '2026-03-14', currency: 'USD', documentType: 'supplier_invoice', paymentStatus: 'unpaid', netAmount: 120, vatBreakdown: [{ rate: 10, amount: 120, tax: 12 }], grossAmount: 132, adjustments: [] }
  },
  {
    file: 'fictional-discounted-invoice.pdf', variation: '',
    data: { supplier: 'Juniper Office Supply', invoiceNumber: 'JOS-310', date: '2026-04-02', currency: 'USD', documentType: 'supplier_invoice', paymentStatus: 'unpaid', subtotalAmount: 100, netAmount: 90, vatBreakdown: [{ rate: 10, amount: 90, tax: 9 }], grossAmount: 99, adjustments: [{ type: 'discount', label: 'Trade discount', amount: 10, includedInNet: true }] }
  },
  {
    file: 'fictional-delivery-charge-invoice.pdf', variation: '',
    data: { supplier: 'Maple City Print', invoiceNumber: 'MCP-81', date: '2026-04-04', currency: 'USD', documentType: 'supplier_invoice', paymentStatus: 'unpaid', netAmount: 100, vatBreakdown: [{ rate: 10, amount: 100, tax: 10 }], grossAmount: 115, adjustments: [{ type: 'charge', label: 'Delivery charge', amount: 5, includedInNet: false }] }
  },
  {
    file: 'fictional-unreadable-tax-receipt.pdf', variation: '',
    data: { supplier: 'Blue Finch Cafe', invoiceNumber: '', date: '2026-04-07', currency: 'USD', documentType: 'receipt', paymentStatus: 'paid', netAmount: 20, vatBreakdown: [{ rate: 10, amount: 20, tax: null }], grossAmount: 22, adjustments: [] }
  },
  {
    file: 'fictional-wrong-total-invoice.pdf', variation: '',
    data: { supplier: 'Pinecone Hardware', invoiceNumber: 'PH-54', date: '2026-04-08', currency: 'USD', documentType: 'supplier_invoice', paymentStatus: 'unpaid', netAmount: 100, vatBreakdown: [{ rate: 10, amount: 100, tax: 10 }], grossAmount: 112, adjustments: [] }
  },
  {
    file: 'fictional-unclear-document.pdf', variation: '',
    data: { supplier: 'Cedar Lane Services', invoiceNumber: 'CL-9', date: '2026-04-09', currency: 'USD', documentType: 'credit_memo', paymentStatus: 'unclear', netAmount: 40, vatBreakdown: [{ rate: 0, amount: 40, tax: 0 }], grossAmount: 40, adjustments: [] }
  },
  {
    file: 'fictional-receipt-same-amount-a.pdf', variation: 'Card ending 1122 · Purchase A',
    data: { supplier: 'Market Street Grocery', invoiceNumber: '', date: '2026-04-10', currency: 'USD', documentType: 'receipt', paymentStatus: 'paid', netAmount: 25, vatBreakdown: [{ rate: 0, amount: 25, tax: 0 }], grossAmount: 25, adjustments: [] }
  },
  {
    file: 'fictional-receipt-same-amount-b.pdf', variation: 'Card ending 7788 · Purchase B',
    data: { supplier: 'Market Street Grocery', invoiceNumber: '', date: '2026-04-10', currency: 'USD', documentType: 'receipt', paymentStatus: 'paid', netAmount: 25, vatBreakdown: [{ rate: 0, amount: 25, tax: 0 }], grossAmount: 25, adjustments: [] }
  }
];

const pretty = (value, currency) => value === null || value === undefined ? 'UNREADABLE' : `${currency} ${Number(value).toFixed(2)}`;
function makePdf(sample) {
  const { data } = sample;
  const lines = [
    data.supplier.toUpperCase(), data.documentType === 'supplier_invoice' ? 'SUPPLIER INVOICE' : data.documentType.toUpperCase().replace('_', ' '),
    `Document number: ${data.invoiceNumber || 'NOT SHOWN'}`, `Date: ${data.date}`, `Payment status: ${data.paymentStatus.toUpperCase()}`,
    ...(data.subtotalAmount !== undefined ? [`Subtotal: ${pretty(data.subtotalAmount, data.currency)}`] : []),
    ...data.adjustments.map(a => `${a.type === 'discount' ? 'Discount' : 'Charge'} (${a.includedInNet ? 'included above' : 'separate'}): ${pretty(a.amount, data.currency)}`),
    ...data.vatBreakdown.map(v => `VAT ${v.rate}% · Taxable base ${pretty(v.amount, data.currency)} · Tax ${pretty(v.tax, data.currency)}`),
    `Net amount: ${pretty(data.netAmount, data.currency)}`, `TOTAL: ${pretty(data.grossAmount, data.currency)}`,
    sample.variation || 'Fictional training document · no real customer data'
  ];
  const esc = text => String(text).replaceAll('\\', '\\\\').replaceAll('(', '\\(').replaceAll(')', '\\)');
  const commands = ['BT', '/F1 15 Tf', '55 760 Td'];
  lines.forEach((line, index) => { if (index) commands.push('0 -38 Td'); commands.push(`${index === 0 ? 15 : 10} Tf`, `(${esc(line)}) Tj`); });
  commands.push('ET');
  const stream = commands.join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`
  ];
  let pdf = '%PDF-1.4\n%fictional-invoice-fixture\n';
  const offsets = [0];
  objects.forEach((object, index) => { offsets.push(Buffer.byteLength(pdf)); pdf += `${index + 1} 0 obj\n${object}\nendobj\n`; });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  offsets.slice(1).forEach(offset => { pdf += `${String(offset).padStart(10, '0')} 00000 n \n`; });
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'binary');
}

fs.mkdirSync('samples', { recursive: true });
const fixtures = {};
for (const sample of samples) {
  const file = makePdf(sample);
  fs.writeFileSync(`samples/${sample.file}`, file);
  fixtures[crypto.createHash('sha256').update(file).digest('hex')] = sample.data;
}
fs.writeFileSync('server/fixtures/invoices.json', JSON.stringify(fixtures, null, 2));
console.log(`Wrote ${samples.length} fictional PDFs and exact demo fixtures.`);
