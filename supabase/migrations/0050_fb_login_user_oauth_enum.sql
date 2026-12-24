-- Polish-31.0.88: add `fb_login_user_oauth` to the connection_method enum.
--
-- Independently diagnosed by the operator (Meta Graph API Explorer):
-- BISU (Business Integration System User) tokens issued through FB
-- Login for Business in Development Mode only grant `public_profile`,
-- regardless of the scopes requested by the configuration. That is a
-- Meta-side limit for pre-App-Review apps — not a bug in our code.
--
-- A parallel USER Access Token OAuth configuration (config_id
-- 1184361493958027) grants the full `ads_management, ads_read,
-- business_management` scope set and `/me/adaccounts` returns the
-- expected rows for test users. Polish-31.0.88 adds that path
-- alongside the existing BISU implementation so pre-App-Review
-- testing is unblocked; BISU stays in place for the post-review
-- flip.
--
-- This migration is purely additive: one new enum value. It never
-- rewrites existing rows and does nothing to the data.
do $$
begin
  alter type public.connection_method add value if not exists 'fb_login_user_oauth';
exception when duplicate_object then null;
end $$;
