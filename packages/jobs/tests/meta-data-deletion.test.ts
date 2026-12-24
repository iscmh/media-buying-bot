/**
 * Polish-31.0.83: meta-data-deletion worker — shape test.
 *
 * The worker's logic is thin: find any meta_connections row whose
 * system_user_id or fb_user_id matches the Meta user_id in the
 * payload, mark it revoked with revoke_reason='meta_data_deletion',
 * audit-log the event. End-to-end verification requires the DB layer
 * (tested manually in dev with a signed dev-mode webhook); here we
 * verify the worker is exported and correctly wired to the event
 * name the API route sends.
 */
import { describe, expect, it } from 'vitest';
import { metaDataDeletion } from '../src/functions/meta-data-deletion';

describe('Polish-31.0.83: meta-data-deletion worker', () => {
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
});
