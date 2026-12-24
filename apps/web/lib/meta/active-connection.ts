import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import { getDb, schema } from '@mbb/db';

/**
 * Polish-31.0.91: pages-connection resolution helper.
 *
 * meta_connections holds one row per (user, connection_method) that
 * has ever been established — a user can have BYOK, manual-paste, and
 * OAuth rows coexisting with only one being the currently-usable one.
 * A query scoped by (user_id, status='active') alone is NOT enough:
 * leftover-active BYOK rows from prior pastes survive alongside the
 * fresh OAuth row, and `findFirst` without ORDER BY can land on any
 * of them (seen in 31.0.90 — 4 active BYOK rows + 1 active
 * fb_login_user_oauth row caused "No Facebook Pages" at launch while
 * the UI still showed the OAuth row's 3 pages).
 *
 * Resolution rule:
 *   1. Among non-deleted, non-revoked, status='active' rows for the
 *      user, prefer the OAuth methods (fb_login_user_oauth,
 *      fb_login_business), tiebroken by newest created_at.
 *   2. If no OAuth row, fall back to the newest BYOK / manual row —
 *      pre-OAuth onboarding kept the launch path on BYOK and we
 *      don't want to regress that path.
 *
 * Returns null when no usable connection exists. Callers that need
 * per-column data pass the columns in via `columns`; by default we
 * return a lean row with the id + method so you can re-query.
 */
export const OAUTH_METHODS = ['fb_login_user_oauth', 'fb_login_business'] as const;

export type ConnectionMethod =
  | 'byok'
  | 'oauth'
  | 'fb_login_business'
  | 'manual_system_user_token'
  | 'manual_user_token'
  | 'fb_login_user_oauth';

/**
 * Returns the id + connection_method of the user's current active
 * Meta connection, preferring OAuth rows over legacy BYOK rows. See
 * file header for the resolution rule.
 */
export async function resolveActiveMetaConnectionId(
  userId: string,
): Promise<{ id: string; connectionMethod: ConnectionMethod } | null> {
  const db = getDb();
  const rows = await db
    .select({
      id: schema.metaConnections.id,
      connectionMethod: schema.metaConnections.connectionMethod,
    })
    .from(schema.metaConnections)
    .where(
      and(
        eq(schema.metaConnections.userId, userId),
        eq(schema.metaConnections.status, 'active'),
        isNull(schema.metaConnections.deletedAt),
        isNull(schema.metaConnections.revokedAt),
      ),
    )
    .orderBy(desc(schema.metaConnections.createdAt));
  if (rows.length === 0) return null;

  const oauth = rows.find((r) => (OAUTH_METHODS as readonly string[]).includes(r.connectionMethod));
  const chosen = oauth ?? rows[0]!;
  return { id: chosen.id, connectionMethod: chosen.connectionMethod as ConnectionMethod };
}

/**
 * Drizzle WHERE helper that scopes an UPDATE / findFirst to the row
 * returned by resolveActiveMetaConnectionId. Callers pass the id in
 * and we just assemble the equality predicate so this stays reusable
 * across updates and reads.
 */
export function activeConnectionIdEquals(connectionId: string) {
  return eq(schema.metaConnections.id, connectionId);
}

/**
 * Narrow guard for the OAuth method set — used by callers that need
 * to decide between the two write paths.
 */
export function isOauthMethod(method: string | null | undefined): boolean {
  return typeof method === 'string' && (OAUTH_METHODS as readonly string[]).includes(method);
}

// Re-exported so downstream helpers can share the same enum values
// without re-declaring them.
export { inArray };
