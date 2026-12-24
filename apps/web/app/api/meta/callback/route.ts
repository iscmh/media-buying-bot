import { and, eq, isNull, lt, sql } from 'drizzle-orm';
import { NextResponse, type NextRequest } from 'next/server';
import { encryptSecret, getDb, logAuditEvent, schema } from '@mbb/db';
import { metaGraphBase, metaRedirectUri, META_FB_LOGIN_BUSINESS_SCOPES } from '@mbb/shared';
import { appsecretProof } from '@/lib/meta/signed-request';
import { getSupabaseServerClient } from '@/lib/supabase/server';

/**
 * Polish-31.0.83: FB Login for Business callback.
 *
 * Verifies state (DB + cookie), exchanges code → BISU access token,
 * fetches the connection's metadata (/me + /me/adaccounts), encrypts
 * and persists the token, and redirects to the Settings UI.
 *
 * Non-expiring Business Integration System User tokens — no
 * short-lived → long-lived exchange is needed (unlike the legacy
 * /api/auth/meta/* flow).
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

interface AdAccountsResponse {
  data?: MetaAdAccountRaw[];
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

  // Fetch /me + /me/adaccounts with appsecret_proof.
  const proof = appsecretProof(accessToken, appSecret);
  let meData: MeResponse = {};
  let adAccounts: AdAccountItem[] = [];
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

    const aaUrl = new URL(`${metaGraphBase()}/me/adaccounts`);
    aaUrl.searchParams.set(
      'fields',
      'id,name,account_status,currency,timezone_name,business{id,name},tasks',
    );
    aaUrl.searchParams.set('limit', '100');
    aaUrl.searchParams.set('access_token', accessToken);
    aaUrl.searchParams.set('appsecret_proof', proof);
    const aaRes = await fetch(aaUrl.toString(), { cache: 'no-store' });
    const aaBody = (await aaRes.json().catch(() => ({}))) as AdAccountsResponse;
    adAccounts = (aaBody.data ?? []).map(normalizeAdAccount);
  } catch (err) {
    await logAuditEvent({
      userId: user.id,
      eventType: 'meta_fb_login_business_metadata_failed',
      eventData: { fetch_error: err instanceof Error ? err.message : String(err) },
    });
    return errorRedirect(req, 'metadata_failed');
  }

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

  const commonCols = {
    accessTokenEncrypted: encrypted,
    fbUserId: meData.id ?? null,
    systemUserId: meData.id ?? null,
    clientBusinessId: meData.client_business_id ?? null,
    scopesJson: [...META_FB_LOGIN_BUSINESS_SCOPES] as string[],
    adAccountsJson: adAccounts,
    connectionMethod: 'fb_login_business' as const,
    status: 'pending' as const,
    tokenExpiresAt: null,
    lastVerifiedAt: now,
    lastValidAt: now,
    revokedAt: null,
    revokeReason: null,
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
    eventType: 'meta_fb_login_business_connected',
    eventData: {
      fb_user_id: meData.id ?? null,
      client_business_id: meData.client_business_id ?? null,
      ad_account_count: adAccounts.length,
      scopes: [...META_FB_LOGIN_BUSINESS_SCOPES],
      // Intentionally NOT logging the token itself.
    },
  });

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
