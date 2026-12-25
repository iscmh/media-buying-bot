/**
 * Polish-31.0.96: regression tests for the launcher's persistence of
 * configured_status + effective_status + connection_id on launched_ads.
 * Pre-0.96 the launcher wrote `status='active'` after a successful
 * create and nothing else — the DB then claimed "active" for a
 * PAUSED + DISAPPROVED ad. Source-level pins lock the writes in.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const LAUNCHER_PATH = resolve(__dirname, '../src/functions/meta-ad-launcher.ts');
const LAUNCHER_SRC = readFileSync(LAUNCHER_PATH, 'utf8');

describe('Polish-31.0.96: launcher persists configured + effective status', () => {
  it('imports getMetaObjectStatus from @mbb/meta-api', () => {
    expect(LAUNCHER_SRC).toMatch(/getMetaObjectStatus[\s\S]*?from\s+['"]@mbb\/meta-api['"]/);
  });

  it('calls getMetaObjectStatus after the ad is created, with includeAdReviewFeedback=true', () => {
    expect(LAUNCHER_SRC).toMatch(/getMetaObjectStatus\(\s*{[\s\S]*?objectId:\s*ad\.id/);
    expect(LAUNCHER_SRC).toMatch(/includeAdReviewFeedback:\s*true/);
  });

  it('writes configuredStatus: "PAUSED" on the successful insert — FORCED_STATUS_PAUSED invariant mirrored on the row', () => {
    const successInsertBlock = LAUNCHER_SRC.match(
      /Persist row \+ audit[\s\S]*?schema\.launchedAds\)\.values\(\{[\s\S]*?configuredStatus[\s\S]*?\}\)/,
    );
    expect(successInsertBlock).not.toBeNull();
    expect(successInsertBlock![0]).toMatch(/configuredStatus:\s*configuredStatusAtLaunch/);
    // The constant is defined ABOVE the insert block, inside the
    // same per-variant step closure.
    expect(LAUNCHER_SRC).toMatch(/const\s+configuredStatusAtLaunch\s*=\s*['"]PAUSED['"]/);
  });

  it('writes effectiveStatus from the status fetch on the successful insert', () => {
    expect(LAUNCHER_SRC).toMatch(/effectiveStatus:\s*effectiveStatusAtLaunch/);
    expect(LAUNCHER_SRC).toMatch(
      /effectiveStatusAtLaunch\s*=\s*\n?\s*adStatusResult\?\.ok[\s\S]*?effectiveStatus/,
    );
  });

  it('writes connectionId on the successful insert — Polish-31.0.92 pattern now on launched_ads', () => {
    const successInsertBlock = LAUNCHER_SRC.match(
      /Persist row \+ audit[\s\S]*?schema\.launchedAds\)\.values\(\{[\s\S]*?connectionId[\s\S]*?\}\)/,
    );
    expect(successInsertBlock).not.toBeNull();
    expect(successInsertBlock![0]).toMatch(/connectionId:\s*ctx\.connectionId/);
  });

  it('writes connectionId on the failure insert too — the poller can still bail out cleanly', () => {
    // The failure path inserts a row with status in {rejected_by_meta,
    // launch_failed}. The regex finds the insert block whose status
    // is a ternary over those two values and asserts connectionId is
    // inside it.
    const failureInsertBlock = LAUNCHER_SRC.match(
      /schema\.launchedAds\)\.values\(\{[\s\S]*?status:\s*rejectedByMeta\s*\?[\s\S]*?connectionId[\s\S]*?\}\)/,
    );
    expect(failureInsertBlock).not.toBeNull();
    expect(failureInsertBlock![0]).toMatch(/connectionId:\s*ctx\.connectionId/);
  });

  it('persists ad_review_feedback blob under meta_response_raw when Meta returns one', () => {
    expect(LAUNCHER_SRC).toMatch(/ad_review_feedback:\s*adReviewFeedbackAtLaunch/);
  });

  it('FORCED_STATUS_PAUSED is still the only Meta-side status (preservation gate)', () => {
    // Polish-28 safeguard: every Meta payload still carries
    // status: FORCED_STATUS_PAUSED. The configured_status column
    // mirrors that invariant on our side — never ACTIVE.
    const launchFile = readFileSync(resolve(__dirname, '../../meta-api/src/launch.ts'), 'utf8');
    expect(launchFile).toMatch(/const FORCED_STATUS_PAUSED = 'PAUSED'/);
    const forcedSites = (launchFile.match(/status: FORCED_STATUS_PAUSED/g) ?? []).length;
    // Three sites: campaign, ad set, ad. Each payload in
    // @mbb/meta-api/launch.ts that creates a Meta object forces
    // PAUSED. The configured_status column we write mirrors the
    // same invariant from the worker side.
    expect(forcedSites).toBeGreaterThanOrEqual(3);
  });
});
