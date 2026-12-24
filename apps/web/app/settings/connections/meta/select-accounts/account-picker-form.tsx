'use client';

import * as React from 'react';
import { useFormStatus } from 'react-dom';
import { Button } from '@/components/ui/button';
import { selectMetaAdAccountsAction } from './actions';

interface DiscoveredAccount {
  id: string;
  name: string;
  account_status?: number;
  currency?: string;
  timezone_name?: string;
  business?: { id?: string; name?: string } | null;
}

interface Props {
  connectionId: string;
  connectionMethod: string | null;
  discovered: DiscoveredAccount[];
  initiallySelected: string[];
}

function SubmitButton({ disabled }: { disabled: boolean }) {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" variant="accent" size="lg" disabled={disabled || pending}>
      {pending ? 'Saving…' : 'Authorize selected accounts'}
    </Button>
  );
}

export function AccountPickerForm({
  connectionId,
  connectionMethod,
  discovered,
  initiallySelected,
}: Props) {
  const [selected, setSelected] = React.useState<Set<string>>(() => new Set(initiallySelected));
  const [error, setError] = React.useState<string | null>(null);

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function handleSubmit(formData: FormData) {
    setError(null);
    const result = await selectMetaAdAccountsAction(formData);
    if (!result.ok) {
      setError(result.errorMessage ?? 'Save failed.');
    }
    // Success path: server action redirects.
  }

  if (discovered.length === 0) {
    return (
      <div className="border-[color:var(--accent-negative)]/40 bg-[color:var(--accent-negative)]/5 rounded-md border p-4 text-sm">
        <p className="text-fg font-semibold">No ad accounts to pick from.</p>
        <p className="text-fg-muted mt-1">
          Meta didn&apos;t disclose any ad accounts for this connection. Reconnect and make sure you
          grant access to at least one account.
        </p>
      </div>
    );
  }

  const noneSelected = selected.size === 0;

  return (
    <form action={handleSubmit} className="space-y-6">
      <input type="hidden" name="connection_id" value={connectionId} />

      {connectionMethod === 'fb_login_user_oauth' && (
        <div className="border-[color:var(--accent-warning)]/40 bg-[color:var(--accent-warning)]/5 text-fg rounded-md border p-3 text-sm">
          <p className="font-semibold">Pre-App-Review test mode</p>
          <p className="text-fg-muted mt-1 text-xs leading-relaxed">
            You&apos;re using a USER-token OAuth config while the Meta app is pending review. This
            path will be replaced with the Business Login once review is complete. Test accounts
            only.
          </p>
        </div>
      )}

      <section className="bg-card rounded-lg border p-4 text-sm">
        <ul className="divide-border-subtle divide-y">
          {discovered.map((aa) => {
            const checked = selected.has(aa.id);
            return (
              <li key={aa.id} className="flex items-start gap-3 py-3">
                <input
                  type="checkbox"
                  id={`aa-${aa.id}`}
                  name="ad_account_id"
                  value={aa.id}
                  checked={checked}
                  onChange={() => toggle(aa.id)}
                  className="mt-1 h-4 w-4"
                />
                <label htmlFor={`aa-${aa.id}`} className="flex-1 cursor-pointer">
                  <div className="text-fg font-medium">{aa.name}</div>
                  <div className="text-fg-muted font-mono text-xs">{aa.id}</div>
                  <div className="text-fg-subtle mt-1 flex flex-wrap gap-3 text-xs">
                    {aa.currency && <span>Currency: {aa.currency}</span>}
                    {aa.timezone_name && <span>TZ: {aa.timezone_name}</span>}
                    {aa.business?.name && <span>BM: {aa.business.name}</span>}
                  </div>
                </label>
              </li>
            );
          })}
        </ul>
      </section>

      {error && (
        <div className="border-[color:var(--accent-negative)]/40 bg-[color:var(--accent-negative)]/5 text-fg rounded-md border p-3 text-sm">
          {error}
        </div>
      )}

      <div className="flex items-center justify-between">
        <p className="text-fg-muted text-xs">
          {selected.size} of {discovered.length} selected
        </p>
        <SubmitButton disabled={noneSelected} />
      </div>
    </form>
  );
}
