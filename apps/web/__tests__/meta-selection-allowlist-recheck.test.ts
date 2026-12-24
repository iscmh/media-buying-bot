/**
 * Polish-31.0.89 (FIX 3 part 2): selectMetaAdAccountsAction also
 * rechecks META_USER_OAUTH_ALLOWLIST at the top for the USER-OAuth
 * path. If the user was allowlisted at /connect + /callback (and a
 * connection row was created) but then removed from the allowlist
 * before they submit the account picker, the action rejects and
 * ad_account_ids stays empty.
 *
 * BISU + BYOK + manual connection methods are not allowlist-gated,
 * so the check must be scoped to `fb_login_user_oauth`.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ACTION = readFileSync(
  resolve(__dirname, '../app/settings/connections/meta/select-accounts/actions.ts'),
  'utf8',
);

describe('Polish-31.0.89: selectMetaAdAccountsAction allowlist recheck', () => {
  it('imports isUserIdInMetaUserOauthAllowlist from @mbb/shared', () => {
    expect(ACTION).toMatch(/isUserIdInMetaUserOauthAllowlist/);
    expect(ACTION).toMatch(/from '@mbb\/shared'/);
  });

  it('checks allowlist only for fb_login_user_oauth connections', () => {
    expect(ACTION).toMatch(
      /conn\.connectionMethod\s*===\s*'fb_login_user_oauth'\s*&&\s*!isUserIdInMetaUserOauthAllowlist\(user\.id\)/,
    );
  });

  it('audits meta_user_oauth_allowlist_revoked_during_selection on failure', () => {
    expect(ACTION).toMatch(/meta_user_oauth_allowlist_revoked_during_selection/);
  });

  it('returns ok:false (does not redirect / does not update ad_account_ids)', () => {
    // Find the allowlist block and assert the branch ends with an
    // early `return { ok: false, ... }`.
    const idx = ACTION.indexOf('meta_user_oauth_allowlist_revoked_during_selection');
    expect(idx).toBeGreaterThan(-1);
    const slice = ACTION.slice(idx, idx + 400);
    expect(slice).toMatch(/return\s*\{\s*ok:\s*false/);
  });

  it('places the recheck BEFORE the adAccountIds update', () => {
    const recheckIdx = ACTION.indexOf('meta_user_oauth_allowlist_revoked_during_selection');
    const updateIdx = ACTION.indexOf('adAccountIds: validated');
    expect(recheckIdx).toBeGreaterThan(-1);
    expect(updateIdx).toBeGreaterThan(-1);
    expect(recheckIdx).toBeLessThan(updateIdx);
  });
});
