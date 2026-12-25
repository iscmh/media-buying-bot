import { describe, expect, it } from 'vitest';
import { POLISH_RELEASE_NAME, POLISH_RELEASE_SHA, POLISH_VERSION } from '../src/polish-version';

describe('Polish-21.0.15: POLISH_VERSION constant', () => {
  it('is a MAJOR.MINOR.PATCH string in the Polish-21/23/24/25/26/28 series', () => {
    // Regression pin: any typo (`25..0.2`, `25.0.2-beta`, trailing
    // whitespace) breaks downstream string-format consumers. Keep
    // the schema tight so a future bump can only land clean values.
    // Polish-25 launched patch-only (25.0.x) with the MakeUGC pivot;
    // Polish-25.1 is the first MINOR bump for the UX-layer overhaul.
    // Polish-25.6 = launch-readiness milestone.
    // Polish-26.0 Commit 61: first Polish-26 release lands the HeyGen
    // v3 backend replacement. Regex now permits the "26" major slot.
    expect(POLISH_VERSION).toMatch(
      /^2(1|3|4|5|6|7|8|9|10)\.\d+\.\d+$|^26\.\d+\.\d+$|^28\.\d+\.\d+$|^29\.\d+\.\d+$|^30\.\d+\.\d+$|^31\.\d+\.\d+$/,
    );
    // Polish-28.4.0 Commit 98: Meta launch backend un-hardcoded. The
    // 28.\d+.\d+ arm above already covers 28.4.x — no regex bump
    // needed. Pinned here so a future extractor can grep the version
    // history without hunting through commit messages.
    // Polish-28.3.0 Commit 85: MINOR-bump for variations pipeline is
    // covered by the existing 28.\d+.\d+ arm above.
  });

  it('is currently 31.0.96 (Polish-31.0.96 — Meta configured + effective status sync, DISAPPROVED handling, scale exclusion, poller connection scoping. First real end-to-end launch exposed that the UI showed the ad as "active" when Meta had it PAUSED and effective_status was DISAPPROVED (Meta ad review rejection). Fixes: (1) Launcher now persists configured_status="PAUSED" immediately after every Meta create and fetches effective_status from /{id}?fields=id,status,effective_status,ad_review_feedback on the per-ad step. (2) Performance poller syncs effective_status on every poll cycle; audit event meta_ad_effective_status_changed on each transition; Telegram ping on DISAPPROVED / WITH_ISSUES transition with ad_review_feedback summary when available. (3) Scale/kill evaluator skips ads whose effective_status is anything other than ACTIVE — PAUSED, PENDING_REVIEW, DISAPPROVED, WITH_ISSUES, IN_PROCESS, and all *_PAUSED / ARCHIVED / DELETED variants — with audit event meta_ad_scale_skipped_ineffective_status on skip. (4) launched_ads now carries connection_id; launcher writes it on insert; poller reads it per-ad and refuses to fall back to a different connection. Legacy (pre-0.96) rows fall back to resolveActiveMetaConnectionId with an audit event. If the row-scoped connection is revoked, poller marks the row polling_paused_awaiting_reconnect (new enum value) — no Meta calls. (5) Shared effective-status mapping (apps/web/lib/meta/effective-status.ts) drives UI chip rendering; DISAPPROVED renders red with click-to-expand ad_review_feedback, never as "active" or "launch failed." (6) Launch failures (DB status rejected_by_meta / launch_failed from launcher catch block) render distinctly from Meta effective status. Migration 0051 purely additive (ALTER COLUMN IF NOT EXISTS for configured_status + effective_status + connection_id on launched_ads; ALTER TYPE launched_ad_status ADD VALUE IF NOT EXISTS polling_paused_awaiting_reconnect). BYOK + BISU + Wan 4 + Claude + Polish-31.0.89/92/93 unchanged. Test ad on Meta (campaign 52654895189820) unchanged — PAUSED + DISAPPROVED as-is.) 31.0.95 — Meta-App-Review content polish on /privacy and /legal/tos. Named CLICKING SRL as the operating entity in both documents; replaced vague "operator email on file" contact with denis@clicking.gg in the privacy Contact section and added a new Contact section to the ToS. Removed the pre-paid-tier "counsel review pending" disclosure banners from both pages (banner constants now empty strings; page headers conditionally render the trailing clause so the banners can be reinstated without template changes). Replaced the stale Arcads/HeyGen/Creatify vendor-availability callout in the ToS with a generic "AI providers the platform uses" reference, since those three providers were removed in Polish-31.0.72. Bumped PRIVACY_VERSION 2026-07-28 → 2026-12-25 and TOS_VERSION 2025-05-01 → 2026-12-25, which forces existing users through /onboarding/tos re-acceptance on next login. No behavioral code changes. Prior content coverage (Meta integration, BYOK token storage, subprocessors, retention, encryption, deletion) unchanged.) 31.0.94 — URL aliases to /legal/privacy and /legal/tos. 31.0.93 — Operator-facing bug: the first real paused-launch of Polish-31.0.92 failed at ad-set create with Meta Graph API v27.0 error code 100 / subcode 1815433: `facebook_positions contains invalid value "reels"`. In v27.0 the Facebook Reels value is `facebook_reels`; the bare literal `reels` is valid only for instagram_positions. Pre-0.93 the web launch form (apps/web/app/runs/[id]/launch-config-form.tsx FB_POSITIONS) shared a "reels" chip with the Instagram list and the launcher passed it through unchanged, so Meta rejected the ad set. Fix: (1) New packages/meta-api/src/placements.ts as single source of truth for the four per-platform v27.0 allowlists (facebook_positions, instagram_positions, audience_network_positions, messenger_positions) with user-facing labels → Meta values, plus assertValidPlacementValues that throws a loud Error with an actionable hint when a caller emits a cross-platform value. (2) createAdSet in @mbb/meta-api/launch.ts calls assertValidPlacementValues in the manual-placement branch BEFORE building the targeting body, so a malformed launch config fails at the API layer with the specific offending value + replacement hint instead of a generic Meta 4xx. (3) FB_POSITIONS / IG_POSITIONS / AN_POSITIONS / MSGR_POSITIONS in launch-config-form.tsx expanded to every v27.0 value; the "reels" chip on FB is now "facebook_reels" and the IG "reels" chip is unchanged — they are different values on different fields. (4) New packages/meta-api/tests/placements-v27.test.ts: round-trip equality between the form arrays and the @mbb/meta-api constants, negative tests (`reels` NEVER emitted into facebook_positions, `facebook_reels` NEVER emitted into instagram_positions), and the invariant that every exposed placement has a v27.0 mapping entry. (5) DB-level retry idempotency: create-shared-campaign now checks launched_ads for any prior row with (generationJobId=this, userId=this, metaCampaignId NOT NULL AND NOT dry_run_*) and reuses it instead of calling Meta a second time — closes the across-invocation gap that Inngest step.run cache does not cover (the within-invocation gap is already handled by step.run memoization). launch-${variant.id} applies the same reuse rule per-variant: if a prior row has status=active with non-dry_run metaAdId + metaAdSetId + metaCreativeId + metaCampaignId, short-circuit without touching Meta. New `meta_launcher_reused_campaign` and `meta_launcher_reused_variant` audit events on each reuse. No DB migrations — launched_ads columns already carry every id we reuse. (6) FORCED_STATUS_PAUSED unchanged — all 4 call sites in @mbb/meta-api/launch.ts still emit status=PAUSED, and the reuse branch inherits an already-PAUSED Meta object (never flipped to ACTIVE on retry). All 11 Polish-31.0.89 revalidation revoke_reasons intact. All 5 Polish-31.0.92 launcher gates intact. BYOK + BISU + Wan 4 + Claude logic untouched.)', () => {
    // The value MUST match packages/shared/src/polish-version.ts.
    // Bumping the constant without updating this pin fails CI —
    // that's the point: a version bump is a deliberate act, not
    // a silent edit.
    expect(POLISH_VERSION).toBe('31.0.96');
  });

  it('POLISH_RELEASE_NAME is a non-empty human-readable slug', () => {
    expect(typeof POLISH_RELEASE_NAME).toBe('string');
    expect(POLISH_RELEASE_NAME.length).toBeGreaterThan(0);
  });

  it('POLISH_RELEASE_SHA is a string (either env-injected SHA or the placeholder)', () => {
    // In test / local runs the placeholder fires. In Vercel prod
    // VERCEL_GIT_COMMIT_SHA is set and this becomes the real SHA.
    expect(typeof POLISH_RELEASE_SHA).toBe('string');
    expect(POLISH_RELEASE_SHA.length).toBeGreaterThan(0);
  });
});

describe('Polish-21.0.15: shared index re-exports', () => {
  it('POLISH_VERSION reachable from the @mbb/shared barrel', async () => {
    const barrel = await import('../src/index');
    expect(barrel.POLISH_VERSION).toBe(POLISH_VERSION);
    expect(barrel.POLISH_RELEASE_NAME).toBe(POLISH_RELEASE_NAME);
    // The @mbb/shared barrel is what apps/web + packages/jobs
    // import from. A future edit that removes the re-export line
    // (`export * from './polish-version'`) breaks the cross-
    // package rebuild chain silently — pin it here.
    expect(barrel.POLISH_RELEASE_SHA).toBeDefined();
  });
});
