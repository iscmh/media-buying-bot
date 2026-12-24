import type { MetaLoginMode } from '@mbb/shared';

/**
 * Polish-31.0.90: extracted from `app/api/meta/connect/route.ts` because
 * Next.js 14 route files can only export HTTP methods and the small set
 * of route-segment config fields. A non-route export like
 * `encodeOauthState` makes `next build` fail with:
 *   Type error: Route "app/api/meta/connect/route.ts" does not match the
 *   required types of a Next.js Route.
 *   "encodeOauthState" is not a valid Route export field.
 *
 * Behavior is bit-for-bit identical to the Polish-31.0.88 originals; only
 * the file location has changed.
 *
 * The state value shape (`<mode>_<32-byte hex nonce>`) is still the
 * server-side binding that prevents the callback from trusting any
 * client-supplied `?mode=` query — the mode is read exclusively from the
 * `meta_oauth_pending_states.state` row the connect route inserted.
 */
export function encodeOauthState(mode: MetaLoginMode, nonce: string): string {
  return `${mode}_${nonce}`;
}

export function decodeOauthState(state: string): { mode: MetaLoginMode; nonce: string } | null {
  const sep = state.indexOf('_');
  if (sep <= 0) return null;
  const modeToken = state.slice(0, sep);
  const nonce = state.slice(sep + 1);
  if (!/^[a-f0-9]{32,}$/.test(nonce)) return null;
  if (modeToken === 'bisu' || modeToken === 'user') {
    return { mode: modeToken, nonce };
  }
  return null;
}
