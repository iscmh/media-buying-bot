/**
 * Polish-31.0.89 (FIX 1 structural guard): no code path in
 * handleUserCallback persists a short-lived token as a successful
 * connection. The ONLY token value that reaches encryptSecret +
 * the metaConnections insert/update is the long-lived accessToken
 * sourced from fb_exchange_token's response — never shortLivedToken.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = readFileSync(resolve(__dirname, '../app/api/meta/callback/route.ts'), 'utf8');

describe('Polish-31.0.89: no short-lived fallback', () => {
  it('declares accessToken only after a validated long-lived exchange', () => {
    // The 31.0.88 pre-exchange assignment was removed.
    expect(SRC).not.toMatch(/let\s+accessToken\s*=\s*shortLivedToken/);
    // 31.0.89: accessToken is assigned only from exBody.access_token.
    expect(SRC).toMatch(/accessToken\s*=\s*exBody\.access_token/);
  });

  it('never persists shortLivedToken via encryptSecret', () => {
    expect(SRC).not.toMatch(/encryptSecret\(shortLivedToken\)/);
    expect(SRC).toMatch(/encryptSecret\(accessToken\)/);
  });

  it('removes the longLivedExchangeOk flag entirely (no conditional fallback branch)', () => {
    expect(SRC).not.toMatch(/longLivedExchangeOk/);
  });

  it('removes the "long-lived exchange failed → persist short-lived expiry" branch', () => {
    // The 31.0.88 branch was:
    //   } else if (shortLivedExpiresAt > 0) {
    //     tokenExpiresAt = new Date(shortLivedExpiresAt * 1000);
    //   }
    expect(SRC).not.toMatch(/new Date\(shortLivedExpiresAt\s*\*\s*1000\)/);
  });
});
