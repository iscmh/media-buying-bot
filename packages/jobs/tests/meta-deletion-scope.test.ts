/**
 * Polish-31.0.85 (Issue 5): data deletion narrows its cascade when a
 * user has a sibling non-BISU active connection.
 *
 * Previously a BISU deletion for a user with a legacy
 * manual_system_user_token row wiped ALL that user's launched_ads,
 * campaigns, performance_logs, etc. — collateral damage against a
 * token this app has no authority over. 0.85 detects the sibling and
 * skips the Meta-derived tables, logging the request as
 * `ambiguous_ownership`.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = readFileSync(resolve(__dirname, '../src/functions/meta-data-deletion.ts'), 'utf8');

describe('Polish-31.0.85: meta-data-deletion sibling awareness', () => {
  it('checks for a sibling non-fb_login_business / non-fb_login_user_oauth active connection', () => {
    expect(SRC).toMatch(/check-siblings-/);
    // Polish-31.0.88: both OAuth paths are OUR tokens. Siblings are
    // defined as rows whose method is NEITHER — a notInArray of both.
    expect(SRC).toMatch(/notInArray\(\s*schema\.metaConnections\.connectionMethod,/);
    expect(SRC).toMatch(/'fb_login_business'/);
    expect(SRC).toMatch(/'fb_login_user_oauth'/);
  });

  it('declares a limited_ambiguous scope path that skips Meta-derived tables', () => {
    expect(SRC).toMatch(/limited_ambiguous/);
    expect(SRC).toMatch(/ambiguous_ownership|ambiguous ownership/);
  });

  it('always hard-deletes the specific BISU meta_connections row (by id)', () => {
    // Even in the limited-ambiguous path we delete the BISU row itself.
    expect(SRC).toMatch(
      /tx\s*\.delete\(schema\.metaConnections\)\s*\.where\(eq\(schema\.metaConnections\.id,\s*row\.id\)/,
    );
  });

  it('writes a distinct audit event for the ambiguous path', () => {
    expect(SRC).toMatch(/meta_data_deletion_completed_ambiguous/);
  });

  it('marks the tracking row completion_status as ambiguous when any match was ambiguous', () => {
    expect(SRC).toMatch(/completionStatus:\s*anyAmbiguous\s*\?\s*'ambiguous'\s*:\s*'complete'/);
  });

  it('never hard-deletes user-owned data (concepts / generated_creatives / generation_jobs)', () => {
    expect(SRC).not.toMatch(/tx\.delete\(schema\.concepts\)/);
    expect(SRC).not.toMatch(/tx\.delete\(schema\.generatedCreatives\)/);
    expect(SRC).not.toMatch(/tx\.delete\(schema\.generationJobs\)/);
  });
});
