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

  it('is currently 31.0.90 (Polish-31.0.90 — fix Vercel production build failure from Polish-31.0.88/89. Root cause: apps/web/app/api/meta/connect/route.ts exported helper functions `encodeOauthState` and `decodeOauthState` alongside the GET handler. Next.js 14 route files reject non-route exports — `next build` fails with `Type error: Route "app/api/meta/connect/route.ts" does not match the required types of a Next.js Route. "encodeOauthState" is not a valid Route export field.` `pnpm --filter web typecheck` (plain `tsc --noEmit`) does not run that route-shape validator, so the 31.0.88/89 unit test + typecheck pipeline passed clean while Vercel + any real `next build` failed hard. Fix: extracted both helpers into a new module `apps/web/app/api/meta/oauth-state.ts`. connect/route.ts now imports `encodeOauthState` from `../oauth-state`; callback/route.ts imports `decodeOauthState` from `../oauth-state` instead of the connect route. Behavior is bit-for-bit preserved — the state value shape (`<mode>_<hex nonce>`) and the server-side mode binding that prevents trusting ?mode= on callback are untouched. All 11 Polish-31.0.89 fail-closed gates retained and tested: long_lived_exchange_failed, token_expiry_invalid, revalidation_fetch_failed, revalidation_invalid, revalidation_wrong_app_id, revalidation_wrong_token_type, revalidation_scopes_insufficient, identity_mismatch, revalidation_expiry_invalid, allowlist_revoked_during_callback, no_accessible_ad_accounts. No DB changes. BYOK + BISU + Wan 4 + Claude logic untouched.)', () => {
    // The value MUST match packages/shared/src/polish-version.ts.
    // Bumping the constant without updating this pin fails CI —
    // that's the point: a version bump is a deliberate act, not
    // a silent edit.
    expect(POLISH_VERSION).toBe('31.0.90');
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
