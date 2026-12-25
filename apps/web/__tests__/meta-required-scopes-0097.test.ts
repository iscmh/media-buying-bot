/**
 * Polish-31.0.97: regression tripwires for the 5-scope Meta App
 * Review requirement set. The /api/meta/callback route's
 * REQUIRED_SCOPES and @mbb/shared's META_FB_LOGIN_BUSINESS_SCOPES +
 * META_REQUIRED_SCOPES must all agree on the 5-scope set:
 *   - ads_management
 *   - ads_read
 *   - business_management
 *   - pages_show_list
 *   - pages_read_engagement
 *
 * The Meta App Review submission justifies each of these; drift
 * between the sets (one forgetting pages_read_engagement, say) would
 * either leave users unable to launch video creatives or fail
 * closed in a confusing way.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { META_FB_LOGIN_BUSINESS_SCOPES, META_REQUIRED_SCOPES } from '@mbb/shared';

const EXPECTED = new Set([
  'ads_management',
  'ads_read',
  'business_management',
  'pages_show_list',
  'pages_read_engagement',
]);

describe('Polish-31.0.97: 5-scope invariant across the codebase', () => {
  it('META_REQUIRED_SCOPES in @mbb/shared contains exactly the 5 required scopes', () => {
    expect(new Set(META_REQUIRED_SCOPES as readonly string[])).toEqual(EXPECTED);
  });

  it('META_FB_LOGIN_BUSINESS_SCOPES in @mbb/shared contains exactly the 5 required scopes', () => {
    expect(new Set(META_FB_LOGIN_BUSINESS_SCOPES as readonly string[])).toEqual(EXPECTED);
  });

  it('REQUIRED_SCOPES in /api/meta/callback route source contains all 5 scope strings', () => {
    // Read the route source — it defines REQUIRED_SCOPES as a local
    // constant (so we don't import server-only code into vitest).
    const src = readFileSync(new URL('../app/api/meta/callback/route.ts', import.meta.url), 'utf8');
    for (const scope of EXPECTED) {
      expect(src).toContain(`'${scope}'`);
    }
  });
});
