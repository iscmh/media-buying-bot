import { and, desc, eq, isNull } from 'drizzle-orm';
import { getDb } from './client';
import * as schema from './schema/index';

/**
 * Polish-31.0.91 + Polish-31.0.92: shared resolver for the user's
 * current active Meta connection row. Lifted out of
 * apps/web/lib/meta/active-connection.ts into @mbb/db so the Inngest
 * launcher (packages/jobs) can run the exact same resolution rule as
 * the web validators — no more validator-lands-on-OAuth / launcher-
 * lands-on-BYOK split (the Polish-31.0.92 root cause).
 *
 * meta_connections holds one row per (user, connection_method) that
 * has ever been established — a user can have BYOK, manual-paste, and
 * OAuth rows coexisting with only one being the currently-usable one.
 * A query scoped by (user_id, status='active') alone is NOT enough:
 * leftover-active BYOK rows from prior pastes survive alongside the
 * fresh OAuth row, and `findFirst` without ORDER BY can land on any
 * of them.
 *
 * Resolution rule:
 *   1. Among non-deleted, non-revoked, status='active' rows for the
 *      user, prefer the OAuth methods (fb_login_user_oauth,
 *      fb_login_business), tiebroken by newest created_at.
 *   2. If no OAuth row, fall back to the newest BYOK / manual row —
 *      pre-OAuth onboarding kept the launch path on BYOK and we
 *      don't want to regress that path.
 */
export const OAUTH_METHODS = ['fb_login_user_oauth', 'fb_login_business'] as const;

export type ConnectionMethod =
  | 'byok'
  | 'oauth'
  | 'fb_login_business'
  | 'manual_system_user_token'
  | 'manual_user_token'
  | 'fb_login_user_oauth';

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

export function isOauthMethod(method: string | null | undefined): boolean {
  return typeof method === 'string' && (OAUTH_METHODS as readonly string[]).includes(method);
}
