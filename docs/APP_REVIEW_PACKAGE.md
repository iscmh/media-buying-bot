# Meta App Review submission package — Polish-31.0.97

Release target: `Polish-31.0.97` on branch `claude/setup-multitenant-saas-mvp-OssDw`.
Deployed version visible at `/api/health` and `/api/version`.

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
| Test suite                    | **Done** — 352 shared, 349 web, 252 jobs, 76 meta-api all green.                                                                                                    |
| Live launches                 | **Not run** per scope guards.                                                                                                                                       |

Go: submit.

---

## 2. Vercel env var changes required

Set before deploy:

| Variable                    | Old               | New                            | Notes                                                                                 |
| --------------------------- | ----------------- | ------------------------------ | ------------------------------------------------------------------------------------- |
| `META_API_VERSION`          | `v21.0` (default) | `v27.0` (default)              | Picked up from `packages/shared/src/env.ts`. Explicit env override continues to work. |
| `META_LOGIN_MODE`           | `user`            | `user` (unchanged)             | **Do not flip to `bisu`** until section 10's canary passes.                           |
| `META_USER_OAUTH_ALLOWLIST` | existing          | existing + reviewer FB-user id | Reviewer account's `auth.users.id` must be in this CSV for USER mode.                 |
| `SUPABASE_SERVICE_ROLE_KEY` | existing          | existing                       | Required by the new reviewer-account admin page + account-deletion worker.            |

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

1. Deploy the Polish-31.0.97 code + apply migration 0052.
2. Sign in as an admin user (`users.role = 'admin'`).
3. Navigate to `https://app.ads-bot.com/admin/reviewer-account`.
4. Enter the email Meta's reviewer supplied. Click **Create reviewer account**.
5. The page shows the email + generated password **once**. Copy both. The plaintext is never stored.
6. In Vercel, append the new user's Supabase id to `META_USER_OAUTH_ALLOWLIST` (CSV).
7. Hand the credentials to Meta's reviewer.

Audit event written: `admin_meta_reviewer_account_created`.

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
- **App icon.** 1024×1024 PNG for the Meta Dashboard upload.
- **Reviewer FB user id.** Must land in `META_USER_OAUTH_ALLOWLIST` CSV before the reviewer tries to connect.
- **Does the operator want the account-deletion flow to send an email confirmation step?** This release relies on the typed-email confirmation UI + the 30-day grace window + a Telegram ping to the operator on every request. An email confirm-link step is additive if desired.
