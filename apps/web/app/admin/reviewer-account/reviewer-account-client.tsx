'use client';

import * as React from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { createReviewerAccountAction, type CreateReviewerAccountResult } from './actions';

/**
 * Polish-31.0.97: client half of the reviewer-account admin page.
 * Shows a simple form; on submit renders the generated credentials
 * exactly once. The password is never fetched from the server after
 * creation — if the admin loses the page, mint a new one.
 */
export function ReviewerAccountClient(): React.ReactElement {
  const [result, setResult] = React.useState<CreateReviewerAccountResult | null>(null);
  const [pending, setPending] = React.useState(false);
  const [copied, setCopied] = React.useState<'email' | 'password' | null>(null);

  async function onSubmit(ev: React.FormEvent<HTMLFormElement>) {
    ev.preventDefault();
    setPending(true);
    setResult(null);
    const fd = new FormData(ev.currentTarget);
    try {
      const res = await createReviewerAccountAction(fd);
      setResult(res);
    } finally {
      setPending(false);
    }
  }

  async function copy(text: string, which: 'email' | 'password') {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(which);
      setTimeout(() => setCopied(null), 2000);
    } catch {
      /* noop */
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-sm font-medium">Provision reviewer</CardTitle>
      </CardHeader>
      <CardContent>
        {!result && (
          <form onSubmit={onSubmit} className="space-y-4">
            <label className="block">
              <span className="text-fg text-sm font-medium">Reviewer email</span>
              <input
                name="email"
                type="email"
                required
                autoComplete="off"
                placeholder="meta-reviewer@example.com"
                className="border-border bg-card text-fg mt-1 block w-full rounded-md border px-3 py-2 text-sm"
              />
              <span className="text-fg-muted mt-1 block text-xs">
                Use the email Meta's reviewer provides. We'll generate the password server-side.
              </span>
            </label>
            <button
              type="submit"
              disabled={pending}
              className="inline-flex h-10 items-center justify-center rounded-md bg-[color:var(--accent-primary)] px-4 text-sm font-semibold text-white disabled:opacity-50"
            >
              {pending ? 'Creating…' : 'Create reviewer account'}
            </button>
          </form>
        )}

        {result && !result.ok && (
          <div className="border-[color:var(--accent-danger)]/40 bg-[color:var(--accent-danger)]/5 text-fg rounded-md border p-3 text-sm">
            <p className="font-semibold">Failed to create reviewer account</p>
            <p className="text-fg-muted mt-1">{result.error}</p>
            <button onClick={() => setResult(null)} className="text-fg mt-3 text-xs underline">
              Try again
            </button>
          </div>
        )}

        {result && result.ok && (
          <div className="space-y-3">
            <div className="border-[color:var(--accent-success)]/40 bg-[color:var(--accent-success)]/5 rounded-md border p-3">
              <p className="text-fg font-semibold">Reviewer account created</p>
              <p className="text-fg-muted mt-1 text-xs leading-relaxed">
                Copy the credentials below <strong>now</strong>. The password is shown once and is
                not stored in plaintext anywhere. If you lose it, create a new reviewer account.
              </p>
            </div>

            <div className="space-y-2">
              <div className="flex items-center gap-2">
                <label className="text-fg-muted w-24 text-xs">Email</label>
                <code className="bg-card-subtle text-fg flex-1 rounded border px-2 py-1 font-mono text-sm">
                  {result.email}
                </code>
                <button
                  onClick={() => copy(result.email!, 'email')}
                  className="border-border-subtle text-fg h-8 rounded border px-2 text-xs"
                >
                  {copied === 'email' ? 'Copied' : 'Copy'}
                </button>
              </div>
              <div className="flex items-center gap-2">
                <label className="text-fg-muted w-24 text-xs">Password</label>
                <code className="bg-card-subtle text-fg flex-1 rounded border px-2 py-1 font-mono text-sm">
                  {result.password}
                </code>
                <button
                  onClick={() => copy(result.password!, 'password')}
                  className="border-border-subtle text-fg h-8 rounded border px-2 text-xs"
                >
                  {copied === 'password' ? 'Copied' : 'Copy'}
                </button>
              </div>
              <div className="text-fg-subtle text-xs">
                Supabase user id: <code className="font-mono">{result.userId}</code>
              </div>
            </div>

            <button onClick={() => setResult(null)} className="text-fg mt-2 text-xs underline">
              Create another
            </button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
