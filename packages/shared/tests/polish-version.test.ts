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

  it("is currently 31.0.84 (Polish-31.0.84 — pre–App-Review Meta hardening on top of 31.0.83. Four code-level fixes, zero destructive migrations. (1) Disconnect UI (apps/web/app/connections/meta/connected-summary.tsx) was still wired to the legacy soft-delete server action; now POSTs to /api/meta/disconnect, shows a reversible confirmation dialog, and refreshes the route on success. The summary also surfaces the FB-Login-for-Business ad_accounts_json entries with ADVERTISE / ANALYZE badges pulled from each row's tasks[], and a \"Last activity\" line sourced from meta_connections.last_valid_at. The legacy actions.ts server action was deleted. (2) Meta data-deletion worker (packages/jobs/src/functions/meta-data-deletion.ts) no longer just revokes the token row — it hard-deletes the Meta-derived data the Platform Terms require, inside one db.transaction per user: meta_api_call_logs, performance_logs, daily_summaries, launched_ads (cascades pending_approvals), ads, ad_sets, campaigns, meta_pages, and the meta_connections row itself. User-owned data (concepts, generated_creatives, generation_jobs, tool_connections, ai_provider_connections, Supabase Storage uploads) is NEVER touched by this path. Each deletion writes an audit_logs row with event_type='meta_data_deletion_completed' + per-table counts + completed_at. /data-deletion-status reads that row by confirmation_code and shows \"received\" vs \"complete\" with the completion timestamp, calling out in generic language what was deleted vs retained. (3) appsecret_proof scoping (packages/meta-api/src/client.ts) is the critical fix: the 0.83 chokepoint appended appsecret_proof on EVERY Graph API call using META_APP_SECRET as the HMAC key, which breaks legacy manually-pasted tokens that may have been issued by a DIFFERENT Meta app. The proof is now computed ONLY when connection_method === 'fb_login_business' (the token is ours). MetaCallInput grew a connectionMethod field; every helper in launch.ts / lifecycle.ts / insights.ts / pages.ts grew the same field; every caller in packages/jobs (meta-ad-launcher, handle-approval-decision, poll-ad-performance) and in apps/web/app/runs/[id]/actions.ts reads meta_connections.connection_method and threads it through. markMetaConnectionInvalid + bumpMetaConnectionValid tightened to only touch the row matching that connection_method. (4) Deauth + data-deletion webhook handlers (apps/web/app/api/meta/deauthorize/route.ts, packages/jobs/src/functions/meta-data-deletion.ts) now filter the DB lookup on connection_method = 'fb_login_business' so a webhook verified with OUR app secret cannot affect a sibling manual-paste row that happens to share a Meta user id. Multi-match + no-match audit events added for operator visibility. Three new or extended tests: appsecret-proof-scoping (verifies proof is present for fb_login_business and absent for manual*/byok/null), meta-deauth-scoping (verifies the route filters by connection_method and only revokes matched BISU rows), meta-data-deletion (extended with cascade-coverage shape assertions that enumerate every Meta-derived table the worker deletes AND guard that concepts / generated_creatives / generation_jobs are NEVER in the delete set). No schema migration — all changes are code-level + runtime.)", () => {
    // The value MUST match packages/shared/src/polish-version.ts.
    // Bumping the constant without updating this pin fails CI —
    // that's the point: a version bump is a deliberate act, not
    // a silent edit.
    expect(POLISH_VERSION).toBe('31.0.84');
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
