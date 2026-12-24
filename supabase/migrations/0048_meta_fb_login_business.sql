-- Polish-31.0.83: FB Login for Business support.
--
-- Adds:
--   1. meta_oauth_pending_states — short-lived (10 min TTL) per-user CSRF
--      state storage for the OAuth round-trip. State is also mirrored to
--      a __Host-prefixed cookie for defense in depth; the callback
--      verifies BOTH.
--   2. New columns on meta_connections for the BISU / webhook-revoke
--      lifecycle: client_business_id, system_user_id, scopes_json,
--      ad_accounts_json, revoked_at, revoke_reason, last_valid_at.
--   3. 'fb_login_business' and a few explicit manual-token variants on
--      the connection_method enum, so a glance at the row says exactly
--      how the token was obtained.
--
-- Historical meta_connections rows are preserved — all new columns are
-- nullable and the enum additions never rewrite existing values.

-- ------------------------------------------------------------
-- 1. meta_oauth_pending_states
-- ------------------------------------------------------------
create table if not exists meta_oauth_pending_states (
  state text primary key,
  user_id uuid not null references public.users (id) on delete cascade,
  tenant_id uuid,
  created_at timestamptz not null default now()
);

create index if not exists meta_oauth_pending_states_user_id_idx
  on meta_oauth_pending_states (user_id);

create index if not exists meta_oauth_pending_states_created_at_idx
  on meta_oauth_pending_states (created_at);

alter table meta_oauth_pending_states enable row level security;

-- Users may only see their own pending states; writes go through service
-- role (the /api/meta/connect + /api/meta/callback routes).
drop policy if exists meta_oauth_pending_states_select_own on meta_oauth_pending_states;
create policy meta_oauth_pending_states_select_own
  on meta_oauth_pending_states
  for select
  using (user_id = auth.uid());

-- ------------------------------------------------------------
-- 2. meta_connections: new columns + enum extensions
-- ------------------------------------------------------------

-- Enum extension — wrapped in DO blocks per the repo pattern (see
-- 0024_multi_provider_enums.sql). Postgres also forbids a new enum
-- value from being USED in the same transaction that adds it; this
-- migration only adds the values, so we're clear.
do $$
begin
  alter type public.connection_method add value if not exists 'fb_login_business';
exception when duplicate_object then null;
end $$;

do $$
begin
  alter type public.connection_method add value if not exists 'manual_system_user_token';
exception when duplicate_object then null;
end $$;

do $$
begin
  alter type public.connection_method add value if not exists 'manual_user_token';
exception when duplicate_object then null;
end $$;

-- Business identity (BISU scopes the token to a specific client business).
alter table meta_connections
  add column if not exists client_business_id text;

alter table meta_connections
  add column if not exists system_user_id text;

-- Granted scopes + ad accounts, captured at connect time. The ad-account
-- row shape mirrors Meta's /me/adaccounts response so the UI can render
-- ADVERTISE / ANALYZE badges without a re-fetch.
alter table meta_connections
  add column if not exists scopes_json jsonb;

alter table meta_connections
  add column if not exists ad_accounts_json jsonb;

-- Revoke tracking. revoked_at NULL = currently connected.
alter table meta_connections
  add column if not exists revoked_at timestamptz;

alter table meta_connections
  add column if not exists revoke_reason text;

-- Last time a Graph API call authenticated with this row's token
-- succeeded. Distinct from last_verified_at, which is set once on
-- connect/select.
alter table meta_connections
  add column if not exists last_valid_at timestamptz;

create index if not exists meta_connections_system_user_id_idx
  on meta_connections (system_user_id);

create index if not exists meta_connections_client_business_id_idx
  on meta_connections (client_business_id);

-- ------------------------------------------------------------
-- 3. RLS — users see only their own meta_connections rows.
--    (Table already has RLS enabled from migration 0001; this just
--    guarantees a tenant-isolation SELECT policy exists.)
-- ------------------------------------------------------------
alter table meta_connections enable row level security;

drop policy if exists meta_connections_select_own on meta_connections;
create policy meta_connections_select_own
  on meta_connections
  for select
  using (user_id = auth.uid());

-- ------------------------------------------------------------
-- 4. Cleanup helper — read sites call this inline to prune
--    anything older than 10 min on access.
-- ------------------------------------------------------------
create or replace function meta_oauth_pending_states_cleanup()
returns void
language sql
as $$
  delete from meta_oauth_pending_states
  where created_at < now() - interval '10 minutes';
$$;
