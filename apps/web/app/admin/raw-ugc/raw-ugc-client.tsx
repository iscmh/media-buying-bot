'use client';

import * as React from 'react';
import { Download, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import {
  checkRawUgcStatusAction,
  listRawUgcHistoryAction,
  submitRawUgcAction,
  type CheckRawUgcResult,
  type RawUgcHistoryItem,
  type SubmitRawUgcInput,
  type SubmitRawUgcResult,
} from './actions';
import { UGC_MODEL_OPTIONS, type UgcModelChoice } from './model-options';

/**
 * Polish-30.0.15 Commit 187: admin-only raw UGC generator client UI.
 *
 * Flow: fill persona (gender/age/ethnicity/look) + script, submit,
 * poll every ~5s until status flips to completed, show the mp4 with
 * a download button. Zero DB persistence — this is a scratchpad.
 */

type JobState =
  | { kind: 'idle' }
  | { kind: 'submitting' }
  | { kind: 'polling'; videoId: string; voiceName?: string; attempts: number }
  | { kind: 'completed'; videoId: string; voiceName?: string; videoUrl: string }
  | { kind: 'failed'; errorMessage: string };

const AGE_BUCKETS = ['20s', '30s', '40s', '50s', '60s', '70s'] as const;
const ETHNICITIES = ['white', 'black', 'hispanic', 'asian', 'middle_eastern', 'mixed'] as const;

const POLL_INTERVAL_MS = 10000;
// 60 min at 10s each — fits Wan 4 Preview's worst-case 40-min poll per
// clip × 2 clips (31.0.63 — bumped from 22min after wan preview-queue
// delays exceeded the old window). History tab preserves the job if
// the user closes the browser; the worker keeps running on Inngest.
const POLL_MAX_ATTEMPTS = 360;

type Tab = 'generate' | 'history';

export function RawUgcClient() {
  const [tab, setTab] = React.useState<Tab>('generate');

  const [gender, setGender] = React.useState<'male' | 'female'>('female');
  const [ageRange, setAgeRange] = React.useState<string>('30s');
  const [ethnicity, setEthnicity] = React.useState<string>('white');
  const [look, setLook] = React.useState<string>(
    'Shoulder-length brown hair, light makeup, white t-shirt, soft natural daylight from a window, warm friendly expression, filmed on an iPhone front camera in a plain bedroom.',
  );
  const [script, setScript] = React.useState<string>('');
  const [modelChoice, setModelChoice] = React.useState<UgcModelChoice>('wan-4-preview');
  const [state, setState] = React.useState<JobState>({ kind: 'idle' });

  const canSubmit = state.kind === 'idle' || state.kind === 'completed' || state.kind === 'failed';

  async function handleSubmit() {
    if (!look.trim() || !script.trim()) return;
    setState({ kind: 'submitting' });
    const input: SubmitRawUgcInput = {
      gender,
      ageRange,
      ethnicity,
      look: look.trim(),
      script: script.trim(),
      modelChoice,
    };
    let submitResult: SubmitRawUgcResult;
    try {
      submitResult = await submitRawUgcAction(input);
    } catch (err) {
      setState({
        kind: 'failed',
        errorMessage: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    if (!submitResult.ok || !submitResult.videoId) {
      setState({
        kind: 'failed',
        errorMessage: submitResult.errorMessage ?? 'Submit returned not-ok',
      });
      return;
    }
    setState({
      kind: 'polling',
      videoId: submitResult.videoId,
      voiceName: submitResult.voiceName,
      attempts: 0,
    });
  }

  // Polling loop
  React.useEffect(() => {
    if (state.kind !== 'polling') return;
    if (state.attempts >= POLL_MAX_ATTEMPTS) {
      setState({
        kind: 'failed',
        errorMessage:
          `Browser stopped polling after ${((POLL_MAX_ATTEMPTS * POLL_INTERVAL_MS) / 60000).toFixed(0)} min. ` +
          `The Inngest worker MAY STILL BE RUNNING — check the History tab in a minute ` +
          `to see the final result. This isn't a worker failure, just the admin page ` +
          `giving up its live poll.`,
      });
      return;
    }
    const timer = setTimeout(async () => {
      let r: CheckRawUgcResult;
      try {
        r = await checkRawUgcStatusAction(state.videoId);
      } catch (err) {
        setState({
          kind: 'failed',
          errorMessage: err instanceof Error ? err.message : String(err),
        });
        return;
      }
      if (!r.ok || r.status === 'failed') {
        setState({
          kind: 'failed',
          errorMessage: r.errorMessage ?? 'Status returned failed',
        });
        return;
      }
      if (r.status === 'completed' && r.videoUrl) {
        setState({
          kind: 'completed',
          videoId: state.videoId,
          voiceName: state.voiceName,
          videoUrl: r.videoUrl,
        });
        return;
      }
      // still processing
      setState({
        kind: 'polling',
        videoId: state.videoId,
        voiceName: state.voiceName,
        attempts: state.attempts + 1,
      });
    }, POLL_INTERVAL_MS);
    return () => clearTimeout(timer);
  }, [state]);

  return (
    <div className="space-y-6">
      {/* Tab bar */}
      <div className="border-border flex gap-1 border-b">
        <button
          type="button"
          onClick={() => setTab('generate')}
          className={cn(
            '-mb-px border-b-2 px-3 py-2 text-sm font-medium transition-colors',
            tab === 'generate'
              ? 'border-fg text-fg'
              : 'text-fg-muted hover:text-fg border-transparent',
          )}
        >
          Generate
        </button>
        <button
          type="button"
          onClick={() => setTab('history')}
          className={cn(
            '-mb-px border-b-2 px-3 py-2 text-sm font-medium transition-colors',
            tab === 'history'
              ? 'border-fg text-fg'
              : 'text-fg-muted hover:text-fg border-transparent',
          )}
        >
          History
        </button>
      </div>

      {tab === 'history' ? <HistoryView /> : null}
      {tab === 'generate' ? (
        <GenerateView
          gender={gender}
          setGender={setGender}
          ageRange={ageRange}
          setAgeRange={setAgeRange}
          ethnicity={ethnicity}
          setEthnicity={setEthnicity}
          look={look}
          setLook={setLook}
          script={script}
          setScript={setScript}
          modelChoice={modelChoice}
          setModelChoice={setModelChoice}
          state={state}
          canSubmit={canSubmit}
          handleSubmit={handleSubmit}
        />
      ) : null}
    </div>
  );
}

interface GenerateViewProps {
  gender: 'male' | 'female';
  setGender: (v: 'male' | 'female') => void;
  ageRange: string;
  setAgeRange: (v: string) => void;
  ethnicity: string;
  setEthnicity: (v: string) => void;
  look: string;
  setLook: (v: string) => void;
  script: string;
  setScript: (v: string) => void;
  modelChoice: UgcModelChoice;
  setModelChoice: (v: UgcModelChoice) => void;
  state: JobState;
  canSubmit: boolean;
  handleSubmit: () => void;
}

function GenerateView({
  gender,
  setGender,
  ageRange,
  setAgeRange,
  ethnicity,
  setEthnicity,
  look,
  setLook,
  script,
  setScript,
  modelChoice,
  setModelChoice,
  state,
  canSubmit,
  handleSubmit,
}: GenerateViewProps) {
  return (
    <div className="space-y-6">
      {/* Persona form */}
      <section className="border-border bg-bg-surface rounded-md border p-4">
        <h2 className="text-fg mb-4 text-sm font-semibold">Persona</h2>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div>
            <label className="text-fg-subtle mb-1 block text-xs font-medium uppercase tracking-wider">
              Gender
            </label>
            <select
              value={gender}
              onChange={(e) => setGender(e.target.value as 'male' | 'female')}
              disabled={!canSubmit}
              className="border-border bg-bg text-fg w-full rounded border px-3 py-2 text-sm"
            >
              <option value="female">Female</option>
              <option value="male">Male</option>
            </select>
          </div>
          <div>
            <label className="text-fg-subtle mb-1 block text-xs font-medium uppercase tracking-wider">
              Age range
            </label>
            <select
              value={ageRange}
              onChange={(e) => setAgeRange(e.target.value)}
              disabled={!canSubmit}
              className="border-border bg-bg text-fg w-full rounded border px-3 py-2 text-sm"
            >
              {AGE_BUCKETS.map((b) => (
                <option key={b} value={b}>
                  {b}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="text-fg-subtle mb-1 block text-xs font-medium uppercase tracking-wider">
              Ethnicity
            </label>
            <select
              value={ethnicity}
              onChange={(e) => setEthnicity(e.target.value)}
              disabled={!canSubmit}
              className="border-border bg-bg text-fg w-full rounded border px-3 py-2 text-sm"
            >
              {ETHNICITIES.map((e) => (
                <option key={e} value={e}>
                  {e.replace('_', ' ')}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="mt-3">
          <label className="text-fg-subtle mb-1 block text-xs font-medium uppercase tracking-wider">
            Look description
          </label>
          <textarea
            value={look}
            onChange={(e) => setLook(e.target.value)}
            disabled={!canSubmit}
            rows={3}
            className="border-border bg-bg text-fg w-full rounded border px-3 py-2 text-sm"
            placeholder="Hair, wardrobe, expression, lighting, setting — anything visual."
          />
          <p className="text-fg-subtle mt-1 text-[11px]">
            VidLab ugc-image-1 renders this as a phone-shot character still. Describe hair,
            wardrobe, lighting, setting. Don't include gender/age/ethnicity words here — those live
            in the dropdowns above.
          </p>
        </div>
      </section>

      {/* Model picker */}
      <section className="border-border bg-bg-surface rounded-md border p-4">
        <h2 className="text-fg mb-4 text-sm font-semibold">Model</h2>
        <div className="space-y-2">
          {UGC_MODEL_OPTIONS.map((opt) => (
            <label
              key={opt.value}
              className={cn(
                'border-border flex cursor-pointer gap-3 rounded border px-3 py-2 transition',
                modelChoice === opt.value
                  ? 'bg-bg ring-accent-foreground/20 ring-2'
                  : 'bg-bg hover:bg-bg-surface-hover',
                !canSubmit && 'cursor-not-allowed opacity-60',
              )}
            >
              <input
                type="radio"
                name="modelChoice"
                value={opt.value}
                checked={modelChoice === opt.value}
                disabled={!canSubmit}
                onChange={() => setModelChoice(opt.value)}
                className="mt-0.5"
              />
              <div className="flex-1">
                <div className="text-fg text-sm font-medium">{opt.label}</div>
                <div className="text-fg-subtle mt-0.5 text-[11px]">{opt.description}</div>
              </div>
            </label>
          ))}
        </div>
      </section>

      {/* Script */}
      <section className="border-border bg-bg-surface rounded-md border p-4">
        <h2 className="text-fg mb-4 text-sm font-semibold">Script</h2>
        <textarea
          value={script}
          onChange={(e) => setScript(e.target.value)}
          disabled={!canSubmit}
          rows={10}
          className="border-border bg-bg text-fg w-full rounded border px-3 py-2 font-mono text-sm leading-relaxed"
          placeholder={
            'Okay so Im not gonna lie, I didnt think this was gonna work. Like at all. But three weeks in? Bro. The energy. The focus...'
          }
        />
        <p className="text-fg-subtle mt-1 text-[11px]">
          First-person monologue. We split into ~22-word chunks, render each as a 10s
          vidlab-video-flash clip, trim 0.4s off each clip's tail to kill the boundary sighs, and
          ffmpeg-concat into one seamless mp4. Any length works. Cost: $0.09 + $0.20 per 10s clip.
        </p>
      </section>

      {/* Submit */}
      <div className="flex items-center gap-3">
        <Button
          type="button"
          variant="accent"
          size="lg"
          onClick={handleSubmit}
          disabled={!canSubmit || !look.trim() || !script.trim()}
        >
          {state.kind === 'submitting'
            ? 'Submitting…'
            : state.kind === 'polling'
              ? 'Rendering…'
              : state.kind === 'completed'
                ? 'Generate another'
                : 'Generate'}
        </Button>
        {state.kind === 'polling' && (
          <div className="text-fg-muted flex items-center gap-2 text-xs">
            <Loader2 className="h-3 w-3 animate-spin" />
            Poll #{state.attempts + 1} · chunked vidlab-video-flash + ffmpeg concat, 3-10 min
            {state.voiceName && ` · voice: ${state.voiceName}`}
          </div>
        )}
        {state.kind === 'submitting' && (
          <div className="text-fg-muted flex items-center gap-2 text-xs">
            <Loader2 className="h-3 w-3 animate-spin" />
            Queued: ugc-image-1 → split script → parallel vidlab-video-flash → trim+concat
          </div>
        )}
      </div>

      {state.kind === 'failed' && (
        <div className="border-[color:var(--accent-negative)]/40 bg-[color:var(--accent-negative)]/10 text-fg rounded-md border px-3 py-2 text-sm">
          <strong>Failed:</strong> {state.errorMessage}
        </div>
      )}

      {state.kind === 'completed' && (
        <section className="border-border bg-bg-surface rounded-md border p-4">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-fg text-sm font-semibold">Done</h2>
              {state.voiceName && <p className="text-fg-muted text-xs">voice: {state.voiceName}</p>}
            </div>
            <a
              href={state.videoUrl}
              download
              className={cn(
                'inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs',
                'border-border text-fg-muted hover:border-fg/50 hover:text-fg transition-colors',
              )}
            >
              <Download className="h-3 w-3" />
              Download mp4
            </a>
          </div>
          <video
            src={state.videoUrl}
            controls
            playsInline
            className="bg-bg-inset mt-3 block max-h-[600px] w-full rounded object-contain"
          />
        </section>
      )}
    </div>
  );
}

function HistoryView() {
  const [items, setItems] = React.useState<RawUgcHistoryItem[] | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const refresh = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const rows = await listRawUgcHistoryAction();
      setItems(rows);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void refresh();
    // Auto-refresh every 15s so in-flight jobs tick through their status
    // without the operator having to reload. 15s is conservative — the
    // worker steps that flip status take 30s-3min, so faster polling
    // doesn't buy much.
    const timer = window.setInterval(() => {
      void refresh();
    }, 15000);
    return () => clearInterval(timer);
  }, [refresh]);

  if (loading && !items) {
    return (
      <div className="text-fg-muted flex items-center gap-2 text-sm">
        <Loader2 className="h-3 w-3 animate-spin" />
        Loading history…
      </div>
    );
  }
  if (error) {
    return (
      <div className="border-[color:var(--accent-negative)]/40 bg-[color:var(--accent-negative)]/10 text-fg rounded-md border px-3 py-2 text-sm">
        <strong>History load failed:</strong> {error}
      </div>
    );
  }
  if (!items || items.length === 0) {
    return (
      <div className="border-border bg-bg-surface text-fg-muted rounded-md border p-6 text-center text-sm">
        No admin raw-ugc jobs yet. Switch to <strong>Generate</strong> to make one.
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="text-fg-subtle flex items-center justify-between text-[11px]">
        <span>
          {items.length} job{items.length === 1 ? '' : 's'} · newest first · auto-refreshes every
          15s
        </span>
        <button
          type="button"
          onClick={() => void refresh()}
          disabled={loading}
          className="text-fg-muted hover:text-fg disabled:opacity-50"
        >
          {loading ? 'Refreshing…' : 'Refresh now'}
        </button>
      </div>
      {items.map((item) => (
        <HistoryRow key={item.jobId} item={item} />
      ))}
    </div>
  );
}

function HistoryRow({ item }: { item: RawUgcHistoryItem }) {
  const [expanded, setExpanded] = React.useState(false);

  const statusLabel =
    item.variantStatus === 'completed'
      ? 'Completed'
      : item.variantStatus === 'failed'
        ? 'Failed'
        : item.status === 'queued'
          ? 'Queued'
          : 'Processing';

  const statusColor =
    item.variantStatus === 'completed'
      ? 'text-green-600'
      : item.variantStatus === 'failed'
        ? 'text-red-600'
        : 'text-amber-600';

  const date = new Date(item.requestedAt);
  const dateLabel = date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });

  return (
    <div className="border-border bg-bg-surface rounded-md border">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="hover:bg-bg-surface-alt flex w-full items-start justify-between gap-3 px-4 py-3 text-left transition-colors"
      >
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className={cn('text-xs font-semibold', statusColor)}>{statusLabel}</span>
            <span className="text-fg-subtle text-[11px]">·</span>
            <span className="text-fg-muted text-[11px]">{dateLabel}</span>
            {item.modelChoice && (
              <>
                <span className="text-fg-subtle text-[11px]">·</span>
                <span className="text-fg-muted font-mono text-[11px]">{item.modelChoice}</span>
              </>
            )}
            {item.costUsdEstimated != null && (
              <>
                <span className="text-fg-subtle text-[11px]">·</span>
                <span className="text-fg-muted text-[11px]">
                  ~${item.costUsdEstimated.toFixed(2)}
                </span>
              </>
            )}
          </div>
          {item.persona && (
            <div className="text-fg mt-1 text-sm">
              {item.persona.age_range} {item.persona.ethnicity} {item.persona.gender}
              {item.persona.look && (
                <span className="text-fg-muted">
                  {' '}
                  · {item.persona.look.slice(0, 80)}
                  {item.persona.look.length > 80 ? '…' : ''}
                </span>
              )}
            </div>
          )}
          {item.scriptPreview && (
            <div className="text-fg-subtle mt-1 line-clamp-2 text-xs italic">
              &ldquo;{item.scriptPreview}&rdquo;
            </div>
          )}
        </div>
        <span className="text-fg-subtle shrink-0 text-xs">{expanded ? '−' : '+'}</span>
      </button>
      {expanded && (
        <div className="border-border border-t px-4 py-3">
          {item.variantStatus === 'completed' && item.videoUrl && (
            <div>
              <div className="mb-2 flex items-center justify-between">
                <span className="text-fg-subtle text-[11px] uppercase tracking-wider">Video</span>
                <a
                  href={item.videoUrl}
                  download
                  className={cn(
                    'inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs',
                    'border-border text-fg-muted hover:border-fg/50 hover:text-fg transition-colors',
                  )}
                >
                  <Download className="h-3 w-3" />
                  Download mp4
                </a>
              </div>
              <video
                src={item.videoUrl}
                controls
                playsInline
                className="bg-bg-inset block max-h-[500px] w-full rounded object-contain"
              />
            </div>
          )}
          {item.variantStatus === 'failed' && item.errorMessage && (
            <div className="border-[color:var(--accent-negative)]/40 bg-[color:var(--accent-negative)]/10 text-fg rounded-md border px-3 py-2 text-sm">
              <strong>Failed:</strong> {item.errorMessage}
            </div>
          )}
          {item.variantStatus === 'processing' && (
            <div className="text-fg-muted flex items-center gap-2 text-xs">
              <Loader2 className="h-3 w-3 animate-spin" />
              Still rendering on VidLab's side — the Inngest worker is running in the background.
              You can close this tab; the job finishes regardless.
            </div>
          )}
          {item.startFrameUrl && (
            <div className="mt-3 flex items-center gap-2">
              <span className="text-fg-subtle text-[11px] uppercase tracking-wider">
                Start frame
              </span>
              <img
                src={item.startFrameUrl}
                alt="Start frame"
                className="h-16 w-10 rounded object-cover"
              />
            </div>
          )}
          <div className="text-fg-subtle mt-3 font-mono text-[10px]">job: {item.jobId}</div>
        </div>
      )}
    </div>
  );
}
