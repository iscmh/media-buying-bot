export const metadata = { title: 'Data deletion status' };
export const dynamic = 'force-dynamic';

interface Props {
  searchParams: Promise<{ code?: string }>;
}

/**
 * Polish-31.0.83: landing page linked from the Meta data-deletion
 * webhook response. Users who requested deletion from Meta are
 * redirected here with their confirmation code; this page confirms
 * the request was received.
 *
 * The actual data purge is handled by the meta-data-deletion Inngest
 * worker (packages/jobs/src/functions/meta-data-deletion.ts); we do
 * not surface worker status here because Meta's spec only requires
 * a confirmation + a 30-day SLA.
 */
export default async function DataDeletionStatusPage({ searchParams }: Props) {
  const { code } = await searchParams;
  return (
    <main className="mx-auto max-w-xl px-6 py-24">
      <h1 className="text-2xl font-semibold">Data deletion request received</h1>
      <p className="text-fg-muted mt-4 text-sm">
        We&apos;ve recorded your request to delete the Meta Platform Data stored by Ads Bot.
        Deletion will complete within 30 days, per Meta&apos;s Platform Terms.
      </p>
      {code && (
        <p className="text-fg-muted mt-4 text-xs">
          Reference code: <code className="font-mono">{code}</code>
        </p>
      )}
      <p className="text-fg-subtle mt-8 text-xs">
        If you have questions, contact support at{' '}
        <a href="mailto:support@ads-bot.com" className="underline">
          support@ads-bot.com
        </a>
        .
      </p>
    </main>
  );
}
