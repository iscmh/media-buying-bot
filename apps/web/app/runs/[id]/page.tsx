import { notFound } from 'next/navigation';
import { and, asc, eq } from 'drizzle-orm';
import { assertDailyLaunchBudgetCap, getDb, schema } from '@mbb/db';
import {
  FIRST_LIVE_LAUNCH_HARD_CAP_USD,
  PLATFORM_HARD_AD_DAILY_BUDGET_USD,
  describePipeline,
  pipelineFromString,
  translateGenerationError,
} from '@mbb/shared';
import { Badge, type BadgeVariant } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { AppShell } from '@/components/shell/app-shell';
import { PageHeader } from '@/components/shell/page-header';
import { formatDateTime } from '@/lib/format/date';
import { requireOnboardingComplete } from '@/lib/onboarding-gate';
import { loadPresetsForUser } from '@/app/settings/presets/actions';
import { JobReviewClient } from './job-review-client';
import { JobTimeline } from './job-timeline';
import { ProcessingCard } from './processing-card';

export const metadata = { title: 'Variant review' };
export const dynamic = 'force-dynamic';

interface Props {
  params: Promise<{ id: string }>;
}

export default async function JobReviewPage({ params }: Props) {
  const { id } = await params;
  const { userId } = await requireOnboardingComplete();
  const db = getDb();

  const job = await db.query.generationJobs.findFirst({
    where: and(eq(schema.generationJobs.id, id), eq(schema.generationJobs.userId, userId)),
  });
  if (!job) notFound();

  const variantsRaw = await db.query.generatedCreatives.findMany({
    where: eq(schema.generatedCreatives.generationJobId, id),
    orderBy: asc(schema.generatedCreatives.createdAt),
  });
  // Polish-25.8 Commit 56: filter orphan-failure rows out of the
  // approval view. Real cause: a legacy fan-out path fired both a
  // static-variants event AND a UGC/polish25 event against the same
  // generation_job_id, so the run detail rendered a rejected static
  // row with no file alongside the real polish25 output. Orphans
  // aren't approvable + confuse the copy/image match on the card.
  // Definition of orphan: status='rejected' + no fileUrl + no image
  // path AND (crucially) its format doesn't match the job's own
  // pipeline. That last check keeps genuine per-variant rejection
  // rows visible for jobs where the format matches.
  const variants = variantsRaw.filter((v) => {
    const isEmptyRejection =
      v.status === 'rejected' && (!v.fileUrl || v.fileUrl.length === 0) && !v.imageStoragePath;
    if (!isEmptyRejection) return true;
    const jobFormatPrefix = (job.format ?? '').split('_')[0] ?? '';
    const variantFormatPrefix = (v.format ?? '').split('_')[0] ?? '';
    // Keep if formats broadly agree (per-variant rejection inside
    // the same pipeline). Drop if they diverge (orphan from a
    // wrong-pipeline dispatch).
    return jobFormatPrefix === variantFormatPrefix;
  });

  // Polish-9.12 + Polish-11: a Kling multi-clip job emits up to three
  // row types — the lip-synced composite (Polish-11 primary
  // deliverable, format ends with '_lipsynced'), the silent stitched
  // composite (Polish-9.12), and N per-clip rows. Sort so the
  // lip-synced row is first, then the silent composite, then clip
  // parts ordered by clipIndex. Non-Kling jobs are unaffected.
  const variantRank = (v: (typeof variants)[number]): number => {
    if (!v.isClipPart && v.format.endsWith('_lipsynced')) return 0;
    if (!v.isClipPart && v.format.endsWith('_final_composite')) return 1;
    if (!v.isClipPart) return 2;
    return 3;
  };
  const sortedVariants = [...variants].sort((a, b) => {
    const ra = variantRank(a);
    const rb = variantRank(b);
    if (ra !== rb) return ra - rb;
    if (a.clipIndex != null && b.clipIndex != null) return a.clipIndex - b.clipIndex;
    return a.createdAt.getTime() - b.createdAt.getTime();
  });

  const conceptIds = job.conceptIds ?? [];
  const concept =
    conceptIds.length > 0
      ? await db.query.concepts.findFirst({
          // Polish-28.4.10 Commit 108: ownership check. The concept
          // lookup was previously scoped by id only, which meant a
          // job's concept row could be read even if the concept
          // belonged to a different user (data leak). Not exploitable
          // via URL guessing because `job` is already ownership-
          // scoped above, but tightening the query anyway so a
          // future refactor can't reintroduce the leak.
          where: and(eq(schema.concepts.id, conceptIds[0]!), eq(schema.concepts.userId, userId)),
          columns: { contentType: true, offerUrl: true },
        })
      : null;
  const conceptType = concept?.contentType ?? 'static';

  // Polish-25.2 Commit 15: surface Meta launch rejections + failures
  // on the run detail page. Before Commit 15, the operator launched a
  // variant, saw a green "1 ad launched" response from the action,
  // and never learned that Meta rejected it — the rejection lived on
  // launched_ads.status + launched_ads.error_message and only
  // surfaced via SQL or /launched.
  const launchedAdsForJob = await db.query.launchedAds.findMany({
    where: and(eq(schema.launchedAds.userId, userId), eq(schema.launchedAds.generationJobId, id)),
    columns: { id: true, status: true, errorMessage: true, launchedAt: true },
    orderBy: asc(schema.launchedAds.launchedAt),
  });
  const launchProblems = launchedAdsForJob.filter(
    (r) => r.status === 'rejected_by_meta' || r.status === 'launch_failed',
  );

  // Phase 4a + 4b launch context: settings, cached pages, cap snapshot,
  // first-live-launch state. Passed into the client so the dialog
  // doesn't need a follow-up fetch on open.
  const settings = await db.query.userSettings.findFirst({
    where: eq(schema.userSettings.userId, userId),
    columns: {
      launchAcknowledgedAt: true,
      liveLaunchAcknowledgedAt: true,
      liveLaunchCount: true,
      defaultAdDailyBudgetUsd: true,
      defaultOptimizationGoal: true,
      defaultPlacementType: true,
      defaultPageId: true,
      defaultTargetingCountries: true,
      defaultAgeMin: true,
      defaultAgeMax: true,
    },
  });
  const metaPages = await db.query.metaPages.findMany({
    where: eq(schema.metaPages.userId, userId),
    columns: { pageId: true, pageName: true },
  });
  // Polish-3.5: pull the active Meta connection so the launch dialog can
  // surface the account currency + min-budget for the budget preview
  // ("USD $10 → RON 45.50").
  // Polish-25.2 Commit 14: pull businessManagerId + adAccountIds
  // so hasMetaConnection can require the full metadata (not just
  // status='active'). A partially-configured row — token verified
  // but selection never completed — otherwise satisfies the
  // status='active' check while being unusable for launch.
  const metaConn = await db.query.metaConnections.findFirst({
    where: and(
      eq(schema.metaConnections.userId, userId),
      eq(schema.metaConnections.status, 'active'),
    ),
    columns: {
      accountCurrency: true,
      minDailyBudgetMinor: true,
      businessManagerId: true,
      adAccountIds: true,
    },
  });
  const perAdBudget = Math.min(
    Number(settings?.defaultAdDailyBudgetUsd ?? 10),
    PLATFORM_HARD_AD_DAILY_BUDGET_USD,
  );
  const launchCap = await assertDailyLaunchBudgetCap(userId, 0);
  // Polish-25.2 Commit 16b: named launch presets. Passed into the
  // dialog dropdown; empty array → dropdown hidden. Clamp per-ad
  // budget on preset apply too — user might have saved a preset
  // before the platform ceiling dropped.
  const launchPresets = await loadPresetsForUser(userId);
  const launchSnapshot = {
    acknowledged: !!settings?.launchAcknowledgedAt,
    liveAcknowledged: !!settings?.liveLaunchAcknowledgedAt,
    liveLaunchCount: settings?.liveLaunchCount ?? 0,
    firstLaunchCapUsd: FIRST_LIVE_LAUNCH_HARD_CAP_USD,
    perAdBudgetUsd: perAdBudget,
    optimizationGoal: settings?.defaultOptimizationGoal ?? 'CONVERSIONS',
    placementType: settings?.defaultPlacementType ?? 'advantage_plus',
    defaultPageId: settings?.defaultPageId ?? null,
    defaultOfferUrl: concept?.offerUrl ?? '',
    defaultCountries: settings?.defaultTargetingCountries ?? ['US'],
    defaultAgeMin: settings?.defaultAgeMin ?? 18,
    defaultAgeMax: settings?.defaultAgeMax ?? 65,
    metaPages: metaPages.map((p) => ({ pageId: p.pageId, pageName: p.pageName })),
    accountCurrency: metaConn?.accountCurrency ?? 'USD',
    minDailyBudgetMinor: metaConn?.minDailyBudgetMinor ?? null,
    committedTodayUsd: launchCap.committedTodayUsd,
    capUsd: launchCap.capUsd,
    remainingUsd: launchCap.allowed
      ? launchCap.remainingUsd
      : Math.max(0, launchCap.capUsd - launchCap.committedTodayUsd),
  };

  const isProcessing = job.status === 'queued' || job.status === 'processing';
  const isFailed = job.status === 'failed';

  // Polish-31.0.76: metadata.lastError is written by the polish32
  // workers + the direct-dispatch server action whenever something
  // throws. Surfaced as a red card at the top of the page, with the
  // full JSON collapsible so an operator can debug without going
  // into Inngest UI.
  const jobMetadata = (job.metadata as Record<string, unknown> | null) ?? {};
  const lastErrorRaw = jobMetadata['lastError'];
  const lastError =
    lastErrorRaw && typeof lastErrorRaw === 'object' && !Array.isArray(lastErrorRaw)
      ? (lastErrorRaw as {
          step?: string;
          message?: string;
          stack?: string;
          variantIndex?: number;
          timestamp?: string;
          origin?: string;
        })
      : null;

  // Polish-31.0.78: metadata.polish32_claude_empty_response carries
  // the per-attempt (model, stopReason, blockTypes) list written by
  // the polish32-variations generate-variations step when all three
  // Claude attempts (Haiku-base + Haiku-operator-context +
  // Haiku-descriptor-fallback) produced empty content. Surfaces
  // here so the operator can read which model refused at which
  // stop_reason without going into Inngest UI.
  const polish32EmptyRaw = jobMetadata['polish32_claude_empty_response'];
  const polish32Empty =
    polish32EmptyRaw && typeof polish32EmptyRaw === 'object' && !Array.isArray(polish32EmptyRaw)
      ? (polish32EmptyRaw as {
          at?: string;
          suggestion?: string;
          attempts?: Array<{
            attempt?: number;
            label?: string;
            model?: string;
            stopReason?: string | null;
            blockTypes?: string[] | null;
            errorMessage?: string | null;
          }>;
        })
      : null;

  // Polish-31.0.78: the descriptor-fallback path emitted scripts
  // with bracket-token placeholders — surface a warning banner so
  // the operator knows to substitute [BRAND] / [PAYOUT] etc. before
  // launching, or regenerate after softening the source concept.
  const usedDescriptorFallback =
    jobMetadata['polish32_variations_used_descriptor_fallback'] === true;

  // Polish-9.2: render the actual picked pipeline (label + canonical
  // providerChoice) instead of the legacy format-derived "avatar talking
  // head" placeholder. Falls back to the format column for legacy rows.
  const jobPipelineEnum = pipelineFromString(job.pickedPipeline);
  const jobPipelineDesc = jobPipelineEnum ? describePipeline(jobPipelineEnum) : null;

  // Polish-31.0.80: pull every per-variant upscale_summary off the
  // metadata so the Runs page can show a 1080p quality indicator
  // (green / yellow / red / gray) beside each variant. The sub-
  // worker (generate-polish32-vidlab-variant.ts) writes these keys
  // under polish32_variant_${i}_upscale_summary +
  // polish32_variant_${i}_upscale_outcomes. Forward-only: a run
  // that completed before 31.0.80 shipped has no fields and the
  // indicator stays hidden.
  type UpscaleSummary = {
    totalClips: number;
    succeededClips: number;
    timedOutClips: number;
    erroredClips: number;
    disabled: boolean;
    overallStatus: 'all_succeeded' | 'partial_fallback' | 'all_failed' | 'disabled';
  };
  type UpscaleOutcome = {
    clipIndex: number;
    outcome: 'succeeded' | 'timed_out' | 'errored' | 'disabled';
    elapsedMs?: number;
    errorMessage?: string;
    sourceUrl: string;
    upscaledUrl: string | null;
    usedUrl: string;
  };
  const upscaleByVariant: Array<{
    variantIndex: number;
    summary: UpscaleSummary;
    outcomes: UpscaleOutcome[];
  }> = [];
  for (const [k, v] of Object.entries(jobMetadata)) {
    const m = k.match(/^polish32_variant_(\d+)_upscale_summary$/);
    if (!m || !v || typeof v !== 'object') continue;
    const vi = Number(m[1]);
    const outcomesRaw = jobMetadata[`polish32_variant_${vi}_upscale_outcomes`];
    upscaleByVariant.push({
      variantIndex: vi,
      summary: v as UpscaleSummary,
      outcomes: Array.isArray(outcomesRaw) ? (outcomesRaw as UpscaleOutcome[]) : [],
    });
  }
  upscaleByVariant.sort((a, b) => a.variantIndex - b.variantIndex);

  return (
    <AppShell crumbs={[{ label: 'Runs' }, { label: job.id.slice(0, 8) }]} contentClass="max-w-5xl">
      <PageHeader
        title={`Generation ${job.id.slice(0, 8)}`}
        actions={
          <Badge variant={jobStatusVariant(job.status)}>
            {job.status.replace(/_/g, ' ').toUpperCase()}
          </Badge>
        }
        meta={
          // Polish-25.2 Commit 12: dropped the "Provider" cell (users
          // shouldn't need to see `makeugc` / `heygen` etc. — that's
          // implementation detail). Pipeline label kept but comes
          // through the descriptor's user-facing label (e.g.
          // "Instant UGC ad").
          <div className="grid w-full gap-x-6 gap-y-1 text-xs sm:grid-cols-2 md:grid-cols-4">
            <div>
              <span className="text-fg-subtle uppercase tracking-wider">Variants </span>
              <span className="font-mono">{job.variantCount ?? variants.length}</span>
            </div>
            {jobPipelineDesc && (
              <div>
                <span className="text-fg-subtle uppercase tracking-wider">Format </span>
                <span className="font-mono">{jobPipelineDesc.label}</span>
                {/* Polish-25.3 Commit 23: mirror the Beta tag from the
                    generate-form picker on any static-openai run so
                    approvers see the same expectation-setting signal
                    the operator saw at submit time. */}
                {jobPipelineEnum === 'static_openai_image' && (
                  <span
                    className="border-[color:var(--accent-warning,#a68a00)]/40 bg-[color:var(--accent-warning,#a68a00)]/10 ml-2 rounded border px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wider text-[color:var(--accent-warning,#a68a00)]"
                    aria-label="Beta pipeline"
                  >
                    Beta
                  </span>
                )}
              </div>
            )}
            {!jobPipelineDesc && conceptType === 'ugc' && (
              <div>
                <span className="text-fg-subtle uppercase tracking-wider">Format </span>
                <span className="font-mono">
                  {job.format === 'cinematic_voiceover'
                    ? 'cinematic voiceover'
                    : 'avatar talking head'}
                </span>
              </div>
            )}
            {/* Polish-31.0.82 FIX 4: prefer actual cost post-completion.
                Falls back to the pre-flight estimate for in-flight /
                legacy jobs. Rounded to cents — matches the form's
                $X.XX display so operators can line up the two. */}
            {job.actualCostUsd != null ? (
              <div>
                <span className="text-fg-subtle uppercase tracking-wider">Cost </span>
                <span className="font-mono">${Number(job.actualCostUsd).toFixed(2)}</span>
              </div>
            ) : job.estimatedCostUsd != null ? (
              <div>
                <span className="text-fg-subtle uppercase tracking-wider">Est cost </span>
                <span className="font-mono">${Number(job.estimatedCostUsd).toFixed(2)}</span>
              </div>
            ) : null}
            <div>
              <span className="text-fg-subtle uppercase tracking-wider">Queued </span>
              <span className="font-mono">{formatDateTime(job.requestedAt)}</span>
            </div>
          </div>
        }
      />

      {usedDescriptorFallback && (
        <Card className="mb-6 border-[color:var(--accent-warning,#a68a00)]">
          <CardHeader>
            <CardTitle className="text-[color:var(--accent-warning,#a68a00)]">
              ⚠ Used safe-mode descriptor fallback
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-2">
            <p className="text-fg text-sm">
              Claude refused the script on the first two attempts, so the generator ran a third pass
              from abstract niche / hook / persona descriptors only. The scripts below contain
              bracket tokens like{' '}
              <code className="bg-bg-elevated rounded px-1 py-0.5 text-xs">[BRAND]</code>,{' '}
              <code className="bg-bg-elevated rounded px-1 py-0.5 text-xs">[PAYOUT]</code>,{' '}
              <code className="bg-bg-elevated rounded px-1 py-0.5 text-xs">[PROGRAM_NAME]</code>{' '}
              that you need to substitute before launching, or regenerate after softening the source
              concept.
            </p>
          </CardContent>
        </Card>
      )}

      {lastError && (
        <Card className="mb-6 border-[color:var(--accent-negative)]">
          <CardHeader>
            <CardTitle className="text-[color:var(--accent-negative)]">
              Failed at step {lastError.step ?? 'unknown'}
              {typeof lastError.variantIndex === 'number'
                ? ` (variant ${lastError.variantIndex})`
                : ''}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <p className="text-fg break-words font-mono text-sm">
              {lastError.message ?? '(no error message)'}
            </p>
            {lastError.timestamp && (
              <p className="text-fg-muted text-xs">
                at {lastError.timestamp}
                {lastError.origin ? ` · origin=${lastError.origin}` : ''}
              </p>
            )}
            {polish32Empty?.attempts && polish32Empty.attempts.length > 0 && (
              <div className="bg-bg-elevated space-y-1 rounded-md p-3 text-xs">
                <p className="text-fg-muted font-semibold uppercase tracking-wider">
                  Claude attempts
                </p>
                <ul className="space-y-1 font-mono">
                  {polish32Empty.attempts.map((a, i) => (
                    <li key={i} className="break-words">
                      #{a.attempt ?? i + 1} <span className="font-semibold">{a.label ?? '?'}</span>{' '}
                      · model=<span className="text-fg">{a.model ?? '?'}</span> · stop_reason=
                      <span className="text-fg">{a.stopReason ?? 'null'}</span>
                      {a.blockTypes && a.blockTypes.length > 0
                        ? ` · blocks=[${a.blockTypes.join(',')}]`
                        : ''}
                    </li>
                  ))}
                </ul>
                {polish32Empty.suggestion && (
                  <p className="text-fg-muted mt-2">{polish32Empty.suggestion}</p>
                )}
              </div>
            )}
            <details className="text-fg-subtle text-xs">
              <summary className="cursor-pointer">View raw error</summary>
              <pre className="bg-bg-elevated mt-2 overflow-x-auto rounded-md p-2 font-mono text-[10px] leading-relaxed">
                {JSON.stringify(lastError, null, 2)}
              </pre>
            </details>
          </CardContent>
        </Card>
      )}

      <div className="mb-6">
        <JobTimeline
          conceptType={conceptType as 'static' | 'ugc'}
          job={{
            status: job.status,
            mode: job.mode ?? 'live',
            requestedAt: job.requestedAt,
            completedAt: job.completedAt,
            variantCount: job.variantCount,
            providerChoice: job.providerChoice,
            // Polish-25.3 Commit 18a: thread the picked pipeline
            // so JobTimeline can render a friendly descriptor
            // label instead of the raw providerChoice enum.
            pickedPipeline: job.pickedPipeline,
            errorMessage: job.errorMessage,
            metadata: job.metadata,
          }}
          variants={sortedVariants.map((v) => ({
            id: v.id,
            status: v.status,
            fileUrl: v.fileUrl,
            createdAtIso: v.createdAt.toISOString(),
          }))}
        />
        {/* Polish-31.0.79: surface completed variant URLs regardless of
            job.status. When a parent worker times out but the sub-worker
            already uploaded the rendered video, the row exists in
            generatedCreatives even while the job is marked failed.
            Plain list so operators can click through and verify. */}
        {(() => {
          const ready = sortedVariants.filter((v) => v.fileUrl && v.fileUrl.length > 0);
          if (ready.length === 0) return null;
          return (
            <ul className="text-fg-muted mt-3 space-y-1 text-xs">
              {ready.map((v, i) => (
                <li key={v.id} className="truncate font-mono">
                  <span className="text-fg-subtle">Variant {i + 1}: </span>
                  <a
                    href={v.fileUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="underline"
                  >
                    ▶ view video
                  </a>
                </li>
              ))}
            </ul>
          );
        })()}
        {/* Polish-31.0.80: 1080p upscale quality indicator per variant.
            Previously the upscale path silently fell back to 480p on
            timeout/error and the operator had no visibility — the final
            video looked like 480p and they'd blame the pipeline. Now
            one labeled chip per variant, color-coded by overallStatus. */}
        {upscaleByVariant.length > 0 && (
          <div className="mt-4 space-y-1.5">
            {upscaleByVariant.map(({ variantIndex, summary, outcomes }) => {
              const { overallStatus, totalClips, succeededClips } = summary;
              const colorClass =
                overallStatus === 'all_succeeded'
                  ? 'border-[color:var(--accent-positive,#1e8a3c)] text-[color:var(--accent-positive,#1e8a3c)] bg-[color:var(--accent-positive,#1e8a3c)]/10'
                  : overallStatus === 'partial_fallback'
                    ? 'border-[color:var(--accent-warning,#a68a00)] text-[color:var(--accent-warning,#a68a00)] bg-[color:var(--accent-warning,#a68a00)]/10'
                    : overallStatus === 'all_failed'
                      ? 'border-[color:var(--accent-negative)] text-[color:var(--accent-negative)] bg-[color:var(--accent-negative)]/10'
                      : 'border-fg-subtle text-fg-subtle bg-bg-elevated';
              // Polish-31.0.82 FIX 5: drop the env-var reference from
              // the "disabled" label — operators shouldn't see the
              // pipeline's internal flag names.
              const label =
                overallStatus === 'all_succeeded'
                  ? `✓ 1080p quality (${succeededClips}/${totalClips} clips)`
                  : overallStatus === 'partial_fallback'
                    ? `⚠ Mixed quality — ${succeededClips}/${totalClips} at 1080p, rest at 480p`
                    : overallStatus === 'all_failed'
                      ? `✗ Rendered at 480p for all ${totalClips} clips`
                      : `High-quality upscale disabled`;
              return (
                <details
                  key={variantIndex}
                  className={`rounded-md border px-3 py-2 text-xs ${colorClass}`}
                >
                  <summary className="cursor-pointer font-medium">
                    <span className="text-fg-subtle mr-2 font-mono">v{variantIndex}</span>
                    {label}
                  </summary>
                  {outcomes.length > 0 && (
                    <ul className="text-fg mt-2 space-y-0.5 font-mono text-[11px]">
                      {outcomes.map((o) => (
                        <li key={o.clipIndex} className="break-words">
                          c{o.clipIndex}: {o.outcome}
                          {typeof o.elapsedMs === 'number'
                            ? ` · ${Math.round(o.elapsedMs / 1000)}s`
                            : ''}
                          {o.errorMessage ? ` · ${o.errorMessage}` : ''}
                        </li>
                      ))}
                    </ul>
                  )}
                </details>
              );
            })}
          </div>
        )}
      </div>

      {isProcessing && (
        // Polish-31.0.82 FIX 10: richer processing card. Still a silent
        // 4s meta refresh, but the body gets (1) a bigger status row
        // with variant progress, (2) an animated progress strip, and
        // (3) an "estimated time remaining" line derived from the
        // median duration of the most recent completed runs.
        <ProcessingCard
          jobId={job.id}
          jobVariantCount={job.variantCount}
          variantsReady={sortedVariants.filter((v) => v.fileUrl && v.fileUrl.length > 0).length}
          requestedAt={job.requestedAt}
        />
      )}

      {isFailed && (
        <Card>
          <CardHeader>
            <CardTitle className="text-[color:var(--accent-negative)]">Generation failed</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {(() => {
              const t = translateGenerationError(job.errorMessage ?? null);
              return (
                <>
                  <p className="text-fg text-sm">{t.userMessage}</p>
                  <p className="text-fg-muted text-xs">{t.suggestion}</p>
                  {t.retryable && conceptIds[0] && (
                    <a
                      href={`/concepts/${conceptIds[0]}/generate`}
                      className="bg-bg-surface hover:bg-bg-surfaceHover border-border inline-flex items-center rounded-sm border px-3 py-1.5 text-xs font-medium"
                    >
                      Retry generation
                    </a>
                  )}
                  {job.errorMessage && (
                    <details className="text-fg-subtle text-xs">
                      <summary className="cursor-pointer">Technical details</summary>
                      <pre className="bg-bg-elevated mt-2 overflow-x-auto rounded-md p-2 font-mono text-[10px] leading-relaxed">
                        {job.errorMessage}
                      </pre>
                    </details>
                  )}
                </>
              );
            })()}
          </CardContent>
        </Card>
      )}

      {!isProcessing && !isFailed && (
        <JobReviewClient
          jobId={job.id}
          conceptType={conceptType as 'static' | 'ugc'}
          variants={sortedVariants.map((v) => ({
            id: v.id,
            fileUrl: v.fileUrl,
            aspectRatio: v.aspectRatio,
            status: v.status,
            createdAtIso: v.createdAt.toISOString(),
            headline: v.headline,
            primaryText: v.primaryText,
            description: v.description,
            isClipPart: v.isClipPart,
            clipIndex: v.clipIndex,
            format: v.format,
            // Polish-25.3 Commit 18b-hotfix-2: threaded so the
            // variant-level image predicate on the review client
            // can flip static-image variants to <img> even when
            // the concept was uploaded as UGC video.
            imageStoragePath: v.imageStoragePath,
          }))}
          launchSnapshot={launchSnapshot}
          // Polish-25.2 Commit 13 + 14: gate the Launch button on
          // Meta being FULLY connected. Beyond status='active', we
          // require a picked Business Manager + at least one ad
          // account — a partially-configured row would otherwise
          // satisfy the boolean check while being unusable for
          // launch (root cause of the operator's stuck row on
          // 25.2.2 walkthrough).
          hasMetaConnection={
            !!metaConn &&
            !!metaConn.businessManagerId &&
            Array.isArray(metaConn.adAccountIds) &&
            metaConn.adAccountIds.length > 0
          }
          // Polish-25.2 Commit 15: launched-ad rejections surface as
          // an inline banner above the review pane. Empty array →
          // banner hidden.
          launchProblems={launchProblems.map((r) => ({
            id: r.id,
            status: r.status,
            errorMessage: r.errorMessage ?? null,
            launchedAtIso: r.launchedAt?.toISOString() ?? null,
          }))}
          launchPresets={launchPresets}
        />
      )}
    </AppShell>
  );
}

function jobStatusVariant(status: string): BadgeVariant {
  if (status === 'completed') return 'success';
  if (status === 'failed') return 'destructive';
  if (status === 'processing' || status === 'queued') return 'warning';
  return 'outline';
}
