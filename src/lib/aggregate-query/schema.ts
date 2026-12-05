import { z } from 'zod';
import {
  builtinFields,
  comparisonOps,
  type FieldRef,
  fieldKey,
  fieldType,
  isIdentifier,
  metricOps,
  presenceOps,
  setOps,
  textOps,
  timeUnits,
} from './fields';

export const protocolLimits = {
  bodyBytes: 65536,
  days: 366,
  groups: 4,
  metrics: 12,
  distinctFields: 4,
  properties: 16,
  filterDepth: 5,
  filterNodes: 100,
  listValues: 2000,
  limit: 100,
  offset: 10000,
} as const;

export const fieldSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('builtin'),
    name: z.enum(
      Object.keys(builtinFields) as [
        keyof typeof builtinFields,
        ...Array<keyof typeof builtinFields>,
      ],
    ),
  }),
  z.strictObject({
    kind: z.literal('property'),
    key: z.string().min(1).max(500),
    type: z.enum(['string', 'number', 'boolean', 'date']),
  }),
]);
const scalar = z.union([z.string().max(1000), z.boolean()]);
const leafShapes = (target: Record<string, z.ZodType>) =>
  [
    z.strictObject({ ...target, op: z.enum(comparisonOps), value: scalar }),
    z.strictObject({ ...target, op: z.enum(setOps), values: z.array(scalar).min(1).max(500) }),
    z.strictObject({ ...target, op: z.enum(textOps), value: z.string().max(1000) }),
    z.strictObject({ ...target, op: z.enum(presenceOps) }),
  ] as const;
export type Predicate = {
  field: FieldRef;
  op: string;
  value?: string | boolean;
  values?: (string | boolean)[];
};
export type HavingPredicate = {
  metric: string;
  op: string;
  value?: string | boolean;
  values?: (string | boolean)[];
};
export type Filter<T = Predicate> =
  | T
  | { all: Filter<T>[] }
  | { any: Filter<T>[] }
  | { not: Filter<T> };

export const filterSchema: z.ZodType<Filter> = z
  .lazy(() =>
    z.union([
      ...leafShapes({ field: fieldSchema }),
      z.strictObject({ all: z.array(filterSchema).min(1).max(100) }),
      z.strictObject({ any: z.array(filterSchema).min(1).max(100) }),
      z.strictObject({ not: filterSchema }),
    ]),
  )
  .meta({ id: 'EventAggregateFilter' }) as z.ZodType<Filter>;
export const havingSchema: z.ZodType<Filter<HavingPredicate>> = z
  .lazy(() =>
    z.union([
      ...leafShapes({ metric: z.string().min(1).max(40) }),
      z.strictObject({ all: z.array(havingSchema).min(1).max(100) }),
      z.strictObject({ any: z.array(havingSchema).min(1).max(100) }),
      z.strictObject({ not: havingSchema }),
    ]),
  )
  .meta({ id: 'EventAggregateHaving' }) as z.ZodType<Filter<HavingPredicate>>;

const id = z
  .string()
  .regex(/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/)
  .refine(v => !['constructor', 'prototype', '__proto__'].includes(v));
const time = z
  .number()
  .int()
  .min(0)
  .max(8640000000000000)
  .refine(v => v % 1000 === 0, 'Use whole-second boundaries.');
export const groupSchema = z.strictObject({
  id,
  field: fieldSchema,
  unit: z.enum(timeUnits).optional(),
  missing: z.enum(['include', 'exclude']).default('include'),
});
export const metricSchema = z.strictObject({
  id,
  op: z.enum(metricOps),
  field: fieldSchema.optional(),
  fields: z.array(fieldSchema).min(2).max(protocolLimits.distinctFields).optional(),
  filter: filterSchema.optional(),
});
export const orderSchema = z.strictObject({
  field: id,
  direction: z.enum(['asc', 'desc']).default('asc'),
  nulls: z.enum(['first', 'last']).default('last'),
});

export const queryShape = z.strictObject({
  version: z.literal(1),
  range: z.strictObject({ startAt: time, endAt: time }),
  timezone: z
    .string()
    .max(80)
    .default('UTC')
    .refine(v => {
      try {
        new Intl.DateTimeFormat('en', { timeZone: v });
        return true;
      } catch {
        return false;
      }
    }, 'Invalid timezone.'),
  events: z
    .strictObject({
      type: z.enum(['custom', 'pageview', 'all']).default('custom'),
      names: z.array(z.string().min(1).max(50)).min(1).max(20).optional(),
    })
    .default({ type: 'custom' }),
  groupBy: z.array(groupSchema).max(protocolLimits.groups).default([]),
  metrics: z.array(metricSchema).min(1).max(protocolLimits.metrics),
  where: filterSchema.optional(),
  having: havingSchema.optional(),
  orderBy: z.array(orderSchema).max(4).default([]),
  page: z
    .strictObject({
      limit: z.number().int().min(1).max(protocolLimits.limit).default(20),
      offset: z.number().int().min(0).max(protocolLimits.offset).default(0),
      includeTotal: z.boolean().default(false),
    })
    .default({ limit: 20, offset: 0, includeTotal: false }),
});
export type AggregateQuery = z.infer<typeof queryShape>;
export type Metric = AggregateQuery['metrics'][number];
export type Group = AggregateQuery['groupBy'][number];

export function visitFilter<T>(
  node: Filter<T> | undefined,
  leaf: (value: T, depth: number) => void,
  depth = 1,
) {
  if (!node) return;
  if ('all' in (node as object))
    (node as { all: Filter<T>[] }).all.forEach(n => {
      visitFilter(n, leaf, depth + 1);
    });
  else if ('any' in (node as object))
    (node as { any: Filter<T>[] }).any.forEach(n => {
      visitFilter(n, leaf, depth + 1);
    });
  else if ('not' in (node as object))
    visitFilter((node as { not: Filter<T> }).not, leaf, depth + 1);
  else leaf(node as T, depth);
}

// Numeric bounds fit the common Decimal128 contract without accepting float input.
export const decimalPattern = /^-?(?:0|[1-9]\d{0,29})(?:\.\d{1,8})?$/;
const dateValueSchema = z.iso.datetime({ offset: true });
export const querySchema = queryShape.superRefine((q, ctx) => {
  const issue = (path: (string | number)[], message: string) =>
    ctx.addIssue({ code: 'custom', path, message });
  if (
    q.range.endAt <= q.range.startAt ||
    q.range.endAt - q.range.startAt > protocolLimits.days * 86400000
  )
    issue(['range'], 'Use a positive range of at most 366 days.');
  if (q.events.names && q.events.type !== 'custom')
    issue(['events', 'names'], 'Named events require custom type.');
  const ids = new Set<string>();
  const properties = new Set<string>();
  const checkField = (f: FieldRef, path: (string | number)[], identifiers = false) => {
    if (f.kind === 'property') properties.add(f.key);
    if (isIdentifier(f) && !identifiers)
      issue(path, 'Identifiers are only available to countDistinct.');
  };
  let nodeCount = 0,
    valuesCount = 0;
  const checkFilter = (node: Filter<any>, path: (string | number)[], depth = 1, having = false) => {
    if (!node) return;
    nodeCount++;
    if (depth > protocolLimits.filterDepth) {
      issue(path, 'Filter depth exceeds 5.');
      return;
    }
    if ('all' in node || 'any' in node) {
      const key = 'all' in node ? 'all' : 'any';
      node[key].forEach((child, i) => {
        checkFilter(child, [...path, key, i], depth + 1, having);
      });
      return;
    }
    if ('not' in node) {
      checkFilter(node.not, [...path, 'not'], depth + 1, having);
      return;
    }
    let type: string;
    if (having) {
      const metric = q.metrics.find(m => m.id === node.metric);
      if (!metric) {
        issue([...path, 'metric'], 'Unknown metric.');
        return;
      }
      type = 'number';
    } else {
      checkField(node.field, [...path, 'field']);
      type = fieldType(node.field);
    }
    if (textOps.includes(node.op as any) && (type !== 'string' || having))
      issue([...path, 'op'], 'Text operation requires a string field.');
    if (['gt', 'gte', 'lt', 'lte'].includes(node.op) && !['number', 'date'].includes(type))
      issue([...path, 'op'], 'Ordering requires a number or date.');
    const values = node.values || (node.value !== undefined ? [node.value] : []);
    valuesCount += values.length;
    for (const value of values) {
      if (type === 'boolean' ? typeof value !== 'boolean' : typeof value !== 'string')
        issue(path, `Expected ${type} value.`);
      else if (type === 'number' && !decimalPattern.test(value))
        issue(path, 'Expected a bounded decimal string.');
      else if (
        type === 'date' &&
        (!dateValueSchema.safeParse(value).success || Date.parse(value) % 1000)
      )
        issue(path, 'Expected an RFC3339 date on a whole second.');
    }
  };
  let timeGroups = 0;
  q.groupBy.forEach((g, i) => {
    if (ids.has(g.id)) issue(['groupBy', i, 'id'], 'Duplicate id.');
    ids.add(g.id);
    checkField(g.field, ['groupBy', i, 'field']);
    if (fieldType(g.field) === 'date') {
      timeGroups++;
      if (!g.unit) issue(['groupBy', i, 'unit'], 'Date grouping requires a unit.');
    } else if (g.unit) issue(['groupBy', i, 'unit'], 'Only dates can be bucketed.');
  });
  if (timeGroups > 1) issue(['groupBy'], 'Only one time dimension is supported.');
  q.metrics.forEach((m, i) => {
    if (ids.has(m.id)) issue(['metrics', i, 'id'], 'Duplicate id.');
    ids.add(m.id);
    if (m.op !== 'count' && !m.field && !m.fields)
      issue(['metrics', i, 'field'], 'This metric requires a field.');
    if (m.fields) {
      if (m.op !== 'countDistinct')
        issue(['metrics', i, 'fields'], 'Multiple fields are only available to countDistinct.');
      if (m.field) issue(['metrics', i, 'field'], 'Use either field or fields, not both.');
      const seen = new Set<string>();
      m.fields.forEach((f, j) => {
        checkField(f, ['metrics', i, 'fields', j], m.op === 'countDistinct');
        const key = fieldKey(f);
        if (seen.has(key)) issue(['metrics', i, 'fields', j], 'Duplicate distinct field.');
        seen.add(key);
      });
    }
    if (m.field) {
      checkField(m.field, ['metrics', i, 'field'], m.op === 'countDistinct');
      if (['sum', 'avg', 'min', 'max'].includes(m.op) && fieldType(m.field) !== 'number')
        issue(['metrics', i, 'field'], 'Numeric metric requires a numeric field.');
    }
    checkFilter(m.filter, ['metrics', i, 'filter']);
  });
  checkFilter(q.where, ['where']);
  checkFilter(q.having, ['having'], 1, true);
  const orders = new Set<string>();
  q.orderBy.forEach((o, i) => {
    if (!ids.has(o.field) || orders.has(o.field))
      issue(['orderBy', i, 'field'], 'Unknown or duplicate sort key.');
    orders.add(o.field);
  });
  if (properties.size > protocolLimits.properties) issue([], 'Too many property keys.');
  if (nodeCount > protocolLimits.filterNodes || valuesCount > protocolLimits.listValues)
    issue([], 'Filter budget exceeded.');
});

// Called before recursive Zod parsing, including imported JSON in the browser.
export function parseAggregateQuery(input: unknown): AggregateQuery {
  const queue: Array<[unknown, number]> = [[input, 0]];
  let nodes = 0;
  while (queue.length) {
    const [value, depth] = queue.pop() as [unknown, number];
    if (++nodes > 15000 || depth > 24)
      throw new Error('Query nesting or size exceeds the safety limit.');
    if (value && typeof value === 'object')
      Object.values(value).forEach(v => {
        queue.push([v, depth + 1]);
      });
  }
  const query = querySchema.parse(input);
  query.timezone = new Intl.DateTimeFormat('en', {
    timeZone: query.timezone,
  }).resolvedOptions().timeZone;
  return query;
}
