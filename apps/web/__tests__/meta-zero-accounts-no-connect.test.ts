/**
 * Polish-31.0.88 (FIX 10) + Polish-31.0.87: when asset discovery
 * returns zero accessible ad accounts, the callback must mark the
 * row revokedAt=now() with revoke_reason='no_accessible_ad_accounts'
 * (or 'no_ad_accounts_granted' on the granular-scopes empty variant
 * for BISU). Both modes.
 *
 * Shape test — behavior is verified end-to-end in staged QA.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = readFileSync(resolve(__dirname, '../app/api/meta/callback/route.ts'), 'utf8');

describe('Polish-31.0.88: zero accessible ad accounts marks revoked (both modes)', () => {
  it('BISU path sets shouldRevoke on empty granular / direct-all-fail / fallback-empty', () => {
    expect(SRC).toMatch(
      /noAdAccountsGranted\s*=\s*discoveryPath\s*===\s*'granular_scopes'\s*&&\s*targetAccountIds\.length\s*===\s*0/,
    );
    expect(SRC).toMatch(
      /noAccessibleAdAccounts\s*=\s*discoveryPath\s*===\s*'granular_scopes'\s*&&\s*allDirectFailed/,
    );
    expect(SRC).toMatch(
      /noAdAccountsAtAll\s*=\s*discoveryPath\s*===\s*'me_adaccounts_fallback'\s*&&\s*adAccounts\.length\s*===\s*0/,
    );
    expect(SRC).toMatch(/'no_accessible_ad_accounts'/);
  });

  it('BISU path writes status=revoked with revokedAt when shouldRevoke', () => {
    expect(SRC).toMatch(/status:\s*\(shouldRevoke\s*\?\s*'revoked'\s*:\s*'pending'\)/);
    expect(SRC).toMatch(/revokedAt:\s*shouldRevoke\s*\?\s*now\s*:\s*null/);
  });

  it('USER path writes status=revoked with no_accessible_ad_accounts when adAccounts empty', () => {
    expect(SRC).toMatch(/noAdAccounts\s*=\s*adAccounts\.length\s*===\s*0/);
    expect(SRC).toMatch(/revokeReason:\s*noAdAccounts\s*\?\s*'no_accessible_ad_accounts'/);
    expect(SRC).toMatch(/status:\s*\(noAdAccounts\s*\?\s*'revoked'\s*:\s*'pending'\)/);
  });

  it('both modes redirect with error=no_ad_accounts, NOT with connected=1', () => {
    expect(SRC).toMatch(/return\s+redirectWith\(req,\s*\{\s*error:\s*'no_ad_accounts'\s*\}\s*\);/);
  });
});
