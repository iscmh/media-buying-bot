/**
 * Polish-21.0.15: single source of truth for the shipped Polish
 * version. Imported by:
 *
 *   - packages/jobs (worker → composite-row metadata + cold-start log)
 *   - apps/web `/api/health` (curl-verifiable freshness endpoint)
 *   - apps/web `/api/version` (dedicated version endpoint)
 *
 * A shared constant creates a cross-package import chain that MUST
 * rebuild every downstream when this file changes — no more "did
 * Vercel actually pick up the packages/jobs change?" guessing.
 *
 * ---------------------------------------------------------------
 * WHY THIS EXISTS — Polish-21.0.15 root-cause diagnostic
 * ---------------------------------------------------------------
 * Job 961281c5 showed `polish_version: null` on a failed RETRY
 * even though Vercel dashboard confirmed the Polish-21.0.14 SHA
 * (1065775) as deployed. Root cause was likely Inngest's
 * documented behavior: retries of an IN-FLIGHT job execute
 * against the function version that was live when the job was
 * FIRST invoked — not the currently-deployed version. So a job
 * originally submitted pre-Polish-21.0.14 keeps running the old
 * code on every retry.
 *
 * Diagnosis protocol for a "did the deploy stick?" report:
 *   1. Curl `/api/health` — reports POLISH_VERSION. If the value
 *      isn't the SHA-in-question, the deploy legitimately didn't
 *      stick (rare — check Vercel build logs).
 *   2. If /api/health shows the expected version but composite
 *      rows still say polish_version=null, submit a NEW job (not
 *      a retry). Inngest's frozen-version-per-job behavior means
 *      retries never see new code.
 *   3. To force an in-flight job onto the new code: cancel it in
 *      the Inngest dashboard and re-invoke — Inngest treats that
 *      as a new submission and picks up the current function
 *      version.
 */

/**
 * Bumped on every Polish release. Format: MAJOR.MINOR.PATCH.
 * Change here → next `pnpm build` cascades through @mbb/jobs +
 * apps/web (both `transpilePackages`-linked to @mbb/shared).
 *
 * Polish-27.0.0 (MAJOR bump from 26.0.14) marks the legacy UGC
 * surface nuke — HeyGen / Hedra / WaveSpeed / Replicate / Kie /
 * MakeUGC / ElevenLabs UGC pipelines all rejected on quality;
 * deck cleared for the Polish-28 Seedance 2.5 + Higgsfield Speak v2
 * + ElevenLabs BYOK rebuild.
 */
export const POLISH_VERSION = '31.0.98';

/**
 * Short human-readable slug that pairs with the version for at-a-
 * glance context in the /api/health response. Update alongside
 * POLISH_VERSION when the release ships a materially different fix
 * pattern. Kept intentionally terse post-Polish-27 — the sprawling
 * release notes made this string unreadable and a single stray
 * apostrophe could break the module load; ship-day narratives
 * belong in commit messages, not runtime constants.
 */
export const POLISH_RELEASE_NAME =
  'Polish-31.0.98 — pre-submission resolution of 4 reviewer-flagged concerns. (1) Documented that META_USER_OAUTH_ALLOWLIST gates on the reviewer accounts Supabase user id, not on their Facebook user id — admin/reviewer-account/page.tsx copy corrected and docs/APP_REVIEW_PACKAGE.md section 4 + 12 rewritten with the exact operational sequence (admin provisions → copies UUID → appends to Vercel allowlist → reviewer logs in → their session carries the allowlisted UUID). (2) Hardened the billing-bypass column at the storage layer: new migration 0053_lock_is_meta_reviewer.sql adds a BEFORE INSERT/UPDATE trigger on user_settings that raises insufficient_privilege if a non-service_role / non-postgres caller (i.e. an anon or authenticated PostgREST client) tries to set is_meta_reviewer=true. Regression test packages/db/tests/is-meta-reviewer-self-grant-block.test.ts (4 cases) pins the allow-service-role / block-authenticated / multi-column-payload-refusal / plain-column-still-works contract against a disposable Postgres. (3) packages/jobs/tests/account-deletion-behavioral.test.ts — 6 new behavioral tests for the account-deletion worker: tenant isolation, 30-day grace (step.sleep order), credential removal on soft phase, audit redaction (hard phase does NOT delete audit_logs rows; retention worker does the 12-month in-place redact), retry safety (Inngest idempotency: event.data.userId pinned in source), automation shutdown (post-soft row shape matches exactly what the launcher precheck refuses on). Runs against mocked step runtime + mocked @mbb/db + mocked @supabase/supabase-js — no real DB needed. (4) Confirmed by grep that account/deletion.requested is fired from exactly one place: the server action behind the Delete Account button at /settings/account. No cron, no admin batch, no startup script, no migration triggers it — the meta-deletion-retry cron fires meta/data-deletion.requested (Meta webhook retry), which is a separate event + worker. (5) New regression apps/web/__tests__/meta-launcher-required-scopes-subset-0098.test.ts: extracts REQUIRED_SCOPES from the callback route source and `const required = [...]` from the launcher source, asserts the launcher list is a STRICT SUBSET of the callback list. Pins the intentional asymmetry (callback = 5 scopes to pass Meta App Review on NEW OAuth; launcher = 2 launch-blocking scopes so EXISTING valid connections keep launching). (6) Disposable-Postgres @mbb/db test suite: 11/11 files, 43/43 tests — two test skews fixed (test-only, no production code touched): onboarding-state.test.ts expectations trimmed from 4-key `completed` shape (pre-29.0.8) to the current 2-key shape, and telegram-link-redemption.test.ts seedCode helper rewritten from onConflictDoUpdate on a non-unique target to a delete-then-insert. Preservation audit: all 11 Polish-31.0.89 revoke_reasons intact; all 5 Polish-31.0.92 launcher gates intact; FORCED_STATUS_PAUSED still 4 call sites in launch.ts; Polish-31.0.93 placement validator + retry idempotency audit events unchanged; Polish-31.0.96 configured/effective status sync + poller connectionId scoping unchanged; Polish-31.0.97 REQUIRED_SCOPES invariant intact and reinforced by the new strict-subset tripwire. BYOK + BISU + Wan 4 + Claude logic untouched. Test campaign 52654895189820 untouched. No destructive DB changes. No live ad launches. No modifications to any existing Meta object. No weakened security gates. App icon already uploaded by operator and intentionally NOT re-listed in the operator checklist.) 31.0.97 — complete Meta App Review readiness release. (A1) Centralized Meta Graph API version: packages/meta-api/src/diagnostic.ts, packages/meta-api/src/launch.ts (graph-video raw-fetch block for upload/poll/thumbnail) and apps/web/lib/meta/graph-api.ts now resolve via metaGraphApiVersion() instead of local v20/v21 literals; packages/shared/src/env.ts default aligned to v27.0. (A2) The three graph-video.facebook.com / /{video_id} raw fetches in launch.ts now use a shared appendAppsecretProof helper that enforces the Polish-31.0.84 scoping rule (fb_login_business + fb_login_user_oauth only). (A4) Deleted the legacy /api/auth/meta/start + /api/auth/meta/callback OAuth routes (pre-FB-Login-for-Business). (B2) /api/meta/callback REQUIRED_SCOPES extended to the 5-scope App Review set (ads_management, ads_read, business_management, pages_show_list, pages_read_engagement); META_FB_LOGIN_BUSINESS_SCOPES expanded to match; new apps/web/__tests__/meta-required-scopes-0097.test.ts pins the invariant across both @mbb/shared constants and the route source. (B1) META_LOGIN_MODE NOT flipped — stays `user` for review submission; post-approval canary plan lives in docs/APP_REVIEW_PACKAGE.md. (C1-C4) New /admin/reviewer-account provisioning page: uses supabase.auth.admin.createUser (NOT raw INSERT), upserts user_settings.is_meta_reviewer=true, audit event admin_meta_reviewer_account_created, one-time password display. New user_settings.is_meta_reviewer column via migration 0052_meta_reviewer_flag.sql (additive). checkActiveSubscription adds the meta_reviewer bypass reason — same effect as founding_member, no other privileges. (D1-R2) New packages/jobs/src/functions/audit-log-retention.ts — monthly cron redacts audit_logs rows older than 12 months in place (user_id → NULL, event_data → {_redacted: true}); idempotent. (D1-R3) New /settings/account page + delete-account-form.tsx + actions.ts + packages/jobs/src/functions/account-deletion.ts — 30-day soft-pause (every meta_connection revoked, revokeReason=account_deletion_requested, token wiped) → step.sleep("30d") → hard-delete transaction through performance_logs → launched_ads → pending_approvals → generated_creatives → generation_jobs → concepts → ai_provider_connections → tool_connections → telegram_connections → meta_connections → user_settings → supabase.auth.admin.deleteUser. Idempotent on event.data.userId. (D1-R5) Subprocessors section added to privacy.ts naming Supabase, Vercel, Inngest, Sentry, Whop, Anthropic/OpenAI/Replicate/VidLab, Meta, Telegram. (D2) TOS "You bring your own Meta credentials" section rewritten to describe FB Login for Business as the primary flow; BYOK retained as admin-only fallback. PRIVACY_VERSION + TOS_VERSION bumped 2026-12-25 → 2026-12-26 (forces TOS re-acceptance). (D3) support@ads-bot.com → denis@clicking.gg everywhere. (D4) /data-deletion-status, /privacy, /terms, /legal/privacy, /legal/tos confirmed public via middleware PUBLIC_PATHS (data-deletion-status previously relied on no explicit redirect but now listed for clarity). (E1-E2) /data-deletion-status broken link to "Account Settings → Delete Account" fixed — now links to /settings/account. (H) Test fixes: 17 shared-package failures and 4 web failures all resolved. Root causes: (a) 16 of the 17 shared fails came from test baselines missing the Polish-25.7 assumedConversionValueUsd field; added to 6 test files (stale-baseline, not a real bug). (b) The no-jargon-leaks tripwire caught a real Polish-28.4.4 version reference in a user-facing meta-error-guidance diagnosis string — rewritten; persona-synthesizer.ts allowlisted because its import specifier string "./polish23-vision-analysis" is a bundle path, not user copy. (c) 2 web connected-providers-helper fails came from the test asserting a ConnectedProviders shape that was missing the Polish-25 makeugc slot (stale). (d) 2 web simplified-form-helpers source-regex fails pinned UI strings removed during the VidLab PIVOT rewrite — removed with a note pointing at the current shape. No assertions weakened; no tests silenced. Preservation audit: all 11 Polish-31.0.89 revoke_reasons intact (10 original + account_deletion_requested new); all 5 Polish-31.0.92 launcher gates intact; FORCED_STATUS_PAUSED still 4 call sites in launch.ts; Polish-31.0.93 placement validator + retry idempotency audit events unchanged; Polish-31.0.96 configured/effective status sync + poller connectionId scoping unchanged. BYOK + BISU + Wan 4 + Claude logic untouched. Test campaign 52654895189820 untouched. No destructive DB changes. No live ad launches. No modifications to any existing Meta object. Submission package documented in docs/APP_REVIEW_PACKAGE.md (reviewer account provisioning, Vercel env var set, migration 0052 SQL, 7-permission justifications, Graph API Explorer test calls, screencast outline, post-approval BISU canary plan, items flagged for operator confirmation).';

/**
 * Frozen at module-load time so cold-start diagnostics have a
 * stable value even if a caller mutates process.env mid-execution.
 * Consumed by /api/health for release-SHA reporting when the
 * platform sets VERCEL_GIT_COMMIT_SHA (Vercel does by default).
 */
export const POLISH_RELEASE_SHA: string =
  process.env['VERCEL_GIT_COMMIT_SHA'] ??
  process.env['GIT_COMMIT_SHA'] ??
  '(unknown — set VERCEL_GIT_COMMIT_SHA or GIT_COMMIT_SHA)';
