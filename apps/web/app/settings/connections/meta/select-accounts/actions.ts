'use server';

import { and, eq, isNull } from 'drizzle-orm';
import { redirect } from 'next/navigation';
import { getDb, logAuditEvent, schema } from '@mbb/db';
import { isUserIdInMetaUserOauthAllowlist } from '@mbb/shared';
import { getSupabaseServerClient } from '@/lib/supabase/server';
import { normalizeAdAccountId } from '@/lib/meta/account-id';

/**
 * Polish-31.0.88: server action for the explicit ad-account selection
 * step. The OAuth callback populates `ad_accounts_json` (the set Meta
 * disclosed) but leaves `ad_account_ids` empty so no automation can
 * touch any account until the user picks.
 *
 * Validation:
 *   1. Caller must be the signed-in user; redirects to /login otherwise.
 *   2. The connection must belong to that user and be non-deleted.
 *   3. Each submitted account id must appear in `ad_accounts_json` on
 *      the row — accounts outside that set are rejected server-side so
 *      the client cannot grant the launcher access to an account Meta
 *      didn't disclose.
 *   4. At least one account must be selected.
 *
 * On success: updates `ad_account_ids` to the validated subset, marks
 * the connection `active`, and redirects to
 * /settings/connections?tab=meta&connected=1.
 */
export interface SelectResult {
  ok: boolean;
  errorMessage?: string;
}

export async function selectMetaAdAccountsAction(formData: FormData): Promise<SelectResult> {
  const supabase = await getSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    redirect('/login');
  }

  const connectionIdRaw = formData.get('connection_id');
  if (typeof connectionIdRaw !== 'string' || connectionIdRaw.length === 0) {
    return { ok: false, errorMessage: 'Missing connection_id.' };
  }
  const connectionId = connectionIdRaw;

  const selectedRaw = formData
    .getAll('ad_account_id')
    .filter((v): v is string => typeof v === 'string');
  if (selectedRaw.length === 0) {
    return { ok: false, errorMessage: 'Pick at least one ad account.' };
  }

  const db = getDb();
  const conn = await db.query.metaConnections.findFirst({
    where: and(
      eq(schema.metaConnections.id, connectionId),
      eq(schema.metaConnections.userId, user.id),
      isNull(schema.metaConnections.deletedAt),
    ),
    columns: {
      id: true,
      userId: true,
      adAccountsJson: true,
      revokedAt: true,
      connectionMethod: true,
    },
  });
  if (!conn) {
    return { ok: false, errorMessage: "Can't find that Meta connection." };
  }
  if (conn.revokedAt) {
    return { ok: false, errorMessage: 'This Meta connection was revoked. Reconnect first.' };
  }

  // Polish-31.0.89 (FIX 3): allowlist recheck for the USER-OAuth
  // path. Closes the race where an operator removes the user from
  // META_USER_OAUTH_ALLOWLIST between /callback and this selection
  // submit — we refuse to save ad_account_ids for a user no longer
  // allowed to use USER mode. BISU + BYOK + manual methods are not
  // allowlist-gated, so skip the check for those.
  if (
    conn.connectionMethod === 'fb_login_user_oauth' &&
    !isUserIdInMetaUserOauthAllowlist(user.id)
  ) {
    await logAuditEvent({
      userId: user.id,
      eventType: 'meta_user_oauth_allowlist_revoked_during_selection',
      eventData: { connection_id: conn.id },
    });
    return {
      ok: false,
      errorMessage: 'USER OAuth is no longer enabled for your account. Ask the operator.',
    };
  }

  // Build the discovered set from ad_accounts_json; normalize both
  // sides so the comparison tolerates the 'act_' prefix variance.
  const discoveredList = Array.isArray(conn.adAccountsJson) ? conn.adAccountsJson : [];
  const discovered = new Set<string>();
  for (const entry of discoveredList) {
    if (entry && typeof entry.id === 'string') {
      try {
        discovered.add(normalizeAdAccountId(entry.id));
      } catch {
        // Skip unparseable.
      }
    }
  }

  const validated: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (const raw of selectedRaw) {
    let normalized: string;
    try {
      normalized = normalizeAdAccountId(raw);
    } catch {
      invalid.push(raw);
      continue;
    }
    if (!discovered.has(normalized)) {
      invalid.push(raw);
      continue;
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      validated.push(normalized);
    }
  }
  if (invalid.length > 0) {
    await logAuditEvent({
      userId: user.id,
      eventType: 'meta_ad_account_selection_invalid',
      eventData: {
        connection_id: conn.id,
        connection_method: conn.connectionMethod,
        invalid_submitted: invalid,
      },
    });
    return {
      ok: false,
      errorMessage: 'One or more selected accounts are not part of this connection. Try again.',
    };
  }
  if (validated.length === 0) {
    return { ok: false, errorMessage: 'Pick at least one ad account.' };
  }

  await db
    .update(schema.metaConnections)
    .set({
      adAccountIds: validated,
      status: 'active',
      lastVerifiedAt: new Date(),
    })
    .where(eq(schema.metaConnections.id, conn.id));

  await logAuditEvent({
    userId: user.id,
    eventType: 'meta_ad_account_selection_saved',
    eventData: {
      connection_id: conn.id,
      connection_method: conn.connectionMethod,
      selected_ad_account_ids: validated,
      selected_count: validated.length,
    },
  });

  redirect('/settings/connections?tab=meta&connected=1');
}
