/**
 * Polish-31.0.86: a meta_connections row with revoked_at IS NOT NULL
 * must never render as "Connected" on /settings/connections. The
 * callback redirects with `?connected=1&connection_id=X` even when it
 * subsequently marks the row revoked — the UI must trust the row, not
 * the query param.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const PAGE_SRC = readFileSync(resolve(__dirname, '../app/settings/connections/page.tsx'), 'utf8');
const TOKEN_FORM_SRC = readFileSync(
  resolve(__dirname, '../app/settings/connections/_meta/token-form.tsx'),
  'utf8',
);

describe('Polish-31.0.86: revoked rows never render as Connected', () => {
  it('reads revokedAt + revokeReason from the connection row', () => {
    expect(PAGE_SRC).toMatch(/revokedAt:\s*true/);
    expect(PAGE_SRC).toMatch(/revokeReason:\s*true/);
  });

  it('short-circuits to the Connect form when the row is revoked', () => {
    expect(PAGE_SRC).toMatch(/!conn\s*\|\|\s*conn\.revokedAt/);
    expect(PAGE_SRC).toMatch(/MetaTokenPasteForm/);
  });

  it('threads the revokeReason into the Connect form error banner', () => {
    expect(PAGE_SRC).toMatch(/conn\?\.revokeReason/);
  });

  it('does NOT render MetaConnectedSummary when revokedAt is set', () => {
    // The MetaConnectedSummary call site must come AFTER the revoked
    // branch that returns early.
    const revokedIndex = PAGE_SRC.indexOf('conn.revokedAt');
    const summaryIndex = PAGE_SRC.indexOf('<MetaConnectedSummary');
    expect(revokedIndex).toBeGreaterThan(-1);
    expect(summaryIndex).toBeGreaterThan(revokedIndex);
  });
});

describe('Polish-31.0.86: revoke_reason → human copy mapping', () => {
  const REASONS = [
    'scopes_insufficient',
    'no_ad_accounts_granted',
    'adaccounts_fetch_failed',
    'wrong_app_id',
    'token_invalid',
    'debug_token_call_failed',
    'meta_deauthorize_webhook',
    'meta_data_deletion',
    'invalid_token',
    'security_rotation_31_0_85',
  ];

  it.each(REASONS)('has a case for %s', (reason) => {
    expect(TOKEN_FORM_SRC).toMatch(new RegExp(`case\\s+'${reason}'`));
  });

  it('silences the banner for user_disconnect', () => {
    expect(TOKEN_FORM_SRC).toMatch(/oauthError\s*!==\s*'user_disconnect'/);
  });

  it('exposes a Connect with Facebook action regardless of the error banner', () => {
    expect(TOKEN_FORM_SRC).toMatch(/Connect with Facebook/);
    expect(TOKEN_FORM_SRC).toMatch(/\/api\/meta\/connect/);
  });
});
