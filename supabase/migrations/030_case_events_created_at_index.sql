-- Speed firm-wide "recently scheduled" lookups by creation time.
create index if not exists case_events_created_at_idx
  on public.case_events (created_at desc);

create index if not exists case_events_created_by_email_created_at_idx
  on public.case_events (created_by_email, created_at desc)
  where created_by_email is not null;
