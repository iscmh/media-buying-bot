'use client';

import * as React from 'react';
import { deleteAccountAction } from './actions';

interface Props {
  userEmail: string;
}

/**
 * Polish-31.0.97: Delete Account confirmation form. The user must
 * type their own account email verbatim before the button enables.
 * The server re-verifies.
 */
export function DeleteAccountForm({ userEmail }: Props): React.ReactElement {
  const [typed, setTyped] = React.useState('');
  const [pending, setPending] = React.useState(false);
  const [state, setState] = React.useState<{ ok?: boolean; error?: string } | null>(null);

  const matches = userEmail.length > 0 && typed.trim().toLowerCase() === userEmail.toLowerCase();

  async function onSubmit(ev: React.FormEvent<HTMLFormElement>) {
    ev.preventDefault();
    if (!matches || pending) return;
    if (
      !window.confirm(
        'This will revoke every Meta connection immediately and schedule a hard delete of your account in 30 days. Continue?',
      )
    ) {
      return;
    }
    setPending(true);
    setState(null);
    const fd = new FormData(ev.currentTarget);
    try {
      const res = await deleteAccountAction(fd);
      setState(res);
    } finally {
      setPending(false);
    }
  }

  if (state?.ok) {
    return (
      <div className="border-[color:var(--accent-warning)]/40 bg-[color:var(--accent-warning)]/5 rounded-md border p-3 text-sm">
        <p className="text-fg font-semibold">Account deletion scheduled</p>
        <p className="text-fg-muted mt-1 leading-relaxed">
          Every Meta connection on your account has been revoked. The hard delete will run in 30
          days. Email{' '}
          <a href="mailto:denis@clicking.gg" className="underline">
            denis@clicking.gg
          </a>{' '}
          before then to cancel.
        </p>
      </div>
    );
  }

  return (
    <form onSubmit={onSubmit} className="space-y-3">
      <label className="block">
        <span className="text-fg text-sm font-medium">
          Type your email to confirm:{' '}
          <code className="text-fg-muted font-mono text-xs">{userEmail || '(no email)'}</code>
        </span>
        <input
          name="confirmation"
          type="email"
          autoComplete="off"
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          className="border-border bg-card text-fg mt-1 block w-full rounded-md border px-3 py-2 text-sm"
          placeholder={userEmail}
          required
        />
      </label>
      {state?.error && <p className="text-xs text-[color:var(--accent-danger)]">{state.error}</p>}
      <button
        type="submit"
        disabled={!matches || pending}
        className="inline-flex h-10 items-center justify-center rounded-md bg-[color:var(--accent-danger)] px-4 text-sm font-semibold text-white disabled:opacity-50"
      >
        {pending ? 'Scheduling…' : 'Delete my account'}
      </button>
    </form>
  );
}
