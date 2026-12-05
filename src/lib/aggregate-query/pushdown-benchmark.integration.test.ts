import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { expect, test } from 'vitest';
import { compileAggregate as before } from './__fixtures__/compiler-before-pushdown';
import { compileAggregate } from './compiler';
import { formatAggregateResult } from './result';
import { parseAggregateQuery } from './schema';

test.runIf(process.env.AGGREGATE_BENCHMARK === '1')(
  'compare real SQL plans on 50000 synthetic events',
  async () => {
    const target = new URL(process.env.AGGREGATE_TEST_DATABASE_URL);
    if (
      !['127.0.0.1', 'localhost'].includes(target.hostname) ||
      target.pathname !== '/umami_aggregate_test'
    )
      throw Error('Disposable local database only.');
    const db = new Client({ connectionString: target.toString() });
    await db.connect();
    const site = randomUUID(),
      session = randomUUID();
    try {
      await db.query('INSERT INTO website(website_id,name) VALUES($1,$2)', [
        site,
        'Pushdown benchmark',
      ]);
      await db.query('INSERT INTO session(session_id,website_id) VALUES($1,$2)', [session, site]);
      await db.query(
        `INSERT INTO website_event(event_id,website_id,session_id,visit_id,created_at,url_path,event_type,event_name)
      SELECT md5($1 || n::text)::uuid,$1::uuid,$2::uuid,$2::uuid,'2026-11-01'::timestamptz,'/',2,'benchmark' FROM generate_series(1,50000) n`,
        [site, session],
      );
      await db.query(
        `INSERT INTO event_data(event_data_id,website_id,website_event_id,data_key,data_type,string_value,number_value)
      SELECT md5(e.event_id::text || p.key)::uuid, e.website_id, e.event_id, p.key, p.type,
        CASE WHEN p.type=1 THEN substr(e.event_id::text,1,2) END,
        CASE WHEN p.type=2 THEN 123.4567 END
      FROM website_event e CROSS JOIN (VALUES ('category',1),('amount',2),('seconds',2),('weight',2)) p(key,type)
      WHERE e.website_id=$1`,
        [site],
      );
      await db.query('ANALYZE website_event');
      await db.query('ANALYZE event_data');
      const p = (key: string, type = 'number') => ({ kind: 'property', key, type });
      const query = parseAggregateQuery({
        version: 1,
        range: { startAt: Date.parse('2026-11-01'), endAt: Date.parse('2026-11-02') },
        events: { type: 'custom', names: ['benchmark'] },
        where: { field: p('category', 'string'), op: 'in', values: ['00', '01'] },
        groupBy: [{ id: 'category', field: p('category', 'string') }],
        metrics: ['amount', 'seconds', 'weight'].map(key => ({
          id: key,
          op: 'sum',
          field: p(key),
        })),
      });
      const old = before(query, site, 'postgresql'),
        next = compileAggregate(query, site, 'postgresql');
      const result = async (plan: typeof old) =>
        formatAggregateResult(
          (await db.query(plan.sql, plan.values)).rows,
          query,
          query.range,
          'test',
        );
      expect((await result(next)).rows).toEqual((await result(old)).rows);
      const plans: any = { before: [], after: [] };
      for (let repeat = 0; repeat < 3; repeat++)
        for (const [name, plan] of [
          ['before', old],
          ['after', next],
        ] as const) {
          const doc = (
            await db.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${plan.sql}`, plan.values)
          ).rows[0]['QUERY PLAN'][0];
          const find = (node: any): any =>
            node['Subplan Name'] === 'CTE props'
              ? node
              : (node.Plans || []).map(find).find(Boolean);
          plans[name].push({
            executionMs: doc['Execution Time'],
            pivotedEvents: find(doc.Plan)?.['Actual Rows'],
            tempWrittenBlocks: doc.Plan['Temp Written Blocks'],
          });
        }
      console.log('PUSHDOWN_BENCHMARK', JSON.stringify(plans));
      expect(plans.before[0].pivotedEvents).toBe(50000);
      expect(plans.after[0].pivotedEvents).toBeLessThan(1000);
    } finally {
      await db.end();
    }
  },
  60000,
);
