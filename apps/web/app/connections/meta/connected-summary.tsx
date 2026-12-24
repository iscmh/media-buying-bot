'use client';

import { formatDate, formatDateTime } from '@/lib/format/date';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';

/**
 * Polish-31.0.84: ad_accounts_json shape stored by the FB Login for
 * Business callback. `tasks` drives the ADVERTISE / ANALYZE badges on
 * the summary card.
 */
export interface MetaAdAccountSummary {
  id: string;
  name: string;
  account_status?: number;
  currency?: string;
  timezone_name?: string;
  business?: { id?: string; name?: string } | null;
  tasks?: string[];
}

interface Props {
  businessManagerId: string;
  adAccountIds: string[];
  tokenExpiresAt: Date | null;
  lastVerifiedAt: Date | null;
  /** Polish-3.5: ad account currency + tz + page count for the summary card. */
  accountCurrency: string | null;
  accountTimezone: string | null;
  pageCount: number;
  /**
   * Polish-31.0.84: FB Login for Business metadata.
   * - adAccountsJson: populated by /api/meta/callback from
   *   /me/adaccounts; drives the ad-account list with ADVERTISE /
   *   ANALYZE badges from `tasks`.
   * - lastValidAt: bumped by callMeta on every successful Graph API
   *   call. Lets users see "token is alive" at a glance.
   */
  adAccountsJson: MetaAdAccountSummary[] | null;
  lastValidAt: Date | null;
}

export function MetaConnectedSummary({
  businessManagerId,
  adAccountIds,
  tokenExpiresAt,
  lastVerifiedAt,
  accountCurrency,
  accountTimezone,
  pageCount,
  adAccountsJson,
  lastValidAt,
}: Props) {
  const expiry = tokenExpiresAt ? formatDate(tokenExpiresAt) : 'never';
  const verified = lastVerifiedAt ? formatDateTime(lastVerifiedAt) : 'unknown';
  const lastActivity = lastValidAt ? formatRelative(lastValidAt) : 'no successful Meta call yet';

  return (
    <div className="space-y-4">
      <div className="bg-bg-elevated space-y-3 rounded-md border p-5 text-sm">
        <Row
          label="Business Manager ID"
          value={<code className="font-mono">{businessManagerId}</code>}
        />
        <Row label="Managed ad accounts" value={`${adAccountIds.length}`} />
        {adAccountsJson && adAccountsJson.length > 0 ? (
          <Row
            label="Ad accounts"
            value={<AdAccountsList accounts={adAccountsJson} fallbackIds={adAccountIds} />}
          />
        ) : (
          <Row
            label="Ad account IDs"
            value={
              <ul className="space-y-0.5 font-mono text-xs">
                {adAccountIds.map((id) => (
                  <li key={id}>{id}</li>
                ))}
              </ul>
            }
          />
        )}
        <Row
          label="Account currency"
          value={
            accountCurrency ? (
              <span className="font-mono">{accountCurrency}</span>
            ) : (
              <span className="text-fg-muted text-xs">not set. Reconnect Meta to capture</span>
            )
          }
        />
        <Row
          label="Account timezone"
          value={
            accountTimezone ? (
              <span className="font-mono">{accountTimezone}</span>
            ) : (
              <span className="text-fg-muted text-xs">not set</span>
            )
          }
        />
        <Row
          label="Facebook Pages"
          value={<span className="font-mono">{pageCount} cached at connect time</span>}
        />
        <Row label="Token expires" value={<span className="font-mono">{expiry}</span>} />
        <Row label="Last verified" value={<span className="font-mono">{verified}</span>} />
        <Row label="Last activity" value={<span className="font-mono">{lastActivity}</span>} />
      </div>

      <div className="bg-bg-elevated flex flex-col gap-3 rounded-md border p-5 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <p className="text-fg font-medium">Disconnect Facebook</p>
          <p className="text-fg-muted mt-1 text-sm">
            Removes the stored access token and stops the automation. You can reconnect anytime —
            this is reversible.
          </p>
        </div>
        <Dialog>
          <DialogTrigger asChild>
            <Button
              variant="outline"
              size="sm"
              className="border-fg/30 hover:bg-bg-surfaceHover shrink-0"
            >
              Disconnect
            </Button>
          </DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Disconnect Facebook?</DialogTitle>
              <DialogDescription>
                Your automation will stop until you reconnect. We will also remove the stored access
                token.
              </DialogDescription>
            </DialogHeader>
            <DisconnectForm />
          </DialogContent>
        </Dialog>
      </div>
    </div>
  );
}

/**
 * Polish-31.0.84: Disconnect now POSTs to the new /api/meta/disconnect
 * route (was previously a server action that hit the legacy soft-
 * delete path). On success we refresh the route so the UI re-renders
 * against the revoked state.
 */
function DisconnectForm() {
  const router = useRouter();
  const [pending, setPending] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  async function handle() {
    setPending(true);
    setError(null);
    try {
      const res = await fetch('/api/meta/disconnect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      if (!res.ok) {
        setError(`Disconnect failed (HTTP ${res.status}). Please try again.`);
        setPending(false);
        return;
      }
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Disconnect failed.');
      setPending(false);
    }
  }

  return (
    <div className="flex flex-col gap-2">
      {error && (
        <p className="border-[color:var(--destructive-color)]/40 bg-[color:var(--destructive-color)]/5 rounded border p-2 text-xs text-[color:var(--destructive-color)]">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <DialogClose asChild>
          <Button type="button" variant="outline" disabled={pending}>
            No
          </Button>
        </DialogClose>
        <Button type="button" onClick={handle} disabled={pending}>
          {pending ? 'Disconnecting…' : 'Yes, disconnect'}
        </Button>
      </div>
    </div>
  );
}

function AdAccountsList({
  accounts,
  fallbackIds,
}: {
  accounts: MetaAdAccountSummary[];
  fallbackIds: string[];
}) {
  // Filter to the accounts the user authorized for bot management
  // (fallbackIds). If none match, show every ad_accounts_json entry
  // (connect-time snapshot).
  const activeSet = new Set(fallbackIds);
  const picked = accounts.filter((a) => activeSet.has(a.id));
  const list = picked.length > 0 ? picked : accounts;

  return (
    <ul className="space-y-2 text-xs">
      {list.map((a) => (
        <li key={a.id} className="flex flex-col gap-1">
          <span className="text-fg font-medium">{a.name || '(unnamed account)'}</span>
          <span className="text-fg-muted font-mono">
            {a.id}
            {a.currency ? ` · ${a.currency}` : ''}
            {a.timezone_name ? ` · ${a.timezone_name}` : ''}
          </span>
          <AdAccountBadges tasks={a.tasks} />
        </li>
      ))}
    </ul>
  );
}

function AdAccountBadges({ tasks }: { tasks: string[] | undefined }) {
  if (!tasks || tasks.length === 0) {
    return null;
  }
  const hasAdvertise = tasks.includes('ADVERTISE') || tasks.includes('MANAGE');
  const hasAnalyze = tasks.includes('ANALYZE') || tasks.includes('ADVERTISE');
  const badges: Array<{ label: string; color: string }> = [];
  if (hasAdvertise) {
    badges.push({ label: 'ADVERTISE', color: 'var(--accent-positive)' });
  }
  if (hasAnalyze) {
    badges.push({ label: 'ANALYZE', color: 'var(--accent-info, #3b82f6)' });
  }
  if (badges.length === 0) return null;
  return (
    <span className="flex flex-wrap gap-1">
      {badges.map((b) => (
        <span
          key={b.label}
          className="inline-flex items-center rounded-sm border px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider"
          style={{ borderColor: `${b.color}66`, color: b.color }}
        >
          {b.label}
        </span>
      ))}
    </span>
  );
}

function Row({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 sm:flex-row sm:items-start sm:gap-4">
      <span className="text-fg-muted sm:w-44">{label}</span>
      <span className="text-fg font-medium">{value}</span>
    </div>
  );
}

function formatRelative(when: Date): string {
  const whenMs = when instanceof Date ? when.getTime() : new Date(when).getTime();
  const diffSec = Math.max(0, Math.round((Date.now() - whenMs) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 48) return `${diffHr}h ago`;
  const diffDay = Math.round(diffHr / 24);
  return `${diffDay}d ago`;
}
