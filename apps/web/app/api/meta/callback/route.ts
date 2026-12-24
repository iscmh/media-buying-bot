import { and, eq, isNull, lt, sql } from 'drizzle-orm';
import { NextResponse, type NextRequest } from 'next/server';
import { encryptSecret, getDb, logAuditEvent, schema } from '@mbb/db';
import { metaGraphBase, metaRedirectUri } from '@mbb/shared';
import { appsecretProof } from '@/lib/meta/signed-request';
import { sanitizeMetaResponse } from '@/lib/meta/sanitize-response';
import { normalizeAdAccountId } from '@/lib/meta/account-id';
import { getSupabaseServerClient } from '@/lib/supabase/server';

/**
 * Polish-31.0.87: FB Login for Business callback.
 *
 * Verifies state (DB + cookie), exchanges code → BISU access token,
 * introspects the token via /v27.0/debug_token (NOT /me/permissions —
 * see below), fetches ad accounts, persists the encrypted token, and
 * redirects to the Settings UI.
 *
 * Polish-31.0.87 FIXES:
 *   1. Short-circuit on scopes_insufficient — never call /me/adaccounts
 *      when required scopes are missing. Redirect with the actionable
 *      error right after the debug_token check.
 *   2. Diagnostic audit event `meta_fb_login_business_debug_token_result`
 *      fires BEFORE any downstream Graph call. Safe fields only —
 *      never logs the token, the appsecret_proof, or the raw body.
 *   3. markConnectionRevoked now takes a specific connectionId. It can
 *      no longer revoke every row for a userId — a BISU OAuth failure
 *      will NEVER touch the user's BYOK row.
 *   4. The callback upsert matches on the full identity triple
 *      (user_id, connection_method='fb_login_business', system_user_id).
 *      It can never clobber a BYOK row or a sibling BISU row.
 *   5. Primary BISU asset discovery reads the delegated ad accounts
 *      from granular_scopes[ads_management|ads_read].target_ids and
 *      fetches each /act_{id} directly. Avoids /me/adaccounts's known-
 *      flaky state in app-review-pending apps.
 *   6. Fallback: /me/adaccounts with minimal fields first, then
 *      progressive expansion. Only when granular_scopes is missing/
 *      empty. Never crashes the callback; logs what succeeded.
 *   7. All ad account IDs flow through normalizeAdAccountId so the
 *      'act_' prefix inconsistency across Meta endpoints is absorbed.
 *
 * Why /debug_token and not /me/permissions
 * ----------------------------------------
 * /me/permissions returns the per-user granted permission list for a
 * standard USER token. For a Business Integration System User (BISU)
 * token issued by FB Login for Business, scopes are determined by the
 * server-side Configuration (config_id) rather than per-user consent
 * — /me/permissions on a BISU typically returns just `public_profile`
 * even when the real granted scopes are ads_management etc.
 *
 * The correct introspection endpoint is `/v27.0/debug_token`, called
 * server-to-server with an "app access token" (`{APP_ID}|{APP_SECRET}`)
 * in the `access_token` param and the BISU token in `input_token`.
 *
 * Non-expiring BISU tokens — no short-lived → long-lived exchange is
 * needed.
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

interface MeResponse {
  id?: string;
  name?: string;
  // On a BISU token, Meta returns the scoped business via this field.
  client_business_id?: string;
}

// Shape of the /debug_token response body we care about.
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

// Polish-31.0.86: scopes the user MUST grant for the app to function.
// If any is missing we short-circuit with `scopes_insufficient` BEFORE
// touching /me/adaccounts.
const REQUIRED_SCOPES: readonly string[] = ['ads_management', 'business_management'];

// Shape persisted to meta_connections.ad_accounts_json.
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
 * The pre-0.87 signature took a userId and swept every active row for
 * that user, which would nuke a BYOK row sitting alongside a failed
 * BISU attempt. Callers that have no existing row to revoke (brand-new
 * OAuth attempts) must skip this helper entirely — there is nothing to
 * revoke, just audit-log and redirect.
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

/**
 * Polish-31.0.87 (FIX 4): find the existing BISU row for the (userId,
 * app_id, system_user_id) identity. Returns null when this is a brand-
 * new attempt (no prior row). systemUserId null/undefined also returns
 * null — we never match purely on userId.
 */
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
 * Polish-31.0.87 (FIX 5): fetch one /act_{id} directly. Returns the
 * normalized AdAccountItem on success, or null on any failure
 * (non-2xx, body.error, missing id). Sanitized diagnostics are logged
 * per failure; the caller decides what to do on all-fail.
 */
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
        fetch_error: err instanceof Error ? err.message : String(err),
      },
    });
    return null;
  }
}

/**
 * Polish-31.0.87 (FIX 6): /me/adaccounts with progressive field
 * expansion. Minimal `id,name` first; if that fails we give up. If it
 * succeeds, try adding `account_status`, then `currency`, then
 * `timezone_name`, then `business{id,name}`. The expansion that first
 * fails is logged and we fall back to the last-good field set.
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

  // Minimal probe.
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

  // Progressive expansion. On the first failure, we keep lastGood.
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
      eventType: 'meta_fb_login_business_denied',
      eventData: { meta_error: metaError, reason },
    });
    const code = reason === 'user_denied' ? 'denied' : `denied:${reason}`;
    return errorRedirect(req, code);
  }

  // State verification: DB row + cookie must both match.
  const stateFromMeta = url.searchParams.get('state');
  const stateFromCookie = req.cookies.get(STATE_COOKIE_NAME)?.value;
  if (!stateFromMeta || !stateFromCookie || stateFromMeta !== stateFromCookie) {
    return errorRedirect(req, 'invalid_state');
  }

  const db = getDb();

  // Prune anything older than 10 min on access.
  try {
    await db
      .delete(schema.metaOauthPendingStates)
      .where(lt(schema.metaOauthPendingStates.createdAt, sql`now() - interval '10 minutes'`));
  } catch {
    // Non-fatal — the verification below is still authoritative.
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

  // Exchange code → BISU token (server-to-server).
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
      eventData: { fetch_error: err instanceof Error ? err.message : String(err) },
    });
    return errorRedirect(req, 'network_error');
  }

  // Polish-31.0.86: /debug_token introspection.
  //
  // IMPORTANT — `access_token` here is the "app access token" format
  // `{META_APP_ID}|{META_APP_SECRET}` (literal `|` between the two).
  // This is the ONLY place in the codebase that should ever construct
  // that string. Never log it, never put it in a user-facing response.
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
      // No existing row to revoke — this attempt never got far enough
      // to persist a row for this (user, system_user_id). Audit only.
      return errorRedirect(req, 'token_validation_failed');
    }
    debugData = dtBody.data ?? {};
  } catch (err) {
    await logAuditEvent({
      userId: user.id,
      eventType: 'meta_fb_login_business_debug_token_failed',
      eventData: { fetch_error: err instanceof Error ? err.message : String(err) },
    });
    return errorRedirect(req, 'token_validation_failed');
  }

  // Polish-31.0.87 (FIX 2): record safe debug_token diagnostics BEFORE
  // any downstream call. Never logs the input_token, the
  // appsecret_proof, the META_APP_SECRET, or the raw body.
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

  // Check 2: is_valid.
  if (debugData.is_valid !== true) {
    await logAuditEvent({
      userId: user.id,
      eventType: 'meta_fb_login_business_debug_token_failed',
      eventData: {
        reason: 'is_valid=false',
        sanitized_debug: sanitizeMetaResponse(debugData),
      },
    });
    // Polish-31.0.87 (FIX 3): only revoke if there's an existing row
    // for this (user, system_user_id). A brand-new attempt that fails
    // is_valid has no row yet — audit-log only.
    const existing = await findExistingBisuConnection(user.id, debugData.user_id);
    if (existing) {
      await markConnectionRevoked({
        connectionId: existing.id,
        revokeReason: 'token_invalid',
      });
    }
    return errorRedirect(req, 'token_invalid');
  }

  // Check 3 (security-critical): app_id must match ours.
  if (debugData.app_id !== appId) {
    await logAuditEvent({
      userId: user.id,
      eventType: 'meta_fb_login_business_wrong_app_id',
      eventData: {
        received_app_id: debugData.app_id ?? null,
      },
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

  // Check 4: non-blocking warning if type !== SYSTEM_USER.
  if (debugData.type !== 'SYSTEM_USER') {
    await logAuditEvent({
      userId: user.id,
      eventType: 'meta_fb_login_business_not_system_user',
      eventData: { received_type: debugData.type ?? null },
    });
  }

  // Polish-31.0.87 (FIX 1): short-circuit on scopes_insufficient. Do
  // NOT call /me/adaccounts or /act_{id} when required scopes are
  // missing. Revoke the specific BISU row if one exists; otherwise
  // just audit-log and redirect.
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

  // Check 7 (non-blocking): BISU tokens should have expires_at = 0.
  if (typeof debugData.expires_at === 'number' && debugData.expires_at !== 0) {
    await logAuditEvent({
      userId: user.id,
      eventType: 'meta_fb_login_business_expiring_token',
      eventData: { expires_at: debugData.expires_at },
    });
  }

  // Fetch /me — identity only. The BISU user_id is debugData.user_id;
  // /me adds the human-readable name + client_business_id.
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
      eventData: { fetch_error: err instanceof Error ? err.message : String(err) },
    });
    return errorRedirect(req, 'metadata_failed');
  }

  // Polish-31.0.87 (FIX 5): primary BISU asset discovery via
  // granular_scopes + /act_{id} direct. Build the union of
  // ads_management + ads_read target_ids, normalize them, then fetch
  // each one directly.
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
    // Polish-31.0.87 (FIX 6): granular_scopes missing/empty — fall
    // back to /me/adaccounts with progressive field expansion.
    await logAuditEvent({
      userId: user.id,
      eventType: 'meta_fb_login_business_discovery_fallback',
      eventData: {
        reason: 'granular_scopes_empty',
      },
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

  // Encrypt + upsert.
  const encrypted = await encryptSecret(accessToken);
  const now = new Date();

  // Polish-31.0.87 (FIX 4): scope the upsert to the full identity
  // triple. NEVER match on userId alone — that could return a BYOK
  // row or a sibling BISU row, which this upsert would then clobber.
  const existing = await findExistingBisuConnection(user.id, debugData.user_id);

  // Build the scopes_json snapshot.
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

  return redirectWith(req, {
    connected: '1',
    ...(connectionId ? { connection_id: connectionId } : {}),
  });
}
