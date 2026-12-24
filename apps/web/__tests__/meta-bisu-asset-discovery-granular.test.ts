/**
 * Polish-31.0.87 (FIX 5): primary BISU asset discovery reads delegated
 * ad accounts from granular_scopes[ads_management|ads_read].target_ids
 * and fetches each /act_{id} directly. /me/adaccounts is NEVER called
 * on this primary path.
 *
 * The target_ids are normalized to the 'act_' prefix before fetch so
 * Meta's '123' vs 'act_123' inconsistency is absorbed.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = readFileSync(resolve(__dirname, '../app/api/meta/callback/route.ts'), 'utf8');

describe('Polish-31.0.87: granular_scopes-driven asset discovery', () => {
  it('reads ads_management target_ids from granularScopes', () => {
    expect(SRC).toMatch(/granularScopes\.find\(\(g\)\s*=>\s*g\.scope\s*===\s*'ads_management'\)/);
  });

  it('reads ads_read target_ids from granularScopes', () => {
    expect(SRC).toMatch(/granularScopes\.find\(\(g\)\s*=>\s*g\.scope\s*===\s*'ads_read'\)/);
  });

  it('builds the union of ads_management + ads_read target_ids', () => {
    expect(SRC).toMatch(/\[\.\.\.adsManagementTargets,\s*\.\.\.adsReadTargets\]/);
  });

  it('normalizes every target_id via normalizeAdAccountId', () => {
    expect(SRC).toMatch(/normalizeAdAccountId\(raw\)/);
  });

  it('deduplicates via a Set before fetching', () => {
    expect(SRC).toMatch(/new Set<string>\(\)/);
    expect(SRC).toMatch(/seen\.add\(normalized\)/);
  });

  it('calls fetchAdAccountDirect for each normalized id', () => {
    expect(SRC).toMatch(/targetAccountIds\.map\(\(id\)\s*=>/);
    expect(SRC).toMatch(/fetchAdAccountDirect\(\{\s*userId:\s*user\.id,\s*accountId:\s*id/);
  });

  it('does NOT call /me/adaccounts when granular_scopes are non-empty', () => {
    // The /me/adaccounts fallback is wrapped in an else branch keyed
    // on targetAccountIds.length > 0.
    expect(SRC).toMatch(/if\s*\(targetAccountIds\.length\s*>\s*0\)/);
    expect(SRC).toMatch(/discoveryPath\s*=\s*'granular_scopes'/);
  });

  it('logs sanitized diagnostics per failed /act_{id} fetch', () => {
    expect(SRC).toMatch(/meta_fb_login_business_act_direct_failed/);
    expect(SRC).toMatch(/sanitized_response:\s*sanitizeMetaResponse/);
  });

  it('flags no_accessible_ad_accounts when every direct fetch fails', () => {
    expect(SRC).toMatch(/allDirectFailed/);
    expect(SRC).toMatch(/'no_accessible_ad_accounts'/);
  });

  it('persists only successful /act_{id} results', () => {
    expect(SRC).toMatch(/results\.filter\(\(r\):\s*r\s+is\s+AdAccountItem\s*=>\s*r\s*!==\s*null\)/);
  });

  it('normalizes the id Meta returned in the fetched body before storing', () => {
    expect(SRC).toMatch(/id:\s*normalizeAdAccountId\(body\.id\)/);
  });
});
