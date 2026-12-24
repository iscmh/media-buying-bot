import { notFound, redirect } from 'next/navigation';
import { and, eq, isNull } from 'drizzle-orm';
import { getDb, schema } from '@mbb/db';
import { AppShell } from '@/components/shell/app-shell';
import { PageHeader } from '@/components/shell/page-header';
import { requireOnboardingComplete } from '@/lib/onboarding-gate';
import { AccountPickerForm } from './account-picker-form';

export const metadata = { title: 'Pick ad accounts' };
export const dynamic = 'force-dynamic';

interface Props {
  searchParams: Promise<{ connection_id?: string }>;
}

/**
 * Polish-31.0.88: explicit ad-account selection step.
 *
 * Both OAuth modes (BISU + USER) route here after a successful
 * callback. The connection row carries `ad_accounts_json` (the set
 * Meta disclosed) but `ad_account_ids` stays empty until the user
 * picks — so no launcher automation can touch an account they did
 * not explicitly authorize.
 */
export default async function MetaSelectAdAccountsPage({ searchParams }: Props) {
  const { userId } = await requireOnboardingComplete();
  const { connection_id: connectionId } = await searchParams;
  if (!connectionId) {
    redirect('/settings/connections?tab=meta');
  }

  const db = getDb();
  const conn = await db.query.metaConnections.findFirst({
    where: and(
      eq(schema.metaConnections.id, connectionId),
      eq(schema.metaConnections.userId, userId),
      isNull(schema.metaConnections.deletedAt),
    ),
    columns: {
      id: true,
      status: true,
      connectionMethod: true,
      adAccountsJson: true,
      adAccountIds: true,
      revokedAt: true,
    },
  });
  if (!conn) notFound();

  if (conn.revokedAt) {
    redirect('/settings/connections?tab=meta&error=revoked');
  }

  const discovered = Array.isArray(conn.adAccountsJson) ? conn.adAccountsJson : [];
  const alreadySelected = new Set(conn.adAccountIds ?? []);

  return (
    <AppShell
      crumbs={[
        { label: 'Settings' },
        { label: 'Connections', href: '/settings/connections?tab=meta' },
        { label: 'Pick ad accounts' },
      ]}
      contentClass="max-w-3xl"
    >
      <PageHeader
        title="Pick ad accounts"
        subtitle="The bot only touches accounts you check here. Leave an account unchecked to keep it out of reach."
      />
      <AccountPickerForm
        connectionId={conn.id}
        connectionMethod={conn.connectionMethod}
        discovered={discovered}
        initiallySelected={Array.from(alreadySelected)}
      />
    </AppShell>
  );
}
