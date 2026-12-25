import { analyzeConcept } from './analyze-concept';
import { dailySummaryGenerator } from './daily-summary-generator';
import { manualDailySummary } from './manual-daily-summary';
// Polish-31.0.83: Meta Platform Data deletion worker, triggered by the
// /api/meta/data-deletion webhook.
import { metaDataDeletion } from './meta-data-deletion';
// Polish-31.0.85 (Issue 6): nightly retry for failed deletion-webhook
// enqueues.
import { metaDeletionRetry } from './meta-deletion-retry';
// Polish-31.0.88 (FIX 7): 6-hourly scan for meta_connections with
// token_expires_at within the next 7 days; fires a Telegram ping.
import { metaTokenExpiryMonitor } from './meta-token-expiry-monitor';
import { generateStaticImageVariants } from './generate-static-image-variants';
import { generateStaticOpenaiImageVariants } from './generate-static-openai-image-variants';
import { generateStaticVariants } from './generate-static-variants';
// Polish-31 PIVOT 2: VidLab Creator UGC variations. One key fronting
// every model + VidLab's own UGC-tuned ones. Parent dispatches
// per-variant events to `generate-polish32-vidlab-variant`.
import { generatePolish32VidlabVariations } from './generate-polish32-vidlab-variations';
import { generatePolish32VidlabVariant } from './generate-polish32-vidlab-variant';
import { generationJobProcessor } from './generation-job-processor';
import { handleApprovalDecision } from './handle-approval-decision';
import { killScaleEvaluator } from './kill-scale-evaluator';
import { metaAdLauncher } from './meta-ad-launcher';
import { performancePoller } from './performance-poller';
import { pollAdPerformance } from './poll-ad-performance';
import { suspiciousActivityMonitor } from './suspicious-activity-monitor';
import { telegramNotifier } from './telegram-notifier';
import { tokenExpiryChecker } from './token-expiry-checker';
import { cleanupErrorLog } from './cleanup-error-log';
import { dailyTelegramSummary } from './daily-telegram-summary';
import { weeklyTelegramRollup } from './weekly-telegram-rollup';
// Polish-31.0.97: audit-log 12-month retention worker (implements the
// claim in apps/web/lib/content/privacy.ts).
import { auditLogRetention } from './audit-log-retention';
// Polish-31.0.97: user-initiated account deletion (30d grace +
// hard-delete + supabase auth delete). Implements the GDPR-style
// "Hard-delete within 30 days of account deletion" privacy claim.
import { accountDeletion } from './account-deletion';

/**
 * Polish-19.2.1: explicit registry of every Inngest worker-listener
 * event in the codebase. The set below is the source of truth — the
 * coverage test in tests/dispatch-coverage.test.ts asserts every
 * PipelineType in @mbb/shared's ALL_PIPELINES maps to one of these
 * via its descriptor.workerEvent.
 *
 * Polish-31.0.72 full-refactor: narrowed to the surviving events only.
 * The polish23 / polish25 / polish26 / polish28* / polish29* / polish30*
 * / polish31-heygen-video workers are gone — VidLab wan-4-preview is
 * the single UGC pipeline.
 */
export const REGISTERED_GENERATION_WORKER_EVENTS = new Set([
  'generation/nano-banana.requested',
  'generation/static.requested',
  // Polish-25.3 Commit 18b: OpenAI gpt-image-2 static ad pipeline.
  'generation/static-openai.requested',
  // Polish-31 PIVOT: VidLab Creator UGC variations + per-variant sub-worker.
  'generation/polish32-vidlab-variations.requested',
  'generation/polish32-vidlab-variant.requested',
] as const);

export const functions = [
  analyzeConcept,
  generateStaticVariants,
  generateStaticImageVariants,
  // Polish-25.3 Commit 18b: OpenAI gpt-image-2 static ad worker.
  generateStaticOpenaiImageVariants,
  // Polish-31 PIVOT 2: VidLab Creator UGC variations + per-variant sub-worker.
  generatePolish32VidlabVariations,
  generatePolish32VidlabVariant,
  // Phase 4 launch.
  metaAdLauncher,
  // Phase 5 — kill / scale loop.
  pollAdPerformance,
  handleApprovalDecision,
  // Phase 1+2 stubs / shared helpers.
  performancePoller,
  killScaleEvaluator,
  generationJobProcessor,
  dailySummaryGenerator,
  manualDailySummary,
  telegramNotifier,
  tokenExpiryChecker,
  suspiciousActivityMonitor,
  cleanupErrorLog,
  dailyTelegramSummary,
  weeklyTelegramRollup,
  // Polish-31.0.83: Meta Platform Data deletion worker.
  metaDataDeletion,
  // Polish-31.0.85: retry cron for failed deletion-webhook enqueues.
  metaDeletionRetry,
  // Polish-31.0.88: 6-hourly scan for Meta connections expiring within
  // 7 days — fires a Telegram ping so the operator reconnects before
  // Meta rejects the token mid-launch.
  metaTokenExpiryMonitor,
  // Polish-31.0.97: audit log 12-month retention (monthly cron).
  auditLogRetention,
  // Polish-31.0.97: user-initiated account deletion.
  accountDeletion,
];
