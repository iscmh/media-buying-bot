/**
 * Polish-31.0.93: regression tests for the launcher's retry
 * idempotency. Two layers of defense cover the "Inngest retries the
 * step and creates a duplicate Meta campaign" scenario the prompt
 * called out:
 *
 *  1. Inngest step.run memoization (within one invocation): a
 *     retried function replays completed steps from cache instead
 *     of re-executing them. Covered implicitly by using step.run
 *     for every Meta create.
 *
 *  2. DB-level idempotency (across invocations): if a prior
 *     launcher invocation for the same generation_job already
 *     stored a non-dry_run Meta campaign id in launched_ads,
 *     reuse it in the next invocation instead of calling the Meta
 *     API a second time. The same rule, scoped to a single
 *     generated_creative, dedupes the ad set / creative / ad
 *     triplet per variant.
 *
 * These are source-level regressions that lock the guard into the
 * launcher — a refactor that removes the check breaks the test
 * before Meta gets called in prod.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const LAUNCHER_PATH = resolve(__dirname, '../src/functions/meta-ad-launcher.ts');
const LAUNCHER_SRC = readFileSync(LAUNCHER_PATH, 'utf8');

describe('Polish-31.0.93: launcher retry idempotency', () => {
  it('step.run("create-shared-campaign") is still used — Inngest memoization is the first-layer guard', () => {
    expect(LAUNCHER_SRC).toMatch(/step\.run\(\s*['"]create-shared-campaign['"]/);
  });

  it('launch-${variant.id} step.run per variant — step cache dedups on retry within an invocation', () => {
    expect(LAUNCHER_SRC).toMatch(/step\.run\(\s*`launch-\$\{variant\.id\}`/);
  });

  it('create-shared-campaign queries launched_ads for a prior metaCampaignId before creating', () => {
    // The guard must be inside the create-shared-campaign closure
    // and query by generationJobId + userId + metaCampaignId is
    // not null. That covers the across-invocation case where
    // Inngest's step cache is fresh.
    const campaignBlock = LAUNCHER_SRC.match(
      /create-shared-campaign['"][\s\S]*?return createCampaign/,
    );
    expect(campaignBlock).not.toBeNull();
    const block = campaignBlock![0];
    expect(block).toMatch(/launchedAds/);
    expect(block).toMatch(/isNotNull\(\s*schema\.launchedAds\.metaCampaignId/);
    expect(block).toMatch(/eq\(\s*schema\.launchedAds\.generationJobId/);
    expect(block).toMatch(/eq\(\s*schema\.launchedAds\.userId/);
  });

  it('create-shared-campaign skips dry_run_* placeholder ids when reusing', () => {
    // A mock-mode launch records a dry_run_campaign_* placeholder.
    // A subsequent live retry must NOT reuse that placeholder as
    // a real Meta id.
    const campaignBlock = LAUNCHER_SRC.match(
      /create-shared-campaign['"][\s\S]*?return createCampaign/,
    );
    expect(campaignBlock![0]).toMatch(/startsWith\(\s*['"]dry_run_['"]/);
  });

  it('reuse writes an audit event (meta_launcher_reused_campaign)', () => {
    expect(LAUNCHER_SRC).toMatch(/meta_launcher_reused_campaign/);
  });

  it('launch-${variant.id} reuses a prior successful variant launch to prevent duplicate ad sets', () => {
    // Per-variant idempotency: if a prior row for the SAME
    // generatedCreativeId already carries metaAdId + metaAdSetId +
    // metaCreativeId + metaCampaignId (status=active, not dry_run),
    // short-circuit the pipeline. The guard is inside the
    // launch-${variant.id} step.run closure.
    expect(LAUNCHER_SRC).toMatch(/step\.run\(\s*`launch-\$\{variant\.id\}`/);
    expect(LAUNCHER_SRC).toMatch(/eq\(\s*schema\.launchedAds\.generatedCreativeId/);
    expect(LAUNCHER_SRC).toMatch(/isNotNull\(\s*schema\.launchedAds\.metaAdId/);
    expect(LAUNCHER_SRC).toMatch(/meta_launcher_reused_variant/);
  });

  it('FORCED_STATUS_PAUSED call sites in @mbb/meta-api/launch.ts are unchanged (reuse inherits a PAUSED Meta object)', () => {
    const SRC = readFileSync(resolve(__dirname, '../../meta-api/src/launch.ts'), 'utf8');
    const applied = SRC.match(/status:\s*FORCED_STATUS_PAUSED/g) ?? [];
    expect(applied.length).toBeGreaterThanOrEqual(3);
    // Launcher must NEVER flip a reused ad/adset/campaign to ACTIVE
    // on retry. Guard: no literal "status: 'ACTIVE'" or status:
    // "ACTIVE" in the launcher source — Meta objects stay paused
    // for the operator to activate manually.
    expect(LAUNCHER_SRC).not.toMatch(/status:\s*['"]ACTIVE['"]/);
  });

  it('retries: 1 is still set on the launcher Inngest function (PAUSED preserved across retry)', () => {
    expect(LAUNCHER_SRC).toMatch(/retries:\s*1/);
  });
});
