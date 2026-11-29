-- Add queue and recent-history indexes without changing invoice workflow data.
create index if not exists invoices_status_created_idx
  on public.invoices(status, created_at desc);

create index if not exists invoices_created_at_idx
  on public.invoices(created_at desc);

create index if not exists review_events_created_at_idx
  on public.review_events(created_at desc);
