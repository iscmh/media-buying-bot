-- Polish-31.0.85: durable tracking for Meta data-deletion webhook
-- deliveries.
--
-- Meta POSTs /api/meta/data-deletion with a signed_request. The platform
-- requires us to return a 200 with {url, confirmation_code} even if we
-- fail to enqueue the actual deletion work — Meta will otherwise retry
-- indefinitely or flag us. Before this table, a failed `inngest.send`
-- vanished silently and the user saw "received" on /data-deletion-status
-- forever because the worker never ran.
--
-- This migration is purely additive — no touches to existing tables.
--
-- Shape:
--   confirmation_code   — the hex code we returned to Meta (also the
--                         primary key the status page looks up).
--   meta_user_id        — the FB user id from the signed_request payload.
--   signed_request_hash — sha256(raw_signed_request); used to dedupe
--                         duplicate deliveries, since Meta may retry a
--                         webhook and we must return the SAME
--                         confirmation_code for the same request.
--   enqueue_status      — pending | enqueued | enqueue_failed
--   enqueue_attempts    — bumped on each retry (including the initial
--                         attempt).
--   completion_status   — complete | identity_unresolved | ambiguous |
--                         failed  (written by the worker once it runs).
--   rows_deleted_json   — per-table deletion counts for audit.
--   notes               — free-form operator note (e.g. "ambiguous
--                         ownership, skipped").

create table if not exists public.meta_deletion_requests (
  confirmation_code text primary key,
  meta_user_id text not null,
  signed_request_hash text not null,
  received_at timestamptz not null default now(),
  enqueue_status text not null default 'pending',
  enqueue_attempts int not null default 0,
  last_attempt_at timestamptz,
  completion_status text,
  completed_at timestamptz,
  rows_deleted_json jsonb,
  notes text
);

create unique index if not exists meta_deletion_requests_signed_hash_uq
  on public.meta_deletion_requests (signed_request_hash);

create index if not exists meta_deletion_requests_enqueue_status_idx
  on public.meta_deletion_requests (enqueue_status)
  where enqueue_status = 'enqueue_failed';

create index if not exists meta_deletion_requests_meta_user_id_idx
  on public.meta_deletion_requests (meta_user_id);

alter table public.meta_deletion_requests enable row level security;

-- No user-facing SELECT policy — this table is service-role only. The
-- /data-deletion-status page reads via a server-side helper that uses
-- the service-role client. Admin visibility goes through is_admin().
drop policy if exists meta_deletion_requests_admin_read on public.meta_deletion_requests;
create policy meta_deletion_requests_admin_read
  on public.meta_deletion_requests
  for select
  using (is_admin());
