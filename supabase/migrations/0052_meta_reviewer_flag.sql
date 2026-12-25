-- Polish-31.0.97: Meta App Review reviewer-account flag.
--
-- Purely additive. The reviewer account provisioned via
-- /admin/reviewer-account gets this flag set to TRUE so the billing
-- gate (billing-required middleware) treats the account as entitled.
-- Does NOT grant admin access, does NOT bypass any safety gate — the
-- reviewer still runs through the normal RLS-scoped launch flow.
--
-- Rollback: `alter table user_settings drop column if exists is_meta_reviewer;`

alter table user_settings
  add column if not exists is_meta_reviewer boolean not null default false;

comment on column user_settings.is_meta_reviewer is
  'Polish-31.0.97: Meta App Review reviewer account billing-bypass flag. '
  'Granted ONLY via /admin/reviewer-account provisioning. No admin / RLS /'
  ' automation-gate implications — pure billing shortcut.';
