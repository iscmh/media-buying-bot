/**
 * Polish-31.0.86 (FIX 5): scope guard for the Meta ad launcher. A
 * connection whose scopes_json is missing ads_management or
 * business_management, or whose target ad account is not in
 * granular_scopes[ads_management].target_ids, must refuse the launch
 * with a NonRetriableError BEFORE any Meta call.
 *
 * Shape test: we verify the launcher source contains the required
 * logic (symbol presence + wiring order). The runtime end-to-end — the
 * Inngest function actually throwing — runs in the staged QA harness.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = readFileSync(resolve(__dirname, '../src/functions/meta-ad-launcher.ts'), 'utf8');

describe('Polish-31.0.86: meta-ad-launcher scope gate', () => {
  it('imports NonRetriableError from inngest', () => {
    expect(SRC).toMatch(/import\s*\{\s*NonRetriableError\s*\}\s*from\s*'inngest'/);
  });

  it('reads scopes_json from the meta_connections row', () => {
    expect(SRC).toMatch(/scopesJson:\s*true/);
    expect(SRC).toMatch(/normalizeScopesJson/);
  });

  it('enforces ads_management and business_management on fb_login_business', () => {
    expect(SRC).toMatch(/'ads_management'/);
    expect(SRC).toMatch(/'business_management'/);
    expect(SRC).toMatch(/connectionMethod\s*===\s*'fb_login_business'/);
  });

  it('throws NonRetriableError before any Meta call when required scopes are missing', () => {
    // The throw must happen inside the `load-context` step, before any
    // create* step.run is spawned. We assert ordering by index.
    const throwIndex = SRC.indexOf('Ad launch blocked: required permissions not granted');
    const createCampaignIndex = SRC.indexOf('create-shared-campaign');
    expect(throwIndex).toBeGreaterThan(-1);
    expect(createCampaignIndex).toBeGreaterThan(-1);
    expect(throwIndex).toBeLessThan(createCampaignIndex);
  });

  it('checks granular_scopes[ads_management].target_ids against the selected ad account', () => {
    expect(SRC).toMatch(/granular_scopes/);
    expect(SRC).toMatch(/target_ids\.includes\(adAccountId\)/);
  });

  it('only enforces the gate for live-mode fb_login_business runs', () => {
    expect(SRC).toMatch(/effective\s*===\s*'live'/);
  });

  it('accepts legacy string[] shape for scopes_json in the normalizer', () => {
    expect(SRC).toMatch(/Array\.isArray\(raw\)/);
  });
});
