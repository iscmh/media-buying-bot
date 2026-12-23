import { and, desc, eq, isNotNull } from 'drizzle-orm';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { getDb, schema } from '@mbb/db';

/**
 * Polish-31.0.82 FIX 10: processing-state card for /runs/[id].
 *
 * Replaces the sparse "Working · Generation in progress." card with
 * (a) a bigger status indicator + variant progress, (b) an animated
 * progress strip, and (c) a data-driven "est. ~N min remaining" line
 * derived from the median wall-clock duration of the ten most recent
 * COMPLETED polish32 jobs. No placeholder — if the DB has fewer than
 * three completed runs to anchor on, the line is omitted so we don't
 * mislead the operator with a made-up ETA.
 */
interface Props {
  jobId: string;
  jobVariantCount: number | null;
  variantsReady: number;
  requestedAt: Date;
}

export async function ProcessingCard({
  jobId,
  jobVariantCount,
  variantsReady,
  requestedAt,
}: Props) {
  const expected = jobVariantCount ?? 0;
  const pctReady = expected > 0 ? Math.min(100, Math.round((variantsReady / expected) * 100)) : 0;

  const medianMs = await computeMedianPolish32DurationMs();
  const elapsedMs = Date.now() - requestedAt.getTime();
  const remainingMs = medianMs != null ? Math.max(0, medianMs - elapsedMs) : null;
  const remainingLabel = remainingMs == null ? null : formatRemaining(remainingMs);

  void jobId;

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-fg flex items-center gap-2.5 text-base">
          <span className="relative flex h-2.5 w-2.5">
            <span className="bg-fg absolute inline-flex h-full w-full animate-ping rounded-full opacity-60" />
            <span className="bg-fg relative inline-flex h-2.5 w-2.5 rounded-full" />
          </span>
          Rendering
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex items-baseline justify-between gap-4">
          <div>
            <div className="text-fg-subtle text-[10px] font-semibold uppercase tracking-wider">
              Variants ready
            </div>
            <div className="text-fg font-mono text-2xl font-semibold tracking-tight">
              {variantsReady}
              {expected > 0 ? <span className="text-fg-subtle">/{expected}</span> : null}
            </div>
          </div>
          {remainingLabel && (
            <div className="text-right">
              <div className="text-fg-subtle text-[10px] font-semibold uppercase tracking-wider">
                Est. remaining
              </div>
              <div className="text-fg font-mono text-sm">{remainingLabel}</div>
            </div>
          )}
        </div>

        {/* Pure-CSS animated progress strip. No JS lib; a striped band
            that slides across the track so the operator sees motion
            even when variantsReady is still 0/N. */}
        <div className="bg-bg-elevated relative h-1.5 w-full overflow-hidden rounded">
          <div
            className="bg-fg/50 absolute inset-y-0 left-0 rounded transition-[width] duration-700"
            style={{ width: `${Math.max(6, pctReady)}%` }}
          />
          <div className="absolute inset-0 animate-[slide_1.6s_linear_infinite] bg-[linear-gradient(90deg,transparent_0%,rgba(255,255,255,0.14)_50%,transparent_100%)] bg-[length:50%_100%]" />
        </div>

        <p className="text-fg-subtle text-xs">
          This page updates on its own. Keep it open or come back later.
        </p>
        <meta httpEquiv="refresh" content="4" />
      </CardContent>
    </Card>
  );
}

function formatRemaining(ms: number): string {
  const totalSec = Math.round(ms / 1000);
  if (totalSec <= 90) return '~1 min';
  const minutes = Math.round(totalSec / 60);
  if (minutes < 60) return `~${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? `~${h} h` : `~${h} h ${m} min`;
}

/**
 * Median wall-clock duration (ms) of the ten most recent COMPLETED
 * polish32_vidlab_wan_4_preview jobs. Returns null when fewer than
 * three samples are available — we'd rather hide the ETA than lie.
 */
async function computeMedianPolish32DurationMs(): Promise<number | null> {
  const db = getDb();
  const rows = await db.query.generationJobs.findMany({
    where: and(
      eq(schema.generationJobs.status, 'completed'),
      eq(schema.generationJobs.pickedPipeline, 'polish32_vidlab_wan_4_preview'),
      isNotNull(schema.generationJobs.completedAt),
    ),
    orderBy: desc(schema.generationJobs.completedAt),
    columns: { requestedAt: true, completedAt: true },
    limit: 10,
  });
  const durations = rows
    .map((r) => {
      if (!r.completedAt || !r.requestedAt) return null;
      const ms = r.completedAt.getTime() - r.requestedAt.getTime();
      return ms > 0 ? ms : null;
    })
    .filter((v): v is number => v != null)
    .sort((a, b) => a - b);
  if (durations.length < 3) return null;
  const mid = Math.floor(durations.length / 2);
  return durations.length % 2 === 0
    ? Math.round((durations[mid - 1]! + durations[mid]!) / 2)
    : durations[mid]!;
}
