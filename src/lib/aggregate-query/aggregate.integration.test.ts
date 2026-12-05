// Run only against the disposable databases documented in docs/aggregate-query.md.

import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createClient } from '@clickhouse/client';
import bcrypt from 'bcryptjs';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { type Backend, compileAggregate } from './compiler';
import { compileAggregate as compileBeforePushdown } from './__fixtures__/compiler-before-pushdown';
import { normalizePlan } from './estimate';
import { formatAggregateResult } from './result';
import { parseAggregateQuery } from './schema';

const enabled = process.env.AGGREGATE_INTEGRATION === '1';
const require = createRequire(import.meta.url);
// Use the pg driver owned by the existing Prisma adapter; no production dependency is added.
const { Pool } = createRequire(require.resolve('@prisma/adapter-pg'))('pg');
const site = randomUUID(),
  otherSite = randomUUID();
let pool: any, ch: ReturnType<typeof createClient>;
let fixtureSession: string;
const start = 1793491200000,
  end = 1794096000000;
const prop = (key: string, type = 'string') => ({ kind: 'property', key, type });
const base = () => ({
  version: 1,
  range: { startAt: start, endAt: end },
  events: { names: ['purchase', 'view'], type: 'custom' },
  metrics: [{ id: 'events', op: 'count' }],
});

describe.runIf(enabled)('real database aggregate parity', () => {
  beforeAll(async () => {
    const pgUrl = process.env.AGGREGATE_TEST_DATABASE_URL;
    const chUrl = process.env.AGGREGATE_TEST_CLICKHOUSE_URL;
    for (const url of [pgUrl, chUrl]) {
      const target = new URL(url);
      if (
        !['127.0.0.1', 'localhost'].includes(target.hostname) ||
        target.pathname !== '/umami_aggregate_test'
      )
        throw new Error('Use disposable local umami_aggregate_test databases only.');
    }
    pool = new Pool({ connectionString: pgUrl, max: 2 });
    const target = new URL(chUrl);
    ch = createClient({
      url: target.origin,
      database: 'umami_aggregate_test',
      username: target.username,
      password: target.password,
    });
    const ddl = readFileSync('db/clickhouse/schema.sql', 'utf8').split(
      'CREATE TABLE umami.session_data',
    )[0];
    for (const statement of ddl
      .split(';')
      .map(s => s.trim())
      .filter(Boolean))
      await ch.command({
        query: statement.replaceAll(
          'CREATE TABLE umami.',
          'CREATE TABLE IF NOT EXISTS umami_aggregate_test.',
        ),
      });
    await pool.query('INSERT INTO website(website_id,name) VALUES($1,$2),($3,$4)', [
      site,
      'Aggregate fixture',
      otherSite,
      'Other fixture',
    ]);
    const sessions = [randomUUID(), randomUUID(), randomUUID()];
    fixtureSession = sessions[0];
    for (let i = 0; i < sessions.length; i++)
      await pool.query('INSERT INTO session(session_id,website_id,country) VALUES($1,$2,$3)', [
        sessions[i],
        site,
        i === 2 ? 'SG' : 'CN',
      ]);
    const cases = [
      ['purchase', 0, 'A', '10.1250'],
      ['purchase', 0, 'A', '-0.1250'],
      ['purchase', 1, 'B', '25.0000'],
      ['view', 0, 'A', null],
      ['view', 2, 'B', 'string:99'],
      ['purchase', 2, null, '0.0000'],
      ['purchase', 2, 'A', '0.0001'],
      ['purchase', 1, 'B', '999.0000'],
    ] as const;
    for (let i = 0; i < cases.length; i++) {
      const [name, si, product, amount] = cases[i],
        event = randomUUID();
      const date = new Date(i === 7 ? end : start + i * 1000);
      await pool.query(
        'INSERT INTO website_event(event_id,website_id,session_id,visit_id,created_at,url_path,event_type,event_name) VALUES($1,$2,$3,$4,$5,$6,2,$7)',
        [event, site, sessions[si], sessions[si], date, '/', name],
      );
      await ch.insert({
        table: 'website_event',
        format: 'JSONEachRow',
        values: [
          {
            website_id: site,
            event_id: event,
            session_id: sessions[si],
            visit_id: sessions[si],
            created_at: date.toISOString().replace('T', ' ').slice(0, 19),
            url_path: '/',
            event_type: 2,
            event_name: name,
            country: si === 2 ? 'SG' : 'CN',
          },
        ],
      });
      const props: Array<[string, string, number]> = [['active', 'true', 3]];
      if (product !== null) props.push(['product', product, 1]);
      if (amount !== null)
        props.push([
          'amount',
          amount.startsWith('string:') ? amount.slice(7) : amount,
          amount.startsWith('string:') ? 1 : 2,
        ]);
      for (const [key, value, type] of props) {
        await pool.query(
          'INSERT INTO event_data(event_data_id,website_id,website_event_id,data_key,data_type,string_value,number_value,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
          [
            randomUUID(),
            site,
            event,
            key,
            type,
            type === 2 ? null : value,
            type === 2 ? value : null,
            date,
          ],
        );
        await ch.insert({
          table: 'event_data',
          format: 'JSONEachRow',
          values: [
            {
              website_id: site,
              event_id: event,
              session_id: sessions[si],
              created_at: date.toISOString().replace('T', ' ').slice(0, 19),
              data_key: key,
              data_type: type,
              string_value: type === 2 ? null : value,
              number_value: type === 2 ? value : null,
            },
          ],
        });
      }
    }
    if (process.env.AGGREGATE_BROWSER_FIXTURE) {
      const userId = randomUUID(),
        username = `aggregate-${userId.slice(0, 8)}`;
      const password = randomUUID();
      await pool.query(
        'INSERT INTO "user"(user_id, username, password, role) VALUES($1,$2,$3,$4)',
        [userId, username, bcrypt.hashSync(password, 10), 'user'],
      );
      await pool.query('UPDATE website SET user_id=$1, domain=$2 WHERE website_id=$3', [
        userId,
        'example.test',
        site,
      ]);
      writeFileSync(
        process.env.AGGREGATE_BROWSER_FIXTURE,
        JSON.stringify({ websiteId: site, username, password }),
        { mode: 0o600 },
      );
    }
  }, 60000);
  afterAll(async () => {
    await pool?.end();
    await ch?.close();
  });

  const execute = async (input: any, backend: Backend, websiteId = site) => {
    const query = parseAggregateQuery(input);
    const run = async (compile: typeof compileAggregate) => {
      try {
        const compiled = compile(query, websiteId, backend);
        const rows =
          backend === 'postgresql'
            ? (await pool.query(compiled.sql, compiled.values)).rows
            : await (
                await ch.query({
                  query: compiled.sql,
                  query_params: compiled.params,
                  format: 'JSONEachRow',
                  clickhouse_settings: { join_use_nulls: 1 },
                })
              ).json<any>();
        return { result: formatAggregateResult(rows, query, query.range, 'test') };
      } catch (error) {
        return { error: error as Error & { code?: string } };
      }
    };
    const current = await run(compileAggregate),
      previous = await run(compileBeforePushdown);
    if (current.error || previous.error) {
      expect(current.error?.code).toEqual(previous.error?.code);
      expect(current.error?.message).toEqual(previous.error?.message);
      expect(current.error).toBeDefined();
      throw current.error;
    }
    expect(current.result.rows).toEqual(previous.result.rows);
    expect(current.result.page).toEqual(previous.result.page);
    expect(current.result.columns).toEqual(previous.result.columns);
    return current.result;
  };
  const both = async (query: any) => {
    const pg = await execute(query, 'postgresql'),
      clickhouse = await execute(query, 'clickhouse');
    expect(clickhouse.rows).toEqual(pg.rows);
    expect(clickhouse.page).toEqual(pg.page);
    return pg;
  };
  const addEvent = async (name: string, amount: string | null, date = new Date(start + 100000)) => {
    const event = randomUUID();
    await pool.query(
      'INSERT INTO website_event(event_id,website_id,session_id,visit_id,created_at,url_path,event_type,event_name) VALUES($1,$2,$3,$3,$4,$5,2,$6)',
      [event, site, fixtureSession, date, '/', name],
    );
    const record = {
      event_id: event,
      website_id: site,
      session_id: fixtureSession,
      visit_id: fixtureSession,
      created_at: date.toISOString().replace('T', ' ').slice(0, 19),
      url_path: '/',
      event_type: 2,
      event_name: name,
      country: 'CN',
    };
    await ch.insert({ table: 'website_event', values: [record], format: 'JSONEachRow' });
    if (amount !== null) {
      await pool.query(
        'INSERT INTO event_data(event_data_id,website_id,website_event_id,data_key,data_type,number_value,created_at) VALUES($1,$2,$3,$4,2,$5,$6)',
        [randomUUID(), site, event, 'amount', amount, date],
      );
      await ch.insert({
        table: 'event_data',
        values: [
          {
            website_id: site,
            session_id: fixtureSession,
            event_id: event,
            created_at: record.created_at,
            data_key: 'amount',
            data_type: 2,
            number_value: amount,
          },
        ],
        format: 'JSONEachRow',
      });
    }
    return record;
  };
  test('tuple sessions equal per-product sums, preserve scalar distinct and paginate global ranks', async () => {
    const tuple = {
      id: 'visitors',
      op: 'countDistinct',
      fields: [prop('product'), { kind: 'builtin', name: 'sessionId' }],
    };
    const query = {
      ...base(),
      metrics: [
        tuple,
        { id: 'sessions', op: 'countDistinct', field: { kind: 'builtin', name: 'sessionId' } },
        {
          ...tuple,
          id: 'purchases',
          filter: { field: { kind: 'builtin', name: 'eventName' }, op: 'eq', value: 'purchase' },
        },
        { id: 'typed', op: 'countDistinct', fields: [prop('product'), prop('amount', 'number')] },
      ],
    };
    expect((await both(query)).rows).toEqual([
      { visitors: '4', sessions: '3', purchases: '3', typed: '4' },
    ]);
    const perProduct = await both({
      ...base(),
      groupBy: [{ id: 'product', field: prop('product'), missing: 'exclude' }],
      metrics: [query.metrics[1]],
    });
    expect(perProduct.rows.reduce((sum, row) => sum + Number(row.sessions), 0)).toBe(4);
    const ranked = {
      ...base(),
      groupBy: [{ id: 'country', field: { kind: 'builtin', name: 'country' } }],
      metrics: [tuple],
      orderBy: [{ field: 'visitors', direction: 'desc' }],
      page: { limit: 1, offset: 0, includeTotal: true },
    };
    const first = await both(ranked);
    expect(first.rows).toEqual([{ country: 'CN', visitors: '2' }]);
    expect(first.page).toMatchObject({ totalGroups: '2', hasMore: true });
    expect((await both({ ...ranked, page: { ...ranked.page, offset: 1 } })).rows).toEqual([
      { country: 'SG', visitors: '2' },
    ]);
  }, 20000);

  test('tuple boundaries cannot collide, empty custom strings remain values and incomplete tuples are excluded', async () => {
    const pairs = [
      ['a|b', 'c'],
      ['a', 'b|c'],
      ['a|b', 'c'],
      ['', 'c'],
      ['a', null],
      [null, 'c'],
      [null, null],
    ];
    for (const pair of pairs) {
      const record = await addEvent('tuple', null);
      for (const [i, value] of pair.entries()) {
        if (value === null) continue;
        const key = `part${i}`;
        await pool.query(
          'INSERT INTO event_data(event_data_id,website_id,website_event_id,data_key,data_type,string_value,created_at) VALUES($1,$2,$3,$4,1,$5,$6)',
          [
            randomUUID(),
            site,
            record.event_id,
            key,
            value,
            new Date(`${record.created_at.replace(' ', 'T')}Z`),
          ],
        );
        await ch.insert({
          table: 'event_data',
          format: 'JSONEachRow',
          values: [
            {
              website_id: site,
              event_id: record.event_id,
              session_id: fixtureSession,
              created_at: record.created_at,
              data_key: key,
              data_type: 1,
              string_value: value,
            },
          ],
        });
      }
    }
    const query = {
      ...base(),
      events: { type: 'custom', names: ['tuple'] },
      metrics: [
        { id: 'pairs', op: 'countDistinct', fields: [prop('part0'), prop('part1')] },
        {
          id: 'four',
          op: 'countDistinct',
          fields: [
            prop('part0'),
            prop('part1'),
            { kind: 'builtin', name: 'sessionId' },
            { kind: 'builtin', name: 'country' },
          ],
        },
        { id: 'missing', op: 'countDistinct', fields: [prop('part0'), prop('absent')] },
      ],
    };
    expect((await both(query)).rows).toEqual([{ pairs: '3', four: '3', missing: '0' }]);
    expect(
      (await both({ ...query, events: { type: 'custom', names: ['no-events'] } })).rows,
    ).toEqual([{ pairs: '0', four: '0', missing: '0' }]);
  }, 20000);
  test('native decimal sums exceed JS safe integers without precision loss', async () => {
    for (let i = 0; i < 11; i++) await addEvent('big', '900719925474099.1234');
    const result = await both({
      ...base(),
      events: { type: 'custom', names: ['big'] },
      metrics: [{ id: 'sum', op: 'sum', field: prop('amount', 'number') }],
    });
    expect(result.rows).toEqual([{ sum: '9907919180215090.3574' }]);
  }, 20000);
  test('negative average ties round away from zero on both engines', async () => {
    for (let i = 0; i < 32; i++) await addEvent('round', i ? '0.0000' : '-0.0001');
    const result = await both({
      ...base(),
      events: { type: 'custom', names: ['round'] },
      metrics: [{ id: 'average', op: 'avg', field: prop('amount', 'number') }],
    });
    expect(result.rows).toEqual([{ average: '-0.00000313' }]);
  }, 20000);
  test('DST fallback hours remain separate and ISO weeks start on Monday', async () => {
    await addEvent('dst', null, new Date('2026-11-01T05:30:00Z'));
    await addEvent('dst', null, new Date('2026-11-01T06:30:00Z'));
    const query = {
      ...base(),
      events: { type: 'custom', names: ['dst'] },
      timezone: 'America/New_York',
      groupBy: [{ id: 'bucket', field: { kind: 'builtin', name: 'timestamp' }, unit: 'hour' }],
    };
    expect((await both(query)).rows).toEqual([
      { bucket: '2026-11-01T05:00:00Z', events: '1' },
      { bucket: '2026-11-01T06:00:00Z', events: '1' },
    ]);
    expect(
      (await both({ ...query, groupBy: [{ ...query.groupBy[0], unit: 'week' }] })).rows,
    ).toEqual([{ bucket: '2026-10-26T04:00:00Z', events: '2' }]);
  });
  test('ambiguous properties are rejected even if their group would be outside the page', async () => {
    const event = await addEvent('ambiguous', '1.0000');
    await pool.query(
      'INSERT INTO event_data(event_data_id,website_id,website_event_id,data_key,data_type,number_value) VALUES($1,$2,$3,$4,2,$5)',
      [randomUUID(), site, event.event_id, 'amount', '2.0000'],
    );
    await ch.insert({
      table: 'event_data',
      values: [
        {
          website_id: site,
          session_id: fixtureSession,
          event_id: event.event_id,
          data_key: 'amount',
          data_type: 2,
          number_value: '2.0000',
          created_at: event.created_at,
        },
      ],
      format: 'JSONEachRow',
    });
    const query = {
      ...base(),
      events: { type: 'custom', names: ['ambiguous'] },
      metrics: [{ id: 'amount', op: 'sum', field: prop('amount', 'number') }],
      page: { offset: 99 },
    };
    for (const engine of ['postgresql', 'clickhouse'] as const)
      await expect(execute(query, engine)).rejects.toMatchObject({ code: 'AMBIGUOUS_PROPERTY' });
  });
  test('ClickHouse duplicate event identities are not silently counted twice', async () => {
    const event = await addEvent('duplicate', null);
    await ch.insert({ table: 'website_event', values: [event], format: 'JSONEachRow' });
    await expect(
      execute({ ...base(), events: { type: 'custom', names: ['duplicate'] } }, 'clickhouse'),
    ).rejects.toMatchObject({ code: 'DUPLICATE_EVENT' });
  });
  test('positive predicates preserve types, nulls, complex branches, metric filters and pagination', async () => {
    const filters = [
      { field: prop('product'), op: 'eq', value: 'A' },
      { field: prop('product'), op: 'in', values: ['A', 'B', 'missing'] },
      { field: prop('amount', 'number'), op: 'eq', value: '10.125' },
      { field: prop('amount', 'number'), op: 'in', values: ['0', '-0.1250'] },
      { field: prop('active', 'boolean'), op: 'eq', value: true },
      { field: prop('amount', 'string'), op: 'eq', value: '99' },
      { field: prop('absent'), op: 'eq', value: '' },
      {
        all: [
          { field: prop('product'), op: 'eq', value: 'A' },
          {
            any: [
              { field: prop('amount', 'number'), op: 'missing' },
              { field: prop('amount', 'number'), op: 'gte', value: '0' },
            ],
          },
        ],
      },
      {
        any: [
          { field: prop('product'), op: 'eq', value: 'A' },
          { field: prop('product'), op: 'missing' },
        ],
      },
      { not: { field: prop('product'), op: 'in', values: ['A'] } },
    ];
    for (const where of filters)
      for (const offset of [0, 1, 99]) {
        await both({
          ...base(),
          where,
          groupBy: [{ id: 'product', field: prop('product') }],
          metrics: [
            { id: 'events', op: 'count' },
            { id: 'amount', op: 'sum', field: prop('amount', 'number') },
            {
              id: 'purchases',
              op: 'count',
              filter: {
                field: { kind: 'builtin', name: 'eventName' },
                op: 'eq',
                value: 'purchase',
              },
            },
          ],
          orderBy: [{ field: 'amount', direction: 'desc' }],
          page: { limit: 1, offset, includeTotal: true },
        });
      }
  });
  test('ambiguous attributes outside an early candidate filter still fail, including wrong types', async () => {
    const event = await addEvent('excluded-ambiguity', '1.0000');
    await pool.query(
      'INSERT INTO event_data(event_data_id,website_id,website_event_id,data_key,data_type,string_value) VALUES($1,$2,$3,$4,1,$5)',
      [randomUUID(), site, event.event_id, 'amount', 'wrong type'],
    );
    await ch.insert({
      table: 'event_data',
      format: 'JSONEachRow',
      values: [
        {
          website_id: site,
          event_id: event.event_id,
          session_id: fixtureSession,
          created_at: event.created_at,
          data_key: 'amount',
          data_type: 1,
          string_value: 'wrong type',
        },
      ],
    });
    for (const engine of ['postgresql', 'clickhouse'] as const)
      await expect(
        execute(
          {
            ...base(),
            events: { type: 'custom', names: ['excluded-ambiguity'] },
            where: { field: prop('amount', 'number'), op: 'eq', value: '999' },
          },
          engine,
        ),
      ).rejects.toMatchObject({ code: 'AMBIGUOUS_PROPERTY' });
  });
  test('global ranking, native decimals, missing group, precise sessions and conditional metrics', async () => {
    const result = await both({
      ...base(),
      groupBy: [{ id: 'product', field: prop('product') }],
      metrics: [
        { id: 'events', op: 'count' },
        { id: 'sessions', op: 'countDistinct', field: { kind: 'builtin', name: 'sessionId' } },
        { id: 'amount', op: 'sum', field: prop('amount', 'number') },
        { id: 'average', op: 'avg', field: prop('amount', 'number') },
        {
          id: 'purchases',
          op: 'count',
          filter: { field: { kind: 'builtin', name: 'eventName' }, op: 'eq', value: 'purchase' },
        },
      ],
      orderBy: [{ field: 'amount', direction: 'desc' }],
      page: { limit: 2, includeTotal: true },
    });
    expect(result.rows).toEqual([
      {
        product: 'B',
        events: '2',
        sessions: '2',
        amount: '25.0000',
        average: '25.00000000',
        purchases: '1',
      },
      {
        product: 'A',
        events: '4',
        sessions: '2',
        amount: '10.0001',
        average: '3.33336667',
        purchases: '3',
      },
    ]);
    expect(result.page.totalGroups).toBe('3');
    expect(result.page.hasMore).toBe(true);
  });
  test('empty pages still have group count and HAVING precedes pagination', async () => {
    const query = {
      ...base(),
      groupBy: [{ id: 'product', field: prop('product') }],
      having: { metric: 'events', op: 'gte', value: '2' },
      page: { offset: 50, limit: 2, includeTotal: true },
    };
    const result = await both(query);
    expect(result.rows).toEqual([]);
    expect(result.page.totalGroups).toBe('2');
  });
  test('overall sessions are deduplicated and zero events keep one row', async () => {
    const q = {
      ...base(),
      metrics: [
        { id: 'sessions', op: 'countDistinct', field: { kind: 'builtin', name: 'sessionId' } },
        { id: 'sum', op: 'sum', field: prop('amount', 'number') },
      ],
    };
    expect((await both(q)).rows).toEqual([{ sessions: '3', sum: '35.0001' }]);
    for (const engine of ['postgresql', 'clickhouse'] as const)
      expect((await execute(q, engine, otherSite)).rows).toEqual([
        { sessions: '0', sum: '0.0000' },
      ]);
  });
  test('null comparisons, NOT and missing are distinct', async () => {
    const leaf = { field: prop('product'), op: 'eq', value: 'A' };
    expect((await both({ ...base(), where: { ...leaf, op: 'neq' } })).rows[0].events).toBe('2');
    expect((await both({ ...base(), where: { not: leaf } })).rows[0].events).toBe('3');
    expect(
      (await both({ ...base(), where: { field: prop('product'), op: 'missing' } })).rows[0].events,
    ).toBe('1');
  });
  test('boolean, country and numeric predicates use typed values', async () => {
    const result = await both({
      ...base(),
      where: {
        all: [
          { field: prop('active', 'boolean'), op: 'eq', value: true },
          { field: prop('amount', 'number'), op: 'gt', value: '0' },
        ],
      },
      groupBy: [{ id: 'country', field: { kind: 'builtin', name: 'country' } }],
    });
    expect(result.rows).toEqual([
      { country: 'CN', events: '2' },
      { country: 'SG', events: '1' },
    ]);
  });
  test('time bucketing preserves requested timezone and returns UTC', async () => {
    const result = await both({
      ...base(),
      timezone: 'Asia/Shanghai',
      groupBy: [{ id: 'day', field: { kind: 'builtin', name: 'timestamp' }, unit: 'day' }],
    });
    expect(result.rows).toEqual([{ day: '2026-10-31T16:00:00Z', events: '7' }]);
  });
  test('both engines provide non-executing explain output', async () => {
    const q = parseAggregateQuery({
      ...base(),
      groupBy: [{ id: 'product', field: prop('product') }],
    });
    const pgPlan = compileAggregate(q, site, 'postgresql');
    const rows = (
      await pool.query(`EXPLAIN (FORMAT JSON, ANALYZE FALSE) ${pgPlan.sql}`, pgPlan.values)
    ).rows;
    expect(normalizePlan(rows, 'postgresql').candidateEvents).not.toBeNull();
    const chPlan = compileAggregate(q, site, 'clickhouse');
    const result = await (
      await ch.query({
        query: `EXPLAIN ESTIMATE ${chPlan.sql}`,
        query_params: chPlan.params,
        format: 'JSONEachRow',
        clickhouse_settings: { join_use_nulls: 1 },
      })
    ).json<any>();
    expect(normalizePlan(result, 'clickhouse').readRows).not.toBeNull();
  });
  test('production executors cancel active database work and enforce timeouts', async () => {
    vi.stubEnv('DATABASE_URL', process.env.AGGREGATE_TEST_DATABASE_URL);
    vi.stubEnv('CLICKHOUSE_URL', process.env.AGGREGATE_TEST_CLICKHOUSE_URL);
    const { runAggregateSql } = await import('@/queries/sql/events/getEventAggregate');
    const pg = {
      backend: 'postgresql' as const,
      sql: 'SELECT pg_sleep(5)',
      params: {},
      values: [],
    };
    const controller = new AbortController();
    const cancelTimer = setTimeout(() => controller.abort(), 150);
    const started = Date.now();
    await expect(
      runAggregateSql(pg, { timeoutMs: 4000, signal: controller.signal }),
    ).rejects.toBeDefined();
    clearTimeout(cancelTimer);
    expect(Date.now() - started).toBeLessThan(2500);
    expect(
      (
        await pool.query(
          "SELECT count(*) AS count FROM pg_stat_activity WHERE application_name LIKE 'aggregate-%' AND state='active'",
        )
      ).rows[0].count,
    ).toBe('0');
    await expect(runAggregateSql(pg, { timeoutMs: 50 })).rejects.toBeDefined();
    const clickhouse = {
      backend: 'clickhouse' as const,
      sql: 'SELECT sleepEachRow(0.02) FROM numbers(100)',
      params: {},
      values: [],
    };
    await expect(runAggregateSql(clickhouse, { timeoutMs: 100 })).rejects.toMatchObject({
      code: 'QUERY_TIMEOUT',
    });
    const running = await (
      await ch.query({
        query: "SELECT count() AS count FROM system.processes WHERE query_id LIKE 'aggregate-%'",
        format: 'JSONEachRow',
      })
    ).json<any>();
    expect(String(running[0].count)).toBe('0');
    const { default: prisma } = await import('@/lib/prisma');
    await prisma.client.$disconnect();
  }, 20000);
});
