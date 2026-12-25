import { desc, sql } from 'drizzle-orm';
import { getDb, schema } from '@mbb/db';

export const metadata = { title: 'Data deletion status' };
export const dynamic = 'force-dynamic';

interface Props {
  searchParams: Promise<{ code?: string }>;
}

type DeletionStatus =
  | { kind: 'missing_code' }
  | { kind: 'received' }
  | {
      kind: 'complete';
      completedAt: string;
      rowsDeleted: Record<string, number>;
      note?: string;
    };

/**
 * Polish-31.0.83 → Polish-31.0.84: landing page linked from the Meta
 * data-deletion webhook response. Reads the audit_logs rows the
 * webhook route + the Inngest worker write to report real status —
 * "received" (webhook got it, worker hasn't run yet) or "complete"
 * (worker purged the Meta-derived rows and logged a summary).
 *
 * Content listed is deliberately generic — users don't need to see
 * internal table names, and we spell out what is NOT deleted so the
 * contrast between Meta Platform Data (gone) and user-owned data
 * (retained) is unambiguous.
 */
export default async function DataDeletionStatusPage({ searchParams }: Props) {
  const { code } = await searchParams;
  const status = await loadStatus(code);

  return (
    <main className="mx-auto max-w-xl px-6 py-24">
      <h1 className="text-2xl font-semibold">Data deletion request</h1>

      {status.kind === 'missing_code' && (
        <p className="text-fg-muted mt-4 text-sm">
          No reference code was supplied. If you arrived here from Meta, please use the full link in
          the deletion request receipt.
        </p>
      )}

      {status.kind === 'received' && (
        <>
          <p className="text-fg-muted mt-4 text-sm">
            <strong>Status: received.</strong> We&apos;ve recorded your request to delete the Meta
            Platform Data stored by Ads Bot. The purge normally runs within minutes; deletion will
            complete within 30 days per Meta&apos;s Platform Terms.
          </p>
          <p className="text-fg-muted mt-4 text-xs">
            Reference code: <code className="font-mono">{code}</code>
          </p>
        </>
      )}

      {status.kind === 'complete' && (
        <>
          <p className="text-fg-muted mt-4 text-sm">
            <strong>Status: complete.</strong> We&apos;ve deleted the Meta Platform Data derived
            from your Meta account: your Meta connection to Ads Bot, the records of campaigns / ad
            sets / ads launched through us, the Meta performance metrics cached on our side, and the
            Meta API call log kept for audit.
          </p>
          <p className="text-fg-muted mt-4 text-sm">
            Your Ads Bot concepts and generated creatives were <em>not</em> deleted — those are your
            content, separate from Meta Platform Data. To delete those, go to{' '}
            <a href="/settings/account" className="underline">
              Settings → Account
            </a>{' '}
            in Ads Bot and click <strong>Delete my account</strong>.
          </p>
          <p className="text-fg-muted mt-4 text-xs">
            Reference code: <code className="font-mono">{code}</code>
            <br />
            Completed:{' '}
            <code className="font-mono">{new Date(status.completedAt).toISOString()}</code>
          </p>
          {status.note && <p className="text-fg-subtle mt-2 text-xs">{status.note}</p>}
        </>
      )}

      <p className="text-fg-subtle mt-8 text-xs">
        If you have questions, contact support at{' '}
        <a href="mailto:denis@clicking.gg" className="underline">
          denis@clicking.gg
        </a>
        .
      </p>
    </main>
  );
}

async function loadStatus(code: string | undefined): Promise<DeletionStatus> {
  if (!code) return { kind: 'missing_code' };

  try {
    const db = getDb();
    // Match either the "completed" row (worker finished) or any
    // received/applied/no_match row for this confirmation code.
    // JSONB field match via sql tag — code is short random hex so
    // parameterization is safe either way.
    const rows = await db
      .select({
        eventType: schema.auditLogs.eventType,
        eventData: schema.auditLogs.eventData,
        createdAt: schema.auditLogs.createdAt,
      })
      .from(schema.auditLogs)
      .where(sql`${schema.auditLogs.eventData}->>'confirmation_code' = ${code}`)
      .orderBy(desc(schema.auditLogs.createdAt))
      .limit(10);

    if (rows.length === 0) {
      // Unknown code — show received so a mistyped URL doesn't leak
      // "we have no record" info.
      return { kind: 'received' };
    }

    const completed = rows.find((r) => r.eventType === 'meta_data_deletion_completed');
    if (completed) {
      const data = (completed.eventData ?? {}) as Record<string, unknown>;
      const rowsDeleted =
        (data.rows_deleted as Record<string, number> | undefined) ?? ({} as Record<string, number>);
      const completedAt =
        typeof data.completed_at === 'string'
          ? data.completed_at
          : completed.createdAt.toISOString();
      const note = typeof data.note === 'string' ? data.note : undefined;
      return { kind: 'complete', completedAt, rowsDeleted, note };
    }
    return { kind: 'received' };
  } catch {
    // Audit table read failed — fall back to "received" so Meta's
    // own 30-day SLA reassurance is still accurate.
    return { kind: 'received' };
  }
}
