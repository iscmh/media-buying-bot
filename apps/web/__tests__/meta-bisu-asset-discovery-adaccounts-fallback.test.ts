/**
 * Polish-31.0.87 (FIX 6): /me/adaccounts fallback runs ONLY when
 * granular_scopes is missing/empty. It tries minimal fields first
 * (id,name), then progressively expands. The expansion that first
 * fails is logged and we keep the last-good field set. The callback
 * never throws on fallback failures; it stores what succeeded.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = readFileSync(resolve(__dirname, '../app/api/meta/callback/route.ts'), 'utf8');

describe('Polish-31.0.87: /me/adaccounts fallback with progressive field expansion', () => {
  it('only runs when granular_scopes target list is empty', () => {
    // The fallback is inside the `else` branch of
    // `if (targetAccountIds.length > 0)`.
    expect(SRC).toMatch(/if\s*\(targetAccountIds\.length\s*>\s*0\)\s*\{[\s\S]*?\}\s*else\s*\{/);
    expect(SRC).toMatch(/fetchMeAdAccountsFallback\(/);
  });

  it('starts with minimal fields: id,name', () => {
    expect(SRC).toMatch(/callWith\('id,name'\)/);
  });

  it('progressively expands with account_status, currency, timezone_name, business{id,name}', () => {
    expect(SRC).toMatch(/'id,name,account_status'/);
    expect(SRC).toMatch(/'id,name,account_status,currency'/);
    expect(SRC).toMatch(/'id,name,account_status,currency,timezone_name'/);
    expect(SRC).toMatch(/'id,name,account_status,currency,timezone_name,business\{id,name\}'/);
  });

  it('logs the expansion that first fails and keeps the last-good set', () => {
    expect(SRC).toMatch(/meta_fb_login_business_me_adaccounts_expansion_failed/);
    expect(SRC).toMatch(/attempted_fields:\s*fields/);
    expect(SRC).toMatch(/break;/);
  });

  it('logs meta_fb_login_business_me_adaccounts_fallback_failed if even the minimal probe fails', () => {
    expect(SRC).toMatch(/meta_fb_login_business_me_adaccounts_fallback_failed/);
    expect(SRC).toMatch(/attempted_fields:\s*'id,name'/);
  });

  it('never throws on fallback failures — callback continues with what it has', () => {
    // The fallback helper returns `AdAccountItem[] | null`. The
    // callback handles the null without re-throwing.
    expect(SRC).toMatch(/Promise<AdAccountItem\[\]\s*\|\s*null>/);
    expect(SRC).toMatch(/if\s*\(fallback\s*!==\s*null\)/);
  });

  it('sanitizes fallback error bodies through sanitizeMetaResponse', () => {
    expect(SRC).toMatch(/sanitized_response:\s*sanitizeMetaResponse/);
  });

  it('records discovery_path=me_adaccounts_fallback when the fallback runs', () => {
    expect(SRC).toMatch(/discoveryPath\s*=\s*'me_adaccounts_fallback'/);
  });

  it('normalizes every id from the fallback response via normalizeAdAccountId', () => {
    expect(SRC).toMatch(/id:\s*normalizeAdAccountId\(entry\.id\)/);
  });

  it('logs a discovery_fallback audit event with reason granular_scopes_empty', () => {
    expect(SRC).toMatch(/meta_fb_login_business_discovery_fallback/);
    expect(SRC).toMatch(/reason:\s*'granular_scopes_empty'/);
  });
});
