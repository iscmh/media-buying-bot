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

  it('is currently 31.0.79 (Polish-31.0.79 — rescue + surface completed Wan 4 variants, longer timeout. A user Wan 4 job finished on VidLab (video rendered + uploaded to Supabase) but the parent polish32-variations worker timed out at 30 min before the completion event arrived, orphaning a viewable creative in the DB behind a FAILED job row. Three-part fix on packages/jobs/src/functions/generate-polish32-vidlab-variations.ts: (1) bumped step.waitForEvent timeout 30m → 60m to match the browser-side admin poller window — Wan 4 submission queue + upscale + download + concat + silence-strip + upload + Inngest serialization worst case runs past 30 min on busy periods. (2) NEW rescue path on timeout: parent does a DB check against generatedCreatives by (generationJobId, hookVariantIndex=plan.index, fileUrl IS NOT NULL) BEFORE marking the variant failed — if a row exists the sub-worker already uploaded the video and only the signal failed; treat as success with metadata.polish32_variant_${i}_rescued=true + rescue_reason + rescue_creative_id. metadata.polish32_variants_rescued counter on completion. (3) Replaced the leftover "Creator UGC stuck" error string (dead copy from the Polish-31.0.72 pipeline nuke) with "Wan 4 variant did not signal completion within the wait window." + a cleaner 60-min message. Polish-31.0.79 also updates apps/web/app/runs/[id]/page.tsx to render a plain list of "▶ view video" links for every generatedCreatives row with a fileUrl, regardless of job.status, so orphaned-but-rendered videos stay viewable even if the parent marks the job failed.)', () => {
    // The value MUST match packages/shared/src/polish-version.ts.
    // Bumping the constant without updating this pin fails CI —
    // that's the point: a version bump is a deliberate act, not
    // a silent edit.
    expect(POLISH_VERSION).toBe('31.0.79');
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
