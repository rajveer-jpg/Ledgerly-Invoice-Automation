import { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createClient } from '@supabase/supabase-js';
import './style.css';

const supabase = import.meta.env.VITE_SUPABASE_URL && import.meta.env.VITE_SUPABASE_ANON_KEY
  ? createClient(import.meta.env.VITE_SUPABASE_URL, import.meta.env.VITE_SUPABASE_ANON_KEY)
  : null;

const validCurrency = value => /^[A-Z]{3}$/.test(value || '') ? value : 'USD';
const minorToAmount = (value, currency) => Number(value) / (10 ** new Intl.NumberFormat('en', { style: 'currency', currency: validCurrency(currency) }).resolvedOptions().maximumFractionDigits);
const money = (value, currency = 'USD') => value === null || value === undefined || value === ''
  ? '—'
  : Number(value).toLocaleString('en-US', { style: 'currency', currency: validCurrency(currency) });
const date = value => value ? new Date(`${value}T00:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '—';
function App() {
  const [invoices, setInvoices] = useState([]);
  const [selected, setSelected] = useState(null);
  const [ledger, setLedger] = useState([]);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState('');
  const [receiptMatchConfirmed, setReceiptMatchConfirmed] = useState(false);
  const [mode, setMode] = useState('loading');
  const [extractionProvider, setExtractionProvider] = useState('demo');
  const [session, setSession] = useState(null);
  const [authEmail, setAuthEmail] = useState('');
  const [authPassword, setAuthPassword] = useState('');
  const [authError, setAuthError] = useState('');
  const [previewUrl, setPreviewUrl] = useState('');
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState('');
  const selectedIdRef = useRef(null);
  const [activeView, setActiveView] = useState('overview');
  const uploadInput = useRef(null);

  const apiFetch = useCallback((url, options = {}) => {
    const headers = new Headers(options.headers || {});
    if (mode === 'supabase' && session?.access_token) headers.set('Authorization', `Bearer ${session.access_token}`);
    return fetch(url, { ...options, headers });
  }, [mode, session?.access_token]);

  const refresh = useCallback(async id => {
    const [allInvoices, entries] = await Promise.all([
      apiFetch('/api/invoices').then(async response => { const data = await response.json(); if (!response.ok) throw new Error(data.error || 'Could not load invoices.'); return data; }),
      apiFetch('/api/ledger').then(async response => { const data = await response.json(); if (!response.ok) throw new Error(data.error || 'Could not load ledger.'); return data; })
    ]);
    setInvoices(allInvoices);
    setLedger(entries);
    setSelected(allInvoices.find(invoice => invoice.id === id) || allInvoices[0] || null);
    setAuthError('');
  }, [apiFetch]);
  useEffect(() => {
    fetch('/api/health').then(response => response.json()).then(data => { setMode(data.mode === 'supabase' ? 'supabase' : 'demo'); setExtractionProvider(data.extractionProvider || 'demo'); }).catch(error => setAuthError(error.message));
    if (!supabase) return undefined;
    const { data: listener } = supabase.auth.onAuthStateChange((event, nextSession) => setSession(nextSession));
    supabase.auth.getSession().then(({ data }) => setSession(data.session));
    return () => listener.subscription.unsubscribe();
  }, []);
  useEffect(() => {
    if (mode === 'demo') refresh().catch(error => setAuthError(error.message));
    else if (mode === 'supabase' && session) refresh().catch(error => { setInvoices([]); setSelected(null); setLedger([]); setAuthError(error.message); });
    else if (mode === 'supabase') { setInvoices([]); setSelected(null); setLedger([]); }
  }, [mode, session, session?.access_token, refresh]);
  useEffect(() => { setReceiptMatchConfirmed(false); }, [selected?.id]);
  useEffect(() => { selectedIdRef.current = selected?.id || null; }, [selected?.id]);

  const signIn = async event => {
    event.preventDefault(); setAuthError('');
    if (!supabase) { setAuthError('VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY are required in the browser environment.'); return; }
    const { error } = await supabase.auth.signInWithPassword({ email: authEmail, password: authPassword });
    if (error) setAuthError(error.message);
  };
  const signOut = async () => { await supabase?.auth.signOut(); setSession(null); setInvoices([]); setSelected(null); };
  const loadPreview = useCallback(async (invoiceId = selected?.id) => {
    if (!invoiceId) return;
    setPreviewLoading(true);
    setPreviewError('');
    try {
      const response = await apiFetch(`/api/invoices/${invoiceId}/preview`);
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Private preview could not be created.');
      if (selectedIdRef.current === invoiceId) setPreviewUrl(result.signedUrl);
    } catch (error) {
      if (selectedIdRef.current === invoiceId) setPreviewError(error.message);
    } finally { if (selectedIdRef.current === invoiceId) setPreviewLoading(false); }
  }, [apiFetch, selected?.id]);
  useEffect(() => {
    setPreviewUrl('');
    setPreviewError('');
    if (mode === 'supabase' && session?.access_token && selected?.id) loadPreview(selected.id);
  }, [selected?.id, mode, session?.access_token, loadPreview]);

  const flash = message => { setToast(message); setTimeout(() => setToast(''), 3500); };
  const act = async (action, body = {}) => {
    if (!selected) return;
    setBusy(true);
    try {
      const response = await apiFetch(`/api/invoices/${selected.id}/${action}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      });
      const result = await response.json();
      if (!response.ok) {
        if (result.issues) await refresh(selected.id);
        throw new Error(result.error || 'Action failed.');
      }
      await refresh(selected.id);
      flash(action === 'post' ? `Posted to ledger · ${result.ledger_ref}` : action === 'approve' ? 'Invoice approved.' : `Invoice ${action}d.`);
    } catch (error) { flash(error.message); }
    finally { setBusy(false); }
  };
  const upload = async file => {
    if (!file) return;
    const form = new FormData(); form.append('document', file);
    setBusy(true);
    try {
      const response = await apiFetch('/api/invoices', { method: 'POST', body: form });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Upload failed.');
      await refresh(result.id);
      setActiveView('review');
      flash(result.source === 'demo-fixture' ? 'Exact demo fixture matched. Review the fields.' : result.source === 'live-nvidia' ? 'Live NVIDIA extraction completed. Review every field before approval.' : result.issues?.[0]?.reason || 'Unknown document: live extraction is needed.');
    } catch (error) { flash(error.message); }
    finally { setBusy(false); }
  };
  const retryExtraction = async () => {
    if (!selected) return;
    setBusy(true);
    try {
      const response = await apiFetch(`/api/invoices/${selected.id}/retry-extraction`, { method: 'POST' });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Extraction retry failed.');
      await refresh(selected.id);
      flash(result.source === 'live-nvidia' ? 'Live NVIDIA extraction completed. Compare it with the original.' : result.issues?.[0]?.reason || 'Extraction needs review.');
    } catch (error) { flash(error.message); }
    finally { setBusy(false); }
  };
  const edit = (key, value) => setSelected(current => ({ ...current, data: { ...current.data, [key]: value } }));
  const editVat = (index, key, value) => {
    const rows = [...(selected.data.vatBreakdown || [])];
    rows[index] = { ...rows[index], [key]: value };
    edit('vatBreakdown', rows);
  };
  const save = async () => {
    setBusy(true);
    try {
      const response = await apiFetch(`/api/invoices/${selected.id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(selected.data)
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Could not save corrections.');
      await refresh(selected.id); flash('Corrections saved and validation rerun.');
    } catch (error) { flash(error.message); }
    finally { setBusy(false); }
  };

  const data = selected?.data || {};
  selectedIdRef.current = selected?.id || null;
  const vatRows = data.vatBreakdown || [];
  const taxUnknown = vatRows.some(line => line.tax === null || line.tax === undefined || line.tax === '');
  const vatTotal = taxUnknown ? null : vatRows.reduce((total, line) => total + Number(line.tax), 0);
  const issues = selected?.issues || [];
  const hasReceiptWarning = issues.some(issue => issue.severity === 'warning' && issue.duplicateKind === 'receipt_amount_match');
  const queueByCurrency = invoices.filter(invoice => invoice.status === 'needs_review').reduce((totals, invoice) => {
    const currency = /^[A-Z]{3}$/.test(invoice.data.currency || '') ? invoice.data.currency : '';
    totals[currency] = (totals[currency] || 0) + Number(invoice.data.grossAmount || 0);
    return totals;
  }, {});
  const queueValue = Object.entries(queueByCurrency).map(([currency, value]) => currency ? money(value, currency) : 'Unknown currency ' + value.toFixed(2)).join(' / ') || money(0, 'USD');
  const currentMonth = new Date().toISOString().slice(0, 7);
  const postedThisMonth = ledger.filter(entry => String(entry.posted_at || '').slice(0, 7) === currentMonth).length;
  const openUpload = () => uploadInput.current?.click();
  const navigate = view => {
    setActiveView(view);
    requestAnimationFrame(() => document.getElementById(view === 'ledger' ? 'ledger-view' : view === 'review' ? 'review-workspace' : 'page-heading')?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  };
  const fieldMessage = field => {
    const issue = issues.find(item => item.field === field);
    return issue ? <small className="field-issue">{issue.reason}</small> : null;
  };

  if (mode === 'loading') return <div className="auth-page"><div className="auth-card">Loading invoice workspace…</div></div>;
  if (mode === 'supabase' && !session) return <div className="auth-page"><form className="auth-card" onSubmit={signIn}>
    <div className="brand auth-brand"><img className="brand-logo" src="/ledgerly-mark.svg" alt="Ledgerly"/></div><span className="auth-kicker">PRIVATE REVIEW WORKSPACE</span><h1>Reviewer sign in</h1>
    <p>Sign in with the reviewer account created for your Supabase project.</p>
    <label>Email<input type="email" autoComplete="username" value={authEmail} onChange={event => setAuthEmail(event.target.value)} required/></label>
    <label>Password<input type="password" autoComplete="current-password" value={authPassword} onChange={event => setAuthPassword(event.target.value)} required/></label>
    {authError && <div className="warning">{authError}</div>}
    <button className="button primary auth-submit" type="submit">Sign in securely</button>
    {!supabase && <small>Set the two VITE_SUPABASE browser variables in your local .env file.</small>}
  </form></div>;

  return <div className="app">
    <header className="topbar">
      <a className="brand" href="#overview" aria-label="Ledgerly home" onClick={event => { event.preventDefault(); navigate('overview'); }}><img className="brand-logo" src="/ledgerly-mark.svg" alt="Ledgerly"/></a>
      <nav className="main-nav" aria-label="Main navigation"><button className={activeView === 'overview' ? 'active' : ''} onClick={() => navigate('overview')}>Overview</button><button className={activeView === 'review' ? 'active' : ''} onClick={() => navigate('review')}>Review queue <span>{invoices.filter(invoice => invoice.status === 'needs_review').length}</span></button><button className={activeView === 'ledger' ? 'active' : ''} onClick={() => navigate('ledger')}>Ledger</button></nav>
      <div className="topright"><span className="mode" aria-label={mode === 'supabase' ? `Supabase connected${extractionProvider === 'nvidia' ? ', NVIDIA extraction' : ''}` : 'Demo mode'} title={mode === 'supabase' ? `Supabase connected${extractionProvider === 'nvidia' ? ' · NVIDIA extraction' : ''}` : 'Demo mode'}>{mode === 'supabase' ? <span className="provider-logos">
        <svg className="provider-logo supabase-logo" viewBox="0 0 24 24" role="img" aria-label="Supabase"><path d="M21.362 9.354H12V.396a.396.396 0 0 0-.716-.233L2.203 12.424l-.401.562a1.04 1.04 0 0 0 .836 1.659H12v8.959a.396.396 0 0 0 .716.233l9.081-12.261.401-.562a1.04 1.04 0 0 0-.836-1.66z" fill="currentColor"/></svg>
        {extractionProvider === 'nvidia' && <svg className="provider-logo nvidia-logo" viewBox="0 0 24 24" role="img" aria-label="NVIDIA"><path d="M8.948 8.798v-1.43a7 7 0 0 1 .424-.018c3.922-.124 6.493 3.374 6.493 3.374s-2.774 3.851-5.75 3.851a3.7 3.7 0 0 1-1.158-.185v-4.346c1.528.185 1.837.857 2.747 2.385l2.04-1.714s-1.492-1.952-4-1.952a6 6 0 0 0-.796.035m0-4.735v2.138l.424-.027c5.45-.185 9.01 4.47 9.01 4.47s-4.08 4.964-8.33 4.964a6.5 6.5 0 0 1-1.095-.097v1.325c.3.035.61.062.91.062c3.957 0 6.82-2.023 9.593-4.408c.459.371 2.34 1.263 2.73 1.652c-2.633 2.208-8.772 3.984-12.253 3.984c-.335 0-.653-.018-.971-.053v1.864H24V4.063zm0 10.326v1.131c-3.657-.654-4.673-4.46-4.673-4.46s1.758-1.944 4.673-2.262v1.237H8.94c-1.528-.186-2.73 1.245-2.73 1.245s.68 2.412 2.739 3.11M2.456 10.9s2.164-3.197 6.5-3.533V6.201C4.153 6.59 0 10.653 0 10.653s2.35 6.802 8.948 7.42v-1.237c-4.84-.6-6.492-5.936-6.492-5.936" fill="currentColor"/></svg>}
      </span> : <span>DEMO MODE</span>}</span>{mode === 'supabase' && <button className="textbutton" onClick={signOut}>Sign out</button>}
        <input ref={uploadInput} id="file" className="file-picker" type="file" accept="application/pdf,image/png,image/jpeg,image/webp" onChange={event => { upload(event.target.files?.[0]); event.target.value = ''; }}/><button className="button primary upload" onClick={openUpload} disabled={busy}>＋ Upload invoice</button>
      </div>
    </header>
    <main className="shell">
      {authError && <div className="warning access-warning">{authError}</div>}
      <div className="heading" id="page-heading">
        <div><div className="eyebrow">LEDGERLY <span>/</span> INVOICE OPERATIONS</div><h1><strong>Invoice</strong> <em>workspace</em></h1><p className="sub">Review documents, resolve discrepancies, and keep the ledger current.</p></div>

      </div>
      <div className="stats">
        <div><span>TO REVIEW</span><strong>{invoices.filter(invoice => invoice.status === 'needs_review').length.toString().padStart(2, '0')}</strong><small>Needs your attention</small></div>
        <div><span>POSTED THIS MONTH</span><strong>{postedThisMonth.toString().padStart(2, '0')}</strong><small>Ledger entries · {new Date().toLocaleDateString('en', { month: 'long' })}</small></div>
        <div><span>QUEUE VALUE</span><strong className="summary-amount">{queueValue}</strong><small>Separate totals by currency</small></div>
      </div>

      {activeView === 'ledger' ? <section className="ledger-view" id="ledger-view">
        <div className="sectionhead"><div><div className="eyebrow">ACCOUNTING OUTPUT</div><h2>Ledger</h2></div><span>{ledger.length} entries</span></div>
        {!ledger.length ? <div className="ledger-empty"><b>No ledger entries yet</b><p>Approve an invoice in the review queue, then post it to create a ledger entry.</p><button className="button outline" onClick={() => navigate('review')}>Go to review queue</button></div> : <div className="table-scroll"><table><thead><tr><th>POSTED</th><th>SUPPLIER</th><th>REFERENCE</th><th>INVOICE</th><th>CURRENCY</th><th className="amount">NET</th><th className="amount">VAT</th><th className="amount">GROSS</th></tr></thead><tbody>{ledger.map(entry => { const invoice = invoices.find(item => item.id === entry.invoice_id); const amount = (major, minor) => major !== undefined && major !== null ? major : minor === undefined ? null : minorToAmount(minor, entry.currency); return <tr key={entry.invoice_id || entry.ledger_ref || entry.ref}><td>{date(String(entry.posted_at || '').slice(0, 10))}</td><td>{entry.supplier}</td><td>{entry.ledger_ref || entry.ref}</td><td><button className="ledger-link" onClick={() => { setSelected(invoice || null); navigate('review'); }}>{entry.invoice_number || invoice?.data.invoiceNumber || '—'}</button></td><td>{entry.currency}</td><td className="amount">{money(amount(entry.net, entry.net_minor), entry.currency)}</td><td className="amount">{money(amount(entry.vat ?? entry.tax, entry.vat_minor ?? entry.tax_minor), entry.currency)}</td><td className="amount"><b>{money(amount(entry.gross, entry.gross_minor), entry.currency)}</b></td></tr>; })}</tbody></table></div>}
      </section> : <section className="workspace" id="review-workspace">
        <aside className="queue">
          <div className="sectionhead"><div><div className="eyebrow">INCOMING DOCUMENTS</div><h2>Review queue <span>{invoices.length}</span></h2></div><button className="iconbtn" onClick={() => refresh(selected?.id)} title="Refresh queue" aria-label="Refresh queue">↻</button></div>
          <div className="queue-columns"><span>SUPPLIER / INVOICE</span><span>AMOUNT / STATUS</span></div>
          {!invoices.length ? <div className="empty"><div className="emptyicon">↗</div><b>No invoices to review</b><p>Upload a PDF or photo to add an invoice to your queue.</p><button className="button primary" onClick={openUpload}>＋ Upload invoice</button></div> :
            <div className="list">{invoices.map(invoice => <button key={invoice.id} onClick={() => setSelected(invoice)} className={`row ${selected?.id === invoice.id ? 'active' : ''}`}>
              <span className="fileicon">{invoice.mime_type === 'application/pdf' ? 'PDF' : 'IMG'}</span>
              <span className="rowbody"><b>{invoice.data.supplier || invoice.original_name}</b><small>{invoice.data.invoiceNumber || (invoice.data.documentType === 'receipt' ? 'Receipt · no number' : 'Number missing')} · {date(invoice.data.date)}</small></span>
              <span className="row-meta"><strong>{money(invoice.data.grossAmount, invoice.data.currency)}</strong><span className={`badge ${invoice.status}`}>{invoice.status.replace('_', ' ')}</span></span>
            </button>)}</div>}
          {invoices.length > 0 && <button className="queue-upload" onClick={openUpload}>＋ Upload another invoice</button>}
        </aside>

        <section className="detail">
          <div className="sectionhead detailhead"><div><h2>{data.supplier || 'Choose an invoice'}{selected && <span className="source">{selected.source === 'demo-fixture' ? '✦ DEMO FIXTURE' : selected.source === 'live-nvidia' ? 'LIVE NVIDIA EXTRACTION' : selected.source === 'nvidia-error' ? 'NVIDIA EXTRACTION FAILED' : selected.source === 'extracting' ? 'EXTRACTION IN PROGRESS' : 'LIVE EXTRACTION NEEDED'}</span>}</h2><p>{selected?.original_name || 'Upload a document or choose one from the queue'}</p></div>
            {selected && <span className={`badge ${selected.status}`}>{selected.status.replace('_', ' ')}</span>}
          </div>
          {selected ? <>
            <div className="split">
              <div className="docpane"><div className="panehead"><span>ORIGINAL DOCUMENT</span>{mode === 'demo' && <a href={selected.documentUrl} target="_blank" rel="noreferrer">Open original ↗</a>}{mode === 'supabase' && <span>PRIVATE STORAGE</span>}</div>
                <div className="document">{mode === 'supabase' ? previewUrl ? <>{selected.mime_type === 'application/pdf' ? <iframe title="Private original invoice" src={previewUrl}/> : <img src={previewUrl} alt="Private original invoice"/>}<button className="preview-refresh" onClick={() => loadPreview(selected.id)}>Refresh preview</button></> : previewLoading ? <div className="preview-loading"><span className="preview-spinner"/>Loading private document…</div> : <div className="preview-failed"><p>{previewError || 'Private preview is unavailable.'}</p><button className="button outline" onClick={() => loadPreview(selected.id)}>Retry preview</button></div> : selected.mime_type === 'application/pdf' ? <iframe title="Original invoice" src={selected.documentUrl}/> : <img src={selected.documentUrl} alt="Uploaded invoice"/>}</div>
              </div>
              <div className="fieldpane">
                <div className="panehead"><span>EXTRACTED FIELDS</span><span className="confidence">REVIEW REQUIRED</span></div>
                {selected.source === 'live-needed' && <div className="warning">Live extraction is needed for this file. No fields were guessed.</div>}
                {selected.source === 'nvidia-error' && <div className="warning">{issues.find(issue => issue.field === 'extraction')?.reason || 'NVIDIA extraction failed.'} Retry this record after correcting the backend configuration.</div>}
                {selected.source === 'live-nvidia' && <div className="warning">Live NVIDIA extraction result. Verify all values against the original before approval.</div>}
                {(selected.source === 'nvidia-error' || selected.source === 'extracting') && <button className="button outline save" onClick={retryExtraction} disabled={busy}>Retry extraction on this record</button>}
                <div className="grid2">
                  <label>Document type<select value={data.documentType || 'unknown'} onChange={event => edit('documentType', event.target.value)}><option value="unknown">Unknown</option><option value="supplier_invoice">Supplier invoice</option><option value="receipt">Receipt</option></select>{fieldMessage('documentType')}</label>
                  <label>Payment status<select value={data.paymentStatus || 'unclear'} onChange={event => edit('paymentStatus', event.target.value)}><option value="unclear">Unclear</option><option value="paid">Paid</option><option value="unpaid">Unpaid</option></select>{fieldMessage('paymentStatus')}</label>
                </div>
                <label>Supplier<input value={data.supplier || ''} onChange={event => edit('supplier', event.target.value)} placeholder="Supplier name"/>{fieldMessage('supplier')}</label>
                <div className="grid2">
                  <label>{data.documentType === 'receipt' ? 'Invoice or receipt number (optional)' : 'Invoice number'}<input value={data.invoiceNumber || ''} onChange={event => edit('invoiceNumber', event.target.value)} placeholder="e.g. INV-1042"/>{fieldMessage('invoiceNumber')}</label>
                  <label>Document date<input type="date" value={data.date || ''} onChange={event => edit('date', event.target.value)}/>{fieldMessage('date')}</label>
                </div>
                <div className="grid2"><label>Currency<input value={data.currency || ''} maxLength="3" onChange={event => edit('currency', event.target.value.toUpperCase())} placeholder="USD"/>{fieldMessage('currency')}</label>
                  <label>Net amount<input className="numeric-input" type="number" step="any" value={data.netAmount ?? ''} onChange={event => edit('netAmount', event.target.value)}/>{fieldMessage('netAmount')}</label></div>
                {data.subtotalAmount !== undefined && <label>Subtotal before included adjustments<input type="number" step="any" value={data.subtotalAmount ?? ''} onChange={event => edit('subtotalAmount', event.target.value)}/></label>}
                <div className="vatbox"><div className="vathead"><b>VAT breakdown</b><span>RATE · TAXABLE BASE · TAX</span></div>
                  {vatRows.map((line, index) => <div className="vatrow" key={index}>
                    <div><input aria-label={`VAT rate ${index + 1}`} type="number" step="any" value={line.rate ?? ''} onChange={event => editVat(index, 'rate', event.target.value)}/>{fieldMessage(`vatBreakdown.${index}.rate`)}</div>
                    <div><input aria-label={`VAT taxable base ${index + 1}`} type="number" step="any" value={line.amount ?? ''} onChange={event => editVat(index, 'amount', event.target.value)}/>{fieldMessage(`vatBreakdown.${index}.amount`)}</div>
                    <div><input aria-label={`VAT tax amount ${index + 1}; leave blank if unreadable`} type="number" step="any" value={line.tax ?? ''} placeholder="Unknown" onChange={event => editVat(index, 'tax', event.target.value)}/>{fieldMessage(`vatBreakdown.${index}.tax`)}</div>
                  </div>)}
                  {!vatRows.length && <div className="muted">VAT breakdown missing</div>}
                  <button className="textbutton addvat" onClick={() => edit('vatBreakdown', [...vatRows, { rate: 0, amount: '', tax: null }])}>＋ Add VAT line</button>
                </div>
                {data.adjustments?.length > 0 && <div className="adjustments"><b>Explicit discounts and charges</b>{data.adjustments.map((adjustment, index) => <div key={index}><span>{adjustment.type === 'discount' ? 'Discount' : 'Charge'} · {adjustment.label || 'Adjustment'}</span><strong>{money(adjustment.amount, data.currency)}</strong><small>{adjustment.includedInNet ? 'Already included in net' : 'Added after net and tax'}</small></div>)}</div>}
                <label>Gross total<input className="gross numeric-input" type="number" step="any" value={data.grossAmount ?? ''} onChange={event => edit('grossAmount', event.target.value)}/>{fieldMessage('grossAmount')}</label>
                <div className="totals"><span>Net {money(data.netAmount, data.currency)}</span><span>VAT {taxUnknown ? 'Unknown' : money(vatTotal, data.currency)}</span><b>Gross {money(data.grossAmount, data.currency)}</b></div>
                {issues.length > 0 && <div className="issues"><b>Needs attention</b>{issues.map((issue, index) => <div className={issue.severity === 'warning' ? 'issue-warning' : ''} key={`${issue.field}-${index}`}>{issue.severity === 'warning' ? '◉' : '⚠'} {issue.reason}</div>)}
                  {hasReceiptWarning && <label className="confirm-match"><input type="checkbox" checked={receiptMatchConfirmed} onChange={event => setReceiptMatchConfirmed(event.target.checked)}/> I compared the receipts and confirm this is a separate genuine purchase.</label>}
                </div>}
                <button className="button outline save" onClick={save} disabled={busy}>Save corrections &amp; validate</button>
              </div>
            </div>
            <div className="actions"><div className="actionleft"><button className="button danger" onClick={() => act('reject')} disabled={busy}>Reject</button><button className="button soft" onClick={() => act('duplicate')} disabled={busy}>Mark duplicate</button></div>
              <div className="actionright">{selected.status === 'approved' || selected.status === 'posted' ? <>
                <button className="button primary" disabled={busy || selected.status === 'posted'} onClick={() => act('post')}>{selected.status === 'posted' ? 'Posted to ledger' : 'Post to ledger →'}</button>
                {selected.ledger_ref && <small>Ledger ref · {selected.ledger_ref}</small>}
              </> : <button className="button primary" disabled={busy || (hasReceiptWarning && !receiptMatchConfirmed)} onClick={() => act('approve', { confirmPossibleDuplicate: receiptMatchConfirmed })}>{hasReceiptWarning ? 'Confirm separate purchase & approve' : 'Approve invoice →'}</button>}</div>
            </div>
            <div className="history"><div className="sectionhead"><h2>Processing history <span>{selected.history?.length || 0}</span></h2></div>
              {(selected.history || []).slice(0, 8).map(entry => <div className="historyrow" key={entry.id}><span className="timeline"/><b>{entry.action === 'edited' ? 'Fields edited' : entry.action === 'extracted' ? 'Fields extracted' : entry.action === 'duplicate_delivery' ? 'Repeated email attachment detected' : entry.action.charAt(0).toUpperCase() + entry.action.slice(1)}</b><small>{new Date(entry.created_at).toLocaleString()}</small>{entry.action === 'edited' && <span>Reviewer corrections saved</span>}</div>)}
            </div>
          </> : <div className="selectempty"><span>✦</span><b>Your document review starts here</b><p>Upload an invoice, or select one from the review queue.</p></div>}
        </section>
      </section>}
      <footer><span>LEDGERLY · INVOICE WORKSPACE</span><span>{mode === 'supabase' ? 'Private Supabase review' : 'Local demo records'}</span></footer>
    </main>
    {toast && <div className="toast">{toast}</div>}
  </div>;
}

createRoot(document.getElementById('root')).render(<App/>);
