import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { AppShell } from '@/components/shell/app-shell';
import { requireAdmin } from '@/lib/admin-gate';
import { ReviewerAccountClient } from './reviewer-account-client';

export const metadata = { title: 'Meta reviewer account - Admin' };
export const dynamic = 'force-dynamic';

/**
 * Polish-31.0.97: Meta App Review reviewer-account provisioning page.
 *
 * Creates a Supabase Auth user via the supabase-js admin API (NOT a
 * raw INSERT into auth.users — Supabase owns password hashing + the
 * downstream auth.identities / instance_id invariants, and a direct
 * insert breaks the first login). On success, upserts user_settings
 * with { is_meta_reviewer: true } so the billing gate accepts the
 * account without a Whop subscription.
 *
 * The flag grants ONLY the billing bypass. Reviewer still runs
 * through:
 *   - Standard RLS (sees only their own concepts / ads / tokens)
 *   - All onboarding (/onboarding/tos → /onboarding/risk)
 *   - All Meta OAuth + token revalidation gates
 *   - All launcher safety (FORCED_STATUS_PAUSED, connectionId gate,
 *     placement allowlist)
 *
 * Password is generated server-side (32-byte urlsafe) and shown once.
 * No persistence of the plaintext anywhere.
 */
export default async function AdminReviewerAccountPage() {
  await requireAdmin();

  return (
    <AppShell
      crumbs={[{ label: 'Admin' }, { label: 'Meta reviewer account' }]}
      contentClass="max-w-3xl"
    >
      <header className="mb-6">
        <h1 className="text-fg text-2xl font-semibold tracking-tight">
          Meta App Review reviewer account
        </h1>
        <p className="text-fg-muted mt-1 text-sm">
          Provision a Supabase Auth account for the Meta App Review reviewer. The flag grants a
          billing bypass only — the reviewer still goes through the normal onboarding + OAuth +
          launch flow, with their own data isolated via RLS.
        </p>
      </header>

      <Card className="mb-6">
        <CardHeader>
          <CardTitle className="text-sm font-medium">What this does</CardTitle>
        </CardHeader>
        <CardContent className="text-fg-muted space-y-2 text-sm leading-relaxed">
          <ol className="list-inside list-decimal space-y-1">
            <li>
              Calls <code>supabase.auth.admin.createUser</code> with{' '}
              <code>email_confirm: true</code>. Supabase hashes the password and creates the
              <code> auth.users</code> row plus the required <code>auth.identities</code> entry.
            </li>
            <li>
              Upserts <code>user_settings</code> with <code>is_meta_reviewer = true</code> so the
              billing-required gate returns <code>hasAccess: true</code> with reason{' '}
              <code>meta_reviewer</code>.
            </li>
            <li>
              Writes an audit event (<code>admin_meta_reviewer_account_created</code>) for the
              operator record.
            </li>
            <li>
              Displays the email + generated password <strong>once</strong>. Copy them before
              leaving the page — the plaintext is never stored.
            </li>
          </ol>
          <p className="text-fg mt-3">
            If the deploy is running in USER mode, the newly-created user&apos;s{' '}
            <strong>Supabase user id</strong> (printed after provisioning below) must also be added
            to <code>META_USER_OAUTH_ALLOWLIST</code> on Vercel — the allowlist gates on{' '}
            <code>auth.uid()</code>, not on the reviewer&apos;s Facebook account. Both steps are
            documented in <code>docs/APP_REVIEW_PACKAGE.md</code>.
          </p>
        </CardContent>
      </Card>

      <ReviewerAccountClient />
    </AppShell>
  );
}
