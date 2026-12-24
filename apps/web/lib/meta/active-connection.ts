import { eq, inArray } from 'drizzle-orm';
import { schema } from '@mbb/db';

/**
 * Polish-31.0.91: pages-connection resolution helper.
 * Polish-31.0.92: resolver + OAUTH_METHODS lifted into @mbb/db so the
 * Inngest launcher can share it with the web validators. This file
 * re-exports them so existing apps/web imports keep working.
 *
 * See packages/db/src/meta-connection-resolver.ts for the file header
 * and the resolution rule.
 */
export {
  resolveActiveMetaConnectionId,
  OAUTH_METHODS,
  isOauthMethod,
  type ConnectionMethod,
} from '@mbb/db';

/**
 * Drizzle WHERE helper that scopes an UPDATE / findFirst to the row
 * returned by resolveActiveMetaConnectionId. Callers pass the id in
 * and we just assemble the equality predicate so this stays reusable
 * across updates and reads.
 */
export function activeConnectionIdEquals(connectionId: string) {
  return eq(schema.metaConnections.id, connectionId);
}

// Re-exported so downstream helpers can share the same enum values
// without re-declaring them.
export { inArray };
