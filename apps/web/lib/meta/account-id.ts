/**
 * Polish-31.0.87: ad account ID normalization.
 *
 * Meta's Graph API inconsistently returns ad account IDs:
 *   - /me/adaccounts returns 'act_123456'
 *   - granular_scopes.target_ids sometimes returns 'act_123456', sometimes '123456'
 *   - debug_token's user_id (ad account owner ID) is numeric without prefix
 *
 * Always store and compare with the 'act_' prefix.
 */

export function normalizeAdAccountId(id: string | number): string {
  const s = String(id).trim();
  if (s.startsWith('act_')) return s;
  if (/^\d+$/.test(s)) return `act_${s}`;
  throw new Error(`Invalid ad account ID shape: ${s}`);
}

export function stripActPrefix(id: string): string {
  return id.startsWith('act_') ? id.slice(4) : id;
}
