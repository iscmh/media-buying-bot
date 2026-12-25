-- Polish-31.0.96: split Meta configured + effective status, and carry
-- the explicit connectionId used at launch on the launched_ads row so
-- the performance poller can scope its Graph calls to the SAME
-- connection the launcher used (Polish-31.0.92 pattern).
--
-- Why this exists
-- ---------------
-- The first real end-to-end launch on Polish-31.0.95 succeeded (Meta
-- created the campaign / ad set / ad as PAUSED) but Meta's ad review
-- subsequently rejected the ad. Meta tracks TWO separate statuses per
-- object in Graph API v27.0:
--
--   - `configured_status` (aka `status` in the API) — what the
--     advertiser set. Values: ACTIVE, PAUSED, DELETED, ARCHIVED.
--   - `effective_status` — the result of Meta's review + account
--     state. Values include ACTIVE, PAUSED, DELETED, ARCHIVED,
--     PENDING_REVIEW, DISAPPROVED, PREAPPROVED,
--     PENDING_BILLING_INFO, CAMPAIGN_PAUSED, ADSET_PAUSED,
--     WITH_ISSUES, IN_PROCESS.
--
-- A PAUSED ad whose creative Meta rejected has
-- `effective_status='DISAPPROVED'` — exactly the state the test ad
-- (campaign 52654895189820) is in today. Pre-0.96, launched_ads had a
-- single `status` column storing 'active' after a successful create,
-- which was wrong on two counts: the ad is PAUSED, not active, and
-- its effective status is DISAPPROVED.
--
-- This migration is purely additive (ADD COLUMN IF NOT EXISTS, ALTER
-- TYPE ADD VALUE IF NOT EXISTS). No column is dropped or renamed —
-- readers prefer the new columns when non-null and fall back to the
-- existing `status` column.

-- 1. New nullable text columns for configured + effective status.
--    Scoped to launched_ads only: the launcher writes to this table,
--    the poller reads/writes it, and the UI renders from it. The
--    other legacy tables (`ads`, `ad_sets`, `campaigns`) are unused
--    today — the product writes exclusively to launched_ads — so we
--    don't fan the split out to them yet.
alter table launched_ads
  add column if not exists configured_status text;

alter table launched_ads
  add column if not exists effective_status text;

-- 2. connection_id: the specific meta_connections row the launcher
--    used for this ad. Polish-31.0.92 made the launcher pass an
--    explicit connectionId through Inngest events; pre-0.96 the
--    poller re-resolved the user's active connection, which may be
--    a different row (a user can have BYOK / manual / OAuth rows
--    coexisting). Writing the launcher's choice here lets the poller
--    use the SAME connection — and bail out (not fall back) if that
--    specific connection is later revoked.
--
--    ON DELETE SET NULL: a deleted meta_connections row leaves the
--    launched_ads row intact but nulls out the FK; the poller treats
--    that as "legacy row, use resolver" the same way it treats a row
--    that predates this migration.
alter table launched_ads
  add column if not exists connection_id uuid
    references meta_connections(id) on delete set null;

-- 3. New enum value for the poller's "connection revoked, stop
--    polling this specific ad but don't touch Meta" terminal-ish
--    state. ALTER TYPE ADD VALUE is additive — no existing row has
--    to be rewritten. IF NOT EXISTS makes a replay a no-op.
--
--    This runs OUTSIDE any surrounding transaction in some Postgres
--    versions; Supabase's migration runner wraps each file in one by
--    default. For safety, use a DO block that is idempotent.
do $$
begin
  if not exists (
    select 1
    from pg_type t
    join pg_enum e on e.enumtypid = t.oid
    where t.typname = 'launched_ad_status'
      and e.enumlabel = 'polling_paused_awaiting_reconnect'
  ) then
    alter type launched_ad_status add value 'polling_paused_awaiting_reconnect';
  end if;
end $$;

-- 4. Backfill note (NOT automatic — operator-decided):
--
--    Pre-0.96 rows have configured_status=NULL, effective_status=NULL,
--    connection_id=NULL. Readers already handle NULL by falling back
--    to the legacy `status` column and (in the poller) to
--    resolveActiveMetaConnectionId with an audit event. The operator
--    can optionally run a one-off backfill — see the Polish-31.0.96
--    report for the SELECT that surfaces which rows need it.
