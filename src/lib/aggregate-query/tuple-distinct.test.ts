import { describe, expect, test } from 'vitest';
import { compileAggregate } from './compiler';
import { assessQuery, emptyEstimates } from './estimate';
import { queryFields } from './plan';
import { parseAggregateQuery } from './schema';

const property = (key: string) => ({ kind: 'property', key, type: 'string' });
const session = { kind: 'builtin', name: 'sessionId' };
const metric = { id: 'visitors', op: 'countDistinct', fields: [property('product'), session] };
const input = () => ({
  version: 1,
  range: { startAt: 1793491200000, endAt: 1794096000000 },
  metrics: [metric],
});

test('tuple fields support identifiers without exposing them as dimensions and count property budgets', () => {
  const query = parseAggregateQuery(input());
  expect(queryFields(query)).toEqual(metric.fields);
  expect(() =>
    parseAggregateQuery({ ...input(), groupBy: [{ id: 'session', field: session }] }),
  ).toThrow();
  expect(() =>
    parseAggregateQuery({ ...input(), where: { field: session, op: 'exists' } }),
  ).toThrow();
  const many = Array.from({ length: 5 }, (_, i) => ({
    ...metric,
    id: `metric${i}`,
    fields: Array.from({ length: 4 }, (_, n) => property(`p${i * 4 + n}`)),
  }));
  expect(() => parseAggregateQuery({ ...input(), metrics: many })).toThrow(/property keys/);
});

test.each([
  { fields: [] },
  { fields: [session] },
  { fields: Array.from({ length: 5 }, (_, i) => property(`p${i}`)) },
  { fields: [session, session] },
  { field: session },
  ...['count', 'sum', 'avg', 'min', 'max'].map(op => ({ op })),
])('rejects invalid tuple metric %j', patch => {
  expect(() => parseAggregateQuery({ ...input(), metrics: [{ ...metric, ...patch }] })).toThrow();
});

describe.each(['postgresql', 'clickhouse'] as const)('%s tuple compilation', backend => {
  test('uses native typed tuples, null exclusion, per-metric filters and parameter binding', () => {
    const hostile = "x'); DROP TABLE event_data; --";
    const query = parseAggregateQuery({
      ...input(),
      metrics: [
        {
          ...metric,
          fields: [property(hostile), session],
          filter: { field: { kind: 'builtin', name: 'eventName' }, op: 'eq', value: 'view' },
        },
      ],
    });
    const compiled = compileAggregate(query, 'bb8e2bd4-1380-420a-91cb-764a34d4fdbb', backend);
    expect(compiled.sql).toContain(
      backend === 'postgresql' ? 'count(DISTINCT ROW(' : 'uniqExactIf(tuple(',
    );
    expect(compiled.sql).toContain(
      backend === 'postgresql'
        ? '(p0 COLLATE "C") IS NOT NULL AND (b0 COLLATE "C") IS NOT NULL'
        : 'p0 IS NOT NULL AND b0 IS NOT NULL',
    );
    expect(compiled.sql).not.toContain(hostile);
    expect(compiled.values).toContain(hostile);
    expect(compiled.values).toContain('view');
    expect(compiled.sql).not.toMatch(/concat/i);
  });
});

test('assessment reports tuple width, property/session requirements and distinct state', () => {
  const query = parseAggregateQuery({
    ...input(),
    metrics: [
      { ...metric, fields: [property('product'), session, { kind: 'builtin', name: 'country' }] },
    ],
  });
  const assessment = assessQuery(query, emptyEstimates('notRequested'), 'static', 'test', 100000);
  expect(assessment.structure).toMatchObject({
    propertyKeys: 1,
    exactDistinctMetrics: 1,
    multiFieldDistinctMetrics: 1,
    maxDistinctFields: 3,
    requiresSessionJoin: true,
  });
  expect(assessment.decision.warnings).toContain('MULTI_FIELD_DISTINCT_STATE');
  expect(
    assessQuery(
      parseAggregateQuery({
        ...input(),
        metrics: [{ id: 'sessions', op: 'countDistinct', field: session }],
      }),
      emptyEstimates('notRequested'),
      'static',
      'test',
      100000,
    ).structure,
  ).toMatchObject({ multiFieldDistinctMetrics: 0, maxDistinctFields: 1 });
});
