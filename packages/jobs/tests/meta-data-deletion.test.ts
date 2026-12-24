/**
 * Polish-31.0.83 → Polish-31.0.84: meta-data-deletion worker.
 *
 * The 0.83 iteration soft-revoked the connection and returned. 0.84
 * expanded it to hard-delete Meta Platform Data from the related
 * tables (launched_ads, performance_logs, daily_summaries, campaigns,
 * ad_sets, ads, meta_pages, meta_api_call_logs, meta_connections) in
 * one transaction per user, filtered by connection_method =
 * 'fb_login_business', and write an audit row recording what was
 * deleted so /data-deletion-status can show "complete".
 *
 * End-to-end verification requires the DB layer (tested manually in
 * dev with a signed dev-mode webhook); here we verify:
 *   - the worker is exported + wired to the right event name
 *   - the function shape — Inngest id, event trigger, retries
 *
 * The transaction + per-table delete logic is covered by a shape test
 * that asserts the worker references the tables we expect (grep-style
 * integrity, catches an accidental rename).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { metaDataDeletion } from '../src/functions/meta-data-deletion';

describe('Polish-31.0.84: meta-data-deletion worker', () => {
  it('is an Inngest function with the right id', () => {
    expect(metaDataDeletion).toBeDefined();
    const opts = (metaDataDeletion as unknown as { opts?: { id?: string } }).opts;
    expect(opts?.id).toBe('meta-data-deletion');
  });

  it('listens on the event /api/meta/data-deletion queues', () => {
    const opts = (
      metaDataDeletion as unknown as {
        opts?: { triggers?: Array<{ event?: string }> };
      }
    ).opts;
    const triggered = opts?.triggers?.[0]?.event ?? '';
    expect(triggered).toBe('meta/data-deletion.requested');
  });

  it('is configured with retries (platform spec: up to 30 days to complete)', () => {
    const opts = (metaDataDeletion as unknown as { opts?: { retries?: number } }).opts;
    expect(typeof opts?.retries).toBe('number');
    expect((opts?.retries ?? 0) >= 1).toBe(true);
  });
});

describe('Polish-31.0.84: meta-data-deletion worker — cascade coverage', () => {
  const source = readFileSync(resolve(__dirname, '../src/functions/meta-data-deletion.ts'), 'utf8');

  it.each([
    ['metaApiCallLogs'],
    ['performanceLogs'],
    ['dailySummaries'],
    ['launchedAds'],
    ['ads'],
    ['adSets'],
    ['campaigns'],
    ['metaPages'],
    ['metaConnections'],
  ])('deletes %s rows', (schemaKey) => {
    // `tx .delete(schema.X)` — the `tx` token and the `.delete(...)`
    // call may be split across lines by Prettier; match any whitespace.
    const re = new RegExp(`tx\\s*\\.delete\\(schema\\.${schemaKey}\\)`);
    expect(source).toMatch(re);
  });

  it('scopes the connection lookup to fb_login_business', () => {
    expect(source).toMatch(/connectionMethod.*fb_login_business/);
  });

  it('writes a meta_data_deletion_completed audit event', () => {
    expect(source).toContain('meta_data_deletion_completed');
  });

  it('wraps per-user deletes in a transaction', () => {
    expect(source).toMatch(/db\.transaction/);
  });

  it('never deletes concepts, generated_creatives, or generation_jobs', () => {
    // User-owned content — explicit guard against a future edit that
    // broadens the delete into these tables.
    expect(source).not.toMatch(/tx\.delete\(schema\.concepts\)/);
    expect(source).not.toMatch(/tx\.delete\(schema\.generatedCreatives\)/);
    expect(source).not.toMatch(/tx\.delete\(schema\.generationJobs\)/);
  });
});
