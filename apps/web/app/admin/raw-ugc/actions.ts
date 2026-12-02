'use server';

import { inngest } from '@mbb/jobs';
import { getDb, schema } from '@mbb/db';
import { eq } from 'drizzle-orm';
import { requireAdmin } from '@/lib/admin-gate';

/**
 * Polish-31 PIVOT 3 (31.0.12): admin-only raw UGC generator, DIRECT
 * VIDLAB 1.5 CHAIN via Inngest.
 *
 * Why Inngest now (not a direct server action):
 *   - Multi-clip generation runs 3-10+ minutes end-to-end (N parallel
 *     vidlab-video-flash calls + ffmpeg trim-and-concat + Supabase
 *     upload). Vercel server actions cap at 60s on Pro; must be async.
 *   - The Inngest worker `generate-polish32-vidlab-variant` already
 *     has the full direct-chain pipeline (ugc-image-1 → chunked
 *     vidlab-video-flash → trim-end 0.4s per clip → ffmpeg concat →
 *     upload). The admin page just dispatches a single-variant event
 *     to that same worker — SaaS and admin ride on one pipeline.
 *
 * Flow:
 *   1. INSERT generation_jobs row (status=queued, variantCount=1,
 *      metadata.admin_raw_ugc=true).
 *   2. inngest.send(`generation/polish32-vidlab-variant.requested`,
 *      { jobId, userId, variantIndex: 0, entry: {persona, script} }).
 *   3. Return the jobId as `videoId` — client polls the status action
 *      which reads generation_jobs.metadata.polish32_var_0_* fields.
 *
 * No max_price_usd for the system run (doesn't exist); costs are
 * DETERMINISTIC per direct chain: $0.09 start frame + N × $0.20 clips.
 * A 60s ad (~150 words, ~7 clips) = $1.49. Each vidlab-video-flash
 * call has a hard max_cost_usd=$0.25 server-enforced.
 */

/** Minimum balance to attempt a run. ~$2 covers one short ad end-to-end.
 * Admin spends what they fund; no max ceiling. */
const MIN_SUBMIT_BALANCE_USD = 2.0;

function resolveVidlabApiKey(): string {
  const key = process.env.VIDLAB_API_KEY;
  if (!key || !key.startsWith('vidlab_sk_')) {
    throw new Error(
      'VIDLAB_API_KEY env var is missing or malformed. Add it to Vercel ' +
        '(Settings → Environment Variables → VIDLAB_API_KEY = vidlab_sk_...) ' +
        'and redeploy.',
    );
  }
  return key;
}

async function readBalanceUsd(apiKey: string): Promise<number | null> {
  try {
    const res = await fetch('https://vidlab.ai/v1/balance', {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    if (!res.ok) return null;
    const body = (await res.json()) as {
      data?: { balance_usd?: number; available_usd?: number };
      balance_usd?: number;
      available_usd?: number;
    };
    const b =
      body.data?.balance_usd ?? body.data?.available_usd ?? body.balance_usd ?? body.available_usd;
    return typeof b === 'number' ? b : null;
  } catch {
    return null;
  }
}

/**
 * Which backend to render the ad with. Admin picks per submit so we can
 * A/B-test delivery quality across models. See worker for per-model
 * implementation. "Creator UGC" is the current default — one seamless
 * clip via VidLab's internal chaining. Google models render direct (may
 * reintroduce visible cuts for multi-clip but might give cleaner
 * delivery with no sighs).
 */
export type UgcModelChoice =
  | 'creator-ugc'
  | 'veo-3.1-fast'
  | 'gemini-omni-1.1-flash'
  | 'gemini-omni-1.2-flash';

export const UGC_MODEL_OPTIONS: Array<{
  value: UgcModelChoice;
  label: string;
  description: string;
}> = [
  {
    value: 'creator-ugc',
    label: 'VidLab Creator UGC (current default)',
    description:
      'Seamless, no obvious cuts. ~$1.50 per 60s. Default dramatic voice can leak through despite prompts.',
  },
  {
    value: 'gemini-omni-1.2-flash',
    label: 'Gemini Omni 1.2 Flash (cheapest)',
    description:
      '~$1.14 per 60s. Newest Google model, 15s clips → fewest concat seams. Chunked + ffmpeg concat. 360p, native audio from prompt.',
  },
  {
    value: 'gemini-omni-1.1-flash',
    label: 'Gemini Omni 1.1 Flash (polish30 model, retrying)',
    description:
      '~$2.58 per 60s. Previously used via useapi.net with errors; retrying via VidLab. 10s clips, 360p.',
  },
  {
    value: 'veo-3.1-fast',
    label: 'Veo 3.1 Fast (highest quality, most expensive)',
    description:
      '~$6.00 per 60s @ 720p+audio. Google flagship. 8s clips → most concat seams but best per-clip quality.',
  },
];

export interface SubmitRawUgcInput {
  gender: 'male' | 'female';
  ageRange: string;
  ethnicity: string;
  look: string;
  script: string;
  /** Model backend picked by the admin. Defaults to 'creator-ugc'. */
  modelChoice?: UgcModelChoice;
  /** Kept for backwards compat with the form; not used by VidLab. */
  videoName?: string;
}

export interface SubmitRawUgcResult {
  ok: boolean;
  /** generation_jobs.id (acts as the client's poll handle). */
  videoId?: string;
  /** Not yet known at submit time with the Inngest path — populated on completion. */
  characterUrl?: string;
  /** Static label so the existing UI copy keeps reading. */
  voiceName?: string;
  errorMessage?: string;
}

export async function submitRawUgcAction(input: SubmitRawUgcInput): Promise<SubmitRawUgcResult> {
  await requireAdmin();

  if (!input.gender || !input.ageRange || !input.ethnicity) {
    return { ok: false, errorMessage: 'Fill gender, age, and ethnicity.' };
  }
  if (!input.look?.trim()) return { ok: false, errorMessage: 'Describe the look.' };
  if (!input.script?.trim()) return { ok: false, errorMessage: 'Script is empty.' };

  let apiKey: string;
  try {
    apiKey = resolveVidlabApiKey();
  } catch (err) {
    return { ok: false, errorMessage: err instanceof Error ? err.message : String(err) };
  }

  const { userId } = await requireAdmin();

  // Balance sanity check — nice-to-have, not a hard gate.
  const bal = await readBalanceUsd(apiKey);
  if (bal != null && bal < MIN_SUBMIT_BALANCE_USD) {
    return {
      ok: false,
      errorMessage:
        `VidLab balance is $${bal.toFixed(2)} — below $${MIN_SUBMIT_BALANCE_USD.toFixed(2)} ` +
        `minimum. Each ad costs $0.09 + $0.20 per 10s clip (~$1.50 for a 60s ad). ` +
        `Top up at https://vidlab.ai/credits.`,
    };
  }

  const modelChoice: UgcModelChoice = input.modelChoice ?? 'creator-ugc';

  // ───── Insert a generation_jobs row for the Inngest worker to drive ─────
  const db = getDb();
  const insertResult = await db
    .insert(schema.generationJobs)
    .values({
      userId,
      variantCount: 1,
      mode: 'live',
      status: 'queued',
      providerChoice: modelChoice,
      metadata: {
        admin_raw_ugc: true,
        source: 'admin/raw-ugc',
        model_choice: modelChoice,
        polish32_persona_input: {
          gender: input.gender,
          age_range: input.ageRange,
          ethnicity: input.ethnicity,
          look: input.look.trim(),
        },
        polish32_script_input: input.script.trim(),
      },
    } as typeof schema.generationJobs.$inferInsert)
    .returning({ id: schema.generationJobs.id });

  const jobId = insertResult[0]?.id;
  if (!jobId) {
    return { ok: false, errorMessage: 'Failed to create generation_jobs row.' };
  }

  // ───── Dispatch the per-variant worker directly ─────
  // Bypasses the parent dispatcher (which generates N personas via
  // Claude PSYWAR — admin page already has its own persona). The
  // variant worker handles ugc-image-1 → chunked vidlab-video-flash
  // → trim+concat → upload end-to-end.
  const entry = {
    persona: {
      gender: input.gender,
      age_range: input.ageRange,
      ethnicity: input.ethnicity,
      look: input.look.trim(),
    },
    script: input.script.trim(),
  };

  // Hard-fail if the Inngest event key isn't set in production. Without
  // it, inngest.send() in the Node SDK is a silent no-op that posts to
  // a non-existent local dev server and returns success — exactly the
  // "Inngest dashboard shows nothing" symptom the user saw on 31.0.12.
  if (!process.env.INNGEST_EVENT_KEY && process.env.NODE_ENV === 'production') {
    return {
      ok: false,
      errorMessage:
        'INNGEST_EVENT_KEY is not set on this deployment. Without it, Inngest ' +
        'events are silently dropped. Add it in Vercel (Settings → Environment ' +
        'Variables → INNGEST_EVENT_KEY = evt_prod_... from Inngest dashboard ' +
        '→ Manage → Keys) and redeploy.',
    };
  }

  let eventIds: string[] = [];
  try {
    const result = await inngest.send({
      name: 'generation/polish32-vidlab-variant.requested',
      data: {
        jobId,
        userId,
        variantIndex: 0,
        entry,
        aspectRatio: '9:16',
        modelChoice,
      },
    });
    eventIds = result.ids ?? [];
    console.log(
      `[admin/raw-ugc] dispatched polish32-vidlab-variant.requested ` +
        `jobId=${jobId} eventIds=${JSON.stringify(eventIds)}`,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[admin/raw-ugc] inngest.send failed: ${msg}`);
    return { ok: false, errorMessage: `Inngest dispatch failed: ${msg}` };
  }

  // Persist the Inngest event id into the job's metadata so the admin
  // can search for it in the Inngest dashboard if the worker never runs.
  if (eventIds.length > 0) {
    try {
      await db
        .update(schema.generationJobs)
        .set({
          metadata: {
            admin_raw_ugc: true,
            source: 'admin/raw-ugc',
            polish32_persona_input: {
              gender: input.gender,
              age_range: input.ageRange,
              ethnicity: input.ethnicity,
              look: input.look.trim(),
            },
            polish32_script_input: input.script.trim(),
            inngest_event_ids: eventIds,
            inngest_dispatched_at: new Date().toISOString(),
          },
        })
        .where(eq(schema.generationJobs.id, jobId));
    } catch (err) {
      console.warn(
        `[admin/raw-ugc] could not persist inngest_event_ids: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return {
    ok: true,
    videoId: jobId,
    voiceName: 'VidLab 1.5',
  };
}

export interface CheckRawUgcResult {
  ok: boolean;
  status: 'processing' | 'completed' | 'failed';
  videoUrl?: string;
  errorMessage?: string;
}

/**
 * Poll the generation_jobs row the worker is writing to. The worker
 * patches metadata.polish32_var_0_* fields as it progresses and sets
 * the row's top-level status at the end.
 */
export async function checkRawUgcStatusAction(jobId: string): Promise<CheckRawUgcResult> {
  await requireAdmin();
  if (!jobId) return { ok: false, status: 'failed', errorMessage: 'Missing job id.' };

  const db = getDb();
  const row = await db.query.generationJobs.findFirst({
    where: eq(schema.generationJobs.id, jobId),
    columns: { status: true, metadata: true, errorMessage: true },
  });
  if (!row) {
    return { ok: false, status: 'failed', errorMessage: `Job ${jobId} not found.` };
  }

  const meta = (row.metadata ?? {}) as Record<string, unknown>;
  const variantStatus = meta['polish32_var_0_status'] as string | undefined;
  const variantError = meta['polish32_var_0_error'] as string | undefined;
  const variantUrl = meta['polish32_var_0_video_url'] as string | undefined;

  if (variantStatus === 'failed') {
    return {
      ok: false,
      status: 'failed',
      errorMessage: variantError ?? row.errorMessage ?? 'Unknown variant failure.',
    };
  }
  if (variantStatus === 'completed' && variantUrl) {
    return { ok: true, status: 'completed', videoUrl: variantUrl };
  }
  // Still running: queued or variant in-flight.
  return { ok: true, status: 'processing' };
}
