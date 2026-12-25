import { AppShell } from '@/components/shell/app-shell';
import { PageHeader } from '@/components/shell/page-header';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { requireOnboardingComplete } from '@/lib/onboarding-gate';
import { DeleteAccountForm } from './delete-account-form';

export const metadata = { title: 'Account' };
export const dynamic = 'force-dynamic';

/**
 * Polish-31.0.97: user Account page with the Delete Account flow.
 *
 * Rendered under /settings/account so it's one click from the main
 * settings page. The action enqueues an Inngest event; the worker
 * runs the 30-day soft-pause + hard-delete cascade. See
 * packages/jobs/src/functions/account-deletion.ts for the server
 * side.
 */
export default async function AccountSettingsPage() {
  const { userId, email } = await requireOnboardingComplete();

  return (
    <AppShell crumbs={[{ label: 'Settings' }, { label: 'Account' }]} contentClass="max-w-3xl">
      <PageHeader title="Account" />

      <Card className="mb-6">
        <CardHeader>
          <CardTitle className="text-sm font-medium">Signed in</CardTitle>
        </CardHeader>
        <CardContent className="text-fg-muted text-sm">
          <p>
            <span className="text-fg">Email:</span>{' '}
            <code className="font-mono">{email || '(email hidden)'}</code>
          </p>
          <p className="mt-1">
            <span className="text-fg">User id:</span>{' '}
            <code className="font-mono text-xs">{userId}</code>
          </p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-sm font-medium text-[color:var(--accent-danger)]">
            Delete account
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          <p className="text-fg-muted leading-relaxed">Deleting your account:</p>
          <ol className="text-fg-muted list-inside list-decimal space-y-1 text-sm leading-relaxed">
            <li>
              Immediately revokes every Meta connection on your account. Launcher + poller stop
              operating on your data within seconds.
            </li>
            <li>
              Starts a <strong>30-day grace window</strong>. Email{' '}
              <a href="mailto:denis@clicking.gg" className="underline">
                denis@clicking.gg
              </a>{' '}
              in this window to cancel.
            </li>
            <li>
              After 30 days, hard-deletes every row we store about you — concepts, generated
              creatives, launched-ad records, performance history, Meta/AI/tool connections,
              settings, and your Supabase Auth account.
            </li>
            <li>
              Leaves audit-log entries in redacted form (user id detached), retained 12 months for
              compliance recordkeeping.
            </li>
          </ol>
          <p className="text-fg-muted text-xs">
            Meta Platform data (ads, campaigns, performance pulled from your Meta account) is
            deleted alongside your account. See{' '}
            <a href="/data-deletion-status" className="underline">
              /data-deletion-status
            </a>{' '}
            for the Meta-only deletion path.
          </p>
          <div className="pt-2">
            <DeleteAccountForm userEmail={email} />
          </div>
        </CardContent>
      </Card>
    </AppShell>
  );
}
