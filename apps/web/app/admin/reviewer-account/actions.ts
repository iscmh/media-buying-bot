'use server';

import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { getDb, logAuditEvent, schema } from '@mbb/db';
import { requireAdmin } from '@/lib/admin-gate';
import { getSupabaseServiceClient } from '@/lib/supabase/service';

/**
 * Polish-31.0.97: provision a Meta App Review reviewer account.
 *
 * Supabase Auth Admin API flow (NOT a raw INSERT):
 *   1. supabase.auth.admin.createUser({ email, password, email_confirm: true })
 *   2. upsert user_settings row with is_meta_reviewer=true
 *   3. audit event admin_meta_reviewer_account_created
 *
 * Returns the generated password ONCE. Plaintext never persists.
 */

export interface CreateReviewerAccountResult {
  ok: boolean;
  email?: string;
  password?: string;
  userId?: string;
  error?: string;
}

function generatePassword(): string {
  // 24 bytes url-safe = 32 chars; plenty of entropy for a reviewer
  // credential that the operator will copy once.
  return randomBytes(24).toString('base64url');
}

export async function createReviewerAccountAction(
  formData: FormData,
): Promise<CreateReviewerAccountResult> {
  const admin = await requireAdmin();
  const email = String(formData.get('email') ?? '')
    .trim()
    .toLowerCase();

  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return { ok: false, error: 'Enter a valid email address.' };
  }

  const password = generatePassword();
  const supabase = getSupabaseServiceClient();

  // 1. Create the auth user via the admin API. email_confirm: true
  // skips the confirm-email step so the reviewer can log in
  // immediately with the credentials we hand them.
  const { data, error } = await supabase.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: {
      source: 'meta_app_review_reviewer_provisioning',
      provisioned_by_admin: admin.userId,
      // Polish-31.0.97: tag so support can filter in the Supabase UI.
      is_meta_reviewer: true,
    },
  });

  if (error || !data.user) {
    return {
      ok: false,
      error: error?.message ?? 'Supabase did not return a created user.',
    };
  }

  const newUserId = data.user.id;

  // 2. Upsert user_settings with is_meta_reviewer=true. The auth.users
  // trigger normally creates a public.users row + a user_settings row;
  // we upsert to be defensive if the trigger race-condition lands late.
  const db = getDb();
  try {
    await db
      .insert(schema.userSettings)
      .values({
        userId: newUserId,
        isMetaReviewer: true,
      })
      .onConflictDoUpdate({
        target: schema.userSettings.userId,
        set: { isMetaReviewer: true },
      });
  } catch (dbErr) {
    // Compensating action: delete the Supabase user so we don't leave
    // a half-provisioned account the admin can't finish.
    await supabase.auth.admin.deleteUser(newUserId);
    return {
      ok: false,
      error: `DB upsert failed (${dbErr instanceof Error ? dbErr.message : 'unknown'}). Supabase user rolled back.`,
    };
  }

  // 3. Audit event.
  await logAuditEvent({
    userId: admin.userId,
    eventType: 'admin_meta_reviewer_account_created',
    eventData: {
      reviewer_user_id: newUserId,
      reviewer_email: email,
      provisioned_by_admin: admin.userId,
    },
  });

  return {
    ok: true,
    email,
    password,
    userId: newUserId,
  };
}

/**
 * Polish-31.0.97: lookup helper for the client to show the list of
 * existing reviewer accounts (so the operator doesn't mint duplicates).
 */
export async function listReviewerAccountsAction(): Promise<
  Array<{ userId: string; email: string | null; createdAt: string }>
> {
  await requireAdmin();
  const db = getDb();
  const rows = await db
    .select({
      userId: schema.userSettings.userId,
      createdAt: schema.userSettings.createdAt,
    })
    .from(schema.userSettings)
    .where(eq(schema.userSettings.isMetaReviewer, true));

  const supabase = getSupabaseServiceClient();
  const out: Array<{ userId: string; email: string | null; createdAt: string }> = [];
  for (const row of rows) {
    // Lookup email via admin API; if it fails, still show the row.
    let email: string | null = null;
    try {
      const { data } = await supabase.auth.admin.getUserById(row.userId);
      email = data.user?.email ?? null;
    } catch {
      email = null;
    }
    out.push({
      userId: row.userId,
      email,
      createdAt: row.createdAt?.toISOString() ?? '',
    });
  }
  return out;
}
