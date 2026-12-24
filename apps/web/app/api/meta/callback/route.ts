import { and, eq, isNull, lt, sql } from 'drizzle-orm';
import { NextResponse, type NextRequest } from 'next/server';
import { encryptSecret, getDb, logAuditEvent, schema } from '@mbb/db';
import { metaGraphBase, metaRedirectUri } from '@mbb/shared';
import { appsecretProof } from '@/lib/meta/signed-request';
import { sanitizeMetaResponse } from '@/lib/meta/sanitize-response';
import { getSupabaseServerClient } from '@/lib/supabase/server';

/**
 * Polish-31.0.86: FB Login for Business callback.
 *
 * Verifies state (DB + cookie), exchanges code → BISU access token,
 * introspects the token via /v27.0/debug_token (NOT /me/permissions —
 * see below), fetches ad accounts, persists the encrypted token, and
 * redirects to the Settings UI.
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
 * This returns the actual granted scopes, granular_scopes (per ad
 * account task delegation), token type, issuing app_id, validity, and
 * expiry.
 *
 * Non-expiring BISU tokens — no short-lived → long-lived exchange is
 * needed (unlike the legacy /api/auth/meta/* flow).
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
// If any is missing we mark the connection revoked with
// `scopes_insufficient` and redirect the UI with an actionable error.
// ads_read is pulled in as a dependency of ads_management and usually
// comes along for the ride, so it's not strictly required.
const REQUIRED_SCOPES: readonly string[] = ['ads_management', 'business_management'];

interface MetaAdAccountRaw {
  id: string;
  name?: string;
  account_status?: number;
  currency?: string;
  timezone_name?: string;
  business?: { id?: string; name?: string } | null;
  tasks?: string[];
}

// Shape persisted to meta_connections.ad_accounts_json. Matches the
// drizzle schema's declared $type<Array<{...}>>.
interface AdAccountItem {
  id: string;
  name: string;
  account_status?: number;
  currency?: string;
  timezone_name?: string;
  business?: { id?: string; name?: string } | null;
  tasks?: string[];
}

interface AdAccountsResponseShape {
  data?: MetaAdAccountRaw[];
  error?: { message?: string; code?: number; type?: string };
}

function normalizeAdAccount(raw: MetaAdAccountRaw): AdAccountItem {
  return {
    id: raw.id,
    name: raw.name ?? raw.id,
    account_status: raw.account_status,
    currency: raw.currency,
    timezone_name: raw.timezone_name,
    business: raw.business ?? null,
    tasks: raw.tasks,
  };
}

async function markConnectionRevoked(args: {
  userId: string;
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
    .where(
      and(
        eq(schema.metaConnections.userId, args.userId),
        isNull(schema.metaConnections.deletedAt),
        isNull(schema.metaConnections.revokedAt),
      ),
    );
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

  // Prune anything older than 10 min on access — cheap belt-and-braces
  // sweep alongside the server-side cleanup helper in migration 0048.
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
  // Consume the state row — one-shot.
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
  // that string. Never log it, never put it in a user-facing response,
  // never return it from a step.run.
  let debugData: DebugTokenData;
  try {
    const dtUrl = new URL(`${metaGraphBase()}/debug_token`);
    dtUrl.searchParams.set('input_token', accessToken);
    // App access token — see note above. Not sent through callMeta
    // because this introspection flow uses the app token, not a
    // user/BISU token, and doesn't fit the per-connection chokepoint.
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
      await markConnectionRevoked({ userId: user.id, revokeReason: 'debug_token_call_failed' });
      return errorRedirect(req, 'token_validation_failed');
    }
    debugData = dtBody.data ?? {};
  } catch (err) {
    await logAuditEvent({
      userId: user.id,
      eventType: 'meta_fb_login_business_debug_token_failed',
      eventData: { fetch_error: err instanceof Error ? err.message : String(err) },
    });
    await markConnectionRevoked({ userId: user.id, revokeReason: 'debug_token_call_failed' });
    return errorRedirect(req, 'token_validation_failed');
  }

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
    await markConnectionRevoked({ userId: user.id, revokeReason: 'token_invalid' });
    return errorRedirect(req, 'token_invalid');
  }

  // Check 3 (security-critical): app_id must match ours. A token from
  // a different Meta app must NEVER be accepted.
  if (debugData.app_id !== appId) {
    await logAuditEvent({
      userId: user.id,
      eventType: 'meta_fb_login_business_wrong_app_id',
      eventData: {
        // Log ONLY the received app_id — never the token.
        received_app_id: debugData.app_id ?? null,
      },
    });
    await markConnectionRevoked({ userId: user.id, revokeReason: 'wrong_app_id' });
    return errorRedirect(req, 'wrong_app_id');
  }

  // Check 4: non-blocking warning if type !== SYSTEM_USER. The token
  // may still be functional but the FB Login for Business config isn't
  // issuing BISU tokens as expected.
  if (debugData.type !== 'SYSTEM_USER') {
    await logAuditEvent({
      userId: user.id,
      eventType: 'meta_fb_login_business_not_system_user',
      eventData: { received_type: debugData.type ?? null },
    });
  }

  // Check 5: required scopes present.
  const grantedScopes = Array.isArray(debugData.scopes) ? debugData.scopes : [];
  const missingScopes = REQUIRED_SCOPES.filter((s) => !grantedScopes.includes(s));
  const scopesInsufficient = missingScopes.length > 0;

  // Normalize granular_scopes so downstream readers never have to deal
  // with undefined target_ids.
  const granularScopes = Array.isArray(debugData.granular_scopes)
    ? debugData.granular_scopes.map((g) => ({
        scope: g.scope,
        target_ids: Array.isArray(g.target_ids) ? g.target_ids : [],
      }))
    : [];

  // Check 7 (non-blocking): BISU tokens should have expires_at = 0.
  if (typeof debugData.expires_at === 'number' && debugData.expires_at !== 0) {
    await logAuditEvent({
      userId: user.id,
      eventType: 'meta_fb_login_business_expiring_token',
      eventData: { expires_at: debugData.expires_at },
    });
  }

  // Fetch /me + /me/adaccounts with appsecret_proof.
  const proof = appsecretProof(accessToken, appSecret);
  let meData: MeResponse = {};
  let adAccounts: AdAccountItem[] = [];
  let adAccountsFetchError: string | null = null;
  let adAccountsFetchSanitized: unknown = null;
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

    // Polish-31.0.86: robust /me/adaccounts error handling.
    const aaUrl = new URL(`${metaGraphBase()}/me/adaccounts`);
    aaUrl.searchParams.set(
      'fields',
      'id,name,account_status,currency,timezone_name,business{id,name},tasks',
    );
    aaUrl.searchParams.set('limit', '100');
    aaUrl.searchParams.set('access_token', accessToken);
    aaUrl.searchParams.set('appsecret_proof', proof);
    const aaRes = await fetch(aaUrl.toString(), { cache: 'no-store' });
    const aaBody = (await aaRes.json().catch(() => ({}))) as AdAccountsResponseShape;

    if (!aaRes.ok || aaBody.error) {
      adAccountsFetchError = 'adaccounts_fetch_failed';
      adAccountsFetchSanitized = {
        http_status: aaRes.status,
        error_code: aaBody.error?.code ?? null,
        error_type: aaBody.error?.type ?? null,
        error_message: aaBody.error?.message ?? null,
      };
    } else if (!Array.isArray(aaBody.data)) {
      // 200 OK but body shape is unexpected — treat as fetch failure.
      adAccountsFetchError = 'adaccounts_fetch_failed';
      adAccountsFetchSanitized = {
        http_status: aaRes.status,
        reason: 'missing_data_array',
      };
    } else {
      // Cross-check against granular_scopes[ads_management].target_ids.
      const adsManagementTargets = new Set(
        granularScopes.find((g) => g.scope === 'ads_management')?.target_ids ?? [],
      );
      const adsReadTargets = new Set(
        granularScopes.find((g) => g.scope === 'ads_read')?.target_ids ?? [],
      );

      const allAccounts = aaBody.data.map(normalizeAdAccount);

      // Warn (not block) when /me/adaccounts returns an account that
      // isn't in any granular_scope target list — Meta sometimes rolls
      // out these feeds inconsistently.
      for (const acct of allAccounts) {
        if (!adsManagementTargets.has(acct.id) && !adsReadTargets.has(acct.id)) {
          await logAuditEvent({
            userId: user.id,
            eventType: 'meta_fb_login_business_adaccount_not_in_granular',
            eventData: { ad_account_id: acct.id },
          });
        }
      }

      // Final filter: present in /me/adaccounts AND in
      // granular_scopes[ads_management].target_ids. The task is what
      // actually determines whether we can launch on the account.
      adAccounts = allAccounts.filter((a) => adsManagementTargets.has(a.id));
    }
  } catch (err) {
    await logAuditEvent({
      userId: user.id,
      eventType: 'meta_fb_login_business_metadata_failed',
      eventData: { fetch_error: err instanceof Error ? err.message : String(err) },
    });
    return errorRedirect(req, 'metadata_failed');
  }

  if (adAccountsFetchError) {
    await logAuditEvent({
      userId: user.id,
      eventType: 'meta_fb_login_business_adaccounts_fetch_failed',
      eventData: {
        sanitized_response: sanitizeMetaResponse(adAccountsFetchSanitized),
      },
    });
    await markConnectionRevoked({ userId: user.id, revokeReason: 'adaccounts_fetch_failed' });
    return errorRedirect(req, 'adaccounts_fetch_failed');
  }

  // Build the scopes_json snapshot that will land on the row.
  const scopesSnapshot = {
    scopes: grantedScopes,
    granular_scopes: granularScopes,
    token_type: debugData.type ?? 'UNKNOWN',
    app_id: debugData.app_id ?? appId,
    debug_token_at: new Date().toISOString(),
  };

  // Encrypt + upsert.
  const encrypted = await encryptSecret(accessToken);
  const now = new Date();
  const existing = await db.query.metaConnections.findFirst({
    where: and(
      eq(schema.metaConnections.userId, user.id),
      isNull(schema.metaConnections.deletedAt),
    ),
    columns: { id: true },
  });

  const noAdAccountsGranted = !scopesInsufficient && adAccounts.length === 0;
  const shouldRevoke = scopesInsufficient || noAdAccountsGranted;
  const revokeReason = scopesInsufficient
    ? 'scopes_insufficient'
    : noAdAccountsGranted
      ? 'no_ad_accounts_granted'
      : null;

  const commonCols = {
    accessTokenEncrypted: encrypted,
    fbUserId: meData.id ?? null,
    systemUserId: meData.id ?? null,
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
    eventType: scopesInsufficient
      ? 'meta_fb_login_business_scopes_insufficient'
      : noAdAccountsGranted
        ? 'meta_fb_login_business_no_ad_accounts'
        : 'meta_fb_login_business_connected',
    eventData: {
      fb_user_id: meData.id ?? null,
      client_business_id: meData.client_business_id ?? null,
      ad_account_count: adAccounts.length,
      granted_scopes: grantedScopes,
      missing_scopes: missingScopes,
      token_type: debugData.type ?? null,
      // Intentionally NOT logging the token itself.
    },
  });

  if (scopesInsufficient) {
    const errUrl = new URL('/settings/connections', req.url);
    errUrl.searchParams.set('tab', 'meta');
    errUrl.searchParams.set('error', 'scopes_insufficient');
    errUrl.searchParams.set('missing', missingScopes.join(','));
    const res = NextResponse.redirect(errUrl);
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

  if (noAdAccountsGranted) {
    const errUrl = new URL('/settings/connections', req.url);
    errUrl.searchParams.set('tab', 'meta');
    errUrl.searchParams.set('error', 'no_ad_accounts');
    const res = NextResponse.redirect(errUrl);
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

  const success = new URL('/settings/connections', req.url);
  success.searchParams.set('tab', 'meta');
  success.searchParams.set('connected', '1');
  if (connectionId) success.searchParams.set('connection_id', connectionId);
  const res = NextResponse.redirect(success);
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
