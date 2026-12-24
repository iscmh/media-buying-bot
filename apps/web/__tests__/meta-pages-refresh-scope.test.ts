/**
 * Polish-31.0.91: the refresh-pages writer must mirror discovered
 * pages into meta_connections.pages on the SPECIFIC active row the
 * resolver picked, never a sibling row matched by (userId,
 * status='active') alone. This test pins:
 *   1. fetchUserPages accepts a connectionId input.
 *   2. When connectionId is set, it UPDATEs meta_connections.pages
 *      scoped by eq(id, connectionId) only — no other key.
 *   3. The payload is {id, name, tasks[]} — no access_token,
 *      encrypted or otherwise.
 *   4. The /me/accounts fields list includes `tasks` so the
 *      CREATE_CONTENT enforcement at launch has data to match on.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const PAGES_SRC = readFileSync(
  resolve(__dirname, '../../../packages/meta-api/src/pages.ts'),
  'utf8',
);
const RUNS_ACTIONS = readFileSync(resolve(__dirname, '../app/runs/[id]/actions.ts'), 'utf8');

describe('Polish-31.0.91: fetchUserPages writes to the right meta_connections row', () => {
  it('accepts a connectionId input', () => {
    expect(PAGES_SRC).toMatch(/connectionId\?:\s*string/);
  });

  it('issues UPDATE meta_connections SET pages=... WHERE id = connectionId', () => {
    // The UPDATE path appears only inside the `if (input.connectionId)`
    // block and must scope by id, never by userId alone.
    const block = PAGES_SRC.match(
      /if\s*\(input\.connectionId\)\s*\{[\s\S]*?db\s*\.update\(schema\.metaConnections\)[\s\S]*?\}\s*\n/,
    );
    expect(block, 'expected an input.connectionId guarded UPDATE block').not.toBeNull();
    expect(block![0]).toMatch(/\.set\(\{\s*pages:/);
    expect(block![0]).toMatch(/eq\(schema\.metaConnections\.id,\s*input\.connectionId\)/);
    // No userId filter in this UPDATE — a BYOK sibling row for the
    // same user would otherwise be a legal match.
    expect(block![0]).not.toMatch(/metaConnections\.userId/);
  });

  it('persists only {id, name, tasks} — no access_token', () => {
    const block = PAGES_SRC.match(
      /pagesPayload:\s*MetaConnectionPage\[\][\s\S]*?\.update\(schema\.metaConnections\)/,
    );
    expect(block, 'expected pagesPayload construction before the UPDATE').not.toBeNull();
    expect(block![0]).toMatch(/\bid:\s*p\.id/);
    expect(block![0]).toMatch(/\bname:\s*p\.name/);
    expect(block![0]).toMatch(/\btasks:\s*p\.tasks/);
    // Explicitly check the payload does not carry an access token
    // field when writing into meta_connections.pages.
    const payloadMap = PAGES_SRC.match(/pagesPayload:\s*MetaConnectionPage\[\][\s\S]*?\}\)\);/);
    expect(payloadMap, 'expected to find the raw.map constructing pagesPayload').not.toBeNull();
    expect(payloadMap![0]).not.toMatch(/access_token/);
    expect(payloadMap![0]).not.toMatch(/pageAccessToken/);
  });

  it('/me/accounts fields list requests tasks', () => {
    expect(PAGES_SRC).toMatch(/\/me\/accounts\?fields=id,name,category,access_token,tasks/);
  });

  it('refreshMetaPagesAction forwards the resolver-picked connectionId to fetchUserPages', () => {
    expect(RUNS_ACTIONS).toMatch(/fetchUserPages\(\{[\s\S]*?connectionId:\s*active\.id/);
  });

  it('refreshMetaPagesAction fails fast when the resolver returns null', () => {
    // Keeps the pre-0.91 error message so UI copy is unchanged.
    expect(RUNS_ACTIONS).toMatch(/if\s*\(!active\)\s*\{[\s\S]*?'No active Meta connection\.'/);
  });
});
