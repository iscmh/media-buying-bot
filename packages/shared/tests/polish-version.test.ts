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

  it("is currently 31.0.87 (Polish-31.0.87 — critical fixes to the Meta OAuth callback + BISU asset discovery. Production retry on 0.86 failed with (#200) Missing Permissions from /me/adaccounts, which an independent audit traced to four separate bugs in the callback: (1) the callback computed scopes_insufficient but then continued to /me/adaccounts anyway, so the real error was reported as adaccounts_fetch_failed instead of the actionable scopes error; (2) markConnectionRevoked was updating ALL non-deleted non-revoked meta_connections rows for the userId, meaning a BISU OAuth failure would have revoked the user's existing BYOK connection; (3) the callback upsert was scoped to (user_id, deleted_at IS NULL) alone, so a fresh BISU OAuth could clobber a BYOK row by overwriting it in place; (4) /me/adaccounts is the known-flaky endpoint for BISU tokens in app-review-pending state, so the primary asset-discovery path now reads granular_scopes[ads_management|ads_read].target_ids from debug_token and fetches each /act_{id} directly, keeping /me/adaccounts as a diagnostic fallback with progressive field expansion only when granular_scopes is empty. 0.87 also lands a normalizeAdAccountId helper (apps/web/lib/meta/account-id.ts) so the 'act_' prefix inconsistency across Meta endpoints is absorbed in asset discovery and in the launcher scope gate, and extends sanitizeMetaResponse to scan WITHIN string values for EAA* tokens, long hex strings, and access_token/appsecret_proof/input_token/client_secret URL-or-JSON fragments. A diagnostic audit event meta_fb_login_business_debug_token_result now fires BEFORE any downstream Graph call with safe fields only (granted_scopes, missing_scopes, token_type, app_id_match, is_valid, expires_at, granular_scope target counts). Seven new behavioral tests cover the short-circuit, the scoped revoke, the scoped upsert, the granular-scopes discovery path, the /me/adaccounts fallback with progressive expansion, the string-leaf secret redaction, and the account-id normalization helper.)", () => {
    // The value MUST match packages/shared/src/polish-version.ts.
    // Bumping the constant without updating this pin fails CI —
    // that's the point: a version bump is a deliberate act, not
    // a silent edit.
    expect(POLISH_VERSION).toBe('31.0.87');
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
