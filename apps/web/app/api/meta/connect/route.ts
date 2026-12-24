import { randomBytes } from 'node:crypto';
import { NextResponse, type NextRequest } from 'next/server';
import { getDb, schema } from '@mbb/db';
import { metaFbLoginForBusinessConfigId, metaGraphApiVersion, metaRedirectUri } from '@mbb/shared';
import { getSupabaseServerClient } from '@/lib/supabase/server';

/**
 * Polish-31.0.83: FB Login for Business connect endpoint.
 *
 * Starts the config_id-driven OAuth flow. Does NOT pass `scope=…` —
 * the config_id on Meta's side determines which scopes + ad-account
 * tasks + token type (BISU, non-expiring) the dialog grants.
 *
 * Params pinned to:
 *   client_id={META_APP_ID}
 *   redirect_uri={METAC_REDIRECT_URI}
 *   config_id={META_CONFIG_ID}
 *   response_type=code
 *   override_default_response_type=true   (required for Business config)
 *   state={csrf_token_tenant_scoped}
 *
 * CSRF: 32-byte random state is persisted to meta_oauth_pending_states
 * AND set as a __Host-meta_oauth_state cookie. The callback verifies
 * BOTH. 10 minute TTL.
 */

const META_DIALOG_URL_BASE = 'https://www.facebook.com';
const STATE_COOKIE_NAME = '__Host-meta_oauth_state';
const STATE_COOKIE_MAX_AGE_SECONDS = 600;

export async function GET(req: NextRequest): Promise<NextResponse> {
  const supabase = await getSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.redirect(new URL('/login', req.url));
  }

  const appId = process.env['META_APP_ID'];
  if (!appId) {
    return NextResponse.json(
      {
        ok: false,
        error:
          'META_APP_ID is not configured on this deploy. Set META_APP_ID + META_APP_SECRET + META_CONFIG_ID on Vercel.',
      },
      { status: 501 },
    );
  }

  const state = randomBytes(32).toString('hex');

  // Persist state server-side for the callback to verify + consume.
  const db = getDb();
  try {
    await db.insert(schema.metaOauthPendingStates).values({
      state,
      userId: user.id,
      // tenantId is reserved for the multi-tenant Phase; today a user
      // is their own tenant so the column is nullable.
      tenantId: null,
    });
  } catch (err) {
    // If the row can't be written we still redirect with a clear error
    // query so the Settings page can surface it, rather than
    // silently redirect to Meta with a state we can't verify.
    const errUrl = new URL('/settings/connections', req.url);
    errUrl.searchParams.set('tab', 'meta');
    errUrl.searchParams.set('error', 'state_persist_failed');
    errUrl.searchParams.set('debug', err instanceof Error ? err.message.slice(0, 120) : 'unknown');
    return NextResponse.redirect(errUrl);
  }

  const dialogUrl = new URL(`${META_DIALOG_URL_BASE}/${metaGraphApiVersion()}/dialog/oauth`);
  dialogUrl.searchParams.set('client_id', appId);
  dialogUrl.searchParams.set('redirect_uri', metaRedirectUri());
  dialogUrl.searchParams.set('config_id', metaFbLoginForBusinessConfigId());
  dialogUrl.searchParams.set('response_type', 'code');
  dialogUrl.searchParams.set('override_default_response_type', 'true');
  dialogUrl.searchParams.set('state', state);

  const res = NextResponse.redirect(dialogUrl.toString());
  // __Host- prefix requires: secure, path=/, no domain. Lax so the
  // browser forwards it on the top-level redirect back from Meta.
  res.cookies.set({
    name: STATE_COOKIE_NAME,
    value: state,
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    path: '/',
    maxAge: STATE_COOKIE_MAX_AGE_SECONDS,
  });
  return res;
}
