/**
 * Polish-31.0.83: single source of truth for Meta Graph API version and
 * FB Login for Business configuration constants.
 *
 * These are read in:
 *   - apps/web /api/meta/* routes (OAuth flow + webhooks)
 *   - packages/meta-api/src/client.ts (callMeta chokepoint)
 *   - packages/jobs (launcher token resolution)
 *   - Tests
 *
 * META_GRAPH_API_VERSION: pinned to the latest Meta Graph API version
 * (v27.0 as of Nov 2026). Override via META_GRAPH_API_VERSION env var
 * for emergencies — but don't bump the default casually; Meta deprecates
 * versions roughly every ~18 months and silent drift between the
 * callMeta chokepoint and the OAuth routes is a long-tail bug source.
 */

export const META_GRAPH_API_VERSION_DEFAULT = 'v27.0';

export function metaGraphApiVersion(): string {
  return process.env['META_GRAPH_API_VERSION'] ?? META_GRAPH_API_VERSION_DEFAULT;
}

export function metaGraphBase(): string {
  return `https://graph.facebook.com/${metaGraphApiVersion()}`;
}

/**
 * FB Login for Business configuration id. This is a public identifier
 * (shows up in the OAuth dialog URL). Matches the configuration the
 * operator created in Meta Business Settings. Request:
 *   - scopes: ads_management, ads_read, business_management
 *   - token type: Non-expiring Business Integration System User (BISU)
 *   - ad account tasks: ADVERTISE + ANALYZE
 */
export const META_FB_LOGIN_FOR_BUSINESS_CONFIG_ID_DEFAULT = '2183918178914488';

export function metaFbLoginForBusinessConfigId(): string {
  return process.env['META_CONFIG_ID'] ?? META_FB_LOGIN_FOR_BUSINESS_CONFIG_ID_DEFAULT;
}

/**
 * Polish-31.0.88: USER-token OAuth config_id.
 *
 * Operator-independently diagnosed via Meta's Graph API Explorer that
 * a BISU token issued through FB Login for Business in Development
 * Mode only grants `public_profile`, regardless of what the Business
 * configuration requests. That's a Meta-side pre-App-Review limit.
 *
 * This USER Access Token configuration (default 1184361493958027)
 * grants the full `ads_management, ads_read, business_management`
 * scope set; `/me/adaccounts` returns the test user's real ad
 * accounts. We keep BISU alongside for the post-review flip; the
 * default here is picked per-deploy via META_LOGIN_MODE.
 */
export const META_USER_OAUTH_CONFIG_ID_DEFAULT = '1184361493958027';

export function metaUserOauthConfigId(): string {
  return process.env['META_USER_CONFIG_ID'] ?? META_USER_OAUTH_CONFIG_ID_DEFAULT;
}

/**
 * Polish-31.0.88: which OAuth flow a plain /api/meta/connect (no
 * ?mode= override) uses. 'bisu' is the long-term default; 'user' is
 * the pre-App-Review testing path. Any other value falls back to
 * 'bisu' — the safer of the two (allowlist-gated USER mode cannot be
 * triggered by typo).
 */
export type MetaLoginMode = 'bisu' | 'user';

export function metaLoginMode(): MetaLoginMode {
  const raw = (process.env['META_LOGIN_MODE'] ?? '').toLowerCase().trim();
  return raw === 'user' ? 'user' : 'bisu';
}

/**
 * Polish-31.0.88: comma-separated auth.users.id UUIDs that MAY use
 * the USER OAuth mode. Empty string (or unset) means the feature is
 * entirely off — nobody can trigger it, not even with ?mode=user.
 * Case-insensitive on the UUID; whitespace tolerant.
 */
export function metaUserOauthAllowlist(): string[] {
  const raw = process.env['META_USER_OAUTH_ALLOWLIST'] ?? '';
  return raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0);
}

export function isUserIdInMetaUserOauthAllowlist(userId: string | null | undefined): boolean {
  if (!userId) return false;
  const list = metaUserOauthAllowlist();
  if (list.length === 0) return false;
  return list.includes(userId.toLowerCase().trim());
}

/**
 * The scopes the Business-type FB app requests via the config_id. The
 * FB Login for Business dialog derives the actual grant from the
 * configuration on Meta's side — these are kept here only so the
 * database row + audit log can record what the config was expected
 * to grant.
 */
export const META_FB_LOGIN_BUSINESS_SCOPES = [
  'ads_management',
  'ads_read',
  'business_management',
  // Polish-31.0.97: Page scopes required for the video-ad launch flow.
  // /me/accounts returns Page rows + per-Page access_token that the
  // launcher attaches on createAdCreative (video_data.page_id). Reels
  // and in-stream placements require a Page association on Meta's side.
  'pages_show_list',
  'pages_read_engagement',
] as const;

/**
 * Polish-31.0.83: production app URL post-domain-migration. OAuth
 * redirect_uri is derived from this when META_REDIRECT_URI is not
 * set explicitly (local dev falls back to req.nextUrl.origin via the
 * route code).
 */
export const META_APP_URL_DEFAULT = 'https://app.ads-bot.com';

export function metaAppUrl(): string {
  return process.env['NEXT_PUBLIC_APP_URL'] ?? META_APP_URL_DEFAULT;
}

export function metaRedirectUri(): string {
  return process.env['META_REDIRECT_URI'] ?? `${metaAppUrl()}/api/meta/callback`;
}
