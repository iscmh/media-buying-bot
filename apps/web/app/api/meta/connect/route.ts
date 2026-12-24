import { randomBytes } from 'node:crypto';
import { NextResponse, type NextRequest } from 'next/server';
import { getDb, logAuditEvent, schema } from '@mbb/db';
import {
  isUserIdInMetaUserOauthAllowlist,
  metaFbLoginForBusinessConfigId,
  metaGraphApiVersion,
  metaLoginMode,
  metaRedirectUri,
  metaUserOauthConfigId,
  type MetaLoginMode,
} from '@mbb/shared';
import { getSupabaseServerClient } from '@/lib/supabase/server';

/**
 * Polish-31.0.83 → Polish-31.0.88: Meta OAuth connect endpoint.
 *
 * Two OAuth modes live side by side:
 *   - BISU (`mode=bisu`) — the long-term, App-Review path. Uses the
 *     Business configuration (`META_CONFIG_ID` / `metaFbLoginForBusiness
 *     ConfigId`) and the `override_default_response_type=true` dialog
 *     param so Meta issues a non-expiring Business Integration System
 *     User token.
 *   - USER (`mode=user`) — Polish-31.0.88, pre-App-Review testing.
 *     Independently diagnosed: BISU in Development Mode only grants
 *     public_profile; a USER-token configuration grants the full
 *     ads_management scope set. Allowlist-gated so no production user
 *     can trigger it, even by typing ?mode=user.
 *
 * Mode selection order:
 *   1. ?mode= query param override (per-request, operator opt-in).
 *   2. META_LOGIN_MODE env (deploy-wide default).
 *   3. Hard default: 'bisu'.
 *
 * Mode binding is server-side: the state value we insert into
 * `meta_oauth_pending_states` (and mirror into the __Host- cookie)
 * carries the chosen mode as a prefix (`bisu_<hex>` / `user_<hex>`).
 * The callback re-reads that prefix and is bound to the mode the
 * connect route picked — never the client-supplied `?mode=`.
 *
 * CSRF: 32-byte random hex + mode prefix is persisted to
 * meta_oauth_pending_states AND set as a __Host-meta_oauth_state
 * cookie. The callback verifies BOTH. 10 minute TTL.
 */

const META_DIALOG_URL_BASE = 'https://www.facebook.com';
const STATE_COOKIE_NAME = '__Host-meta_oauth_state';
const STATE_COOKIE_MAX_AGE_SECONDS = 600;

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

  // Resolve mode: ?mode= override, else env default, else 'bisu'.
  const rawModeParam = (req.nextUrl.searchParams.get('mode') ?? '').toLowerCase().trim();
  let mode: MetaLoginMode;
  if (rawModeParam === 'bisu' || rawModeParam === 'user') {
    mode = rawModeParam;
  } else {
    mode = metaLoginMode();
  }

  // USER mode is allowlist-gated.
  if (mode === 'user' && !isUserIdInMetaUserOauthAllowlist(user.id)) {
    await logAuditEvent({
      userId: user.id,
      eventType: 'meta_fb_login_user_oauth_denied_not_allowlisted',
      eventData: { requested_mode: 'user' },
    });
    return NextResponse.json(
      {
        ok: false,
        error:
          'USER OAuth mode is restricted to test accounts during pre-App-Review. Ask the operator to add your user id to META_USER_OAUTH_ALLOWLIST, or use the standard Connect button (BISU).',
      },
      { status: 403 },
    );
  }

  const nonce = randomBytes(32).toString('hex');
  const state = encodeOauthState(mode, nonce);
  const configId = mode === 'user' ? metaUserOauthConfigId() : metaFbLoginForBusinessConfigId();

  const db = getDb();
  try {
    await db.insert(schema.metaOauthPendingStates).values({
      state,
      userId: user.id,
      tenantId: null,
    });
  } catch (err) {
    const errUrl = new URL('/settings/connections', req.url);
    errUrl.searchParams.set('tab', 'meta');
    errUrl.searchParams.set('error', 'state_persist_failed');
    errUrl.searchParams.set('debug', err instanceof Error ? err.message.slice(0, 120) : 'unknown');
    return NextResponse.redirect(errUrl);
  }

  await logAuditEvent({
    userId: user.id,
    eventType: 'meta_oauth_connect_started',
    eventData: {
      mode,
      config_id: configId,
      source: rawModeParam ? 'query_param' : 'env_default',
    },
  });

  const dialogUrl = new URL(`${META_DIALOG_URL_BASE}/${metaGraphApiVersion()}/dialog/oauth`);
  dialogUrl.searchParams.set('client_id', appId);
  dialogUrl.searchParams.set('redirect_uri', metaRedirectUri());
  dialogUrl.searchParams.set('config_id', configId);
  dialogUrl.searchParams.set('response_type', 'code');
  // Polish-31.0.88: `override_default_response_type=true` is a BISU-
  // specific knob — the Business dialog needs it to issue the system-
  // user token rather than defaulting to the auth-code flow's standard
  // response. USER tokens use the default behavior; sending the
  // override there can confuse Meta's dialog validator.
  if (mode === 'bisu') {
    dialogUrl.searchParams.set('override_default_response_type', 'true');
  }
  dialogUrl.searchParams.set('state', state);

  const res = NextResponse.redirect(dialogUrl.toString());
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
