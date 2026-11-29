import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const sql = fs.readFileSync(new URL('./20261129000001_invoice_workflow.sql', import.meta.url), 'utf8').toLowerCase();

test('Supabase migration creates all workflow tables with RLS enabled', () => {
  for (const table of ['reviewer_memberships', 'invoices', 'documents', 'extraction_results', 'review_events', 'posting_attempts', 'demo_ledger']) {
    assert.match(sql, new RegExp(`create table if not exists public\\.${table}\\b`));
    assert.match(sql, new RegExp(`alter table public\\.${table} enable row level security`));
  }
});

test('database schema enforces one posting attempt and ledger entry per invoice', () => {
  assert.match(sql, /invoice_id uuid not null unique references public\.invoices\(id\) on delete restrict/);
  assert.match(sql, /ledger_ref text not null unique/);
  assert.match(sql, /on conflict \(invoice_id\) do nothing/);
  assert.match(sql, /grant execute on function public\.post_approved_invoice[^;]* to service_role/);
});

test('original document bucket is explicitly private and reviewer-scoped', () => {
  assert.match(sql, /values \('invoice-originals', 'invoice-originals', false/);
  assert.match(sql, /bucket_id = 'invoice-originals' and public\.is_active_invoice_reviewer\(\)/);
});

test('queue and history indexes are added through a separate versioned migration', () => {
  const indexes = fs.readFileSync(new URL('./20261130000002_invoice_queue_indexes.sql', import.meta.url), 'utf8');
  assert.match(indexes, /invoices_status_created_idx/);
  assert.match(indexes, /invoices_created_at_idx/);
  assert.match(indexes, /review_events_created_at_idx/);
});
