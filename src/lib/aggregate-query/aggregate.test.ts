import { describe, expect, test } from 'vitest';
import { compileAggregate } from './compiler';
import { assessQuery, emptyEstimates, normalizePlan } from './estimate';
import { fixedDecimal, formatAggregateResult } from './result';
import { parseAggregateQuery } from './schema';

const input = () => ({
  version: 1,
  range: { startAt: 1793491200000, endAt: 1794096000000 },
  metrics: [{ id: 'events', op: 'count' }],
});
const property = (key: string, type = 'string') => ({ kind: 'property', key, type });

describe('aggregate protocol', () => {
  test('defaults and safe date boundaries', () => {
    const q = parseAggregateQuery(input());
    expect(q.timezone).toBe('UTC');
    expect(q.page.limit).toBe(20);
    expect(() => parseAggregateQuery({ ...input(), range: { startAt: 0, endAt: 1001 } })).toThrow();
    expect(() => parseAggregateQuery({ ...input(), timezone: 'not/a-zone' })).toThrow();
  });
  test.each([
    { metrics: [{ id: 'events', op: 'sum' }] },
    { metrics: [{ id: 'constructor', op: 'count' }] },
    { groupBy: [{ id: 'events', field: property('product') }] },
    { groupBy: [{ id: 'user', field: { kind: 'builtin', name: 'sessionId' } }] },
    { groupBy: [{ id: 'day', field: { kind: 'builtin', name: 'timestamp' } }] },
    { metrics: [{ id: 'events', op: 'sum', field: property('x') }] },
    { orderBy: [{ field: 'missing', direction: 'desc' }] },
    { where: { any: [] } },
    { where: { field: property('value', 'number'), op: 'gt', value: 5 } },
    { where: { field: property('value', 'number'), op: 'gt', value: '1e10' } },
    { having: { metric: 'unknown', op: 'eq', value: '1' } },
    { events: { type: 'all', names: ['purchase'] } },
  ])('rejects invalid semantics %j', overrides =>
    expect(() => parseAggregateQuery({ ...input(), ...overrides })).toThrow(),
  );
  test('bounds recursive input before Zod', () => {
    let where: any = { field: property('x'), op: 'exists' };
    for (let i = 0; i < 80; i++) where = { not: where };
    expect(() => parseAggregateQuery({ ...input(), where })).toThrow(/nesting/);
  });
});

describe.each(['postgresql', 'clickhouse'] as const)('%s compiler', backend => {
  test('binds hostile property names and values and does not interpolate aliases', () => {
    const hostile = "x'); DROP TABLE website_event; --";
    const q = parseAggregateQuery({
      ...input(),
      groupBy: [{ id: 'product', field: property(hostile) }],
      where: { field: property(hostile), op: 'eq', value: hostile },
    });
    const plan = compileAggregate(q, 'bb8e2bd4-1380-420a-91cb-764a34d4fdbb', backend);
    expect(plan.sql).not.toContain(hostile);
    expect(plan.values).toContain(hostile);
    expect(plan.sql).toContain('FROM grouped');
    expect(plan.sql).toContain('FROM eligible');
    expect(plan.sql).toContain('ORDER BY _kind, _position');
  });
  test('no property table when only builtins are requested', () => {
    const plan = compileAggregate(
      parseAggregateQuery(input()),
      'bb8e2bd4-1380-420a-91cb-764a34d4fdbb',
      backend,
    );
    expect(plan.sql).not.toContain('event_data');
  });
});

test('retains decimal and integer precision', () => {
  expect(fixedDecimal('9007199254740993.1234', 4)).toBe('9007199254740993.1234');
  expect(fixedDecimal('-0.0000', 4)).toBe('0.0000');
  expect(() => fixedDecimal('1.00001', 4)).toThrow();
  const q = parseAggregateQuery(input());
  const result = formatAggregateResult(
    [
      { _kind: 'meta', _groups: '1' },
      { _kind: 'row', m0: '9007199254740993' },
    ],
    q,
    q.range,
    'test',
  );
  expect(result.rows[0].events).toBe('9007199254740993');
});

test('diagnostics cannot be hidden by pagination', () => {
  const q = parseAggregateQuery(input());
  expect(() =>
    formatAggregateResult([{ _kind: 'meta', _duplicates: '1' }], q, q.range, 'test'),
  ).toThrow(/Duplicate/);
  expect(() =>
    formatAggregateResult([{ _kind: 'meta', _ambiguous: '1' }], q, q.range, 'test'),
  ).toThrow(/multiple/);
  expect(() =>
    formatAggregateResult([{ _kind: 'meta', _groups: '100001' }], q, q.range, 'test'),
  ).toThrow(/budget/);
});

test('estimates distinguish output limits, group estimates and physical reads', () => {
  const estimates = normalizePlan(
    [
      {
        'QUERY PLAN': [
          {
            Plan: {
              'Node Type': 'Limit',
              'Plan Rows': 20,
              Plans: [
                { 'Subplan Name': 'CTE grouped', 'Plan Rows': 3400 },
                { 'Relation Name': 'website_event', 'Plan Rows': 90000 },
              ],
            },
          },
        ],
      },
    ],
    'postgresql',
  );
  expect(estimates.groupsBeforeHaving.value).toBe('3400');
  expect(estimates.candidateEvents.value).toBe('90000');
  expect(estimates.readRows).toBeNull();
  const staticResult = assessQuery(
    parseAggregateQuery(input()),
    emptyEstimates('notRequested'),
    'static',
    'test',
    100000,
  );
  expect(staticResult.complexity.level).toBe('unknown');
  expect(staticResult.estimates.durationMs).toBeNull();
});

test('static assessment includes global, per-metric and having filter work', () => {
  const query = parseAggregateQuery({
    ...input(),
    where: {
      any: [
        { field: property('product'), op: 'contains', value: 'A' },
        { not: { field: property('product'), op: 'in', values: ['B', 'C'] } },
      ],
    },
    metrics: [{ id: 'events', op: 'count', filter: { field: property('product'), op: 'exists' } }],
    having: { metric: 'events', op: 'gt', value: '0' },
  });
  const assessment = assessQuery(query, emptyEstimates('notRequested'), 'static', 'test', 100000);
  expect(assessment.structure).toMatchObject({
    filterNodes: 6,
    filterDepth: 3,
    orBranches: 2,
    negations: 1,
    textSearchFilters: 1,
    listValues: 2,
  });
  expect(assessment.decision.warnings).toEqual(
    expect.arrayContaining(['COMPLEX_FILTER_LOGIC', 'TEXT_SEARCH_FILTER']),
  );
  expect(assessment.estimates.candidateEvents).toBeNull();
});
