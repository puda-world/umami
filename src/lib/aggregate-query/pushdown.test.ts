import { expect, test } from 'vitest';
import { compileAggregate } from './compiler';
import { candidatePredicates } from './plan';
import { parseAggregateQuery } from './schema';
const prop = (key: string) => ({ kind: 'property' as const, key, type: 'string' as const });
const eq = (key: string, value: string) => ({ field: prop(key), op: 'eq', value });
const base = {
  version: 1,
  range: { startAt: 0, endAt: 86400000 },
  metrics: [{ id: 'n', op: 'count' }],
};
test('extracts necessary positive conjuncts without looking inside OR, NOT or metric filters', () => {
  const necessary = eq('arbitrary-key', 'value');
  expect(
    candidatePredicates({
      all: [necessary, { any: [eq('x', 'a'), eq('x', 'b')] }, { not: eq('y', 'z') }],
    }),
  ).toEqual([necessary]);
  expect(candidatePredicates({ any: [necessary, eq('a', 'b')] })).toEqual([]);
  const query = parseAggregateQuery({
    ...base,
    metrics: [{ id: 'n', op: 'count', filter: necessary }],
  });
  expect(compileAggregate(query, 'site', 'postgresql').sql).not.toContain('candidates AS');
});
test.each(['productCategory', 'arbitrary-key', "key'); DROP TABLE event_data; --"])(
  'optimizes any bound property key: %s',
  key => {
    const query = parseAggregateQuery({
      ...base,
      where: eq(key, 'value'),
      groupBy: [{ id: 'category', field: prop(key) }],
    });
    const result = compileAggregate(query, 'site', 'postgresql');
    expect(result.sql).toContain('candidates AS MATERIALIZED');
    expect(result.sql).toContain('FROM candidates base');
    expect(result.sql).toContain('INNER JOIN base ON base.event_id = d.website_event_id');
    expect(result.sql).not.toContain('SELECT DISTINCT event_id FROM base');
    expect(result.sql).not.toContain('count(DISTINCT event_id)');
    expect(result.sql).not.toContain(key);
    expect(result.values).toContain(key);
    const ch = compileAggregate(query, 'site', 'clickhouse');
    expect(ch.sql).not.toContain('candidates AS');
    expect(ch.sql).toContain('uniqExact(event_id)');
  },
);
