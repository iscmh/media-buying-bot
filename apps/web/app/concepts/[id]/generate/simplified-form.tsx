'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { CheckCircle2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
import { acknowledgeLiveGenerationAction } from './ack-action';
import { createGenerationJobAction, type ConnectedProviders } from './actions';
import {
  POLISH32_VIDLAB_WAN4_DESCRIPTION,
  POLISH32_VIDLAB_WAN4_DISPLAY_NAME,
  STATIC_OPENAI_DEFAULT_QUALITY,
  STATIC_OPENAI_DESCRIPTION,
  STATIC_OPENAI_DISPLAY_NAME,
  SIMPLIFIED_DEFAULT_VARIANTS,
  SIMPLIFIED_MAX_VARIANTS,
  SIMPLIFIED_MIN_VARIANTS,
  buildSubmissionFormData,
  canSubmitState,
  clampVariantCount,
  estimatePolish32VidlabWan4CostPerVariantUsd,
  estimateStaticOpenaiCostPerVariantUsd,
  type SimplifiedFormState,
  type StaticOpenaiQuality,
} from './simplified-form-helpers';

/**
 * Polish-31.0.73: generate form rewritten for the VidLab Wan 4 Preview
 * user-facing UGC pipeline.
 *
 * - UGC concepts: ONE picker card ("Wan 4 Preview"). No BYOK gate — the
 *   render pays via the platform VIDLAB_API_KEY env var. Cost preview
 *   quotes the real VidLab retail (~$2.19 per variant).
 * - Static concepts: unchanged — Static ad picker (OpenAI gpt-image-2)
 *   still gates on Claude + OpenAI BYOK via the existing static path.
 *
 * The legacy HeyGen / MakeUGC / Hedra / Seedance pickers were deleted in
 * Polish-31.0.72's dead-code pass; this commit hooks the user-facing
 * flow onto the single surviving UGC pipeline.
 */
interface Props {
  conceptId: string;
  conceptType: 'static' | 'ugc';
  /** Signed Supabase URL for UGC sources (preview). */
  sourcePreviewUrl: string | null;
  /** Detected source duration (seconds), if known. Threaded to the worker. */
  detectedSourceSeconds: number | null;
  /** BYOK state — still consulted for the static path's gate. */
  connectedProviders: ConnectedProviders;
  spentTodayUsd: number;
  capUsd: number;
  liveAcknowledged: boolean;
}

export function SimplifiedGenerationForm({
  conceptId,
  conceptType,
  sourcePreviewUrl,
  detectedSourceSeconds,
  connectedProviders,
  spentTodayUsd,
  capUsd,
  liveAcknowledged: initialLiveAck,
}: Props) {
  const router = useRouter();

  // Default-select the only option for each concept type so Generate
  // lights up on first paint.
  const [polish32VidlabWan4Selected, setPolish32VidlabWan4Selected] = React.useState(
    conceptType === 'ugc',
  );
  const [staticOpenaiSelected, setStaticOpenaiSelected] = React.useState(conceptType === 'static');
  const [staticOpenaiQuality, setStaticOpenaiQuality] = React.useState<StaticOpenaiQuality>(
    STATIC_OPENAI_DEFAULT_QUALITY,
  );
  const [staticOpenaiIntensity, setStaticOpenaiIntensity] = React.useState<
    'small' | 'medium' | 'big'
  >('medium');
  const [variantCount, setVariantCount] = React.useState<number>(SIMPLIFIED_DEFAULT_VARIANTS);
  const [variantCountRaw, setVariantCountRaw] = React.useState<string>(
    String(SIMPLIFIED_DEFAULT_VARIANTS),
  );

  const [error, setError] = React.useState<string | null>(null);
  const [liveAck, setLiveAck] = React.useState(initialLiveAck);
  const [showLiveDialog, setShowLiveDialog] = React.useState(false);
  const [isPending, startTransition] = React.useTransition();

  const state: SimplifiedFormState = {
    modelId: null,
    providerId: null,
    variantCount,
    polish32VidlabWan4Selected,
    staticOpenaiSelected,
    staticOpenaiQuality,
    staticOpenaiIntensity,
  };
  const canSubmit = canSubmitState(state);

  const estimate = polish32VidlabWan4Selected
    ? { estimateUsd: variantCount * estimatePolish32VidlabWan4CostPerVariantUsd().usd }
    : staticOpenaiSelected
      ? {
          estimateUsd:
            variantCount * estimateStaticOpenaiCostPerVariantUsd(staticOpenaiQuality).usd,
        }
      : null;

  const remaining = Math.max(0, capUsd - spentTodayUsd);
  const overCap = estimate != null && estimate.estimateUsd > remaining;

  // Static path gates on Claude + OpenAI BYOK.
  const staticOpenaiMissingKeys: string[] = [];
  if (!connectedProviders.claude.connected) staticOpenaiMissingKeys.push('Claude');
  if (!connectedProviders.openai.connected) staticOpenaiMissingKeys.push('OpenAI');
  const hasStaticOpenaiKeys = staticOpenaiMissingKeys.length === 0;

  // Polish-31.0.75: Wan 4's VIDLAB_API_KEY is platform-side, but the
  // dispatch chain still runs user-BYOK Gemini Vision in
  // analyze-concept and user-BYOK Claude in the variations worker's
  // PSYWAR script generator. Without either key the job would mark
  // 'processing', then quietly fail inside the worker — VidLab never
  // called. Gate the button here so operators get a clear "connect
  // X" prompt BEFORE submit instead of a stuck-at-Processing run.
  const polish32MissingKeys: string[] = [];
  if (!connectedProviders.claude.connected) polish32MissingKeys.push('Claude');
  if (!connectedProviders.gemini.connected) polish32MissingKeys.push('Gemini');
  const hasPolish32Keys = polish32MissingKeys.length === 0;

  const hasProviderKey = polish32VidlabWan4Selected
    ? hasPolish32Keys
    : staticOpenaiSelected
      ? hasStaticOpenaiKeys
      : true;
  const missingKeys = polish32VidlabWan4Selected
    ? polish32MissingKeys
    : staticOpenaiSelected
      ? staticOpenaiMissingKeys
      : [];

  function performSubmit() {
    if (overCap || !canSubmit) return;
    const formData = buildSubmissionFormData({
      conceptId,
      state,
      detectedSourceSeconds,
    });
    startTransition(async () => {
      setError(null);
      const result = await createGenerationJobAction(formData);
      if (!result.ok || !result.jobId) {
        setError(result.errorMessage ?? 'Could not create generation job.');
        return;
      }
      router.push(`/runs/${result.jobId}`);
    });
  }

  async function confirmLiveDialog() {
    setError(null);
    const result = await acknowledgeLiveGenerationAction();
    if (!result.ok) {
      setError(result.errorMessage ?? 'Could not record acknowledgment.');
      return;
    }
    setLiveAck(true);
    setShowLiveDialog(false);
    performSubmit();
  }

  function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!liveAck) {
      setShowLiveDialog(true);
      return;
    }
    performSubmit();
  }

  return (
    <form onSubmit={onSubmit} className="space-y-6">
      {sourcePreviewUrl && (
        <section className="border-border bg-bg-surface rounded-md border p-4">
          <div className="text-fg-subtle mb-3 text-xs font-semibold uppercase tracking-wider">
            Source
          </div>
          <video
            src={sourcePreviewUrl}
            className="bg-bg-inset block max-h-96 w-full rounded object-contain"
            muted
            controls
            playsInline
          />
        </section>
      )}

      {conceptType === 'ugc' && (
        <Polish32VidlabWan4PickerCard
          picked={polish32VidlabWan4Selected}
          disabled={isPending}
          onPick={() => setPolish32VidlabWan4Selected(true)}
        />
      )}

      {conceptType === 'static' && (
        <StaticOpenaiPickerCard
          picked={staticOpenaiSelected}
          disabled={isPending}
          quality={staticOpenaiQuality}
          intensity={staticOpenaiIntensity}
          onPick={() => setStaticOpenaiSelected(true)}
          onQualityChange={setStaticOpenaiQuality}
          onIntensityChange={setStaticOpenaiIntensity}
        />
      )}

      <div>
        <label htmlFor="variant-count" className="text-fg block text-sm font-medium">
          Generate
        </label>
        <div className="mt-1 flex items-center gap-2">
          <input
            id="variant-count"
            type="number"
            inputMode="numeric"
            min={SIMPLIFIED_MIN_VARIANTS}
            max={SIMPLIFIED_MAX_VARIANTS}
            step={1}
            value={variantCountRaw}
            onChange={(e) => setVariantCountRaw(e.target.value)}
            onBlur={() => {
              const parsed = Number(variantCountRaw);
              const clamped = Number.isFinite(parsed)
                ? clampVariantCount(parsed)
                : SIMPLIFIED_DEFAULT_VARIANTS;
              setVariantCount(clamped);
              setVariantCountRaw(String(clamped));
            }}
            disabled={isPending}
            className="border-input bg-bg-elevated text-fg focus:ring-ring h-9 w-20 rounded-md border px-3 text-sm focus:outline-none focus:ring-2 focus:ring-offset-1"
          />
          <span className="text-fg-muted text-sm">variations</span>
        </div>
      </div>

      <div
        className={cn(
          'border-border bg-bg-surface rounded-md border px-4 py-4',
          overCap && 'border-[color:var(--accent-negative)]/60',
        )}
      >
        <div className="flex items-baseline justify-between gap-3">
          <span className="text-fg-muted text-sm">Estimated cost</span>
          <span
            className={cn(
              'font-mono text-2xl font-semibold tracking-tight',
              estimate && !overCap ? 'text-[color:var(--accent-positive)]' : 'text-fg',
            )}
          >
            {estimate ? `$${estimate.estimateUsd.toFixed(2)}` : '-'}
          </span>
        </div>
        {estimate != null && polish32VidlabWan4Selected && (
          <p className="text-fg-subtle mt-1 text-xs">
            {variantCount} variation{variantCount === 1 ? '' : 's'} · ~$
            {estimatePolish32VidlabWan4CostPerVariantUsd().usd.toFixed(2)} per variant (Wan 4
            Preview)
          </p>
        )}
        {estimate != null && staticOpenaiSelected && (
          <p className="text-fg-subtle mt-1 text-xs">
            {variantCount} variation{variantCount === 1 ? '' : 's'}
          </p>
        )}

        {overCap && (
          <p className="mt-3 text-xs text-[color:var(--accent-negative)]">
            Over your remaining daily cap (${remaining.toFixed(2)} left). Raise the cap in Settings
            or reduce variants.
          </p>
        )}
      </div>

      {error && (
        <div className="border-[color:var(--accent-negative)]/40 bg-[color:var(--accent-negative)]/10 text-fg rounded-md border px-3 py-2 text-sm">
          {error}
        </div>
      )}

      <div className="flex items-center justify-between">
        <p className="text-fg-subtle text-xs">
          Spent today: ${spentTodayUsd.toFixed(2)} / ${capUsd.toFixed(2)}
        </p>
        <Button
          type="submit"
          variant="accent"
          size="lg"
          disabled={isPending || overCap || !canSubmit || !hasProviderKey}
          title={
            !hasProviderKey && missingKeys.length > 0
              ? `Connect ${missingKeys.join(' + ')} key${missingKeys.length > 1 ? 's' : ''} to generate.`
              : undefined
          }
        >
          {isPending ? 'Generating…' : 'Generate variations'}
        </Button>
      </div>

      <Dialog open={showLiveDialog} onOpenChange={setShowLiveDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Confirm live generation</DialogTitle>
            <DialogDescription>
              This will spend real money. Estimated cost:{' '}
              {estimate ? `$${estimate.estimateUsd.toFixed(2)}` : '-'}. You only see this dialog
              once.
            </DialogDescription>
          </DialogHeader>
          <div className="mt-4 flex justify-end gap-2">
            <DialogClose asChild>
              <Button type="button" variant="outline">
                Cancel
              </Button>
            </DialogClose>
            <Button type="button" variant="accent" onClick={confirmLiveDialog} disabled={isPending}>
              I understand, generate
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </form>
  );
}

// ---------------------------------------------------------------------------
// Pickers
// ---------------------------------------------------------------------------

interface Polish32VidlabWan4PickerCardProps {
  picked: boolean;
  disabled: boolean;
  onPick: () => void;
}

function Polish32VidlabWan4PickerCard({
  picked,
  disabled,
  onPick,
}: Polish32VidlabWan4PickerCardProps) {
  return (
    <button
      type="button"
      onClick={onPick}
      disabled={disabled}
      aria-pressed={picked}
      className={cn(
        'group relative flex w-full flex-col gap-2 rounded-md border p-4 text-left transition-colors',
        picked
          ? 'border-fg bg-fg/5'
          : 'border-[color:var(--accent-positive)]/50 bg-bg-surface hover:border-fg/50',
        disabled && 'cursor-not-allowed opacity-60',
      )}
    >
      {picked && (
        <CheckCircle2 className="text-fg absolute right-3 top-3 h-4 w-4" aria-hidden="true" />
      )}
      <div className="text-fg-subtle text-[10px] font-semibold uppercase tracking-wider">
        UGC video
      </div>
      <div className="text-fg text-sm font-semibold">{POLISH32_VIDLAB_WAN4_DISPLAY_NAME}</div>
      <div className="text-fg-muted text-xs leading-relaxed">
        {POLISH32_VIDLAB_WAN4_DESCRIPTION}
      </div>
      <div className="text-fg-subtle mt-1 text-[11px]">
        Output: N × 9:16 vertical (~$
        {estimatePolish32VidlabWan4CostPerVariantUsd().usd.toFixed(2)} per variant)
      </div>
    </button>
  );
}

interface StaticOpenaiPickerCardProps {
  picked: boolean;
  disabled: boolean;
  quality: StaticOpenaiQuality;
  intensity: 'small' | 'medium' | 'big';
  onPick: () => void;
  onQualityChange: (q: StaticOpenaiQuality) => void;
  onIntensityChange: (i: 'small' | 'medium' | 'big') => void;
}

function StaticOpenaiPickerCard({
  picked,
  disabled,
  quality,
  intensity,
  onPick,
  onQualityChange,
  onIntensityChange,
}: StaticOpenaiPickerCardProps) {
  const intensityBlurbs: Record<'small' | 'medium' | 'big', string> = {
    small: 'Near-identical to source. Tiny color shift, same composition.',
    medium:
      'Subtle but visible. Accent color / background tone / one decorative element may shift.',
    big: 'Noticeable rework, same mockup category. Freer color, layout, subject pose.',
  };
  return (
    <div
      className={cn(
        'group relative w-full rounded-md border p-4 text-left transition-colors',
        picked ? 'border-fg bg-fg/5' : 'border-border bg-bg-surface hover:border-fg/50',
        disabled && 'opacity-60',
      )}
    >
      <button
        type="button"
        onClick={onPick}
        disabled={disabled}
        aria-pressed={picked}
        className={cn('flex w-full flex-col gap-2 text-left', disabled && 'cursor-not-allowed')}
      >
        {picked && (
          <CheckCircle2 className="text-fg absolute right-3 top-3 h-4 w-4" aria-hidden="true" />
        )}
        <div className="flex items-center gap-2">
          <div className="text-fg-subtle text-[10px] font-semibold uppercase tracking-wider">
            Static ad
          </div>
          <span
            className="border-[color:var(--accent-warning,#a68a00)]/40 bg-[color:var(--accent-warning,#a68a00)]/10 rounded border px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wider text-[color:var(--accent-warning,#a68a00)]"
            aria-label="Beta feature"
          >
            Beta
          </span>
        </div>
        <div className="text-fg text-sm font-semibold">{STATIC_OPENAI_DISPLAY_NAME}</div>
        <div className="text-fg-muted text-xs leading-relaxed">{STATIC_OPENAI_DESCRIPTION}</div>
        <div className="text-fg-subtle mt-1 text-[11px] italic leading-relaxed">
          Copy quality varies. Edit outputs before launching.
        </div>
      </button>

      {picked && (
        <div className="border-border-subtle mt-3 border-t pt-3">
          <div className="text-fg-subtle mb-1.5 text-[10px] font-semibold uppercase tracking-wider">
            Image quality
          </div>
          <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Image quality">
            {(['low', 'medium', 'high'] as StaticOpenaiQuality[]).map((q) => {
              const priceLabel = q === 'high' ? '$0.211' : q === 'medium' ? '$0.053' : '$0.006';
              return (
                <button
                  key={q}
                  type="button"
                  role="radio"
                  aria-checked={quality === q}
                  onClick={() => onQualityChange(q)}
                  disabled={disabled}
                  className={cn(
                    'min-w-[6rem] flex-1 rounded-md border px-3 py-2 text-xs transition-colors',
                    quality === q
                      ? 'border-fg bg-fg/10 text-fg font-medium'
                      : 'border-border text-fg-muted hover:border-fg/50 hover:text-fg',
                    disabled && 'cursor-not-allowed',
                  )}
                >
                  <div className="capitalize">{q}</div>
                  <div className="text-fg-subtle mt-0.5 font-mono">{priceLabel}/img</div>
                </button>
              );
            })}
          </div>

          <div className="mt-4">
            <div className="text-fg-subtle mb-1.5 text-[10px] font-semibold uppercase tracking-wider">
              Variation intensity
            </div>
            <div
              className="flex flex-wrap gap-2"
              role="radiogroup"
              aria-label="Variation intensity"
            >
              {(['small', 'medium', 'big'] as const).map((i) => (
                <button
                  key={i}
                  type="button"
                  role="radio"
                  aria-checked={intensity === i}
                  onClick={() => onIntensityChange(i)}
                  disabled={disabled}
                  className={cn(
                    'min-w-[6rem] flex-1 rounded-md border px-3 py-2 text-xs transition-colors',
                    intensity === i
                      ? 'border-fg bg-fg/10 text-fg font-medium'
                      : 'border-border text-fg-muted hover:border-fg/50 hover:text-fg',
                    disabled && 'cursor-not-allowed',
                  )}
                >
                  <div className="capitalize">{i}</div>
                </button>
              ))}
            </div>
            <p className="text-fg-subtle mt-2 text-[11px] leading-relaxed">
              {intensityBlurbs[intensity]}
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
