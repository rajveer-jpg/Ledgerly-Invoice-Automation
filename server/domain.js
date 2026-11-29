export const documentTypes = ['supplier_invoice', 'receipt'];
export const paymentStatuses = ['paid', 'unpaid'];

export function currencyPrecision(currency) {
  if (!/^[A-Z]{3}$/.test(currency || '')) throw new RangeError('Currency must be a three-letter code.');
  return new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits;
}

export function toMinorUnits(value, currency) {
  if (value === null || value === undefined || value === '') return { value: null, reason: 'Amount is missing.' };
  const precision = currencyPrecision(currency);
  const raw = typeof value === 'number' ? String(value) : String(value).trim();
  const match = raw.match(/^(-?)(\d+)(?:\.(\d+))?$/);
  if (!match) return { value: null, reason: `Amount “${raw}” is not a supported decimal value.` };
  let fraction = match[3] || '';
  if (fraction.length > precision && /[^0]/.test(fraction.slice(precision))) {
    return { value: null, reason: `${currency} supports ${precision} decimal place${precision === 1 ? '' : 's'}; amount “${raw}” has extra precision.` };
  }
  fraction = fraction.slice(0, precision).padEnd(precision, '0');
  const digits = `${match[2]}${fraction}`.replace(/^0+(?=\d)/, '');
  const minor = BigInt(digits || '0') * (match[1] ? -1n : 1n);
  if (minor > BigInt(Number.MAX_SAFE_INTEGER) || minor < BigInt(Number.MIN_SAFE_INTEGER)) return { value: null, reason: 'Amount is too large to represent safely.' };
  return { value: Number(minor), reason: null };
}

export function fromMinorUnits(value, currency) {
  const precision = currencyPrecision(currency);
  const minor = typeof value === 'bigint' ? value : BigInt(value);
  const negative = minor < 0n;
  const absolute = negative ? -minor : minor;
  const scale = 10n ** BigInt(precision);
  const whole = absolute / scale;
  const fraction = precision ? `.${String(absolute % scale).padStart(precision, '0')}` : '';
  return `${negative ? '-' : ''}${whole}${fraction}`;
}

export function normalizeText(value) {
  return String(value || '').normalize('NFKD').replace(/\p{Diacritic}/gu, '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function accountingAmounts(data) {
  const net = toMinorUnits(data.netAmount, data.currency);
  const gross = toMinorUnits(data.grossAmount, data.currency);
  if (net.reason) throw new Error(`Net amount cannot be posted: ${net.reason}`);
  if (gross.reason) throw new Error(`Gross total cannot be posted: ${gross.reason}`);
  if (!Array.isArray(data.vatBreakdown) || !data.vatBreakdown.length) throw new Error('VAT breakdown cannot be posted.');
  let tax = 0n;
  for (const [index, line] of data.vatBreakdown.entries()) {
    if (line.tax === null || line.tax === undefined || line.tax === '') throw new Error(`VAT tax amount on line ${index + 1} is unknown and cannot be posted.`);
    const parsed = toMinorUnits(line.tax, data.currency);
    if (parsed.reason) throw new Error(`VAT tax amount on line ${index + 1} cannot be posted: ${parsed.reason}`);
    tax += BigInt(parsed.value);
  }
  if (tax > BigInt(Number.MAX_SAFE_INTEGER) || tax < BigInt(Number.MIN_SAFE_INTEGER)) throw new Error('Total tax is too large to represent safely.');
  return { netMinor: net.value, taxMinor: Number(tax), grossMinor: gross.value };
}

const signed = (minor, currency) => `${minor > 0n ? '+' : minor < 0n ? '−' : ''}${currency} ${fromMinorUnits(minor < 0n ? -minor : minor, currency)}`;
const formatted = (minor, currency) => `${currency} ${fromMinorUnits(minor, currency)}`;
const known = invoice => invoice.status !== 'rejected' && invoice.status !== 'duplicate';

export function validateInvoice(data, knownInvoices = []) {
  const issues = [];
  const add = (field, reason, severity = 'error', meta = {}) => issues.push({ field, reason, severity, ...meta });
  const currency = data.currency;
  try { currencyPrecision(currency); }
  catch (error) { add('currency', error.message); }

  if (!data.supplier?.trim()) add('supplier', 'Supplier name is missing.');
  if (!documentTypes.includes(data.documentType)) add('documentType', 'Document type is unknown. Choose supplier invoice or receipt after review.');
  if (data.documentType === 'supplier_invoice' && !data.invoiceNumber?.trim()) add('invoiceNumber', 'Supplier invoice number is missing.');
  if (data.invoiceNumber && !String(data.invoiceNumber).trim()) add('invoiceNumber', 'Invoice or receipt number is present but unreadable.');
  if (!data.date || Number.isNaN(Date.parse(data.date))) add('date', 'A valid invoice or receipt date is missing.');
  if (!['paid', 'unpaid'].includes(data.paymentStatus)) add('paymentStatus', 'Payment status is unclear. Confirm whether this receipt or invoice is paid or unpaid.');

  const minor = (field, value, { allowNegative = false } = {}) => {
    let parsed;
    try { parsed = toMinorUnits(value, currency); }
    catch (error) { add(field, error.message); return null; }
    if (parsed.reason) { add(field, `${fieldLabel(field)}: ${parsed.reason}`); return null; }
    if (!allowNegative && parsed.value < 0) { add(field, `${fieldLabel(field)} cannot be negative.`); return null; }
    return parsed.value;
  };
  const net = minor('netAmount', data.netAmount);
  const gross = minor('grossAmount', data.grossAmount);

  const vat = Array.isArray(data.vatBreakdown) ? data.vatBreakdown : [];
  if (!vat.length) add('vatBreakdown', 'VAT breakdown is missing. Enter a taxable base and tax amount, or a zero-rate tax line.');
  let baseTotal = 0n;
  let taxTotal = 0n;
  let taxUnknown = false;
  for (const [index, line] of vat.entries()) {
    const rateText = String(line.rate ?? '').trim();
    let rateScaled = null;
    let rateScale = 1n;
    if (!rateText) add(`vatBreakdown.${index}.rate`, `VAT rate on line ${index + 1} is missing or unreadable. Confirm it from the original.`);
    else if (!/^\d+(?:\.\d+)?$/.test(rateText)) add(`vatBreakdown.${index}.rate`, `VAT rate on line ${index + 1} is not a supported decimal value.`);
    else {
      const fraction = rateText.split('.')[1] || '';
      rateScale = 10n ** BigInt(fraction.length);
      rateScaled = BigInt(rateText.replace('.', ''));
    }
    const base = minor(`vatBreakdown.${index}.amount`, line.amount);
    if (base !== null) baseTotal += BigInt(base);
    if (line.tax === null || line.tax === undefined || line.tax === '') {
      taxUnknown = true;
      add(`vatBreakdown.${index}.tax`, `VAT tax amount on line ${index + 1} is unreadable. It remains unknown; gross reconciliation needs review.`);
    } else {
      const tax = minor(`vatBreakdown.${index}.tax`, line.tax);
      if (tax !== null) {
        taxTotal += BigInt(tax);
        if (base !== null && rateScaled !== null) {
          const denominator = 100n * rateScale;
          const numerator = BigInt(base) * rateScaled;
          const expectedTax = (numerator + denominator / 2n) / denominator;
          if (BigInt(tax) !== expectedTax) {
            const difference = BigInt(tax) - expectedTax;
            add(`vatBreakdown.${index}.tax`, `VAT tax on line ${index + 1} differs by ${signed(difference, currency)}: at ${rateText}% of ${formatted(BigInt(base), currency)}, expected ${formatted(expectedTax, currency)}, found ${formatted(BigInt(tax), currency)}.`, 'error', { difference: fromMinorUnits(difference, currency), expected: fromMinorUnits(expectedTax, currency) });
          }
        }
      }
    }
  }
  if (net !== null && vat.length && baseTotal !== BigInt(net)) {
    const difference = baseTotal - BigInt(net);
    add('vatBreakdown', `VAT taxable bases are off by ${signed(difference, currency)}: expected net ${formatted(net, currency)}, bases total ${formatted(baseTotal, currency)}.`, 'error', { difference: fromMinorUnits(difference, currency) });
  }

  let adjustmentGross = 0n;
  let adjustmentNet = 0n;
  const adjustments = Array.isArray(data.adjustments) ? data.adjustments : [];
  for (const [index, adjustment] of adjustments.entries()) {
    if (!['discount', 'charge'].includes(adjustment.type)) {
      add(`adjustments.${index}.type`, `Adjustment ${index + 1} must be a discount or charge.`);
      continue;
    }
    if (typeof adjustment.includedInNet !== 'boolean') {
      add(`adjustments.${index}.includedInNet`, `Adjustment “${adjustment.label || adjustment.type}” must say whether it is already included in net. Review to prevent counting it twice.`);
      continue;
    }
    const amount = minor(`adjustments.${index}.amount`, adjustment.amount);
    if (amount === null) continue;
    const signedAmount = adjustment.type === 'discount' ? -BigInt(amount) : BigInt(amount);
    if (adjustment.includedInNet) adjustmentNet += signedAmount;
    else adjustmentGross += signedAmount;
  }

  if (data.subtotalAmount !== null && data.subtotalAmount !== undefined && data.subtotalAmount !== '') {
    const subtotal = minor('subtotalAmount', data.subtotalAmount);
    if (subtotal !== null && adjustments.some(a => a.includedInNet === true)) {
      const derivedNet = BigInt(subtotal) + adjustmentNet;
      if (net !== null && derivedNet !== BigInt(net)) {
        const difference = BigInt(net) - derivedNet;
        add('netAmount', `Net amount is off by ${signed(difference, currency)} after included discounts and charges: expected ${formatted(derivedNet, currency)}, found ${formatted(net, currency)}.`, 'error', { difference: fromMinorUnits(difference, currency) });
      }
    }
  }

  if (!taxUnknown && net !== null && gross !== null) {
    const expected = BigInt(net) + taxTotal + adjustmentGross;
    if (BigInt(gross) !== expected) {
      const difference = BigInt(gross) - expected;
      add('grossAmount', `Gross total differs by ${signed(difference, currency)}: expected ${formatted(expected, currency)} (net ${formatted(net, currency)} + tax ${formatted(taxTotal, currency)}${adjustmentGross ? ` + external adjustments ${signed(adjustmentGross, currency)}` : ''}), found ${formatted(gross, currency)}.`, 'error', { difference: fromMinorUnits(difference, currency), expected: fromMinorUnits(expected, currency) });
    }
  } else if (taxUnknown) {
    add('grossAmount', 'Gross total cannot be reconciled because at least one VAT tax amount is unknown. No zero tax was assumed.');
  }

  const candidates = knownInvoices.filter(i => i.id !== data.id && known(i));
  const hardDuplicates = [];
  if (data.sha256) {
    const sameBytes = candidates.find(i => i.sha256 === data.sha256);
    if (sameBytes) hardDuplicates.push({ kind: 'identical_file', invoiceId: sameBytes.id, message: `Identical file bytes were already received as ${sameBytes.original_name || sameBytes.filename}.` });
  }
  if (data.supplier && data.invoiceNumber) {
    const supplierKey = normalizeText(data.supplier);
    const invoiceKey = normalizeText(data.invoiceNumber);
    const sameInvoice = candidates.find(i => normalizeText(i.data?.supplier) === supplierKey && normalizeText(i.data?.invoiceNumber) === invoiceKey);
    if (sameInvoice) hardDuplicates.push({ kind: 'supplier_invoice_number', invoiceId: sameInvoice.id, message: `Possible duplicate: ${sameInvoice.data.supplier} invoice ${sameInvoice.data.invoiceNumber} already exists, even though this file may differ.` });
  }
  for (const duplicate of hardDuplicates) add('duplicate', duplicate.message, 'error', { duplicateKind: duplicate.kind, duplicateInvoiceId: duplicate.invoiceId });

  const possibleMatch = data.documentType === 'receipt' && !data.invoiceNumber && net !== null && gross !== null && candidates.find(i => {
    if (i.data?.documentType !== 'receipt' || i.data?.invoiceNumber) return false;
    if (normalizeText(i.data?.supplier) !== normalizeText(data.supplier) || i.data?.date !== data.date || i.data?.currency !== currency) return false;
    const other = toMinorUnits(i.data?.grossAmount, currency);
    return other.value !== null && other.value === gross;
  });
  if (possibleMatch && !hardDuplicates.some(d => d.invoiceId === possibleMatch.id)) {
    add('duplicate', `Possible receipt match: ${possibleMatch.data.supplier} has a receipt for ${formatted(gross, currency)} on ${data.date}. Two genuine purchases can have the same amount; compare both documents before confirming.`, 'warning', { duplicateKind: 'receipt_amount_match', duplicateInvoiceId: possibleMatch.id });
  }

  const blockers = issues.filter(issue => issue.severity !== 'warning');
  const warnings = issues.filter(issue => issue.severity === 'warning');
  return { valid: blockers.length === 0, issues, blockers, warnings, duplicateOf: hardDuplicates[0]?.invoiceId || possibleMatch?.id || null, duplicateMatches: [...hardDuplicates, ...(possibleMatch && !hardDuplicates.some(d => d.invoiceId === possibleMatch.id) ? [{ kind: 'receipt_amount_match', invoiceId: possibleMatch.id }] : [])] };
}

function fieldLabel(field) {
  if (field === 'netAmount') return 'Net amount';
  if (field === 'grossAmount') return 'Gross total';
  if (field.startsWith('vatBreakdown')) return 'VAT amount';
  if (field.startsWith('adjustments')) return 'Adjustment';
  return field;
}
