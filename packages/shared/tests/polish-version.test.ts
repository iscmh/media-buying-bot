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

  it('is currently 31.0.86 (Polish-31.0.86 — fixes the BISU scope validation that Polish-31.0.85 regressed: /me/permissions returns per-user granted perms which for a BISU token is typically just public_profile, so the first real FB Login for Business OAuth test rejected a correctly-granted connection with scopes_insufficient. 0.86 switches callback introspection to /v27.0/debug_token called server-side with the app access token ({APP_ID}|{APP_SECRET}), which returns true granted scopes, granular_scopes (per-ad-account task delegation), token type (SYSTEM_USER), issuing app_id, is_valid, and expires_at. Adds a hard security check that debug_token.app_id MUST equal our META_APP_ID — rejects tokens from any other Meta app with revoke_reason=wrong_app_id. (2) /me/adaccounts response is now parsed into three explicit cases: fetch-failure (non-2xx or body.error) → revoke adaccounts_fetch_failed; empty data → revoke no_ad_accounts_granted; valid → cross-check against granular_scopes[ads_management].target_ids and persist only accounts with both. (3) Settings UI filters revokedAt IS NULL before rendering MetaConnectedSummary and surfaces per-reason error copy on the Connect form. (4) New sanitizeMetaResponse helper redacts token/secret/proof keys from any Meta body before it reaches audit_logs. (5) Ad launcher adds a scope precheck: NonRetriableError before any Meta call when scopes_json lacks ads_management + business_management, or when the selected ad account is not in granular_scopes[ads_management].target_ids. meta_connections.scopes_json jsonb now holds the full snapshot {scopes, granular_scopes, token_type, app_id, debug_token_at} — legacy string[] rows still readable via a normalizer. Four new behavioral tests cover the debug_token path, the /me/adaccounts error branches, the revoked-UI contract, and the launcher scope gate.)', () => {
    // The value MUST match packages/shared/src/polish-version.ts.
    // Bumping the constant without updating this pin fails CI —
    // that's the point: a version bump is a deliberate act, not
    // a silent edit.
    expect(POLISH_VERSION).toBe('31.0.86');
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
