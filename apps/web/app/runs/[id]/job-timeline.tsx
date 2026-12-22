import { AlertCircle, CheckCircle2, Loader2 } from 'lucide-react';
import { describePipeline, pipelineFromString } from '@mbb/shared';
import { formatDateTime } from '@/lib/format/date';
import { cn } from '@/lib/utils';

interface Props {
  conceptType: 'static' | 'ugc';
  job: {
    status: string;
    mode: string;
    requestedAt: Date;
    completedAt: Date | null;
    variantCount: number | null;
    providerChoice: string | null;
    pickedPipeline: string | null;
    errorMessage: string | null;
    metadata: unknown;
  };
  variants: Array<{
    id: string;
    status: string;
    fileUrl: string | null;
    createdAtIso: string;
  }>;
}

/**
 * Polish-31.0.74: single generic status card, pipeline-agnostic.
 *
 * Replaces the pipeline-specific step-list (Polish-25 UGC flow:
 * Submitted → Analyzing → Scripts → Avatars → Videos → Complete)
 * which hardcoded dead HeyGen-era stages. Polish-32 VidLab Wan 4
 * has no avatar-pick step and no condensed-script step, so the
 * old UI pinned "Picking avatars … in progress" forever even after
 * the worker finished writing the completion row.
 *
 * Reads directly from job.status + variant rows — works for every
 * current and future pipeline (static, UGC, VidLab, anything to
 * come) without the derive-steps / pipeline-step-order boilerplate.
 * Same shape as /admin/raw-ugc/history uses.
 */
export function JobTimeline({ job, variants }: Props) {
  const written = variants.filter((v) => v.fileUrl && v.fileUrl.length > 0).length;
  const expected = job.variantCount ?? variants.length;

  const isFailed = job.status === 'failed';
  const isDone = job.status === 'completed';
  const isProcessing = job.status === 'processing' || job.status === 'queued';

  // Last update: prefer completedAt, else newest variant's createdAt,
  // else requestedAt. Operators watching a long run want "something
  // happened within the last N minutes" at a glance.
  const lastVariantIso = variants.length > 0 ? variants[variants.length - 1]!.createdAtIso : null;
  const lastUpdateIso =
    job.completedAt?.toISOString() ?? lastVariantIso ?? job.requestedAt.toISOString();

  const pipeline = pipelineFromString(job.pickedPipeline);
  const pipelineLabel = pipeline ? describePipeline(pipeline).label : null;

  const Icon = isDone ? CheckCircle2 : isFailed ? AlertCircle : Loader2;
  const iconColor = isDone
    ? 'text-success'
    : isFailed
      ? 'text-[color:var(--destructive-color)]'
      : 'text-fg';
  const statusLabel = isDone
    ? 'Completed'
    : isFailed
      ? 'Failed'
      : job.status === 'queued'
        ? 'Queued'
        : 'Processing';

  return (
    <div className="bg-bg-elevated rounded-md border p-4">
      <h2 className="text-fg mb-3 text-sm font-semibold">Status</h2>
      <div className="flex items-start gap-3">
        <Icon
          className={cn(
            'mt-0.5 h-5 w-5 shrink-0',
            iconColor,
            !isDone && !isFailed && 'animate-spin',
          )}
        />
        <div className="min-w-0 flex-1">
          <p className="text-fg text-sm font-medium">{statusLabel}</p>
          <dl className="text-fg-muted mt-2 grid grid-cols-1 gap-x-6 gap-y-1 text-xs sm:grid-cols-3">
            <div>
              <dt className="text-fg-subtle uppercase tracking-wider">Variants ready</dt>
              <dd className="font-mono">
                {written}
                {expected > 0 ? ` / ${expected}` : ''}
              </dd>
            </div>
            {pipelineLabel && (
              <div>
                <dt className="text-fg-subtle uppercase tracking-wider">Pipeline</dt>
                <dd className="font-mono">{pipelineLabel}</dd>
              </div>
            )}
            <div>
              <dt className="text-fg-subtle uppercase tracking-wider">Last update</dt>
              <dd className="font-mono">{formatDateTime(new Date(lastUpdateIso))}</dd>
            </div>
          </dl>
          {isFailed && job.errorMessage && (
            <p className="text-fg-muted mt-2 font-mono text-[11px]">{job.errorMessage}</p>
          )}
          {isProcessing && (
            <p className="text-fg-subtle mt-2 text-xs">
              Generation in progress. This page auto-refreshes every 4 seconds.
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
