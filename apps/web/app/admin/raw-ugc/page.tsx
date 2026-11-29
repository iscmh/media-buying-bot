import { AppShell } from '@/components/shell/app-shell';
import { PageHeader } from '@/components/shell/page-header';
import { requireAdmin } from '@/lib/admin-gate';
import { RawUgcClient } from './raw-ugc-client';

export const metadata = { title: 'Raw UGC - Admin' };
export const dynamic = 'force-dynamic';

/**
 * Polish-31 PIVOT 3: admin-only raw UGC generator rewired to VidLab
 * Creator UGC system.
 *
 * Personal tool for the operator to spin one-off UGC videos for
 * their own ad campaigns without going through the polish32
 * variations pipeline (which generates N personas via Claude
 * batch). Pick persona by hand, write a script, hit generate.
 *
 * Auth: `requireAdmin()` redirects non-admins to /dashboard silently
 * so the route's existence doesn't leak.
 *
 * Requirements: VIDLAB_API_KEY env var set on the deployment. No
 * per-admin BYOK — the whole pivot is to kill the BYOK wall.
 */
export default async function AdminRawUgcPage() {
  await requireAdmin();
  return (
    <AppShell crumbs={[{ label: 'Admin' }, { label: 'Raw UGC' }]}>
      <PageHeader
        title="Raw UGC generator"
        subtitle="Admin-only. Pick a persona, write a script of any length, hit generate. VidLab 1.5 direct chain, ~$0.20 per 10s."
      />
      <RawUgcClient />
    </AppShell>
  );
}
