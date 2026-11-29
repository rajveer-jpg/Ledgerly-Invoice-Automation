-- Supabase-backed invoice workflow: reviewer isolation, private originals, and atomic demo posting.
create extension if not exists pgcrypto;

create table if not exists public.reviewer_memberships (
  user_id uuid primary key references auth.users(id) on delete cascade,
  role text not null default 'reviewer' check (role in ('reviewer', 'admin')),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  created_by uuid references auth.users(id)
);

create or replace function public.is_active_invoice_reviewer()
returns boolean
language sql stable security definer set search_path = public
as $$ select exists (
  select 1 from public.reviewer_memberships
  where user_id = auth.uid() and active = true and role in ('reviewer', 'admin')
) $$;

revoke all on function public.is_active_invoice_reviewer() from public;
grant execute on function public.is_active_invoice_reviewer() to authenticated;

create table if not exists public.invoices (
  id uuid primary key default gen_random_uuid(),
  data jsonb not null default '{}'::jsonb,
  status text not null default 'needs_review' check (status in ('needs_review', 'approved', 'rejected', 'duplicate', 'posted')),
  source text not null default 'live-needed',
  issues jsonb not null default '[]'::jsonb,
  sha256 text not null,
  supplier_key text,
  invoice_number_key text,
  email_attachment_key text,
  ledger_ref text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists invoices_sha256_idx on public.invoices(sha256);
create index if not exists invoices_supplier_number_idx on public.invoices(supplier_key, invoice_number_key);
create index if not exists invoices_receipt_match_idx on public.invoices((data->>'date'), (data->>'currency'), status);
create unique index if not exists invoices_email_attachment_key_unique
  on public.invoices(email_attachment_key) where email_attachment_key is not null and email_attachment_key <> '';

create table if not exists public.documents (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null unique references public.invoices(id) on delete cascade,
  bucket_name text not null default 'invoice-originals',
  storage_path text not null unique,
  original_name text not null,
  mime_type text not null,
  sha256 text not null,
  created_at timestamptz not null default now()
);

create table if not exists public.extraction_results (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null references public.invoices(id) on delete cascade,
  source text not null,
  result jsonb not null,
  created_at timestamptz not null default now()
);

create table if not exists public.review_events (
  id bigint generated always as identity primary key,
  invoice_id uuid not null references public.invoices(id) on delete cascade,
  reviewer_id uuid references auth.users(id),
  action text not null,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists review_events_invoice_created_idx on public.review_events(invoice_id, created_at desc);

create table if not exists public.posting_attempts (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null unique references public.invoices(id) on delete restrict,
  idempotency_key text not null unique,
  status text not null check (status in ('posting', 'posted')),
  attempt_count integer not null default 1 check (attempt_count > 0),
  ledger_ref text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.demo_ledger (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null unique references public.invoices(id) on delete restrict,
  posting_attempt_id uuid not null unique references public.posting_attempts(id) on delete restrict,
  ledger_ref text not null unique,
  supplier text not null,
  invoice_number text not null default '',
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  net_minor bigint not null,
  tax_minor bigint not null,
  gross_minor bigint not null,
  posted_by uuid references auth.users(id),
  posted_at timestamptz not null default now()
);

alter table public.reviewer_memberships enable row level security;
alter table public.invoices enable row level security;
alter table public.documents enable row level security;
alter table public.extraction_results enable row level security;
alter table public.review_events enable row level security;
alter table public.posting_attempts enable row level security;
alter table public.demo_ledger enable row level security;

drop policy if exists reviewer_memberships_read_self on public.reviewer_memberships;
create policy reviewer_memberships_read_self on public.reviewer_memberships
  for select to authenticated using (user_id = auth.uid());
drop policy if exists invoices_reviewer_read on public.invoices;
create policy invoices_reviewer_read on public.invoices
  for select to authenticated using (public.is_active_invoice_reviewer());
drop policy if exists invoices_reviewer_edit on public.invoices;
create policy invoices_reviewer_edit on public.invoices
  for update to authenticated using (public.is_active_invoice_reviewer()) with check (public.is_active_invoice_reviewer());
drop policy if exists documents_reviewer_read on public.documents;
create policy documents_reviewer_read on public.documents
  for select to authenticated using (public.is_active_invoice_reviewer());
drop policy if exists extraction_results_reviewer_read on public.extraction_results;
create policy extraction_results_reviewer_read on public.extraction_results
  for select to authenticated using (public.is_active_invoice_reviewer());
drop policy if exists review_events_reviewer_read on public.review_events;
create policy review_events_reviewer_read on public.review_events
  for select to authenticated using (public.is_active_invoice_reviewer());
drop policy if exists demo_ledger_reviewer_read on public.demo_ledger;
create policy demo_ledger_reviewer_read on public.demo_ledger
  for select to authenticated using (public.is_active_invoice_reviewer());

grant select on public.reviewer_memberships to authenticated;
grant select, update (data) on public.invoices to authenticated;
grant select on public.documents, public.extraction_results, public.review_events, public.demo_ledger to authenticated;
grant all on public.reviewer_memberships, public.invoices, public.documents, public.extraction_results,
  public.review_events, public.posting_attempts, public.demo_ledger to service_role;
grant usage, select on sequence public.review_events_id_seq to service_role;
-- posting_attempts has no authenticated policy or grant. Ledger writes use the backend RPC only.

insert into storage.buckets(id, name, public, file_size_limit, allowed_mime_types)
values ('invoice-originals', 'invoice-originals', false, 15728640, array['application/pdf', 'image/png', 'image/jpeg', 'image/webp'])
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists invoice_originals_reviewer_read on storage.objects;
create policy invoice_originals_reviewer_read on storage.objects
  for select to authenticated using (bucket_id = 'invoice-originals' and public.is_active_invoice_reviewer());
-- Inserts and deletes are intentionally available only to the backend service role.

create or replace function public.approve_invoice(p_invoice_id uuid, p_reviewer_id uuid)
returns void
language plpgsql security definer set search_path = public
as $$
begin
  if coalesce(auth.role(), '') <> 'service_role' then raise exception 'Backend service role required'; end if;
  update public.invoices set status = 'approved', issues = '[]'::jsonb, updated_at = now()
   where id = p_invoice_id and status = 'needs_review';
  if not found then
    if exists (select 1 from public.invoices where id = p_invoice_id and status = 'approved') then return; end if;
    raise exception 'Invoice is missing or cannot be approved in its current status';
  end if;
  insert into public.review_events(invoice_id, reviewer_id, action, details)
  values (p_invoice_id, p_reviewer_id, 'approved', '{}'::jsonb);
end;
$$;
revoke all on function public.approve_invoice(uuid, uuid) from public, anon, authenticated;
grant execute on function public.approve_invoice(uuid, uuid) to service_role;

create or replace function public.post_approved_invoice(
  p_invoice_id uuid, p_net_minor bigint, p_tax_minor bigint, p_gross_minor bigint, p_reviewer_id uuid
)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  invoice_row public.invoices%rowtype;
  attempt_row public.posting_attempts%rowtype;
  ledger_row public.demo_ledger%rowtype;
begin
  if coalesce(auth.role(), '') <> 'service_role' then raise exception 'Backend service role required'; end if;
  select * into invoice_row from public.invoices where id = p_invoice_id for update;
  if not found then raise exception 'Invoice not found'; end if;
  if invoice_row.status not in ('approved', 'posted') then raise exception 'Only approved invoices can be posted'; end if;

  insert into public.posting_attempts(invoice_id, idempotency_key, status, attempt_count)
  values (p_invoice_id, p_invoice_id::text, 'posting', 1)
  on conflict (invoice_id) do update set attempt_count = public.posting_attempts.attempt_count + 1,
    status = 'posting', updated_at = now()
  returning * into attempt_row;

  insert into public.demo_ledger(invoice_id, posting_attempt_id, ledger_ref, supplier, invoice_number,
    currency, net_minor, tax_minor, gross_minor, posted_by)
  values (p_invoice_id, attempt_row.id, 'SB-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 12)),
    coalesce(invoice_row.data->>'supplier', ''), coalesce(invoice_row.data->>'invoiceNumber', ''),
    invoice_row.data->>'currency', p_net_minor, p_tax_minor, p_gross_minor, p_reviewer_id)
  on conflict (invoice_id) do nothing
  returning * into ledger_row;

  if ledger_row.id is null then select * into ledger_row from public.demo_ledger where invoice_id = p_invoice_id; end if;
  update public.posting_attempts set status = 'posted', ledger_ref = ledger_row.ledger_ref, updated_at = now() where id = attempt_row.id;
  update public.invoices set status = 'posted', ledger_ref = ledger_row.ledger_ref, updated_at = now() where id = p_invoice_id;
  return to_jsonb(ledger_row);
end;
$$;
revoke all on function public.post_approved_invoice(uuid, bigint, bigint, bigint, uuid) from public, anon, authenticated;
grant execute on function public.post_approved_invoice(uuid, bigint, bigint, bigint, uuid) to service_role;
