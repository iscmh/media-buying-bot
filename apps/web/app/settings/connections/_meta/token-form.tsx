'use client';

import * as React from 'react';
import { useFormStatus } from 'react-dom';
import { Eye, EyeOff } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { META_REQUIRED_SCOPES } from '@mbb/shared';
import { verifyMetaTokenAction } from './actions';

function VerifyButton() {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" variant="accent" disabled={pending} size="lg">
      {pending ? 'Verifying with Meta…' : 'Verify token'}
    </Button>
  );
}

/**
 * Polish-31.0.83: FB Login for Business is now the primary connect
 * path. The CTA posts the user through /api/meta/connect which routes
 * them to Meta's config_id-driven OAuth dialog and returns a
 * non-expiring BISU token. The legacy /api/auth/meta/start one-click
 * path is kept as an advanced fallback.
 *
 * `oauthEnabled` gates on META_APP_ID + META_APP_SECRET. When those
 * aren't set the paste-token path is the only working route.
 */
interface MetaTokenPasteFormProps {
  oauthEnabled?: boolean;
  oauthError?: string | null;
  // Polish-31.0.88: when true, show the pre-App-Review USER OAuth
  // button + banner in place of (or beside) the standard BISU button.
  // Server-side resolved — the operator's allowlist + env flags
  // decide, not the client.
  userModeEnabled?: boolean;
  userModeIsDefault?: boolean;
}

/**
 * Polish-31.0.86: human-readable copy for each OAuth error / revoke
 * reason the callback or lifecycle events may send through the query
 * param. Unknown codes fall through to a generic retry message.
 */
function explainOauthError(code: string): string {
  if (code.startsWith('denied')) {
    return 'You (or Meta) cancelled the consent screen. Try again, or use a paste-token path below.';
  }
  switch (code) {
    case 'state_mismatch':
    case 'invalid_state':
      return 'Session mismatch — your browser cookie for the OAuth flow expired or was blocked. Try again from a normal (non-incognito) tab.';
    case 'not_configured':
      return "This deploy doesn't have META_APP_ID / META_APP_SECRET set. Use a paste-token path below.";
    case 'scopes_insufficient':
    case 'insufficient_permissions':
      return "Facebook didn't grant the required permissions (ads_management, business_management). Click Connect again and ensure both are approved during consent.";
    case 'no_ad_accounts':
    case 'no_ad_accounts_granted':
      return 'Facebook connected successfully but no ad accounts were selected. Click Connect again and choose at least one ad account to manage.';
    case 'adaccounts_fetch_failed':
      return "We couldn't read your ad accounts from Facebook. This is usually a temporary API issue — please try again. If it persists, verify your Business Manager has active ad accounts.";
    case 'wrong_app_id':
      return 'The connection returned a token from a different Meta app. Please contact support.';
    case 'token_invalid':
      return 'Facebook returned an invalid token. Please try connecting again.';
    case 'token_validation_failed':
    case 'debug_token_call_failed':
      return "We couldn't verify the token with Facebook. Please try again.";
    case 'meta_deauthorize_webhook':
      return 'You removed Ads Bot from your Meta Business Settings. Reconnect to resume automation.';
    case 'meta_data_deletion':
      return 'Your Meta Platform Data was deleted per your request. Reconnect to start fresh.';
    case 'invalid_token':
      return 'Your token expired or was invalidated. Please reconnect.';
    case 'security_rotation_31_0_85':
      return 'We rotated your connection as part of a security update. Please reconnect.';
    case 'me_failed':
    case 'metadata_failed':
      return "We couldn't read your account info from Facebook. Please try again.";
    case 'network_error':
    case 'code_exchange_failed':
      return 'The handshake with Facebook failed. Please try again.';
    default:
      return 'Try again, or fall back to one of the paste-token paths below.';
  }
}

export function MetaTokenPasteForm({
  oauthEnabled = false,
  oauthError = null,
  userModeEnabled = false,
  userModeIsDefault = false,
}: MetaTokenPasteFormProps = {}) {
  const [showAdvanced, setShowAdvanced] = React.useState(false);
  const [reveal, setReveal] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [warning, setWarning] = React.useState<string | null>(null);
  const [token, setToken] = React.useState('');

  async function handleSubmit(formData: FormData) {
    setError(null);
    setWarning(null);
    const result = await verifyMetaTokenAction(formData);
    if (!result.ok) {
      setError(result.errorMessage ?? 'Verification failed.');
      return;
    }
    if (result.warning) {
      setWarning(result.warning);
      // Don't reload immediately when there's a warning — let the
      // operator read it. They can click Continue to proceed to the
      // BM picker.
      return;
    }
    // Server action sets status='pending'; refresh the page to land in
    // sub-state (b) and render the BM picker.
    if (typeof window !== 'undefined') window.location.reload();
  }

  return (
    <article className="mx-auto max-w-2xl">
      <header className="mb-6">
        <h1 className="text-3xl font-bold">Connect Meta</h1>
        <p className="text-muted-foreground mt-1 text-sm">
          Verified, encrypted, stored as ciphertext. Your password never leaves Meta.
        </p>
      </header>

      {oauthError && oauthError !== 'user_disconnect' && (
        <section
          className="border-[color:var(--accent-negative)]/40 bg-[color:var(--accent-negative)]/5 mb-6 rounded-md border p-4 text-sm leading-relaxed"
          role="note"
        >
          <p className="text-fg font-semibold">Meta connection needs attention</p>
          <p className="text-fg-muted mt-1 font-mono text-xs">Reason: {oauthError}</p>
          <p className="text-fg-muted mt-2">{explainOauthError(oauthError)}</p>
        </section>
      )}

      {/* Polish-31.0.83: primary path is Connect with Facebook (FB
          Login for Business). The config_id on the server chooses
          scopes + ad-account tasks + token type (non-expiring BISU).
          The legacy one-click Log in with Meta still exists at
          /api/auth/meta/start and is surfaced as a secondary option
          below. */}
      {oauthEnabled && (
        <section className="bg-card mb-6 space-y-3 rounded-lg border p-6 text-sm leading-relaxed">
          {userModeEnabled && userModeIsDefault && (
            <div className="border-[color:var(--accent-warning)]/40 bg-[color:var(--accent-warning)]/5 text-fg mb-2 rounded-md border p-3 text-xs leading-relaxed">
              <p className="font-semibold">You&apos;re using pre-App-Review test mode</p>
              <p className="text-fg-muted mt-1">
                This deploy is configured to use a USER Access Token OAuth config while the Meta app
                is pending App Review. It&apos;ll be replaced with the Business Login (BISU) once
                review is complete.
              </p>
            </div>
          )}

          <h2 className="text-base font-semibold">
            {userModeIsDefault ? 'Connect with Facebook (test mode)' : 'Connect with Facebook'}
          </h2>
          <p className="text-fg-muted">
            {userModeIsDefault
              ? 'Grant Ads Bot access to your ad accounts. Meta shows the standard consent screen; we receive a USER Access Token (long-lived, ~60 days) and store it encrypted. Pre-App-Review path — the Business Integration flow replaces this after review.'
              : 'Click below to grant Ads Bot access to your Business Manager and ad accounts. Meta shows the standard consent screen; we receive a non-expiring Business Integration System User token and store it encrypted.'}
          </p>
          <div className="flex flex-wrap gap-2">
            <a
              href={userModeIsDefault ? '/api/meta/connect?mode=user' : '/api/meta/connect'}
              className="inline-flex h-11 items-center justify-center rounded-md bg-[#1877F2] px-5 text-sm font-semibold text-white shadow-sm hover:bg-[#166fe0]"
            >
              {userModeIsDefault ? 'Connect with Facebook (test mode)' : 'Connect with Facebook'}
            </a>
            {/* Polish-31.0.88: when the operator is allowlisted but the
                deploy default is BISU, offer the test-mode button as an
                opt-in alongside the standard one. When the default is
                already USER, the primary button is already test mode. */}
            {userModeEnabled && !userModeIsDefault && (
              <a
                href="/api/meta/connect?mode=user"
                className="border-border-subtle text-fg hover:border-border inline-flex h-11 items-center justify-center rounded-md border px-5 text-sm font-semibold"
              >
                Connect with Facebook (test mode)
              </a>
            )}
          </div>
          <p className="text-fg-subtle text-xs">
            You can revoke this connection at any time from{' '}
            <a
              href="https://business.facebook.com/settings/system-users/"
              target="_blank"
              rel="noreferrer"
              className="underline"
            >
              Meta Business Settings → System Users
            </a>
            .
          </p>
        </section>
      )}
      {!oauthEnabled && (
        <section
          className="border-[color:var(--accent-warning)]/40 bg-[color:var(--accent-warning)]/5 mb-6 rounded-md border p-4 text-sm leading-relaxed"
          role="note"
        >
          <p className="text-fg font-semibold">Connect with Facebook is disabled on this deploy</p>
          <p className="text-fg-muted mt-2">
            The operator needs to set <code className="font-mono">META_APP_ID</code>,{' '}
            <code className="font-mono">META_APP_SECRET</code>, and{' '}
            <code className="font-mono">META_CONFIG_ID</code> on the Vercel env. Until then, use one
            of the token-paste paths below.
          </p>
        </section>
      )}

      <div className="mb-6">
        <button
          type="button"
          onClick={() => setShowAdvanced((v) => !v)}
          className="text-primary text-sm underline underline-offset-4 hover:no-underline"
        >
          {showAdvanced ? 'Hide' : 'Show'} advanced: paste a token manually
        </button>
      </div>

      {/* Polish-28.4.8 Commit 106 + Polish-28.4.9 Commit 107: paste-token
          paths collapsed under the Advanced toggle above. Kept as a
          fallback for operators whose Meta App can't accept them as a
          Tester yet, or for CLI / API v1 callers. */}
      {!showAdvanced ? null : (
        <>
          <section
            className="border-[color:var(--accent-warning)]/40 bg-[color:var(--accent-warning)]/5 mb-6 rounded-md border p-4 text-sm leading-relaxed"
            role="note"
          >
            <p className="text-fg font-semibold">Advanced: pick the right kind of token.</p>
            <p className="text-fg-muted mt-2">
              Meta&apos;s fraud detection treats a personal-account token being used from a server
              as a hacked account, and prompts you to reset your Facebook password. Avoid this by
              generating a <strong>System User token</strong> from Meta Business Manager instead of
              a personal token from the Graph API Explorer. System User tokens are what Meta expects
              third-party apps to use — no fraud alarm, no expiry.
            </p>
          </section>

          <section className="bg-card mb-6 space-y-4 rounded-lg border p-6 text-sm leading-relaxed">
            <h2 className="text-base font-semibold">
              Recommended: System User token (~10 minutes, no expiry, no fraud alarm)
            </h2>
            <ol className="list-inside list-decimal space-y-2">
              <li>
                Open{' '}
                <a
                  href="https://business.facebook.com/settings/system-users"
                  target="_blank"
                  rel="noreferrer"
                  className="underline"
                >
                  business.facebook.com/settings/system-users
                </a>
                . If prompted, pick the Business Manager that owns the ad account you want to launch
                ads on.
              </li>
              <li>
                Click <strong>Add</strong>, name the system user (e.g. &quot;MBB Bot&quot;), pick
                role <strong>Admin</strong>, then <strong>Create</strong>.
              </li>
              <li>
                With the new system user selected, click <strong>Add Assets</strong> →{' '}
                <strong>Ad Accounts</strong> → tick the ad account(s) you want to use → give it{' '}
                <strong>Manage ad account</strong> permission → <strong>Save</strong>. Repeat for{' '}
                <strong>Pages</strong> (permission: <strong>Manage Page</strong>).
              </li>
              <li>
                Click <strong>Generate New Token</strong>. Pick the Meta Developer App the token
                belongs to (create a blank Business-type app under{' '}
                <a
                  href="https://developers.facebook.com/apps/"
                  target="_blank"
                  rel="noreferrer"
                  className="underline"
                >
                  developers.facebook.com/apps
                </a>{' '}
                if you don&apos;t have one yet).
              </li>
              <li>
                Set token expiration to <strong>Never</strong>. Select all required scopes:
                <ul className="ml-5 mt-2 list-disc space-y-1 font-mono text-xs">
                  {META_REQUIRED_SCOPES.map((s) => (
                    <li key={s}>{s}</li>
                  ))}
                </ul>
              </li>
              <li>Copy the generated token and paste it below.</li>
            </ol>
          </section>

          <section className="bg-card mb-6 space-y-3 rounded-lg border p-6 text-sm leading-relaxed">
            <h2 className="text-base font-semibold">
              Fallback: Personal USER token (quick, but Meta may lock your account)
            </h2>
            <p className="text-fg-muted">
              Fine for a single-operator test. Not recommended for real use — Meta&apos;s fraud
              alarm fires on first server-side call and asks you to reset your Facebook password.
            </p>
            <ol className="list-inside list-decimal space-y-2">
              <li>
                Open the{' '}
                <a
                  href="https://developers.facebook.com/tools/explorer/"
                  target="_blank"
                  rel="noreferrer"
                  className="underline"
                >
                  Graph API Explorer
                </a>
                , pick a Business-type app, and click <strong>Generate Access Token</strong>.
              </li>
              <li>Select all required scopes (list above).</li>
              <li>
                Click the <em>info icon</em> → <strong>Open in Access Token Tool</strong> →{' '}
                <strong>Extend Access Token</strong> (extends short-lived → ~60-day long-lived).
              </li>
              <li>Copy the long-lived token and paste it below.</li>
            </ol>
          </section>
        </>
      )}

      {showAdvanced && (
        <form action={handleSubmit} className="bg-background space-y-4 rounded-lg border p-6">
          <div className="space-y-2">
            <label htmlFor="accessToken" className="text-sm font-medium">
              Long-lived access token
            </label>
            <div className="relative">
              <input
                id="accessToken"
                name="accessToken"
                type={reveal ? 'text' : 'password'}
                required
                autoComplete="off"
                spellCheck={false}
                value={token}
                onChange={(e) => setToken(e.target.value)}
                className="border-input bg-background ring-offset-background placeholder:text-muted-foreground focus-visible:ring-ring flex h-10 w-full rounded-md border px-3 py-2 pr-10 font-mono text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2"
              />
              <button
                type="button"
                onClick={() => setReveal((v) => !v)}
                aria-label={reveal ? 'Hide token' : 'Reveal token'}
                className="text-muted-foreground hover:text-foreground absolute right-2 top-1/2 -translate-y-1/2"
              >
                {reveal ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
            <p className="text-muted-foreground text-xs">
              We encrypt this token at rest. It never appears in our logs.
            </p>
          </div>

          {error && (
            <div className="border-destructive/50 bg-destructive/5 rounded-md border p-3 text-sm">
              <p className="text-destructive font-medium">Token verification failed.</p>
              <p className="text-muted-foreground mt-1">{error}</p>
            </div>
          )}

          {warning && (
            <div
              className="border-[color:var(--accent-warning)]/50 bg-[color:var(--accent-warning)]/5 rounded-md border p-3 text-sm"
              role="note"
            >
              <p className="text-fg font-medium">Token accepted — but read this:</p>
              <p className="text-fg-muted mt-1">{warning}</p>
              <button
                type="button"
                onClick={() => {
                  if (typeof window !== 'undefined') window.location.reload();
                }}
                className="text-primary mt-2 text-xs underline underline-offset-4"
              >
                Continue anyway (I&apos;ll deal with the fraud prompt)
              </button>
            </div>
          )}

          <VerifyButton />
        </form>
      )}
    </article>
  );
}
