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

  it('is currently 31.0.92 (Polish-31.0.92 — explicit connectionId in Inngest meta/launch.requested event + fail-closed launcher verification. Gap: Polish-31.0.91 fixed the validators to resolve the active meta_connections row via resolveActiveMetaConnectionId, but the background Inngest launcher (packages/jobs/src/functions/meta-ad-launcher.ts) still did its OWN findFirst by (userId, status=active, deletedAt null, revokedAt null) — no connection_method scoping, no ORDER BY. So the validator could land on the fresh fb_login_user_oauth row (which has pages + ad accounts) while the worker landed on a leftover BYOK row (empty pages / different ad accounts), launching ads against a different connection than the user approved — or failing the scope gate for no visible reason. Fix: (1) resolveActiveMetaConnectionId + OAUTH_METHODS lifted from apps/web/lib/meta/active-connection.ts into @mbb/db so the jobs package shares the same resolution rule; the web file now re-exports for backwards compat. (2) meta/launch.requested event payload extended with `connectionId: string | null` — nullable so legacy queued events from pre-31.0.92 still flow. (3) Every dispatcher (runs/[id]/actions.ts, api/v1/launches/route.ts, telegram/commands-launch.ts) resolves the active row via the shared helper and writes its id into the event; if no active connection resolves, the dispatcher aborts with a clear user-facing error rather than firing a doomed event. (4) New loadAndVerifyLaunchConnection helper in the launcher runs five fail-closed gates in order BEFORE any Meta call: tenant isolation (connection.userId === event.userId), active (status=active + deletedAt null + revokedAt null), token expiry (> now + 1h when set), ad account authorized (target in row.adAccountIds, with act_ prefix normalization — subsumes Polish-31.0.87), Facebook Page authorized (target in row.pages). Any gate fails: NonRetriableError, audit event, no Meta call. (5) Legacy events without a connectionId fall back to resolveActiveMetaConnectionId with a `meta_launcher_legacy_event_no_connection_id` audit event; all 5 gates still run against the fallback row. If the fallback resolves nothing, a second audit event `meta_launcher_legacy_event_resolve_failed` is written before the NonRetriableError. (6) Stale meta-launcher-scope-gate source-regex test replaced with 12 behavioral tests covering the primary path, legacy fallback, tenant mismatch, revoked/expired/unauthorized-account/unauthorized-page, granular target_ids normalization, BYOK happy path, missing-row and missing-fallback, plus a FORCED_STATUS_PAUSED grep assertion against @mbb/meta-api launch.ts. No DB migrations. All 11 Polish-31.0.89 revalidation revoke_reasons intact. PAUSED enforcement unchanged — FORCED_STATUS_PAUSED applied at every Meta object create. BYOK + BISU + Wan 4 + Claude logic untouched.)', () => {
    // The value MUST match packages/shared/src/polish-version.ts.
    // Bumping the constant without updating this pin fails CI —
    // that's the point: a version bump is a deliberate act, not
    // a silent edit.
    expect(POLISH_VERSION).toBe('31.0.92');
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
