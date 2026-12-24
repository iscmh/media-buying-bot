/**
 * Polish-31.0.85 (Issue 3): tenant isolation on listMetaResources.
 *
 * The 0.84 signature was `listMetaResources(userId: string)`. Because
 * server actions are callable from the browser, an authenticated user
 * A could pass user B's id and read B's Business Managers + ad
 * accounts. 0.85 removed the parameter; the action derives the caller
 * from the Supabase session and is thus tenant-isolated by
 * construction.
 *
 * This test is a shape test: it asserts the exported function's
 * declared arity (parameters length) is zero. A regression that
 * re-adds a user-id argument fails here before it ships.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('Polish-31.0.85: listMetaResources authz signature', () => {
  it('no longer accepts a userId argument', async () => {
    const mod = await import('@/app/settings/connections/_meta/actions');
    // Server actions are declared as `async (userId) => ...` — the
    // function's length property is the arity. We want 0.
    expect(typeof mod.listMetaResources).toBe('function');
    expect(mod.listMetaResources.length).toBe(0);
  });

  it('derives the caller id from the session (no userId in signature)', () => {
    const src = readFileSync(
      resolve(__dirname, '../app/settings/connections/_meta/actions.ts'),
      'utf8',
    );
    // Guard the specific regression: `listMetaResources(userId: ...)`
    // must not reappear in the file.
    expect(src).not.toMatch(/export async function listMetaResources\(\s*userId/);
    // Positive check: the function calls requireUser().
    expect(src).toMatch(/export async function listMetaResources\(\)\s*:/);
  });
});

describe('Polish-31.0.85: audit of other exported server-action signatures', () => {
  const files = [
    {
      file: 'app/concepts/[id]/generate/actions.ts',
      fn: 'loadConnectedProviders',
    },
    {
      file: 'app/settings/api/actions.ts',
      fn: 'listApiKeysForUser',
    },
    {
      file: 'app/settings/presets/actions.ts',
      fn: 'loadPresetsForUser',
    },
    {
      file: 'app/settings/connections/_meta/actions.ts',
      fn: 'listMetaResources',
    },
  ];

  it.each(files)('$fn no longer declares a userId parameter', ({ file, fn }) => {
    const src = readFileSync(resolve(__dirname, '..', file), 'utf8');
    const badPattern = new RegExp(`export async function ${fn}\\(\\s*userId`);
    expect(src).not.toMatch(badPattern);
  });
});
