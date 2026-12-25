import { and, eq, isNull, lt, sql } from 'drizzle-orm';
import { NextResponse, type NextRequest } from 'next/server';
import { encryptSecret, getDb, logAuditEvent, schema } from '@mbb/db';
import {
  metaFbLoginForBusinessConfigId,
  metaGraphBase,
  metaRedirectUri,
  metaUserOauthConfigId,
  type MetaLoginMode,
} from '@mbb/shared';
import { appsecretProof } from '@/lib/meta/signed-request';
import { sanitizeException, sanitizeMetaResponse } from '@/lib/meta/sanitize-response';
import { normalizeAdAccountId } from '@/lib/meta/account-id';
import { getSupabaseServerClient } from '@/lib/supabase/server';
import { decodeOauthState } from '../oauth-state';
import { isUserIdInMetaUserOauthAllowlist } from '@mbb/shared';

/**
 * Polish-31.0.83 → Polish-31.0.88: Meta OAuth callback.
 *
 * Two code paths, chosen by the mode bound to the state row by the
 * connect route (never by the client-supplied ?mode=):
 *   - `handleBisuCallback` — BISU System User token, the post-review
 *     path. Behavior is bit-for-bit preserved from Polish-31.0.87;
 *     the only mechanical change is the extraction into a function
 *     and the final redirect going through the new dedicated
 *     ad-account selection page. Still emits the diagnostic audit
 *     event `meta_fb_login_business_debug_token_result` BEFORE any
 *     downstream Graph call, with safe fields only — never the
 *     input_token, the appsecret_proof, the META_APP_SECRET, or the
 *     raw body.
 *   - `handleUserCallback` — Polish-31.0.88, USER Access Token OAuth.
 *     Short→long-lived token exchange, `/me/adaccounts` asset
 *     discovery (which works for USER tokens where /granular on BISU
 *     may be empty pre-review), full debug_token verification before
 *     and after the long-lived exchange. Allowlist enforcement lives
 *     in the connect route, not here; callback trusts the state row.
 *
 * Shared pre-flight:
 *   - State verification (DB + __Host- cookie must both match + bind
 *     to the signed-in user).
 *   - Mode decode from the state prefix (`bisu_` / `user_`). The
 *     bound config_id for that mode must match the current env; if
 *     the operator rotated config_ids mid-flight the callback fails
 *     loud with `meta_oauth_mode_mismatch` instead of trusting the
 *     query string.
 *
 * Why /debug_token and not /me/permissions
 * ----------------------------------------
 * /me/permissions is the per-user-granted list for a USER token.
 * For a BISU the scopes come from the config_id, not per-user
 * consent — /me/permissions typically returns just `public_profile`
 * on BISU. /debug_token is the authoritative introspection for both
 * token types and is the only endpoint that reports granular_scopes.
 */

const STATE_COOKIE_NAME = '__Host-meta_oauth_state';

function errorRedirect(req: NextRequest, code: string): NextResponse {
  const url = new URL('/settings/connections', req.url);
  url.searchParams.set('tab', 'meta');
  url.searchParams.set('error', code);
  const res = NextResponse.redirect(url);
  res.cookies.set({
    name: STATE_COOKIE_NAME,
    value: '',
    path: '/',
    maxAge: 0,
    secure: true,
    httpOnly: true,
    sameSite: 'lax',
  });
  return res;
}

function redirectWith(req: NextRequest, params: Record<string, string>): NextResponse {
  const url = new URL('/settings/connections', req.url);
  url.searchParams.set('tab', 'meta');
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = NextResponse.redirect(url);
  res.cookies.set({
    name: STATE_COOKIE_NAME,
    value: '',
    path: '/',
    maxAge: 0,
    secure: true,
    httpOnly: true,
    sameSite: 'lax',
  });
  return res;
}

function redirectToSelection(req: NextRequest, connectionId: string): NextResponse {
  const url = new URL('/settings/connections/meta/select-accounts', req.url);
  url.searchParams.set('connection_id', connectionId);
  const res = NextResponse.redirect(url);
  res.cookies.set({
    name: STATE_COOKIE_NAME,
    value: '',
    path: '/',
    maxAge: 0,
    secure: true,
    httpOnly: true,
    sameSite: 'lax',
  });
  return res;
}

interface MeResponse {
  id?: string;
  name?: string;
  client_business_id?: string;
}

interface DebugTokenData {
  app_id?: string;
  type?: string;
  application?: string;
  data_access_expires_at?: number;
  expires_at?: number;
  is_valid?: boolean;
  issued_at?: number;
  scopes?: string[];
  granular_scopes?: Array<{ scope: string; target_ids?: string[] }>;
  user_id?: string;
}
interface DebugTokenResponse {
  data?: DebugTokenData;
  error?: { message?: string; code?: number; type?: string };
}

// Polish-31.0.97: expanded to the 5 scopes Meta App Review approves for
// an ad-launching integration. ads_read is implicit under ads_management
// but Meta's granular grants surface it independently; pages_show_list +
// pages_read_engagement enable the /me/accounts page-access-token path
// the launcher uses to attach a Page to video ads (required for Reels
// and in-stream placements). Checked on BOTH BISU and USER OAuth
// callbacks — missing any of these fails closed.
const REQUIRED_SCOPES: readonly string[] = [
  'ads_management',
  'ads_read',
  'business_management',
  'pages_show_list',
  'pages_read_engagement',
];

interface AdAccountItem {
  id: string;
  name: string;
  account_status?: number;
  currency?: string;
  timezone_name?: string;
  business?: { id?: string; name?: string } | null;
  tasks?: string[];
}

interface ActDirectResponse {
  id?: string;
  name?: string;
  account_status?: number;
  currency?: string;
  timezone_name?: string;
  error?: { message?: string; code?: number; type?: string };
}

interface MeAdAccountsListEntry {
  id?: string;
  name?: string;
  account_status?: number;
  currency?: string;
  timezone_name?: string;
  business?: { id?: string; name?: string } | null;
  tasks?: string[];
}

interface MeAdAccountsResponseShape {
  data?: MeAdAccountsListEntry[];
  error?: { message?: string; code?: number; type?: string };
}

/**
 * Polish-31.0.87 (FIX 3): revoke ONE specific connection row by its id.
 */
async function markConnectionRevoked(args: {
  connectionId: string;
  revokeReason: string;
}): Promise<void> {
  const db = getDb();
  const now = new Date();
  await db
    .update(schema.metaConnections)
    .set({
      status: 'revoked',
      revokedAt: now,
      revokeReason: args.revokeReason,
      lastValidAt: null,
    })
    .where(eq(schema.metaConnections.id, args.connectionId));
}

async function findExistingBisuConnection(
  userId: string,
  systemUserId: string | null | undefined,
): Promise<{ id: string } | null> {
  if (!systemUserId) return null;
  const db = getDb();
  const existing = await db.query.metaConnections.findFirst({
    where: and(
      eq(schema.metaConnections.userId, userId),
      eq(schema.metaConnections.connectionMethod, 'fb_login_business'),
      eq(schema.metaConnections.systemUserId, systemUserId),
      isNull(schema.metaConnections.deletedAt),
    ),
    columns: { id: true },
  });
  return existing ?? null;
}

/**
 * Polish-31.0.88: find the existing USER-OAuth row for (userId,
 * fbUserId). Mirrors findExistingBisuConnection but scoped to
 * `fb_login_user_oauth` so a repeat connect updates the same row
 * instead of creating duplicates, and never clobbers a BISU / BYOK /
 * manual sibling.
 */
async function findExistingUserOauthConnection(
  userId: string,
  fbUserId: string | null | undefined,
): Promise<{ id: string } | null> {
  if (!fbUserId) return null;
  const db = getDb();
  const existing = await db.query.metaConnections.findFirst({
    where: and(
      eq(schema.metaConnections.userId, userId),
      eq(schema.metaConnections.connectionMethod, 'fb_login_user_oauth'),
      eq(schema.metaConnections.fbUserId, fbUserId),
      isNull(schema.metaConnections.deletedAt),
    ),
    columns: { id: true },
  });
  return existing ?? null;
}

async function fetchAdAccountDirect(args: {
  userId: string;
  accountId: string;
  accessToken: string;
  appSecret: string;
}): Promise<AdAccountItem | null> {
  const { userId, accountId, accessToken, appSecret } = args;
  const proof = appsecretProof(accessToken, appSecret);
  try {
    const url = new URL(`${metaGraphBase()}/${accountId}`);
    url.searchParams.set('fields', 'id,name,account_status,currency,timezone_name');
    url.searchParams.set('access_token', accessToken);
    url.searchParams.set('appsecret_proof', proof);
    const res = await fetch(url.toString(), { cache: 'no-store' });
    const body = (await res.json().catch(() => ({}))) as ActDirectResponse;
    if (!res.ok || body.error || !body.id) {
      await logAuditEvent({
        userId,
        eventType: 'meta_fb_login_business_act_direct_failed',
        eventData: {
          ad_account_id: accountId,
          http_status: res.status,
          sanitized_response: sanitizeMetaResponse({
            http_status: res.status,
            error_code: body.error?.code ?? null,
            error_type: body.error?.type ?? null,
            error_message: body.error?.message ?? null,
          }),
        },
      });
      return null;
    }
    return {
      id: normalizeAdAccountId(body.id),
      name: body.name ?? body.id,
      account_status: body.account_status,
      currency: body.currency,
      timezone_name: body.timezone_name,
    };
  } catch (err) {
    await logAuditEvent({
      userId,
      eventType: 'meta_fb_login_business_act_direct_failed',
      eventData: {
        ad_account_id: accountId,
        fetch_error: sanitizeException(err),
      },
    });
    return null;
  }
}

/**
 * Polish-31.0.87 (FIX 6): /me/adaccounts with progressive field
 * expansion for BISU. Preserved verbatim in the Polish-31.0.88
 * refactor — the BISU behavior must stay bit-for-bit identical.
 */
async function fetchMeAdAccountsFallback(args: {
  userId: string;
  accessToken: string;
  appSecret: string;
}): Promise<AdAccountItem[] | null> {
  const { userId, accessToken, appSecret } = args;
  const proof = appsecretProof(accessToken, appSecret);

  const callWith = async (fields: string) => {
    const url = new URL(`${metaGraphBase()}/me/adaccounts`);
    url.searchParams.set('fields', fields);
    url.searchParams.set('limit', '100');
    url.searchParams.set('access_token', accessToken);
    url.searchParams.set('appsecret_proof', proof);
    const res = await fetch(url.toString(), { cache: 'no-store' });
    const body = (await res.json().catch(() => ({}))) as MeAdAccountsResponseShape;
    const ok = res.ok && !body.error && Array.isArray(body.data);
    return { ok, http_status: res.status, body };
  };

  const minimal = await callWith('id,name');
  if (!minimal.ok) {
    await logAuditEvent({
      userId,
      eventType: 'meta_fb_login_business_me_adaccounts_fallback_failed',
      eventData: {
        attempted_fields: 'id,name',
        sanitized_response: sanitizeMetaResponse({
          http_status: minimal.http_status,
          error_code: minimal.body.error?.code ?? null,
          error_type: minimal.body.error?.type ?? null,
          error_message: minimal.body.error?.message ?? null,
        }),
      },
    });
    return null;
  }

  const expansions = [
    'id,name,account_status',
    'id,name,account_status,currency',
    'id,name,account_status,currency,timezone_name',
    'id,name,account_status,currency,timezone_name,business{id,name}',
  ];
  let lastGood = minimal.body;
  for (const fields of expansions) {
    const next = await callWith(fields);
    if (!next.ok) {
      await logAuditEvent({
        userId,
        eventType: 'meta_fb_login_business_me_adaccounts_expansion_failed',
        eventData: {
          attempted_fields: fields,
          sanitized_response: sanitizeMetaResponse({
            http_status: next.http_status,
            error_code: next.body.error?.code ?? null,
            error_type: next.body.error?.type ?? null,
            error_message: next.body.error?.message ?? null,
          }),
        },
      });
      break;
    }
    lastGood = next.body;
  }

  const list = Array.isArray(lastGood.data) ? lastGood.data : [];
  const out: AdAccountItem[] = [];
  for (const entry of list) {
    if (!entry.id) continue;
    try {
      out.push({
        id: normalizeAdAccountId(entry.id),
        name: entry.name ?? entry.id,
        account_status: entry.account_status,
        currency: entry.currency,
        timezone_name: entry.timezone_name,
        business: entry.business ?? null,
        tasks: entry.tasks,
      });
    } catch {
      // Unparseable id — skip.
    }
  }
  return out;
}

/**
 * Polish-31.0.88: /me/adaccounts for the USER-OAuth path. Same
 * progressive-field expansion as the BISU helper, with its own
 * audit-event namespace so the two paths' logs stay distinguishable.
 */
async function fetchMeAdAccountsForUser(args: {
  userId: string;
  accessToken: string;
  appSecret: string;
}): Promise<AdAccountItem[] | null> {
  const { userId, accessToken, appSecret } = args;
  const proof = appsecretProof(accessToken, appSecret);

  const callWith = async (fields: string) => {
    const url = new URL(`${metaGraphBase()}/me/adaccounts`);
    url.searchParams.set('fields', fields);
    url.searchParams.set('limit', '100');
    url.searchParams.set('access_token', accessToken);
    url.searchParams.set('appsecret_proof', proof);
    const res = await fetch(url.toString(), { cache: 'no-store' });
    const body = (await res.json().catch(() => ({}))) as MeAdAccountsResponseShape;
    const ok = res.ok && !body.error && Array.isArray(body.data);
    return { ok, http_status: res.status, body };
  };

  const minimal = await callWith('id,name');
  if (!minimal.ok) {
    await logAuditEvent({
      userId,
      eventType: 'meta_fb_login_user_me_adaccounts_failed',
      eventData: {
        attempted_fields: 'id,name',
        sanitized_response: sanitizeMetaResponse({
          http_status: minimal.http_status,
          error_code: minimal.body.error?.code ?? null,
          error_type: minimal.body.error?.type ?? null,
          error_message: minimal.body.error?.message ?? null,
        }),
      },
    });
    return null;
  }

  const expansions = [
    'id,name,account_status',
    'id,name,account_status,currency',
    'id,name,account_status,currency,timezone_name',
    'id,name,account_status,currency,timezone_name,business{id,name}',
  ];
  let lastGood = minimal.body;
  for (const fields of expansions) {
    const next = await callWith(fields);
    if (!next.ok) {
      await logAuditEvent({
        userId,
        eventType: 'meta_fb_login_user_me_adaccounts_expansion_failed',
        eventData: {
          attempted_fields: fields,
          sanitized_response: sanitizeMetaResponse({
            http_status: next.http_status,
            error_code: next.body.error?.code ?? null,
            error_type: next.body.error?.type ?? null,
            error_message: next.body.error?.message ?? null,
          }),
        },
      });
      break;
    }
    lastGood = next.body;
  }

  const list = Array.isArray(lastGood.data) ? lastGood.data : [];
  const out: AdAccountItem[] = [];
  for (const entry of list) {
    if (!entry.id) continue;
    try {
      out.push({
        id: normalizeAdAccountId(entry.id),
        name: entry.name ?? entry.id,
        account_status: entry.account_status,
        currency: entry.currency,
        timezone_name: entry.timezone_name,
        business: entry.business ?? null,
        tasks: entry.tasks,
      });
    } catch {
      // Unparseable id — skip.
    }
  }
  return out;
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  const supabase = await getSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.redirect(new URL('/login', req.url));
  }

  const appId = process.env['META_APP_ID'];
  const appSecret = process.env['META_APP_SECRET'];
  if (!appId || !appSecret) {
    return errorRedirect(req, 'not_configured');
  }

  const url = req.nextUrl;
  const metaError = url.searchParams.get('error');
  if (metaError) {
    const reason = url.searchParams.get('error_reason') ?? metaError;
    await logAuditEvent({
      userId: user.id,
      eventType: 'meta_fb_login_denied',
      eventData: { meta_error: metaError, reason },
    });
    const code = reason === 'user_denied' ? 'denied' : `denied:${reason}`;
    return errorRedirect(req, code);
  }

  const stateFromMeta = url.searchParams.get('state');
  const stateFromCookie = req.cookies.get(STATE_COOKIE_NAME)?.value;
  if (!stateFromMeta || !stateFromCookie || stateFromMeta !== stateFromCookie) {
    return errorRedirect(req, 'invalid_state');
  }

  // Polish-31.0.88 (FIX 2): mode binding. The state value carries the
  // mode prefix the connect route chose. We decode it and branch on
  // that — never on the client-supplied query string.
  const decoded = decodeOauthState(stateFromMeta);
  if (!decoded) {
    await logAuditEvent({
      userId: user.id,
      eventType: 'meta_oauth_mode_mismatch',
      eventData: { reason: 'state_prefix_unrecognized' },
    });
    return errorRedirect(req, 'invalid_state');
  }
  const mode: MetaLoginMode = decoded.mode;
  const boundConfigId =
    mode === 'user' ? metaUserOauthConfigId() : metaFbLoginForBusinessConfigId();
  if (!boundConfigId) {
    await logAuditEvent({
      userId: user.id,
      eventType: 'meta_oauth_mode_mismatch',
      eventData: { mode, reason: 'config_id_unset' },
    });
    return errorRedirect(req, 'not_configured');
  }

  const db = getDb();

  // Prune anything older than 10 min on access.
  try {
    await db
      .delete(schema.metaOauthPendingStates)
      .where(lt(schema.metaOauthPendingStates.createdAt, sql`now() - interval '10 minutes'`));
  } catch {
    // Non-fatal.
  }

  const dbState = await db.query.metaOauthPendingStates.findFirst({
    where: eq(schema.metaOauthPendingStates.state, stateFromMeta),
    columns: { state: true, userId: true },
  });
  if (!dbState || dbState.userId !== user.id) {
    return errorRedirect(req, 'invalid_state');
  }
  await db
    .delete(schema.metaOauthPendingStates)
    .where(eq(schema.metaOauthPendingStates.state, stateFromMeta));

  const code = url.searchParams.get('code');
  if (!code) {
    return errorRedirect(req, 'no_code');
  }

  if (mode === 'user') {
    return handleUserCallback({ req, user, appId, appSecret, code });
  }
  return handleBisuCallback({ req, user, appId, appSecret, code });
}

interface CallbackCtx {
  req: NextRequest;
  user: { id: string };
  appId: string;
  appSecret: string;
  code: string;
}

/**
 * Polish-31.0.83 → Polish-31.0.87 BISU callback, extracted from the
 * top-level GET on Polish-31.0.88. Behavior is unchanged except the
 * final redirect now goes through the dedicated
 * /settings/connections/meta/select-accounts page so the user
 * explicitly picks which ad accounts the launcher may touch; the
 * `ad_account_ids` column stays empty until they submit the form.
 */
async function handleBisuCallback(ctx: CallbackCtx): Promise<NextResponse> {
  const { req, user, appId, appSecret, code } = ctx;
  const db = getDb();

  let accessToken: string;
  try {
    const tokenUrl = new URL(`${metaGraphBase()}/oauth/access_token`);
    tokenUrl.searchParams.set('client_id', appId);
    tokenUrl.searchParams.set('client_secret', appSecret);
    tokenUrl.searchParams.set('redirect_uri', metaRedirectUri());
    tokenUrl.searchParams.set('code', code);
    const res = await fetch(tokenUrl.toString(), { method: 'GET', cache: 'no-store' });
    const body = (await res.json().catch(() => ({}))) as {
      access_token?: string;
      error?: { message?: string };
    };
    if (!res.ok || !body.access_token) {
      await logAuditEvent({
        userId: user.id,
        eventType: 'meta_fb_login_business_code_exchange_failed',
        eventData: { http_status: res.status, meta_error: body.error?.message ?? null },
      });
      return errorRedirect(req, 'code_exchange_failed');
    }
    accessToken = body.access_token;
  } catch (err) {
    await logAuditEvent({
      userId: user.id,
      eventType: 'meta_fb_login_business_code_exchange_failed',
      eventData: { fetch_error: sanitizeException(err) },
    });
    return errorRedirect(req, 'network_error');
  }

  let debugData: DebugTokenData;
  try {
    const dtUrl = new URL(`${metaGraphBase()}/debug_token`);
    dtUrl.searchParams.set('input_token', accessToken);
    dtUrl.searchParams.set('access_token', `${appId}|${appSecret}`);
    const dtRes = await fetch(dtUrl.toString(), { method: 'GET', cache: 'no-store' });
    const dtBody = (await dtRes.json().catch(() => ({}))) as DebugTokenResponse;
    if (!dtRes.ok) {
      await logAuditEvent({
        userId: user.id,
        eventType: 'meta_fb_login_business_debug_token_failed',
        eventData: {
          http_status: dtRes.status,
          sanitized_body: sanitizeMetaResponse(dtBody),
        },
      });
      return errorRedirect(req, 'token_validation_failed');
    }
    debugData = dtBody.data ?? {};
  } catch (err) {
    await logAuditEvent({
      userId: user.id,
      eventType: 'meta_fb_login_business_debug_token_failed',
      eventData: { fetch_error: sanitizeException(err) },
    });
    return errorRedirect(req, 'token_validation_failed');
  }

  const grantedScopes = Array.isArray(debugData.scopes) ? debugData.scopes : [];
  const missingScopes = REQUIRED_SCOPES.filter((s) => !grantedScopes.includes(s));
  const granularScopes = Array.isArray(debugData.granular_scopes)
    ? debugData.granular_scopes.map((g) => ({
        scope: g.scope,
        target_ids: Array.isArray(g.target_ids) ? g.target_ids : [],
      }))
    : [];
  const granularScopesSummary = granularScopes.map((g) => ({
    scope: g.scope,
    target_count: g.target_ids.length,
  }));
  const granularScopeTargetsCount = granularScopes.reduce((n, g) => n + g.target_ids.length, 0);
  const appIdMatch = debugData.app_id === appId;

  await logAuditEvent({
    userId: user.id,
    eventType: 'meta_fb_login_business_debug_token_result',
    eventData: {
      granted_scopes: grantedScopes,
      missing_scopes: missingScopes,
      token_type: debugData.type ?? null,
      app_id_match: appIdMatch,
      is_valid: debugData.is_valid ?? false,
      expires_at: debugData.expires_at ?? null,
      data_access_expires_at: debugData.data_access_expires_at ?? null,
      granular_scope_targets_count: granularScopeTargetsCount,
      granular_scopes_summary: granularScopesSummary,
    },
  });

  if (debugData.is_valid !== true) {
    await logAuditEvent({
      userId: user.id,
      eventType: 'meta_fb_login_business_debug_token_failed',
      eventData: {
        reason: 'is_valid=false',
        sanitized_debug: sanitizeMetaResponse(debugData),
      },
    });
    const existing = await findExistingBisuConnection(user.id, debugData.user_id);
    if (existing) {
      await markConnectionRevoked({
        connectionId: existing.id,
        revokeReason: 'token_invalid',
      });
    }
    return errorRedirect(req, 'token_invalid');
  }

  if (debugData.app_id !== appId) {
    await logAuditEvent({
      userId: user.id,
      eventType: 'meta_fb_login_business_wrong_app_id',
      eventData: { received_app_id: debugData.app_id ?? null },
    });
    const existing = await findExistingBisuConnection(user.id, debugData.user_id);
    if (existing) {
      await markConnectionRevoked({
        connectionId: existing.id,
        revokeReason: 'wrong_app_id',
      });
    }
    return errorRedirect(req, 'wrong_app_id');
  }

  if (debugData.type !== 'SYSTEM_USER') {
    await logAuditEvent({
      userId: user.id,
      eventType: 'meta_fb_login_business_not_system_user',
      eventData: { received_type: debugData.type ?? null },
    });
  }

  const scopesInsufficient = missingScopes.length > 0;
  if (scopesInsufficient) {
    await logAuditEvent({
      userId: user.id,
      eventType: 'meta_fb_login_business_scopes_insufficient',
      eventData: {
        granted_scopes: grantedScopes,
        missing_scopes: missingScopes,
        token_type: debugData.type ?? null,
        app_id_match: appIdMatch,
        is_valid: debugData.is_valid ?? false,
        granular_scopes: granularScopesSummary,
      },
    });
    const existing = await findExistingBisuConnection(user.id, debugData.user_id);
    if (existing) {
      await markConnectionRevoked({
        connectionId: existing.id,
        revokeReason: 'scopes_insufficient',
      });
    }
    return redirectWith(req, {
      error: 'insufficient_permissions',
      missing: missingScopes.join(','),
    });
  }

  if (typeof debugData.expires_at === 'number' && debugData.expires_at !== 0) {
    await logAuditEvent({
      userId: user.id,
      eventType: 'meta_fb_login_business_expiring_token',
      eventData: { expires_at: debugData.expires_at },
    });
  }

  const proof = appsecretProof(accessToken, appSecret);
  let meData: MeResponse = {};
  try {
    const meUrl = new URL(`${metaGraphBase()}/me`);
    meUrl.searchParams.set('fields', 'id,name,client_business_id');
    meUrl.searchParams.set('access_token', accessToken);
    meUrl.searchParams.set('appsecret_proof', proof);
    const meRes = await fetch(meUrl.toString(), { cache: 'no-store' });
    meData = (await meRes.json().catch(() => ({}))) as MeResponse;
    if (!meRes.ok || !meData.id) {
      await logAuditEvent({
        userId: user.id,
        eventType: 'meta_fb_login_business_me_failed',
        eventData: { http_status: meRes.status },
      });
      return errorRedirect(req, 'me_failed');
    }
  } catch (err) {
    await logAuditEvent({
      userId: user.id,
      eventType: 'meta_fb_login_business_metadata_failed',
      eventData: { fetch_error: sanitizeException(err) },
    });
    return errorRedirect(req, 'metadata_failed');
  }

  const adsManagementTargets =
    granularScopes.find((g) => g.scope === 'ads_management')?.target_ids ?? [];
  const adsReadTargets = granularScopes.find((g) => g.scope === 'ads_read')?.target_ids ?? [];
  const targetAccountIds: string[] = [];
  const seen = new Set<string>();
  for (const raw of [...adsManagementTargets, ...adsReadTargets]) {
    try {
      const normalized = normalizeAdAccountId(raw);
      if (!seen.has(normalized)) {
        seen.add(normalized);
        targetAccountIds.push(normalized);
      }
    } catch {
      // Skip unparseable ids.
    }
  }

  let adAccounts: AdAccountItem[] = [];
  let discoveryPath: 'granular_scopes' | 'me_adaccounts_fallback' | 'none' = 'none';
  let allDirectFailed = false;

  if (targetAccountIds.length > 0) {
    discoveryPath = 'granular_scopes';
    const results = await Promise.all(
      targetAccountIds.map((id) =>
        fetchAdAccountDirect({ userId: user.id, accountId: id, accessToken, appSecret }),
      ),
    );
    const successes = results.filter((r): r is AdAccountItem => r !== null);
    if (successes.length === 0) {
      allDirectFailed = true;
    } else {
      adAccounts = successes;
    }
  } else {
    await logAuditEvent({
      userId: user.id,
      eventType: 'meta_fb_login_business_discovery_fallback',
      eventData: { reason: 'granular_scopes_empty' },
    });
    const fallback = await fetchMeAdAccountsFallback({
      userId: user.id,
      accessToken,
      appSecret,
    });
    if (fallback !== null) {
      discoveryPath = 'me_adaccounts_fallback';
      adAccounts = fallback;
    }
  }

  const encrypted = await encryptSecret(accessToken);
  const now = new Date();

  const existing = await findExistingBisuConnection(user.id, debugData.user_id);

  const scopesSnapshot = {
    scopes: grantedScopes,
    granular_scopes: granularScopes,
    token_type: debugData.type ?? 'UNKNOWN',
    app_id: debugData.app_id ?? appId,
    debug_token_at: new Date().toISOString(),
  };

  const noAdAccountsGranted = discoveryPath === 'granular_scopes' && targetAccountIds.length === 0;
  const noAccessibleAdAccounts = discoveryPath === 'granular_scopes' && allDirectFailed;
  const noAdAccountsAtAll = discoveryPath === 'me_adaccounts_fallback' && adAccounts.length === 0;
  const shouldRevoke = noAdAccountsGranted || noAccessibleAdAccounts || noAdAccountsAtAll;
  const revokeReason: string | null = noAccessibleAdAccounts
    ? 'no_accessible_ad_accounts'
    : noAdAccountsGranted || noAdAccountsAtAll
      ? 'no_ad_accounts_granted'
      : null;

  const commonCols = {
    accessTokenEncrypted: encrypted,
    fbUserId: debugData.user_id ?? meData.id ?? null,
    systemUserId: debugData.user_id ?? meData.id ?? null,
    clientBusinessId: meData.client_business_id ?? null,
    scopesJson: scopesSnapshot,
    adAccountsJson: adAccounts,
    connectionMethod: 'fb_login_business' as const,
    status: (shouldRevoke ? 'revoked' : 'pending') as 'revoked' | 'pending',
    tokenExpiresAt: null,
    lastVerifiedAt: now,
    lastValidAt: shouldRevoke ? null : now,
    revokedAt: shouldRevoke ? now : null,
    revokeReason,
  };

  let connectionId: string;
  if (existing) {
    await db
      .update(schema.metaConnections)
      .set(commonCols)
      .where(eq(schema.metaConnections.id, existing.id));
    connectionId = existing.id;
  } else {
    const inserted = await db
      .insert(schema.metaConnections)
      .values({ userId: user.id, ...commonCols })
      .returning({ id: schema.metaConnections.id });
    connectionId = inserted[0]?.id ?? '';
  }

  await logAuditEvent({
    userId: user.id,
    eventType: shouldRevoke
      ? 'meta_fb_login_business_no_ad_accounts'
      : 'meta_fb_login_business_connected',
    eventData: {
      fb_user_id: debugData.user_id ?? meData.id ?? null,
      client_business_id: meData.client_business_id ?? null,
      ad_account_count: adAccounts.length,
      granted_scopes: grantedScopes,
      missing_scopes: missingScopes,
      token_type: debugData.type ?? null,
      discovery_path: discoveryPath,
      revoke_reason: revokeReason,
    },
  });

  if (shouldRevoke) {
    return redirectWith(req, { error: 'no_ad_accounts' });
  }

  // Polish-31.0.88 (FIX 4): both modes route through the dedicated
  // selection page so `ad_account_ids` is never auto-populated. The
  // user explicitly picks which accounts the launcher may touch.
  if (connectionId) {
    return redirectToSelection(req, connectionId);
  }
  return redirectWith(req, { connected: '1' });
}

/**
 * Polish-31.0.89: USER-OAuth callback. Fail-closed on ANY long-lived
 * revalidation issue — the short-lived fallback that 31.0.88 had is
 * gone. The only token we persist as a successful connection is the
 * long-lived one whose /debug_token revalidation passes every gate:
 *   - fb_exchange_token HTTP 2xx + access_token present
 *   - expires_in in (0, 70 days]
 *   - re-verification /debug_token HTTP 2xx + data present
 *   - is_valid === true
 *   - app_id === META_APP_ID
 *   - type === 'USER'
 *   - scopes include all REQUIRED_SCOPES
 *   - user_id matches the short-lived verification's user_id
 *   - expires_at in (now, now + 70 days]
 *
 * Any single miss: audit a specific `revoke_reason`, revoke the
 * existing user-oauth row (if any) with that reason, and redirect
 * with a matching ?error= code. No row is ever upserted as a
 * successful connection from a short-lived token.
 *
 * tokenExpiresAt is sourced from the revalidation response (the
 * authoritative Meta expiry); a >5 min divergence from the
 * fb_exchange_token-derived expiry is audited but does not fail the
 * callback.
 *
 * Also: allowlist is rechecked at the top (closes the race where an
 * operator removes a user from META_USER_OAUTH_ALLOWLIST between the
 * /connect redirect and the /callback return).
 */
const SEVENTY_DAYS_SEC = 70 * 24 * 60 * 60; // 6,048,000

async function handleUserCallback(ctx: CallbackCtx): Promise<NextResponse> {
  const { req, user, appId, appSecret, code } = ctx;
  const db = getDb();

  // Polish-31.0.89 (FIX 3): re-read allowlist from env (not cached).
  // If an operator removed this user between the connect redirect and
  // the callback, fail closed BEFORE exchanging the code. The code is
  // single-use and expires in 10 min — not exchanging it just lets it
  // rot, which is the desired behavior.
  if (!isUserIdInMetaUserOauthAllowlist(user.id)) {
    await logAuditEvent({
      userId: user.id,
      eventType: 'meta_user_oauth_allowlist_revoked_during_callback',
      eventData: {},
    });
    const existing = await findExistingUserOauthConnection(user.id, null);
    if (existing) {
      await markConnectionRevoked({
        connectionId: existing.id,
        revokeReason: 'allowlist_revoked_during_callback',
      });
    }
    return errorRedirect(req, 'unauthorized_mode');
  }

  // 1. Exchange code → short-lived USER token.
  let shortLivedToken: string;
  try {
    const tokenUrl = new URL(`${metaGraphBase()}/oauth/access_token`);
    tokenUrl.searchParams.set('client_id', appId);
    tokenUrl.searchParams.set('client_secret', appSecret);
    tokenUrl.searchParams.set('redirect_uri', metaRedirectUri());
    tokenUrl.searchParams.set('code', code);
    const res = await fetch(tokenUrl.toString(), { method: 'GET', cache: 'no-store' });
    const body = (await res.json().catch(() => ({}))) as {
      access_token?: string;
      error?: { message?: string };
    };
    if (!res.ok || !body.access_token) {
      await logAuditEvent({
        userId: user.id,
        eventType: 'meta_fb_login_user_code_exchange_failed',
        eventData: { http_status: res.status, meta_error: body.error?.message ?? null },
      });
      return errorRedirect(req, 'code_exchange_failed');
    }
    shortLivedToken = body.access_token;
  } catch (err) {
    await logAuditEvent({
      userId: user.id,
      eventType: 'meta_fb_login_user_code_exchange_failed',
      eventData: { fetch_error: sanitizeException(err) },
    });
    return errorRedirect(req, 'network_error');
  }

  // 2. /debug_token on the short-lived token.
  let debugData: DebugTokenData;
  try {
    const dtUrl = new URL(`${metaGraphBase()}/debug_token`);
    dtUrl.searchParams.set('input_token', shortLivedToken);
    dtUrl.searchParams.set('access_token', `${appId}|${appSecret}`);
    const dtRes = await fetch(dtUrl.toString(), { method: 'GET', cache: 'no-store' });
    const dtBody = (await dtRes.json().catch(() => ({}))) as DebugTokenResponse;
    if (!dtRes.ok) {
      await logAuditEvent({
        userId: user.id,
        eventType: 'meta_fb_login_user_debug_token_failed',
        eventData: {
          http_status: dtRes.status,
          sanitized_body: sanitizeMetaResponse(dtBody),
        },
      });
      return errorRedirect(req, 'token_validation_failed');
    }
    debugData = dtBody.data ?? {};
  } catch (err) {
    await logAuditEvent({
      userId: user.id,
      eventType: 'meta_fb_login_user_debug_token_failed',
      eventData: { fetch_error: sanitizeException(err) },
    });
    return errorRedirect(req, 'token_validation_failed');
  }

  const grantedScopes = Array.isArray(debugData.scopes) ? debugData.scopes : [];
  const missingScopes = REQUIRED_SCOPES.filter((s) => !grantedScopes.includes(s));
  const appIdMatch = debugData.app_id === appId;
  const shortLivedExpiresAt = typeof debugData.expires_at === 'number' ? debugData.expires_at : 0;
  // Captured from short-lived /debug_token for the identity-match
  // gate against the long-lived revalidation user_id.
  const initialUserId = debugData.user_id ?? null;

  await logAuditEvent({
    userId: user.id,
    eventType: 'meta_fb_login_user_debug_token_result',
    eventData: {
      granted_scopes: grantedScopes,
      missing_scopes: missingScopes,
      token_type: debugData.type ?? null,
      app_id_match: appIdMatch,
      is_valid: debugData.is_valid ?? false,
      expires_at: shortLivedExpiresAt || null,
      data_access_expires_at: debugData.data_access_expires_at ?? null,
    },
  });

  if (debugData.is_valid !== true) {
    await logAuditEvent({
      userId: user.id,
      eventType: 'meta_fb_login_user_debug_token_failed',
      eventData: {
        reason: 'is_valid=false',
        sanitized_debug: sanitizeMetaResponse(debugData),
      },
    });
    const existing = await findExistingUserOauthConnection(user.id, debugData.user_id);
    if (existing) {
      await markConnectionRevoked({ connectionId: existing.id, revokeReason: 'token_invalid' });
    }
    return errorRedirect(req, 'token_invalid');
  }

  if (!appIdMatch) {
    await logAuditEvent({
      userId: user.id,
      eventType: 'meta_fb_login_user_wrong_app_id',
      eventData: { received_app_id: debugData.app_id ?? null },
    });
    const existing = await findExistingUserOauthConnection(user.id, debugData.user_id);
    if (existing) {
      await markConnectionRevoked({ connectionId: existing.id, revokeReason: 'wrong_app_id' });
    }
    return errorRedirect(req, 'wrong_app_id');
  }

  // USER flow should return a USER-type token; warn-only mismatch
  // (SYSTEM_USER / APP would be surprising but the scopes gate is
  // the hard guard below).
  if (debugData.type !== 'USER') {
    await logAuditEvent({
      userId: user.id,
      eventType: 'meta_fb_login_user_unexpected_type',
      eventData: { received_type: debugData.type ?? null },
    });
  }

  if (missingScopes.length > 0) {
    await logAuditEvent({
      userId: user.id,
      eventType: 'meta_fb_login_user_scopes_insufficient',
      eventData: {
        granted_scopes: grantedScopes,
        missing_scopes: missingScopes,
        token_type: debugData.type ?? null,
      },
    });
    const existing = await findExistingUserOauthConnection(user.id, debugData.user_id);
    if (existing) {
      await markConnectionRevoked({
        connectionId: existing.id,
        revokeReason: 'scopes_insufficient',
      });
    }
    return redirectWith(req, {
      error: 'insufficient_permissions',
      missing: missingScopes.join(','),
    });
  }

  // 3. Short-lived → long-lived exchange (fb_exchange_token).
  //
  // Polish-31.0.89 (FIX 1): fail closed on ANY exchange issue — no
  // short-lived fallback. We only persist a successful connection
  // when we have a long-lived token whose revalidation passes every
  // gate below.
  const failClosed = async (
    revokeReason: string,
    errorCode: string,
    eventType: string,
    eventData: Record<string, unknown>,
  ): Promise<NextResponse> => {
    await logAuditEvent({ userId: user.id, eventType, eventData });
    const existing = await findExistingUserOauthConnection(user.id, initialUserId);
    if (existing) {
      await markConnectionRevoked({ connectionId: existing.id, revokeReason });
    }
    return errorRedirect(req, errorCode);
  };

  let accessToken: string;
  let longLivedExpiresInSec: number;
  try {
    const exchangeUrl = new URL(`${metaGraphBase()}/oauth/access_token`);
    exchangeUrl.searchParams.set('grant_type', 'fb_exchange_token');
    exchangeUrl.searchParams.set('client_id', appId);
    exchangeUrl.searchParams.set('client_secret', appSecret);
    exchangeUrl.searchParams.set('fb_exchange_token', shortLivedToken);
    const exRes = await fetch(exchangeUrl.toString(), { method: 'GET', cache: 'no-store' });
    const exBody = (await exRes.json().catch(() => ({}))) as {
      access_token?: string;
      token_type?: string;
      expires_in?: number;
      error?: { message?: string; code?: number };
    };
    if (!exRes.ok || !exBody.access_token) {
      return failClosed(
        'long_lived_exchange_failed',
        'long_lived_exchange_failed',
        'meta_fb_login_user_long_lived_exchange_failed',
        {
          http_status: exRes.status,
          sanitized_response: sanitizeMetaResponse({
            http_status: exRes.status,
            error_code: exBody.error?.code ?? null,
            error_message: exBody.error?.message ?? null,
          }),
        },
      );
    }
    const rawExpiresIn = typeof exBody.expires_in === 'number' ? exBody.expires_in : NaN;
    if (!Number.isFinite(rawExpiresIn) || rawExpiresIn <= 0 || rawExpiresIn > SEVENTY_DAYS_SEC) {
      return failClosed(
        'token_expiry_invalid',
        'token_expiry_invalid',
        'meta_fb_login_user_token_expiry_invalid',
        {
          expires_in: Number.isFinite(rawExpiresIn) ? rawExpiresIn : null,
          seventy_days_sec: SEVENTY_DAYS_SEC,
        },
      );
    }
    accessToken = exBody.access_token;
    longLivedExpiresInSec = rawExpiresIn;
  } catch (err) {
    return failClosed(
      'long_lived_exchange_failed',
      'long_lived_exchange_failed',
      'meta_fb_login_user_long_lived_exchange_failed',
      { fetch_error: sanitizeException(err) },
    );
  }

  // 4. Revalidate the long-lived token via /debug_token. EVERY gate
  //    below must pass; otherwise fail closed.
  let longLivedDebug: DebugTokenData;
  try {
    const dtUrl = new URL(`${metaGraphBase()}/debug_token`);
    dtUrl.searchParams.set('input_token', accessToken);
    dtUrl.searchParams.set('access_token', `${appId}|${appSecret}`);
    const dtRes = await fetch(dtUrl.toString(), { method: 'GET', cache: 'no-store' });
    const dtBody = (await dtRes.json().catch(() => ({}))) as DebugTokenResponse;
    if (!dtRes.ok || !dtBody.data) {
      return failClosed(
        'revalidation_fetch_failed',
        'revalidation_fetch_failed',
        'meta_fb_login_user_long_lived_reverify_failed',
        {
          http_status: dtRes.status,
          sanitized_body: sanitizeMetaResponse(dtBody),
        },
      );
    }
    longLivedDebug = dtBody.data;
  } catch (err) {
    return failClosed(
      'revalidation_fetch_failed',
      'revalidation_fetch_failed',
      'meta_fb_login_user_long_lived_reverify_failed',
      { fetch_error: sanitizeException(err) },
    );
  }

  if (longLivedDebug.is_valid !== true) {
    return failClosed(
      'revalidation_invalid',
      'revalidation_invalid',
      'meta_fb_login_user_long_lived_reverify_invalid',
      { sanitized_debug: sanitizeMetaResponse(longLivedDebug) },
    );
  }

  if (longLivedDebug.app_id !== appId) {
    return failClosed(
      'revalidation_wrong_app_id',
      'revalidation_wrong_app_id',
      'meta_fb_login_user_long_lived_reverify_wrong_app_id',
      { received_app_id: longLivedDebug.app_id ?? null },
    );
  }

  if (longLivedDebug.type !== 'USER') {
    return failClosed(
      'revalidation_wrong_token_type',
      'revalidation_wrong_token_type',
      'meta_fb_login_user_long_lived_reverify_wrong_type',
      { received_type: longLivedDebug.type ?? null },
    );
  }

  const longScopes = Array.isArray(longLivedDebug.scopes) ? longLivedDebug.scopes : [];
  const longMissing = REQUIRED_SCOPES.filter((s) => !longScopes.includes(s));
  if (longMissing.length > 0) {
    return failClosed(
      'revalidation_scopes_insufficient',
      'revalidation_scopes_insufficient',
      'meta_fb_login_user_long_lived_reverify_scopes_insufficient',
      { long_lived_scopes: longScopes, long_lived_missing: longMissing },
    );
  }

  if (!initialUserId || !longLivedDebug.user_id || longLivedDebug.user_id !== initialUserId) {
    return failClosed(
      'identity_mismatch',
      'identity_mismatch',
      'meta_fb_login_user_long_lived_reverify_identity_mismatch',
      {
        initial_user_id_present: !!initialUserId,
        long_lived_user_id_present: !!longLivedDebug.user_id,
      },
    );
  }

  const longLivedExpiresAt =
    typeof longLivedDebug.expires_at === 'number' ? longLivedDebug.expires_at : 0;
  const nowSec = Math.floor(Date.now() / 1000);
  if (
    longLivedExpiresAt <= 0 ||
    longLivedExpiresAt <= nowSec ||
    longLivedExpiresAt > nowSec + SEVENTY_DAYS_SEC
  ) {
    return failClosed(
      'revalidation_expiry_invalid',
      'revalidation_expiry_invalid',
      'meta_fb_login_user_long_lived_reverify_expiry_invalid',
      {
        expires_at: longLivedDebug.expires_at ?? null,
        now_sec: nowSec,
        seventy_days_sec: SEVENTY_DAYS_SEC,
      },
    );
  }

  // Authoritative tokenExpiresAt comes from the revalidation
  // response, not from the fb_exchange_token expires_in (which can
  // disagree by seconds due to clock drift). A >5 min divergence is
  // audited but does NOT fail the callback.
  const computedFromExchange = nowSec + longLivedExpiresInSec;
  if (Math.abs(longLivedExpiresAt - computedFromExchange) > 300) {
    await logAuditEvent({
      userId: user.id,
      eventType: 'meta_fb_login_user_expiry_divergence',
      eventData: {
        debug_token_expires_at: longLivedExpiresAt,
        computed_from_expires_in: computedFromExchange,
        delta_sec: longLivedExpiresAt - computedFromExchange,
      },
    });
  }
  const tokenExpiresAt: Date = new Date(longLivedExpiresAt * 1000);

  // 5. /me — identity.
  const proof = appsecretProof(accessToken, appSecret);
  let meData: MeResponse = {};
  try {
    const meUrl = new URL(`${metaGraphBase()}/me`);
    meUrl.searchParams.set('fields', 'id,name');
    meUrl.searchParams.set('access_token', accessToken);
    meUrl.searchParams.set('appsecret_proof', proof);
    const meRes = await fetch(meUrl.toString(), { cache: 'no-store' });
    meData = (await meRes.json().catch(() => ({}))) as MeResponse;
    if (!meRes.ok || !meData.id) {
      await logAuditEvent({
        userId: user.id,
        eventType: 'meta_fb_login_user_me_failed',
        eventData: { http_status: meRes.status },
      });
      return errorRedirect(req, 'me_failed');
    }
  } catch (err) {
    await logAuditEvent({
      userId: user.id,
      eventType: 'meta_fb_login_user_metadata_failed',
      eventData: { fetch_error: sanitizeException(err) },
    });
    return errorRedirect(req, 'metadata_failed');
  }

  // 6. /me/adaccounts — USER tokens have this endpoint working.
  //    Uses the same progressive-expansion fallback helper the BISU
  //    path uses, with its own audit event prefix.
  const adAccounts =
    (await fetchMeAdAccountsForUser({
      userId: user.id,
      accessToken,
      appSecret,
    })) ?? [];

  const encrypted = await encryptSecret(accessToken);
  const now = new Date();

  const existing = await findExistingUserOauthConnection(
    user.id,
    longLivedDebug.user_id ?? meData.id,
  );

  // Polish-31.0.89: snapshot the LONG-LIVED revalidation data, which
  // is the token we persist. The short-lived debug_token was just a
  // stepping stone and never reaches the DB.
  const scopesSnapshot = {
    scopes: longScopes,
    granular_scopes: [] as Array<{ scope: string; target_ids: string[] }>,
    token_type: longLivedDebug.type ?? 'USER',
    app_id: longLivedDebug.app_id ?? appId,
    debug_token_at: new Date().toISOString(),
  };

  const noAdAccounts = adAccounts.length === 0;
  const commonCols = {
    accessTokenEncrypted: encrypted,
    // Polish-31.0.88 identity disambiguation: USER rows write the
    // human FB user id to fbUserId; systemUserId stays null to avoid
    // the BISU-overload ambiguity.
    fbUserId: longLivedDebug.user_id ?? meData.id ?? null,
    systemUserId: null,
    clientBusinessId: null,
    scopesJson: scopesSnapshot,
    adAccountsJson: adAccounts,
    connectionMethod: 'fb_login_user_oauth' as const,
    status: (noAdAccounts ? 'revoked' : 'pending') as 'revoked' | 'pending',
    tokenExpiresAt,
    lastVerifiedAt: now,
    lastValidAt: noAdAccounts ? null : now,
    revokedAt: noAdAccounts ? now : null,
    revokeReason: noAdAccounts ? 'no_accessible_ad_accounts' : null,
  };

  let connectionId: string;
  if (existing) {
    await db
      .update(schema.metaConnections)
      .set(commonCols)
      .where(eq(schema.metaConnections.id, existing.id));
    connectionId = existing.id;
  } else {
    const inserted = await db
      .insert(schema.metaConnections)
      .values({ userId: user.id, ...commonCols })
      .returning({ id: schema.metaConnections.id });
    connectionId = inserted[0]?.id ?? '';
  }

  await logAuditEvent({
    userId: user.id,
    eventType: noAdAccounts ? 'meta_fb_login_user_no_ad_accounts' : 'meta_fb_login_user_connected',
    eventData: {
      fb_user_id: longLivedDebug.user_id ?? meData.id ?? null,
      ad_account_count: adAccounts.length,
      granted_scopes: longScopes,
      missing_scopes: longMissing,
      token_type: longLivedDebug.type ?? null,
      token_expires_at: tokenExpiresAt.toISOString(),
    },
  });

  if (noAdAccounts) {
    return redirectWith(req, { error: 'no_ad_accounts' });
  }

  if (connectionId) {
    return redirectToSelection(req, connectionId);
  }
  return redirectWith(req, { connected: '1' });
}
