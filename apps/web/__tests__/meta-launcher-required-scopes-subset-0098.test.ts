/**
 * Polish-31.0.98: regression tripwire for the callback → launcher
 * scope-set contract.
 *
 * Why this exists:
 *   - /api/meta/callback REQUIRED_SCOPES is the 5-scope App Review
 *     set — it refuses ANY new OAuth that doesn't carry all five.
 *   - packages/jobs/src/functions/meta-ad-launcher.ts only re-validates
 *     the two scopes that would functionally break a launch (ads_
 *     management + business_management). The other three (ads_read,
 *     pages_show_list, pages_read_engagement) are needed at the OAuth
 *     surface for App Review but are not strictly required to put a
 *     PAUSED campaign/ad set/ad on Meta.
 *
 * This asymmetry is intentional: existing valid connections whose
 * stored scopes_json pre-dates the 5-scope rollout (BYOK and older
 * BISU connections) can still LAUNCH. Only NEW OAuth callbacks are
 * stricter.
 *
 * This test pins the contract. A future edit that tightens the
 * launcher's required-list to match REQUIRED_SCOPES would retroactively
 * break those existing connections — the test fails loudly if that
 * ever happens, so the author has to come back and say so on
 * purpose.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const CALLBACK_SRC = readFileSync(
  new URL('../app/api/meta/callback/route.ts', import.meta.url),
  'utf8',
);
const LAUNCHER_SRC = readFileSync(
  new URL('../../../packages/jobs/src/functions/meta-ad-launcher.ts', import.meta.url),
  'utf8',
);

function extractRequiredFromCallback(src: string): Set<string> {
  // REQUIRED_SCOPES: readonly string[] = [ ... ];
  const m = src.match(/REQUIRED_SCOPES[^=]*=\s*\[([^\]]+)\]/);
  if (!m) throw new Error('could not find REQUIRED_SCOPES block in callback route');
  return new Set(Array.from(m[1]!.matchAll(/['"]([a-z_]+)['"]/g)).map((x) => x[1]!));
}

function extractRequiredFromLauncher(src: string): Set<string> {
  // The launcher has two near-identical blocks (BISU + USER); they
  // must agree on the same required array. The pattern:
  //   const required = ['ads_management', 'business_management'] as const;
  const matches = Array.from(src.matchAll(/const\s+required\s*=\s*\[([^\]]+)\]\s*as\s+const/g));
  if (matches.length === 0) {
    throw new Error('could not find launcher `const required = [...]` blocks');
  }
  const first = new Set(
    Array.from(matches[0]![1]!.matchAll(/['"]([a-z_]+)['"]/g)).map((x) => x[1]!),
  );
  for (const m of matches) {
    const here = new Set(Array.from(m[1]!.matchAll(/['"]([a-z_]+)['"]/g)).map((x) => x[1]!));
    if (here.size !== first.size || [...here].some((s) => !first.has(s))) {
      throw new Error(
        'launcher has mismatched `required` arrays between its BISU and USER branches',
      );
    }
  }
  return first;
}

describe('Polish-31.0.98: callback REQUIRED_SCOPES ⊇ launcher required-list', () => {
  const callbackSet = extractRequiredFromCallback(CALLBACK_SRC);
  const launcherSet = extractRequiredFromLauncher(LAUNCHER_SRC);

  it('callback REQUIRED_SCOPES is exactly the 5 App Review scopes', () => {
    expect(callbackSet).toEqual(
      new Set([
        'ads_management',
        'ads_read',
        'business_management',
        'pages_show_list',
        'pages_read_engagement',
      ]),
    );
  });

  it('launcher required-list is the 2 launch-blocking scopes', () => {
    expect(launcherSet).toEqual(new Set(['ads_management', 'business_management']));
  });

  it('launcher required-list is a STRICT SUBSET of callback REQUIRED_SCOPES', () => {
    for (const scope of launcherSet) {
      expect(callbackSet.has(scope)).toBe(true);
    }
    // And it must be strictly smaller — if a future edit widens the
    // launcher list to match the callback, stale valid connections
    // would stop launching. Make that a deliberate decision.
    expect(launcherSet.size).toBeLessThan(callbackSet.size);
  });
});
