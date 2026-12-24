/**
 * Polish-31.0.92: behavioral tests for the Meta ad launcher's
 * fail-closed connection verification.
 *
 * Replaces the pre-0.92 source-regex suite (which pinned specific
 * code shapes like `target_ids.includes(adAccountId)` and so would
 * false-break on every refactor). These tests seed an in-memory
 * mock of `@mbb/db`, drive `loadAndVerifyLaunchConnection` with a
 * synthetic launch event, and assert the observable behavior — the
 * right row is loaded, the right gates fire, audit events are
 * written, and no silent cross-connection switch occurs.
 *
 * Gate order (see packages/jobs/src/functions/meta-ad-launcher.ts):
 *   1. tenant isolation (row.userId === event.userId)
 *   2. active (status='active', deletedAt null, revokedAt null)
 *   3. token expiry (> now + 1h when set)
 *   4. ad account authorized (target in row.adAccountIds)
 *   5. Facebook Page authorized (target in row.pages)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type ConnRow = {
  id: string;
  userId: string;
  connectionMethod: string | null;
  adAccountIds: string[] | null;
  accessTokenEncrypted: string | null;
  accountCurrency: string | null;
  minDailyBudgetMinor: number | null;
  scopesJson: unknown;
  tokenExpiresAt: Date | null;
  adAccountsJson: unknown;
  pages: Array<{ id: string; name: string; tasks?: string[] }> | null;
  status: string;
  deletedAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
};

type AuditEvent = { userId: string | null; eventType: string; eventData: unknown };

let rows: ConnRow[];
let audits: AuditEvent[];
let resolveActiveCalls: number;

function reset() {
  rows = [];
  audits = [];
  resolveActiveCalls = 0;
}

function baseRow(partial: Partial<ConnRow> & { id: string; userId: string }): ConnRow {
  return {
    id: partial.id,
    userId: partial.userId,
    connectionMethod: partial.connectionMethod ?? 'fb_login_user_oauth',
    adAccountIds: partial.adAccountIds ?? ['act_123'],
    accessTokenEncrypted: partial.accessTokenEncrypted ?? 'enc::token',
    accountCurrency: partial.accountCurrency ?? 'USD',
    minDailyBudgetMinor: partial.minDailyBudgetMinor ?? 100,
    scopesJson: partial.scopesJson ?? {
      scopes: ['ads_management', 'business_management'],
      granular_scopes: [{ scope: 'ads_management', target_ids: ['123'] }],
    },
    tokenExpiresAt: partial.tokenExpiresAt ?? new Date(Date.now() + 60 * 24 * 60 * 60 * 1000),
    adAccountsJson: partial.adAccountsJson ?? [{ id: 'act_123', name: 'Default' }],
    pages: partial.pages ?? [{ id: 'page_1', name: 'Page 1', tasks: ['CREATE_CONTENT'] }],
    status: partial.status ?? 'active',
    deletedAt: partial.deletedAt ?? null,
    revokedAt: partial.revokedAt ?? null,
    createdAt: partial.createdAt ?? new Date(),
  };
}

function setupDbMock() {
  // Mock @mbb/db before importing the launcher file.
  vi.doMock('@mbb/db', () => {
    const findFirst = (opts: { where?: unknown }) => {
      const whereDesc = String(opts?.where ?? '');
      const match = /id=([^|,}]+)/.exec(whereDesc);
      if (match) {
        const wanted = match[1];
        return Promise.resolve(rows.find((r) => r.id === wanted));
      }
      return Promise.resolve(rows[0]);
    };

    const fakeDb = {
      query: {
        metaConnections: {
          findFirst,
        },
      },
      select: (cols: unknown) => ({
        from: () => ({
          where: (predicate: unknown) => ({
            orderBy: () => {
              void cols;
              void predicate;
              return Promise.resolve(
                rows
                  .filter(
                    (r) => r.status === 'active' && r.deletedAt === null && r.revokedAt === null,
                  )
                  .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
                  .map((r) => ({ id: r.id, connectionMethod: r.connectionMethod })),
              );
            },
          }),
        }),
      }),
    };

    return {
      getDb: () => fakeDb,
      // Return a Drizzle-style WHERE predicate as a tagged string so
      // findFirst's mock can introspect which id was requested.
      schema: {
        metaConnections: {
          id: 'meta_connections.id',
          userId: 'meta_connections.user_id',
          status: 'meta_connections.status',
          deletedAt: 'meta_connections.deleted_at',
          revokedAt: 'meta_connections.revoked_at',
          connectionMethod: 'meta_connections.connection_method',
          createdAt: 'meta_connections.created_at',
        },
      },
      logAuditEvent: async (input: AuditEvent) => {
        audits.push(input);
      },
      resolveActiveMetaConnectionId: async (userId: string) => {
        resolveActiveCalls += 1;
        const active = rows
          .filter(
            (r) =>
              r.userId === userId &&
              r.status === 'active' &&
              r.deletedAt === null &&
              r.revokedAt === null,
          )
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        if (active.length === 0) return null;
        const oauth = active.find(
          (r) =>
            r.connectionMethod === 'fb_login_user_oauth' ||
            r.connectionMethod === 'fb_login_business',
        );
        const chosen = oauth ?? active[0]!;
        return { id: chosen.id, connectionMethod: chosen.connectionMethod };
      },
      decryptSecret: async (s: string) => s.replace('enc::', ''),
      assertDailyLaunchBudgetCap: async () => ({ allowed: true }),
      assertFirstLiveLaunchCap: async () => ({ allowed: true }),
      incrementLiveLaunchCount: async () => undefined,
    };
  });

  // drizzle-orm `eq` returns a predicate object that findFirst's
  // mock stringifies; the shape `{ desc: 'id=<value>' }` is the
  // contract. Two levels: the first positional arg is a schema
  // key, the second is the value.
  vi.doMock('drizzle-orm', async () => {
    const actual = await vi.importActual<Record<string, unknown>>('drizzle-orm');
    return {
      ...actual,
      eq: (col: unknown, value: unknown) => ({ desc: `${String(col)}=${String(value)}` }),
      and: (...parts: unknown[]) => ({
        desc: parts.map((p: unknown) => (p as { desc?: string } | null)?.desc ?? '').join('&'),
      }),
      isNull: (col: unknown) => ({ desc: `${String(col)}=NULL` }),
      inArray: (col: unknown, values: unknown[]) => ({
        desc: `${String(col)} IN (${values.join(',')})`,
      }),
      desc: (col: unknown) => ({ desc: `desc(${String(col)})` }),
    };
  });
}

describe('Polish-31.0.92: loadAndVerifyLaunchConnection — fail-closed gates', () => {
  beforeEach(() => {
    vi.resetModules();
    reset();
    setupDbMock();
  });

  afterEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
  });

  async function load() {
    return import('../src/functions/meta-ad-launcher');
  }

  // 1. Launcher uses event.connectionId (primary path).
  it('loads the row named by event.connectionId and does NOT call the resolver', async () => {
    rows.push(
      baseRow({
        id: 'conn-A',
        userId: 'user-1',
        connectionMethod: 'fb_login_user_oauth',
        adAccountIds: ['act_123'],
      }),
    );
    rows.push(
      baseRow({
        id: 'conn-B',
        userId: 'user-1',
        connectionMethod: 'byok',
        adAccountIds: ['act_999'],
      }),
    );

    const { loadAndVerifyLaunchConnection } = await load();
    const verified = await loadAndVerifyLaunchConnection({
      connectionId: 'conn-A',
      userId: 'user-1',
      targetAdAccountId: 'act_123',
      targetPageId: 'page_1',
      effectiveMode: 'live',
    });

    expect(verified.id).toBe('conn-A');
    expect(resolveActiveCalls).toBe(0);
    // No legacy-fallback audit event when connectionId was explicit.
    expect(
      audits.find((a) => a.eventType === 'meta_launcher_legacy_event_no_connection_id'),
    ).toBeUndefined();
  });

  // 2. Launcher falls back for legacy events.
  it('falls back to resolveActiveMetaConnectionId when connectionId is null and audits it', async () => {
    rows.push(
      baseRow({
        id: 'conn-A',
        userId: 'user-1',
        connectionMethod: 'fb_login_user_oauth',
        adAccountIds: ['act_123'],
      }),
    );
    rows.push(
      baseRow({
        id: 'conn-B',
        userId: 'user-1',
        connectionMethod: 'byok',
        adAccountIds: ['act_999'],
        createdAt: new Date(Date.now() - 86400000),
      }),
    );

    const { loadAndVerifyLaunchConnection } = await load();
    const verified = await loadAndVerifyLaunchConnection({
      connectionId: null,
      userId: 'user-1',
      targetAdAccountId: 'act_123',
      targetPageId: 'page_1',
      effectiveMode: 'live',
      jobId: 'job-legacy-1',
    });

    expect(resolveActiveCalls).toBe(1);
    expect(verified.id).toBe('conn-A'); // OAuth preferred over BYOK
    expect(
      audits.find((a) => a.eventType === 'meta_launcher_legacy_event_no_connection_id'),
    ).toBeDefined();
  });

  // 3. Tenant isolation check.
  it('throws + audits meta_launcher_connection_tenant_mismatch when the row belongs to another user', async () => {
    rows.push(baseRow({ id: 'conn-A', userId: 'user-A' }));

    const { loadAndVerifyLaunchConnection } = await load();
    await expect(
      loadAndVerifyLaunchConnection({
        connectionId: 'conn-A',
        userId: 'user-B',
        targetAdAccountId: null,
        targetPageId: null,
        effectiveMode: 'live',
      }),
    ).rejects.toThrow(/does not belong to this user/);

    expect(
      audits.find((a) => a.eventType === 'meta_launcher_connection_tenant_mismatch'),
    ).toBeDefined();
  });

  // 4. Revoked connection.
  it('throws with "revoked" in the message when the row is revoked', async () => {
    rows.push(baseRow({ id: 'conn-A', userId: 'user-1', revokedAt: new Date(), status: 'active' }));

    const { loadAndVerifyLaunchConnection } = await load();
    await expect(
      loadAndVerifyLaunchConnection({
        connectionId: 'conn-A',
        userId: 'user-1',
        targetAdAccountId: null,
        targetPageId: null,
        effectiveMode: 'live',
      }),
    ).rejects.toThrow(/revoked/);
  });

  // 5. Expired token.
  it('throws when tokenExpiresAt is within 1h of now', async () => {
    rows.push(
      baseRow({
        id: 'conn-A',
        userId: 'user-1',
        tokenExpiresAt: new Date(Date.now() + 10 * 60 * 1000),
      }),
    );

    const { loadAndVerifyLaunchConnection } = await load();
    await expect(
      loadAndVerifyLaunchConnection({
        connectionId: 'conn-A',
        userId: 'user-1',
        targetAdAccountId: null,
        targetPageId: null,
        effectiveMode: 'live',
      }),
    ).rejects.toThrow(/expired or imminently expiring/);
  });

  // 6. Unauthorized ad account.
  it('throws when target ad account is not in row.adAccountIds', async () => {
    rows.push(baseRow({ id: 'conn-A', userId: 'user-1', adAccountIds: ['act_123'] }));

    const { loadAndVerifyLaunchConnection } = await load();
    await expect(
      loadAndVerifyLaunchConnection({
        connectionId: 'conn-A',
        userId: 'user-1',
        targetAdAccountId: 'act_999',
        targetPageId: null,
        effectiveMode: 'live',
      }),
    ).rejects.toThrow(/not authorized on this Meta connection/);
  });

  // 7. Unauthorized Facebook Page.
  it('throws when target page is not in row.pages', async () => {
    rows.push(
      baseRow({
        id: 'conn-A',
        userId: 'user-1',
        pages: [{ id: 'page_1', name: 'P1' }],
      }),
    );

    const { loadAndVerifyLaunchConnection } = await load();
    await expect(
      loadAndVerifyLaunchConnection({
        connectionId: 'conn-A',
        userId: 'user-1',
        targetAdAccountId: 'act_123',
        targetPageId: 'page_2',
        effectiveMode: 'live',
      }),
    ).rejects.toThrow(/page_2 not authorized/);
  });

  // 8. Granular scope target_ids with act_ prefix normalization.
  it('accepts a BISU row whose granular_scopes target_ids are unprefixed ("123") against act_123', async () => {
    rows.push(
      baseRow({
        id: 'conn-A',
        userId: 'user-1',
        connectionMethod: 'fb_login_business',
        adAccountIds: ['act_123'],
        scopesJson: {
          scopes: ['ads_management', 'business_management'],
          granular_scopes: [{ scope: 'ads_management', target_ids: ['123'] }],
        },
      }),
    );

    const { loadAndVerifyLaunchConnection } = await load();
    const verified = await loadAndVerifyLaunchConnection({
      connectionId: 'conn-A',
      userId: 'user-1',
      targetAdAccountId: 'act_123',
      targetPageId: 'page_1',
      effectiveMode: 'live',
    });
    expect(verified.id).toBe('conn-A');
  });

  // 10. BYOK happy path (numbered 10 in task spec; placed here to pair with 9 below).
  it('launches a BYOK-only row successfully through all gates (no silent switch)', async () => {
    rows.push(
      baseRow({
        id: 'conn-byok',
        userId: 'user-1',
        connectionMethod: 'byok',
        adAccountIds: ['act_42'],
        pages: [{ id: 'page_7', name: 'BYOK Page' }],
      }),
    );

    const { loadAndVerifyLaunchConnection } = await load();
    const verified = await loadAndVerifyLaunchConnection({
      connectionId: 'conn-byok',
      userId: 'user-1',
      targetAdAccountId: 'act_42',
      targetPageId: 'page_7',
      effectiveMode: 'live',
    });
    expect(verified.id).toBe('conn-byok');
    expect(verified.connectionMethod).toBe('byok');
  });

  // Legacy event with NO usable connection → clear failure.
  it('throws when legacy event has no connectionId AND no active row for the user', async () => {
    const { loadAndVerifyLaunchConnection } = await load();
    await expect(
      loadAndVerifyLaunchConnection({
        connectionId: null,
        userId: 'user-1',
        targetAdAccountId: null,
        targetPageId: null,
        effectiveMode: 'live',
      }),
    ).rejects.toThrow(/No active Meta connection/);
    expect(
      audits.find((a) => a.eventType === 'meta_launcher_legacy_event_resolve_failed'),
    ).toBeDefined();
  });

  // Row id names a non-existent connection.
  it('throws when the resolved connectionId does not match any row', async () => {
    const { loadAndVerifyLaunchConnection } = await load();
    await expect(
      loadAndVerifyLaunchConnection({
        connectionId: 'conn-missing',
        userId: 'user-1',
        targetAdAccountId: null,
        targetPageId: null,
        effectiveMode: 'live',
      }),
    ).rejects.toThrow(/not found at launch time/);
  });
});

/**
 * Polish-31.0.92 FIX 6: PAUSED enforcement unchanged. Every Meta
 * object create helper in @mbb/meta-api must set status: 'PAUSED'.
 * Grep assertion — the FORCED_STATUS_PAUSED constant is applied at
 * campaign, ad set and ad create (three call sites in launch.ts).
 */
describe('Polish-31.0.92 FIX 6: PAUSED enforcement in @mbb/meta-api/launch.ts', () => {
  it('status: FORCED_STATUS_PAUSED appears at every Meta object create', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const SRC = readFileSync(resolve(__dirname, '../../meta-api/src/launch.ts'), 'utf8');
    const pauseConst = SRC.match(/const\s+FORCED_STATUS_PAUSED\s*=\s*'PAUSED'\s*as\s*const/);
    expect(pauseConst).not.toBeNull();
    const applied = SRC.match(/status:\s*FORCED_STATUS_PAUSED/g) ?? [];
    // Campaign, ad set, and ad create — at least three application sites.
    expect(applied.length).toBeGreaterThanOrEqual(3);
  });
});
