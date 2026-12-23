import { describe, expect, it } from 'vitest';
import { POLISH_RELEASE_NAME, POLISH_RELEASE_SHA, POLISH_VERSION } from '../src/polish-version';

describe('Polish-21.0.15: POLISH_VERSION constant', () => {
  it('is a MAJOR.MINOR.PATCH string in the Polish-21/23/24/25/26/28 series', () => {
    // Regression pin: any typo (`25..0.2`, `25.0.2-beta`, trailing
    // whitespace) breaks downstream string-format consumers. Keep
    // the schema tight so a future bump can only land clean values.
    // Polish-25 launched patch-only (25.0.x) with the MakeUGC pivot;
    // Polish-25.1 is the first MINOR bump for the UX-layer overhaul.
    // Polish-25.6 = launch-readiness milestone.
    // Polish-26.0 Commit 61: first Polish-26 release lands the HeyGen
    // v3 backend replacement. Regex now permits the "26" major slot.
    expect(POLISH_VERSION).toMatch(
      /^2(1|3|4|5|6|7|8|9|10)\.\d+\.\d+$|^26\.\d+\.\d+$|^28\.\d+\.\d+$|^29\.\d+\.\d+$|^30\.\d+\.\d+$|^31\.\d+\.\d+$/,
    );
    // Polish-28.4.0 Commit 98: Meta launch backend un-hardcoded. The
    // 28.\d+.\d+ arm above already covers 28.4.x — no regex bump
    // needed. Pinned here so a future extractor can grep the version
    // history without hunting through commit messages.
    // Polish-28.3.0 Commit 85: MINOR-bump for variations pipeline is
    // covered by the existing 28.\d+.\d+ arm above.
  });

  it('is currently 31.0.82 (Polish-31.0.82 — 10-item polish batch from the operator end-to-end test on ads-bot-ten.vercel.app. FIX 1: variation controls panel on /concepts/[id]/generate — age dropdown (same/±5/±10/vary), ethnicity/gender/skin-tone/hair/setting keep-or-vary toggles, voice-tone + hook-style dropdowns. Persisted to generation_jobs.metadata.variation_controls, read by generate-polish32-vidlab-variations.ts which builds a LOCK CONSTRAINTS block onto the Claude prompt (inherited by both the operator-context retry and the descriptor fallback). FIX 2: approve/decline/download workflow on /runs/[id] verified working — buttons live in job-review-client.tsx, download fetches as blob so filenames land correctly, approve/decline mark variants in the DB; Meta launch queue wiring exists for approved variants gated behind the Launch dialog. FIX 3: promptHint field moved from concept upload (concept-upload-tabs.tsx + concepts/actions.ts + packages/shared schemas/concept.ts) to the variations generate form; worker appends it as a USER DIRECTIVE block to the Claude prompt. FIX 4: dynamic cost estimation. New computePolish32CostPerVariantUsd(sourceDurationSeconds) scales per-variant cost from source duration (render + upscale + start-frame) and rounds up to the cent; runs/[id] page prefers job.actualCostUsd post-completion over the pre-flight estimate. FIX 5: formula-leak copy sweep. Pipeline label renamed "Wan 4 Preview (VidLab UGC)" → "Premium UGC Generation"; picker card + upscale indicator + helper text genericized; the internal "polish32_vidlab_wan_4_preview" id is still the single source of truth. FIX 6: verified ALTERNATE PIPELINES block is gone. FIX 7: BetaBanner now renders null — the pre-launch Telegram bug-link disclaimer was removed everywhere (settings/connections, launched, launch dialog). FIX 8: premium-voice copy pass across the dashboard, settings/connections, concepts, generate, runs, pending, launched headers + helper text — imperatives + declaratives only, no exclamations, no "Let\'s"/"We\'ll". FIX 9: packages/shared/src/schemas/concept.ts drops the sharedMetadata block (nicheTag / sourcePlatform / offerUrl / originalCpaUsd / originalRoas / description); form + server actions no longer accept them. Historical DB columns are preserved. FIX 10: /runs/[id] processing card rewritten — new ProcessingCard component in apps/web/app/runs/[id]/processing-card.tsx with a pulsing status ring, variants-ready/N panel, an animated shimmer-strip progress bar, and a data-driven "est. ~N min remaining" line computed from the median wall-clock duration of the 10 most recent completed polish32 jobs (omitted when fewer than 3 samples exist, so we never invent an ETA). CSS @keyframes slide added to globals.css.)', () => {
    // The value MUST match packages/shared/src/polish-version.ts.
    // Bumping the constant without updating this pin fails CI —
    // that's the point: a version bump is a deliberate act, not
    // a silent edit.
    expect(POLISH_VERSION).toBe('31.0.82');
  });

  it('POLISH_RELEASE_NAME is a non-empty human-readable slug', () => {
    expect(typeof POLISH_RELEASE_NAME).toBe('string');
    expect(POLISH_RELEASE_NAME.length).toBeGreaterThan(0);
  });

  it('POLISH_RELEASE_SHA is a string (either env-injected SHA or the placeholder)', () => {
    // In test / local runs the placeholder fires. In Vercel prod
    // VERCEL_GIT_COMMIT_SHA is set and this becomes the real SHA.
    expect(typeof POLISH_RELEASE_SHA).toBe('string');
    expect(POLISH_RELEASE_SHA.length).toBeGreaterThan(0);
  });
});

describe('Polish-21.0.15: shared index re-exports', () => {
  it('POLISH_VERSION reachable from the @mbb/shared barrel', async () => {
    const barrel = await import('../src/index');
    expect(barrel.POLISH_VERSION).toBe(POLISH_VERSION);
    expect(barrel.POLISH_RELEASE_NAME).toBe(POLISH_RELEASE_NAME);
    // The @mbb/shared barrel is what apps/web + packages/jobs
    // import from. A future edit that removes the re-export line
    // (`export * from './polish-version'`) breaks the cross-
    // package rebuild chain silently — pin it here.
    expect(barrel.POLISH_RELEASE_SHA).toBeDefined();
  });
});
