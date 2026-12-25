# Meta App Review submission package — Polish-31.0.98

Release target: `Polish-31.0.98` on branch `claude/setup-multitenant-saas-mvp-OssDw`.
Deployed version visible at `/api/health` and `/api/version`.

Updated from 31.0.97 to resolve four pre-submission concerns:

1. Reviewer allowlist is keyed on the Supabase user id, not the reviewer's Facebook user id. Section 4 + operator checklist (section 12) documents the operational sequence; migration 0053 locks `user_settings.is_meta_reviewer` so an authenticated user cannot self-grant the billing bypass via PostgREST.
2. Disposable-Postgres DB integration tests + 6 new account-deletion behavioral tests run green (section 13).
3. REQUIRED_SCOPES scope-tightening in 31.0.97 does NOT break existing connections — the launcher's required-list is intentionally narrower than the callback's (section 14).
4. Release-readiness operator checklist is now a single sequential list (section 12).

---

## 1. Submission readiness summary

| Area                          | Status                                                                                                                                                              |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Primary OAuth flow (BISU)     | **Deferred** — keep `META_LOGIN_MODE=user` for review; BISU canary runs post-approval (section 10).                                                                 |
| 5 required scopes             | **Done** — ads_management, ads_read, business_management, pages_show_list, pages_read_engagement. Pinned by `apps/web/__tests__/meta-required-scopes-0097.test.ts`. |
| Meta data-deletion callback   | **Done** (Polish-31.0.84/85 + scope audit this release).                                                                                                            |
| Meta deauthorize callback     | **Done** (Polish-31.0.84/85).                                                                                                                                       |
| appsecret_proof scoping       | **Done** — BISU + USER OAuth tokens both signed, BYOK skipped. Extended this release to graph-video + /{video_id} raw fetches.                                      |
| Privacy policy accuracy       | **Done** — subprocessor list, retention worker, account-deletion flow, BYOK rewrite.                                                                                |
| Account deletion in-app       | **Done** — `/settings/account` + 30d grace + hard-delete worker.                                                                                                    |
| Audit-log retention           | **Done** — monthly cron redacts > 12-month rows in place.                                                                                                           |
| Reviewer account provisioning | **Done** — `/admin/reviewer-account` via Supabase Auth Admin API.                                                                                                   |
| Test suite                    | **Done** — shared + web + jobs + meta-api + `@mbb/db` (43 behavioral/integration against disposable Postgres) all green; see section 13.                            |
| Live launches                 | **Not run** per scope guards.                                                                                                                                       |

Go: submit.

---

## 2. Vercel env var changes required

Set before deploy:

| Variable                    | Old               | New                                        | Notes                                                                                                                                                                                                   |
| --------------------------- | ----------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `META_API_VERSION`          | `v21.0` (default) | `v27.0` (default)                          | Picked up from `packages/shared/src/env.ts`. Explicit env override continues to work.                                                                                                                   |
| `META_LOGIN_MODE`           | `user`            | `user` (unchanged)                         | **Do not flip to `bisu`** until section 10's canary passes.                                                                                                                                             |
| `META_USER_OAUTH_ALLOWLIST` | existing          | existing + reviewer's **Supabase user id** | The allowlist in `/api/meta/connect` gates on `user.id` (the Supabase `auth.users.id`), **not** the reviewer's Facebook user id. Add the UUID that `/admin/reviewer-account` prints after provisioning. |
| `SUPABASE_SERVICE_ROLE_KEY` | existing          | existing                                   | Required by the new reviewer-account admin page + account-deletion worker.                                                                                                                              |

Nothing else changed.

---

## 3. Migration SQL to apply

**File:** `supabase/migrations/0052_meta_reviewer_flag.sql` (purely additive)

```sql
alter table user_settings
  add column if not exists is_meta_reviewer boolean not null default false;
```

Apply via the operator's standard migration path. Rollback is:

```sql
alter table user_settings drop column if exists is_meta_reviewer;
```

---

## 4. Reviewer account setup instructions

Meta's reviewers do **not** give us their Facebook user id in advance. They log in to our app with the credentials we provide and then exercise the Connect-with-Facebook flow with their own FB account. The allowlist gates on Supabase `auth.uid()` (the row that's authenticated in our app when the reviewer presses the button), **not** on the Facebook user id of whoever they end up linking.

Operational sequence:

1. Deploy the Polish-31.0.98 code + apply migrations 0052 (31.0.97) and 0053 (31.0.98).
2. Sign in as an admin user (`users.role = 'admin'`).
3. Navigate to `https://app.ads-bot.com/admin/reviewer-account`.
4. Enter the email Meta's reviewer supplied. Click **Create reviewer account**.
5. The page shows the email, the generated password, **and the new user's Supabase UUID**. Copy all three. The plaintext password is never stored on our side.
6. In Vercel → Environment Variables → `META_USER_OAUTH_ALLOWLIST`, append the UUID from step 5 to the CSV. Trigger a redeploy (or wait for propagation).
7. Hand the email + password to Meta's reviewer.
8. Reviewer logs in → their Supabase session resolves to the allowlisted UUID → `/api/meta/connect` accepts their OAuth round-trip under USER mode → they complete the flow with their own FB account.

Audit event written: `admin_meta_reviewer_account_created`.

### Why self-grant of the billing bypass is impossible

Polish-31.0.98 added migration `0053_lock_is_meta_reviewer.sql`: a BEFORE INSERT/UPDATE trigger on `user_settings` that raises `insufficient_privilege` if a non-`service_role` / non-`postgres` caller tries to set `is_meta_reviewer = true`. The admin provisioning server action (`apps/web/app/admin/reviewer-account/actions.ts`) runs `requireAdmin()` and then writes through the service-role Supabase client + the direct Drizzle connection — both of which match the trigger's role allowlist. Every other UPDATE to `user_settings` in the codebase (`packages/db/src/settings.ts::saveUserSettings`, `launch-cap.ts`, `/concepts/[id]/generate/ack-action.ts`, `/runs/[id]/actions.ts`, `/settings/actions.ts`, `/api/auth/callback/route.ts`, `handle-approval-decision.ts`) only writes a column-level whitelist that excludes `is_meta_reviewer`. Regression test: `packages/db/tests/is-meta-reviewer-self-grant-block.test.ts`.

---

## 5. Per-permission justifications

Paste verbatim into the App Review submission.

**ads_management** — Ads Bot creates, reads and updates campaigns, ad sets, ads and creatives on the customer's behalf. Every create emits `status=PAUSED` and is logged to `meta_api_call_logs` with the customer's user id. No automated budget increases without the customer's configured scale rules firing a safety-gated server-side evaluation.

**ads_read** — The performance poller calls `/{ad_id}/insights` on the customer-configured cadence (default 30 min) to render their dashboard (spend, CPC, CPM, CTR, ROAS) and evaluate kill/scale rules. Insights data is cached in `performance_logs` and visible only to the row owner via Supabase RLS.

**business_management** — Required to enumerate the customer's Business Managers at onboarding so they can pick which BM to work in. We call `/me/businesses` once at Connect, and `/{business_id}/owned_ad_accounts` + `/{business_id}/client_ad_accounts` on the ad-account picker.

**pages_show_list** — Needed for the launch flow. The ad creative builder requires a Page id (`video_data.page_id` or `object_story_spec.page_id`). We call `/me/accounts` after Connect to render the customer's Page picker.

**pages_read_engagement** — The `/me/accounts` response under this scope returns per-Page `access_token` values that the ad creative call requires to attach a Page the user does not own as `admin` directly. Without this scope `access_token` is omitted and launches that use a Page the user manages via a Business asset-grant fail at `create ad creative`. The token is stored encrypted in `meta_connections.pages[].access_token_encrypted` and used only for creative calls.

**Marketing API Standard Access tier** — We launch and manage ads for independent media buyers running their own ad accounts. Volume is strictly rate-limited by our internal reservation layer (60% of Meta's bucket) and every call is per-user, not platform-wide.

---

## 6. Required API test calls for reviewer

Paste into Graph API Explorer with the reviewer's access token.

| #   | Call                                                                  | Expects                                      |
| --- | --------------------------------------------------------------------- | -------------------------------------------- |
| 1   | `GET /me?fields=id,name`                                              | reviewer's FB id                             |
| 2   | `GET /me/businesses`                                                  | reviewer's Business Managers                 |
| 3   | `GET /me/adaccounts?fields=id,name,account_status,currency`           | reviewer's ad accounts                       |
| 4   | `GET /me/accounts?fields=id,name,access_token,category`               | reviewer's Pages with per-Page tokens        |
| 5   | `GET /debug_token?input_token=<their token>&access_token=<app token>` | `scopes_json` contains all 5 required scopes |

The app's own retry of each of those calls lands in `meta_api_call_logs` inside the reviewer account so Meta can see the audit trail.

---

## 7. Screencast recording plan

Target length: 4–5 minutes.

| Timestamp | Action                                                                                             | Expected on screen                                                          |
| --------- | -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| 0:00      | Open `https://app.ads-bot.com/login`                                                               | Login form                                                                  |
| 0:10      | Enter reviewer credentials, submit                                                                 | Redirect to `/dashboard` (billing skipped via `is_meta_reviewer`)           |
| 0:25      | Navigate to `/settings/connections?tab=meta`                                                       | Meta Connect card visible                                                   |
| 0:35      | Click **Connect with Facebook**                                                                    | Redirects to Facebook consent screen with 5 scope grants                    |
| 0:55      | Approve the consent                                                                                | Redirect to `/settings/connections?tab=meta` with "Connection active" state |
| 1:10      | Click **Select ad accounts**                                                                       | Reviewer's ad account list rendered                                         |
| 1:20      | Pick one ad account                                                                                | Confirmation; Pages section populates                                       |
| 1:30      | Pick a Page                                                                                        | Confirmation                                                                |
| 1:45      | Navigate to `/concepts/new`                                                                        | Concept upload form                                                         |
| 1:55      | Upload a provided MP4 + fill headline/offer URL                                                    | Form validates                                                              |
| 2:10      | Click **Generate variations**                                                                      | Dispatches VidLab job, "Processing" state                                   |
| 2:40      | Navigate to `/runs/[id]` after variants render                                                     | Grid of variants                                                            |
| 3:00      | Pick one variant, click **Approve + launch** (mock mode)                                           | Launch dialog                                                               |
| 3:15      | Confirm; wait for success toast                                                                    | Redirect to `/launched`                                                     |
| 3:30      | Show the launched ad row (status: `active`, Meta object: `PAUSED`)                                 | DISAPPROVED / PAUSED chip rendered                                          |
| 3:45      | Open the ad in Ads Manager (new tab)                                                               | Meta shows the campaign/ad set/ad all PAUSED                                |
| 4:15      | Back in Ads Bot, open `/settings/account`                                                          | Delete account section visible                                              |
| 4:30      | Show the data-deletion-status page `https://app.ads-bot.com/data-deletion-status?code=<test code>` | Public, no login required                                                   |

---

## 8. Reviewer navigation path

```
https://app.ads-bot.com/login
  → sign in
  → /dashboard            (billing bypass via is_meta_reviewer)
  → /settings/connections?tab=meta
  → Connect with Facebook → consent → back to /settings/connections
  → Select ad accounts → pick one
  → /concepts/new → upload + fill → Generate
  → /runs/[id] → Approve + launch (mock)
  → /launched → see the paused ad
  → /settings/account → Delete account form visible (do NOT submit during review)
```

---

## 9. Remaining manual Meta Dashboard actions

Operator must complete these before submission:

- **App icon:** upload 1024×1024 PNG. (Not stored in repo — operator holds it.)
- **Category:** pick "Business and Pages".
- **Privacy Policy URL:** `https://app.ads-bot.com/privacy`
- **Terms of Service URL:** `https://app.ads-bot.com/terms`
- **Data Deletion URL:** `https://app.ads-bot.com/data-deletion-status`
- **App Domain:** `app.ads-bot.com`
- **Valid OAuth Redirect URIs:** `https://app.ads-bot.com/api/meta/callback`
- **Business verification:** complete via CLICKING SRL's registration documents.

---

## 10. Post-approval BISU validation plan

Do **not** flip `META_LOGIN_MODE` unconditionally after approval. Steps:

1. Pick one operator-owned test FB user allow-listed in `META_USER_OAUTH_ALLOWLIST`.
2. In the deployed app, click **Connect with Facebook** with `?mode=bisu` (route already supports the override — see the new tests in step 4).
3. After the OAuth round-trip, check the server logs + the row in `meta_connections` for `connection_method='fb_login_business'` + `scopes` = the full 5-scope set.
4. Hit `/debug_token?input_token=<new token>&access_token=<app token>` and confirm `scopes_json` contains all 5 required scopes. If Meta returns anything less, BISU still has insufficient scopes — stay on `user`, file a Meta support ticket.
5. If step 4 passes: launch one MOCK ad through the BISU connection. Verify `effective_status` reads back without error.
6. If step 5 passes: flip `META_LOGIN_MODE=bisu` for a single deploy, with the operator's own FB user allowlisted so you can re-test if anything goes wrong.
7. If the next 48h of traffic looks healthy (no new `scopes_insufficient` revoke rows, no launcher aborts), un-allowlist the operator — the deploy is BISU-first globally.

**Hard rule:** if step 4 reports fewer than 5 scopes, do nothing further. Publishing the app does not change the scope BISU grants — Meta decides that server-side on each token mint.

---

## 11. Items flagged for operator confirmation

Not invented by this release — list of facts the operator holds:

- **CLICKING SRL registered address.** Needed for the Meta Business Verification document upload and for the privacy policy footer (optional but normal).
- **Jurisdiction / governing law.** TOS currently says nothing explicit — Romania is implied by CLICKING SRL registration; confirm before paid tiers.
- **GDPR representative in the EU** (if any). We process EU personal data; CLICKING SRL being in Romania (EU member state) satisfies this by default, but a named DPO or representative is a privacy-policy addition worth considering before paid tiers.
- **Subprocessor contract status.** Supabase, Vercel, Inngest, Sentry, Whop, Anthropic, OpenAI, Replicate, VidLab, Meta, Telegram all have DPAs available — operator should accept the ones not yet accepted.
- **App icon.** Already uploaded by the operator — not a Polish-31.0.98 task.
- **Reviewer Supabase user id.** Printed on screen by `/admin/reviewer-account` after provisioning. Must land in `META_USER_OAUTH_ALLOWLIST` CSV before the reviewer tries to connect. **Not** the reviewer's Facebook user id — see section 4.
- **Does the operator want the account-deletion flow to send an email confirmation step?** This release relies on the typed-email confirmation UI + the 30-day grace window + a Telegram ping to the operator on every request. An email confirm-link step is additive if desired.

---

## 12. Release-readiness operator checklist (Polish-31.0.98)

Execute in this order. The App icon is **already uploaded** — do not list it as outstanding.

1. **Apply migrations** in the Supabase SQL Editor, in file order:

   ```sql
   -- 0052_meta_reviewer_flag.sql (shipped 31.0.97; re-run is a no-op)
   alter table user_settings add column if not exists is_meta_reviewer boolean not null default false;
   ```

   ```sql
   -- 0053_lock_is_meta_reviewer.sql (new in 31.0.98)
   -- Full file in supabase/migrations/0053_lock_is_meta_reviewer.sql — apply it verbatim.
   ```

   Verification query:

   ```sql
   select column_name, data_type, is_nullable, column_default
     from information_schema.columns
    where table_name = 'user_settings' and column_name = 'is_meta_reviewer';
   -- expect: is_meta_reviewer | boolean | NO | false

   select tgname from pg_trigger where tgname = 'user_settings_prevent_meta_reviewer_self_grant';
   -- expect: one row
   ```

2. **Confirm Vercel is on the Polish-31.0.98 commit SHA** (Deployments tab). The new SHA will land after this release's `git push`.

3. **Confirm Vercel environment variables are already set** (do NOT recreate):
   - `META_APP_ID` = your prod value
   - `META_APP_SECRET` = your prod value (sensitive)
   - `META_CONFIG_ID` = `2183918178914488` (BISU config)
   - `META_USER_CONFIG_ID` = `1184361493958027` (USER mode)
   - `META_LOGIN_MODE` = `user` (**do not flip to `bisu`**; see section 10)
   - `META_GRAPH_API_VERSION` = `v27.0`
   - `META_REDIRECT_URI` = `https://app.ads-bot.com/api/meta/callback`
   - `NEXT_PUBLIC_APP_URL` = `https://app.ads-bot.com`

4. **Provision the reviewer account.** Navigate to `https://app.ads-bot.com/admin/reviewer-account` (admin login required). Click **Provision**. Record the **email**, **password**, AND **Supabase user UUID** printed on screen.

5. **Allowlist the UUID.** On Vercel → Settings → Environment Variables, append the UUID from step 4 to `META_USER_OAUTH_ALLOWLIST` (CSV). Redeploy or wait for propagation.

6. **Confirm the FB Login for Business configuration `1184361493958027`** on developers.facebook.com has all 5 scopes enabled: `ads_management`, `ads_read`, `business_management`, `pages_show_list`, `pages_read_engagement`. If any are missing, add them in the config dashboard — Vercel env is not enough.

7. **Operator smoke test.** Log out, then log back in as the reviewer email + password from step 4. Visit `/settings/connections` → Connect → verify you see Pages + Ad Accounts after consent. Disconnect. Log out.

8. **Submit the App Review on the Meta Dashboard.** Use the reviewer credentials from step 4, the per-permission justifications in section 5, and the screencast plan in section 7. **Do not re-list the app icon** — it is already uploaded.

### What's intentionally NOT in the operator checklist

- **App icon.** Already uploaded by the operator.
- **BISU mode flip.** Deferred to the post-approval canary plan in section 10.
- Anything else that would be a Vercel env change not justified above. The 31.0.98 release itself required no env-var additions beyond keeping the existing set (migration 0053 reuses the already-configured `DATABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` paths).

---

## 13. DB integration test coverage — Polish-31.0.98

The `packages/db` tests skip when `TEST_DATABASE_URL` is unset. The 31.0.98 pre-submission audit ran them against a disposable Docker Postgres 15 container with Supabase-specific functions stubbed and all 53 migrations applied in order. Result:

```
Test Files  11 passed (11)
Tests       43 passed (43)
```

Stubs applied (`/tmp/.../scratchpad/stubs.sql` — NOT committed): `auth` / `extensions` / `vault` / `storage` schemas, `auth.users` minimal shape, `auth.uid()` reading `request.jwt.claim.sub` / `request.jwt.claims.sub`, `auth.jwt()`, `auth.role()`, `vault.create_secret`, the Supabase role allowlist (`anon` / `authenticated` / `service_role` / `postgres`), `pgcrypto` + `citext` extensions in `extensions` schema. Any test that depends on behavior these stubs can't reproduce (e.g. a Supabase-GoTrue-issued JWT) is documented in-test with a skip-if-unavailable guard.

Two test skews surfaced the moment `TEST_DATABASE_URL` was set and were fixed in 31.0.98 (test-only changes, no production code touched):

- `onboarding-state.test.ts` asserted a 4-key `completed` shape (`tos`, `risk`, `meta`, `telegram`) that was trimmed to 2 keys in Polish-29.0.8 Commit 117 when the default video path became credit-backed Seedance. Expectations now match the 2-key shape.
- `telegram-link-redemption.test.ts`'s `seedCode` helper used `onConflictDoUpdate({ target: telegramConnections.userId })` but `telegram_connections` has no unique constraint on `user_id` (only `(id)` PK + `(link_code)` UNIQUE). The helper now uses delete-then-insert instead.

### Account-deletion behavioral tests

`packages/jobs/tests/account-deletion-behavioral.test.ts` covers the six scenarios the brief enumerated, driving `accountDeletionHandler` with a mocked step runtime + mocked `@mbb/db` + mocked `@supabase/supabase-js`:

1. tenant isolation (deleting user A leaves user B intact)
2. 30-day grace (soft-pause lands immediately, hard-delete sits behind `step.sleep('30d')`)
3. credential removal (soft phase nulls `access_token_encrypted` + stamps `revoke_reason = account_deletion_requested`)
4. audit redaction (hard phase does NOT delete `audit_logs` rows; the 12-month redaction is the retention worker's job)
5. retry safety (the Inngest `idempotency: 'event.data.userId'` config is still pinned in source; a direct second invocation would re-try only the `delete-supabase-auth-user` step, which the test also exercises)
6. automation shutdown (post-soft-phase row has `status='revoked' + revokedAt set + accessTokenEncrypted=null`, exactly what the launcher precheck in `meta-ad-launcher.ts` refuses on — pin test also asserts the launcher source still has the gate)

Event-name clarification: the brief referred to `meta/account-deletion.requested`; the actual event name in this codebase is `account/deletion.requested` (the Meta webhook flow for FB data deletion is `meta/data-deletion.requested` and is a separate worker).

### No automated firing of `account/deletion.requested`

`git grep` across the whole repo:

```
$ grep -rn "account/deletion.requested" --include="*.ts" --include="*.tsx"
apps/web/app/settings/account/actions.ts:   name: 'account/deletion.requested',    # user-initiated UI button
packages/jobs/src/functions/account-deletion.ts: {event: 'account/deletion.requested'}  # the subscriber
```

The event is fired from exactly one place: the server action behind the Delete Account button at `/settings/account`. No cron, no admin batch, no startup script, no migration triggers it. `meta-deletion-retry.ts` runs on a daily cron but it fires `meta/data-deletion.requested` (Meta webhook retry — scoped to the BISU connection, not the user's account) — a different event and a different worker.

---

## 14. REQUIRED_SCOPES impact on existing connections — Polish-31.0.97/98

- `apps/web/app/api/meta/callback/route.ts` has `REQUIRED_SCOPES = [ads_management, ads_read, business_management, pages_show_list, pages_read_engagement]` and refuses a NEW OAuth callback that is missing any of them.
- `packages/jobs/src/functions/meta-ad-launcher.ts` only re-validates `ads_management + business_management` against the stored `scopes_json.scopes` on every launch (two blocks: one for BISU, one for USER — both identical required-list).

Consequence:

- **Existing valid connections** (BYOK and older BISU) are not broken — their stored `scopes_json` may or may not contain the three new scopes, but the launcher only enforces the two functionally-required ones. Launches continue.
- **New reconnects** are stricter. The operator must confirm the FB Login for Business USER config `1184361493958027` on developers.facebook.com has all 5 scopes enabled (step 6 above); if not, add them in the config — Vercel env is not enough.

Regression tripwire: `apps/web/__tests__/meta-launcher-required-scopes-subset-0098.test.ts` extracts both arrays from source and pins the strict-subset relationship. A future edit that tightens the launcher's required-list to match the callback would retroactively break existing connections — the test fails loudly if that happens, forcing the author to come back and say so on purpose.
