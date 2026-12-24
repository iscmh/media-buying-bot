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

  it("is currently 31.0.83 (Polish-31.0.83 — FB Login for Business launch + app.ads-bot.com domain migration. Operator has created a Business-type Meta Developer App, declared Tech Provider, submitted Business Verification, and configured FB Login for Business (configuration id 2183918178914488) requesting the ads_management + ads_read + business_management scopes with ADVERTISE + ANALYZE ad-account tasks and a non-expiring Business Integration System User token. Product-side shipped: (1) /api/meta/connect — authenticated GET that persists a 32-byte hex CSRF state to a new meta_oauth_pending_states table AND a __Host-meta_oauth_state cookie, then redirects to https://www.facebook.com/v27.0/dialog/oauth with client_id, redirect_uri, config_id, response_type=code, override_default_response_type=true, state. No scope param — the config_id drives scope selection on Meta's side. (2) /api/meta/callback — verifies state against BOTH the DB row (consumed on read) and the cookie, exchanges code for the BISU token server-side, fetches /me?fields=id,name,client_business_id + /me/adaccounts?fields=id,name,account_status,currency,timezone_name,business,tasks with appsecret_proof on every call, encrypts the token via pgcrypto, upserts into meta_connections with new columns client_business_id / system_user_id / scopes_json / ad_accounts_json / revoked_at / revoke_reason / last_valid_at, redirects to /settings/connections?tab=meta&connected=1&connection_id=.... (3) /api/meta/deauthorize — Meta Deauthorize Callback URL, parses + HMAC-SHA256 verifies the signed_request form field using META_APP_SECRET, marks the matching meta_connections row revoked with revoke_reason='meta_deauthorize_webhook', queues a Telegram ping, returns 200 OK fast. (4) /api/meta/data-deletion — Meta Data Deletion Request URL, same signature verification, generates a hex confirmation_code, queues meta/data-deletion.requested Inngest event, returns Meta's spec JSON { url, confirmation_code } pointing at the new /data-deletion-status page. (5) /api/meta/disconnect — authenticated POST from the Settings UI, best-effort calls Meta DELETE /{user_id}/permissions with appsecret_proof, then marks revoked locally with revoke_reason='user_disconnect' regardless of Meta's response. (6) packages/jobs/src/functions/meta-data-deletion.ts — new Inngest worker that marks any meta_connections row matching the Meta user_id as revoked with revoke_reason='meta_data_deletion'. (7) packages/meta-api/src/client.ts — appsecret_proof now appended as a query param on every Graph API call; META_GRAPH_API_VERSION resolved via @mbb/shared (default v27.0); on any 190/102/463/467 OAuthException the connection row is auto-revoked with revoke_reason='invalid_token'; on any 2xx, last_valid_at is bumped. (8) packages/jobs/src/functions/meta-ad-launcher.ts — token resolution now filters on isNull(deletedAt) AND isNull(revokedAt), fires a one-time Telegram ping \"Your Meta connection needs to be re-authorized\" when the previous connection was auto-revoked, falls back cleanly to manual-paste tokens. (9) New meta_oauth_pending_states table, new meta_connections columns + enum extensions for connection_method (fb_login_business, manual_system_user_token, manual_user_token), RLS policies for tenant isolation (migration 0048). (10) Settings UI: primary \"Connect with Facebook\" button points at /api/meta/connect; manual-token paste retained as advanced fallback. (11) Domain migration: NEXT_PUBLIC_APP_URL defaults to https://app.ads-bot.com in .env.example; ads-bot-ten.vercel.app replaced with app.ads-bot.com in /api/v1/docs page. Four new tests: meta-signed-request (payload parse + HMAC verify + rejection vectors), meta-appsecret-proof (HMAC-SHA256 hex), meta-oauth-state (generation shape + verification equality), meta-data-deletion (worker shape). Graph API v27.0 pinned; no Meta submissions made; no active ads launched.)", () => {
    // The value MUST match packages/shared/src/polish-version.ts.
    // Bumping the constant without updating this pin fails CI —
    // that's the point: a version bump is a deliberate act, not
    // a silent edit.
    expect(POLISH_VERSION).toBe('31.0.83');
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
