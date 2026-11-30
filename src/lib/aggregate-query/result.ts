import { fieldType } from './fields';
import { AggregateQueryError, effectiveOrder } from './plan';
import type { AggregateQuery } from './schema';

export function columnsFor(query: AggregateQuery) {
  return [
    ...query.groupBy.map(g => ({
      id: g.id,
      role: 'dimension',
      type: fieldType(g.field),
      nullable: true,
      ...(fieldType(g.field) === 'number' ? { encoding: 'string', scale: 4 } : {}),
    })),
    ...query.metrics.map(m => ({
      id: m.id,
      role: 'metric',
      type: m.op === 'count' || m.op === 'countDistinct' ? 'integer' : 'decimal',
      encoding: 'string',
      nullable: ['avg', 'min', 'max'].includes(m.op),
      ...(['count', 'countDistinct'].includes(m.op) ? {} : { scale: m.op === 'avg' ? 8 : 4 }),
    })),
  ];
}

export function fixedDecimal(input: unknown, scale: number) {
  if (input === null || input === undefined) return null;
  const value = String(input);
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(value);
  if (
    !match ||
    match[2].replace(/^0+/, '').length > 38 - scale ||
    (match[3]?.slice(scale).replace(/0/g, '') || '').length
  )
    throw new AggregateQueryError(
      'NUMERIC_OVERFLOW',
      'Numeric result exceeds the aggregate precision contract.',
      422,
    );
  const fraction = (match[3] || '').padEnd(scale, '0').slice(0, scale);
  const negative = match[1] && /[1-9]/.test(match[2] + fraction) ? '-' : '';
  return `${negative}${match[2]}.${fraction}`;
}

export function formatAggregateResult(
  raw: Record<string, any>[],
  query: AggregateQuery,
  requested: AggregateQuery['range'],
  queryId: string,
  maxGroups = 100000,
) {
  const meta = raw.find(r => r._kind === 'meta');
  if (!meta)
    throw new AggregateQueryError('INVALID_DATABASE_RESULT', 'Missing aggregate diagnostics.', 503);
  if (BigInt(meta._duplicates || '0') > 0n)
    throw new AggregateQueryError(
      'DUPLICATE_EVENT',
      'Duplicate event identities in the selected range.',
      422,
    );
  if (BigInt(meta._ambiguous || '0') > 0n)
    throw new AggregateQueryError(
      'AMBIGUOUS_PROPERTY',
      'A referenced property has multiple values for an event.',
      422,
    );
  if (BigInt(meta._groups || '0') > BigInt(maxGroups))
    throw new AggregateQueryError(
      'QUERY_LIMIT_EXCEEDED',
      'The query exceeds the group budget.',
      422,
      {
        limit: 'groups',
        max: maxGroups,
      },
    );
  const data = raw.filter(r => r._kind === 'row');
  const rows = data.slice(0, query.page.limit).map(row => {
    const result: Record<string, unknown> = Object.create(null);
    query.groupBy.forEach((g, i) => {
      const value = row[`g${i}`] ?? null;
      const type = fieldType(g.field);
      result[g.id] =
        value === null
          ? null
          : type === 'number'
            ? fixedDecimal(value, 4)
            : type === 'boolean'
              ? value === 'true' || value === '1'
              : String(value);
    });
    query.metrics.forEach((m, i) => {
      const value = row[`m${i}`];
      result[m.id] = ['count', 'countDistinct'].includes(m.op)
        ? String(value ?? '0')
        : fixedDecimal(value, m.op === 'avg' ? 8 : 4);
    });
    return result;
  });
  return {
    version: 1 as const,
    columns: columnsFor(query),
    rows,
    page: {
      ...query.page,
      hasMore: data.length > query.page.limit,
      ...(query.page.includeTotal ? { totalGroups: String(meta._total) } : {}),
    },
    meta: {
      requestedRange: requested,
      effectiveRange: query.range,
      timezone: query.timezone,
      countDistinctMode: 'exact',
      consistency: 'live',
      effectiveOrderBy: effectiveOrder(query),
      generatedAt: new Date().toISOString(),
      queryId,
      truncated: false,
    },
  };
}
