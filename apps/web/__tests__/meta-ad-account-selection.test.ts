/**
 * Polish-31.0.88 (FIX 4): the select-accounts server action must
 * validate every submitted ad_account_id against ad_accounts_json on
 * the connection row; accounts outside that set are refused server-
 * side. The callback must leave ad_account_ids empty (both modes).
 *
 * Shape test — behavior is verified end-to-end in staged QA.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ACTIONS_SRC = readFileSync(
  resolve(__dirname, '../app/settings/connections/meta/select-accounts/actions.ts'),
  'utf8',
);
const CALLBACK_SRC = readFileSync(resolve(__dirname, '../app/api/meta/callback/route.ts'), 'utf8');

describe('Polish-31.0.88: selectMetaAdAccountsAction validation', () => {
  it('requires the signed-in user (redirect to /login otherwise)', () => {
    expect(ACTIONS_SRC).toMatch(/redirect\('\/login'\)/);
  });

  it('scopes the connection lookup to the caller (eq userId)', () => {
    expect(ACTIONS_SRC).toMatch(/eq\(schema\.metaConnections\.userId,\s*user\.id\)/);
    expect(ACTIONS_SRC).toMatch(/eq\(schema\.metaConnections\.id,\s*connectionId\)/);
  });

  it('refuses when the connection is revoked', () => {
    expect(ACTIONS_SRC).toMatch(/conn\.revokedAt/);
  });

  it('validates each submitted id against ad_accounts_json', () => {
    expect(ACTIONS_SRC).toMatch(/adAccountsJson/);
    expect(ACTIONS_SRC).toMatch(/discovered\.has\(normalized\)/);
  });

  it('audits an invalid-selection attempt', () => {
    expect(ACTIONS_SRC).toMatch(/meta_ad_account_selection_invalid/);
  });

  it('requires at least one ad account picked', () => {
    expect(ACTIONS_SRC).toMatch(/Pick at least one ad account\./);
  });

  it('persists the validated subset to ad_account_ids and sets status=active', () => {
    expect(ACTIONS_SRC).toMatch(/adAccountIds:\s*validated/);
    expect(ACTIONS_SRC).toMatch(/status:\s*'active'/);
  });
});

describe('Polish-31.0.88: callback never writes ad_account_ids', () => {
  it('BISU commonCols omits adAccountIds', () => {
    // Scan the whole callback for an `adAccountIds:` field assignment;
    // only the server-action side may set that column.
    expect(CALLBACK_SRC).not.toMatch(/adAccountIds:\s*[^}]+,/);
  });

  it('both modes redirect to the selection page on success', () => {
    expect(CALLBACK_SRC).toMatch(/redirectToSelection\(req,\s*connectionId\)/);
  });
});
