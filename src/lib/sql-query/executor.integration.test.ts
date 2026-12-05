import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { executeSqlQuery } from './executor';
import { sqlQuerySchema } from './schema';
const enabled = process.env.AGGREGATE_INTEGRATION === '1';
const site = randomUUID(),
  session = randomUUID();
const role = `sql_reader_${randomUUID().replaceAll('-', '')}`,
  password = randomUUID();
let setup: Client, readerUrl: string;
const execute = (sql: string, parameters: (string | boolean | null)[] = [], maxRows = 100) =>
  executeSqlQuery(sqlQuerySchema.parse({ sql, parameters, maxRows }), new AbortController().signal);

describe.runIf(enabled)('administrator SQL on disposable PostgreSQL', () => {
  beforeAll(async () => {
    const target = new URL(process.env.AGGREGATE_TEST_DATABASE_URL);
    if (
      !['127.0.0.1', 'localhost'].includes(target.hostname) ||
      target.pathname !== '/umami_aggregate_test'
    )
      throw Error('Disposable local database only.');
    setup = new Client({ connectionString: target.toString() });
    await setup.connect();
    await setup.query(
      `CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`,
    );
    await setup.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
    await setup.query(
      `GRANT SELECT ON public.website_event, public.event_data, public.session, public.session_data TO ${role}`,
    );
    await setup.query('INSERT INTO website(website_id,name) VALUES($1,$2)', [site, 'SQL fixture']);
    await setup.query('INSERT INTO session(session_id,website_id) VALUES($1,$2)', [session, site]);
    await setup.query(
      `INSERT INTO website_event(event_id,website_id,session_id,visit_id,created_at,url_path,event_type,event_name)
      SELECT md5($1 || n::text)::uuid, $1::uuid, $2::uuid, $2::uuid, '2026-11-01'::timestamptz, '/', 2, 'sql-fixture'
      FROM generate_series(1,1200) n`,
      [site, session],
    );
    await setup.query(
      `INSERT INTO event_data(event_data_id,website_id,website_event_id,data_key,data_type,string_value)
      SELECT md5(event_id::text || 'data')::uuid, website_id,event_id,'payload',1,repeat('x',500) FROM website_event WHERE website_id=$1`,
      [site],
    );
    target.username = role;
    target.password = password;
    readerUrl = target.toString();
    vi.stubEnv('SQL_QUERY_DATABASE_URL', readerUrl);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (setup) {
      await setup.query(`DROP OWNED BY ${role}`);
      await setup.query(`DROP ROLE ${role}`);
      await setup.end();
    }
  });
  test('returns text values, binds exact parameters, joins/CTEs and preserves duplicate column names', async () => {
    const result = await execute(
      'with a as (select count(*) as n from website_event where website_id=$1::uuid) select n,n,$2::numeric as amount from a',
      [site, '9007199254740993.12345678'],
    );
    expect(result.rows).toEqual([['1200', '1200', '9007199254740993.12345678']]);
    expect(result.columns.map(c => c.name)).toEqual(['n', 'n', 'amount']);
    expect(result.truncated).toBe(false);
    expect(
      (
        await execute(
          "select coalesce(nullif(string_value,''),'none') from event_data where website_id=$1::uuid",
          [site],
          1,
        )
      ).rows[0][0],
    ).toHaveLength(500);
  });
  test('caps rows with explicit truncation and rejects oversized responses', async () => {
    const result = await execute(
      'select event_id from website_event where website_id=$1::uuid order by event_id',
      [site],
      3,
    );
    expect(result.rows).toHaveLength(3);
    expect(result.truncated).toBe(true);
    await expect(
      execute(
        'select string_value,string_value,string_value,string_value,string_value from event_data where website_id=$1::uuid',
        [site],
        1000,
      ),
    ).rejects.toMatchObject({ code: 'QUERY_LIMIT_EXCEEDED' });
  });
  test('rejects privileged connections and database permissions independently reject writes', async () => {
    vi.stubEnv('SQL_QUERY_DATABASE_URL', process.env.AGGREGATE_TEST_DATABASE_URL);
    await expect(execute('select 1')).rejects.toMatchObject({ code: 'SQL_NOT_CONFIGURED' });
    vi.stubEnv('SQL_QUERY_DATABASE_URL', readerUrl);
    const client = new Client({ connectionString: readerUrl });
    await client.connect();
    try {
      await expect(client.query('DELETE FROM event_data')).rejects.toMatchObject({ code: '42501' });
    } finally {
      await client.end();
    }
  });
  const expensive = `select count(*) from website_event a cross join website_event b cross join website_event c cross join website_event d where a.website_id=$1::uuid and b.website_id=$1::uuid and c.website_id=$1::uuid and d.website_id=$1::uuid`;
  test('cancels active database work and closes the dedicated session', async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 200);
    const start = Date.now();
    try {
      await expect(
        executeSqlQuery(
          sqlQuerySchema.parse({ sql: expensive, parameters: [site] }),
          controller.signal,
        ),
      ).rejects.toBeDefined();
    } finally {
      clearTimeout(timer);
    }
    expect(Date.now() - start).toBeLessThan(4000);
    const state = await setup.query(
      "SELECT count(*) FROM pg_stat_activity WHERE application_name LIKE 'admin-sql-%' AND state='active'",
    );
    expect(state.rows[0].count).toBe('0');
  });
  test('database enforces the statement timeout', async () => {
    await expect(execute(expensive, [site])).rejects.toMatchObject({ code: '57014' });
  }, 15000);
});
