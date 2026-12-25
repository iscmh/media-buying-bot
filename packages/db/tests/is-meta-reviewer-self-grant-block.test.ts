/**
 * Polish-31.0.98: regression test for the is_meta_reviewer self-grant
 * guard added in supabase/migrations/0053_lock_is_meta_reviewer.sql.
 *
 * Scenario: a user hits the Supabase PostgREST endpoint directly with
 * their JWT and tries to UPDATE their own user_settings row to set
 * is_meta_reviewer = true. The generic update_own RLS policy allows
 * the row-level write; the trigger from migration 0053 must still
 * refuse the column-level change.
 *
 * Skip-if-unavailable: requires TEST_DATABASE_URL. Note the test uses
 * SET LOCAL ROLE authenticated to simulate the PostgREST transport
 * surface; a real deployment serves that role via PostgREST + JWT.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { closeDb, getDb, schema } from '../src';
import { eq } from 'drizzle-orm';

const skip = !process.env.TEST_DATABASE_URL;

describe.skipIf(skip)('Polish-31.0.98: is_meta_reviewer self-grant block', () => {
  let admin: postgres.Sql;
  let userId: string;

  beforeAll(async () => {
    if (!process.env.DATABASE_URL && process.env.TEST_DATABASE_URL) {
      process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
    }
    admin = postgres(process.env.TEST_DATABASE_URL!, { prepare: false });
    const [row] = await admin<{ id: string }[]>`
      insert into auth.users (id, email, instance_id, aud, role, raw_user_meta_data)
      values (gen_random_uuid(), 'meta-reviewer-guard-test@local.test',
              '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', '{}'::jsonb)
      returning id`;
    userId = row!.id;

    // The auth.users trigger normally seeds a user_settings row; in test
    // we seed it explicitly so the block target exists.
    const db = getDb();
    await db.insert(schema.userSettings).values({ userId }).onConflictDoNothing();
  });

  afterAll(async () => {
    if (admin && userId) {
      await admin`delete from auth.users where id = ${userId}`;
    }
    await admin?.end();
    await closeDb();
  });

  it('authenticated role: UPDATE setting is_meta_reviewer=true is refused', async () => {
    // Simulate the PostgREST path: role = authenticated and auth.uid()
    // resolves to the user's id via the request.jwt.claim.sub setting
    // (same mechanism Supabase's auth.uid() reads under GoTrue). The
    // generic update_own RLS policy then accepts the row, giving the
    // 0053 trigger a chance to fire on the is_meta_reviewer change.
    const scoped = postgres(process.env.TEST_DATABASE_URL!, { prepare: false });
    let threw: Error | null = null;
    try {
      await scoped.begin(async (sql) => {
        await sql.unsafe(`set local request.jwt.claim.sub = '${userId}'`);
        await sql`set local role authenticated`;
        await sql`update public.user_settings set is_meta_reviewer = true where user_id = ${userId}`;
      });
    } catch (err) {
      threw = err as Error;
    } finally {
      await scoped.end();
    }
    expect(threw).not.toBeNull();
    expect(threw!.message).toMatch(/is_meta_reviewer can only be set by service_role/);
  });

  it('authenticated role: multi-column payload including is_meta_reviewer refused as a whole', async () => {
    // A PostgREST payload that touches both a legitimate column and
    // is_meta_reviewer. The trigger must refuse the whole statement
    // rather than silently honour the legitimate field.
    const scoped = postgres(process.env.TEST_DATABASE_URL!, { prepare: false });
    let threw: Error | null = null;
    try {
      await scoped.begin(async (sql) => {
        await sql.unsafe(`set local request.jwt.claim.sub = '${userId}'`);
        await sql`set local role authenticated`;
        await sql`update public.user_settings
                  set is_meta_reviewer = true, daily_generation_volume = 9
                  where user_id = ${userId}`;
      });
    } catch (err) {
      threw = err as Error;
    } finally {
      await scoped.end();
    }
    expect(threw).not.toBeNull();
    expect(threw!.message).toMatch(/is_meta_reviewer can only be set by service_role/);
  });

  it('service_role (postgres via Drizzle): UPDATE setting is_meta_reviewer=true succeeds', async () => {
    // The admin provisioning path at /admin/reviewer-account uses
    // getDb() which connects as the DATABASE_URL role (postgres in
    // production, matched here). The trigger must let this through.
    const db = getDb();
    await db
      .update(schema.userSettings)
      .set({ isMetaReviewer: true })
      .where(eq(schema.userSettings.userId, userId));
    const row = await db.query.userSettings.findFirst({
      where: eq(schema.userSettings.userId, userId),
      columns: { isMetaReviewer: true },
    });
    expect(row?.isMetaReviewer).toBe(true);

    // Clean up so repeated test runs stay deterministic.
    await db
      .update(schema.userSettings)
      .set({ isMetaReviewer: false })
      .where(eq(schema.userSettings.userId, userId));
  });

  it('authenticated role: UPDATE of OTHER fields still works (does not accidentally block)', async () => {
    const scoped = postgres(process.env.TEST_DATABASE_URL!, { prepare: false });
    let ok = false;
    try {
      await scoped.begin(async (sql) => {
        await sql.unsafe(`set local request.jwt.claim.sub = '${userId}'`);
        await sql`set local role authenticated`;
        // generation_volume is a plain column; the trigger should not interfere.
        await sql`update public.user_settings set daily_generation_volume = 7 where user_id = ${userId}`;
      });
      ok = true;
    } finally {
      await scoped.end();
    }
    expect(ok).toBe(true);
  });
});
