'use server';

import { logAuditEvent } from '@mbb/db';
import { inngest } from '@mbb/jobs';
import { getSupabaseServerClient } from '@/lib/supabase/server';

/**
 * Polish-31.0.97: user-initiated account deletion.
 *
 * Confirmation: the UI requires the user to type their own email
 * verbatim before this action runs. We re-check the email on the
 * server too — a client-side bypass still fails here.
 *
 * On success emits an Inngest event; the account-deletion worker
 * does the 30-day grace + hard-delete cascade.
 */

export interface DeleteAccountResult {
  ok: boolean;
  error?: string;
}

export async function deleteAccountAction(formData: FormData): Promise<DeleteAccountResult> {
  const supabase = await getSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return { ok: false, error: 'Not signed in.' };
  }

  const confirmation = String(formData.get('confirmation') ?? '')
    .trim()
    .toLowerCase();
  const myEmail = (user.email ?? '').toLowerCase();
  if (!myEmail || confirmation !== myEmail) {
    return {
      ok: false,
      error: 'Confirmation did not match your account email. Deletion not started.',
    };
  }

  await inngest.send({
    name: 'account/deletion.requested',
    data: {
      userId: user.id,
      email: myEmail,
      requestedAt: new Date().toISOString(),
    },
  });

  await logAuditEvent({
    userId: user.id,
    eventType: 'account_deletion_requested',
    eventData: {
      email: myEmail,
      hard_delete_eta: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    },
  });

  return { ok: true };
}
