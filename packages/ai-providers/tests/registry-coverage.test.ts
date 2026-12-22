/**
 * Polish-23 Commit 1.3 hotfix regression pin.
 *
 * This test closes the drift class by asserting that every entry in
 * CONNECTABLE_AI_PROVIDERS resolves to a real provider through
 * getProvider() — no throws, no undefineds.
 *
 * Polish-31.0.72: CONNECTABLE_AI_PROVIDERS is now empty (the connect
 * UI no longer surfaces user-facing BYOK cards), so the loop is a
 * no-op in practice — but the drift pin stays so a future provider
 * add can't miss the registry.
 */
import { describe, expect, it } from 'vitest';
import { CONNECTABLE_AI_PROVIDERS } from '@mbb/shared';
import { getProvider } from '../src/registry';

describe('Polish-23 Commit 1.3: provider registry covers every CONNECTABLE_AI_PROVIDERS entry', () => {
  it('getProvider() returns a real AIProvider instance for every connectable provider', () => {
    for (const name of CONNECTABLE_AI_PROVIDERS) {
      let provider;
      try {
        provider = getProvider(name);
      } catch (err) {
        throw new Error(
          `CONNECTABLE_AI_PROVIDERS lists "${name}" but registry.ts has no ` +
            `matching entry. Fix: add \`['${name}', new SomeProvider()]\` to ` +
            `the registry Map. Underlying error: ${(err as Error).message}`,
        );
      }
      expect(provider).toBeDefined();
      expect(provider.name).toBe(name);
      expect(typeof provider.verifyKey).toBe('function');
      expect(typeof provider.generateVariants).toBe('function');
    }
  });

  it('live providers (openai + replicate) resolve through the registry', () => {
    const openai = getProvider('openai');
    expect(openai.name).toBe('openai');
    expect(typeof openai.verifyKey).toBe('function');
    const replicate = getProvider('replicate');
    expect(replicate.name).toBe('replicate');
    expect(typeof replicate.verifyKey).toBe('function');
  });
});
