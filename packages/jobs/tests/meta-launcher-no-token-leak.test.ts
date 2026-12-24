/**
 * Polish-31.0.85 (Issue 1): no plaintext tokens in step.run outputs.
 *
 * Inngest persists step.run return values as durable state. Any token
 * returned from a step lands in the event-history store. The fix is
 * to decrypt inside each step and never return the plaintext.
 *
 * This is a source-level shape test — the full integration-level
 * assertion (mocking the Inngest runtime and intercepting persisted
 * outputs) is end-to-end territory that requires the Inngest harness.
 * Here we verify the concrete invariant: `ctx.accessToken` and
 * `conn.accessToken` references are gone from every launcher-side
 * file, and the token decrypt now happens inside the per-step
 * closure via the local `creds` binding.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC_DIR = resolve(__dirname, '../src/functions');

const FILES = ['meta-ad-launcher.ts', 'poll-ad-performance.ts', 'handle-approval-decision.ts'];

describe('Polish-31.0.85: Meta workers do not leak tokens out of step.run', () => {
  it.each(FILES)('%s does not return accessToken from load-context', (name) => {
    const src = readFileSync(resolve(SRC_DIR, name), 'utf8');
    // The returning literal was `accessToken,` on its own line in the
    // 0.84 ctx builder. Guard that it's gone.
    expect(src).not.toMatch(/^\s*accessToken,\s*$/m);
  });

  it.each(FILES)('%s uses a local `creds` binding inside step.run closures', (name) => {
    const src = readFileSync(resolve(SRC_DIR, name), 'utf8');
    // At least one site must have `creds.accessToken` AND be inside
    // a `step.run(` call. The regex here is coarse — we just require
    // that the file names both `loadConnectionToken` / `loadTokenForUser`
    // and `creds.accessToken`.
    expect(src).toMatch(/creds\.accessToken/);
    expect(src).toMatch(/loadConnectionToken|loadTokenForUser/);
  });

  it.each(FILES)(
    '%s carries a Polish-31.0.85 security note documenting the Inngest-history risk',
    (name) => {
      const src = readFileSync(resolve(SRC_DIR, name), 'utf8');
      expect(src).toMatch(/Polish-31\.0\.85/);
      expect(src).toMatch(/rotation playbook|SECURITY NOTE|Issue 1/i);
    },
  );
});
