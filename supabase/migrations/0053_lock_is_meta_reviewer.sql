-- Polish-31.0.98: lock `user_settings.is_meta_reviewer` so an
-- authenticated user cannot self-grant the billing bypass via the
-- Supabase REST/PostgREST surface.
--
-- Background: migration 0004_rls created generic `*_update_own`
-- policies that allow `user_id = auth.uid()` for every column on
-- user_settings. Our server-side writers whitelist which columns
-- they set (see `packages/db/src/settings.ts::saveUserSettings`),
-- but a client that calls the PostgREST endpoint directly with its
-- JWT could still include `is_meta_reviewer: true` in the update
-- payload and RLS would accept it. This trigger closes that gap at
-- the storage layer.
--
-- Trigger strategy: BEFORE UPDATE / BEFORE INSERT on user_settings.
-- If the current role is `anon` or `authenticated` (the two PostgREST
-- roles reachable with a user JWT), and the new value of
-- is_meta_reviewer differs from OLD (or, on INSERT, is TRUE), raise.
-- `postgres` and `service_role` (used by the admin provisioning
-- server action and the direct Drizzle connection) bypass the guard.
--
-- RLS policies on user_settings (both update_own and admin_all) are
-- UNCHANGED — this is an orthogonal, column-targeted guard sitting
-- in front of the storage layer so it cannot be bypassed by PostgREST
-- payload shaping. The admin provisioning path at
-- /admin/reviewer-account runs through a service-role Supabase client
-- plus a direct Drizzle connection (DATABASE_URL points at the
-- `postgres` role in production), both of which match the role
-- allowlist here.

-- NOTE: no SECURITY DEFINER. Triggers that run with the invoker's role
-- are what we want here — SECURITY DEFINER would make `current_user`
-- resolve to the function owner (postgres) on every invocation and
-- the check would never fire for anon/authenticated.
create or replace function public.prevent_meta_reviewer_self_grant()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  caller text := current_user;
begin
  -- `postgres` and `service_role` are allowed to set the flag.
  if caller = 'postgres' or caller = 'service_role' then
    return new;
  end if;

  if (tg_op = 'UPDATE' and old.is_meta_reviewer is distinct from new.is_meta_reviewer)
     or (tg_op = 'INSERT' and new.is_meta_reviewer is true) then
    raise exception 'user_settings.is_meta_reviewer can only be set by service_role (admin provisioning). Caller: %', caller
      using errcode = '42501'; -- insufficient_privilege
  end if;

  return new;
end;
$$;

drop trigger if exists user_settings_prevent_meta_reviewer_self_grant on public.user_settings;
create trigger user_settings_prevent_meta_reviewer_self_grant
  before insert or update on public.user_settings
  for each row
  execute function public.prevent_meta_reviewer_self_grant();

comment on function public.prevent_meta_reviewer_self_grant() is
  'Polish-31.0.98: blocks non-service-role writes to user_settings.is_meta_reviewer. '
  'Companion to the RLS update_own policy — RLS gates WHICH ROW you may update, this '
  'gates WHICH COLUMN is_meta_reviewer specifically. Admin provisioning (via the '
  '/admin/reviewer-account server action with service_role) is unaffected.';
