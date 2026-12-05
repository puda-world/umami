import { type FieldRef, fieldKey } from './fields';
import { type AggregateQuery, type Filter, type Predicate, visitFilter } from './schema';

/** Only necessary positive conjuncts can narrow the candidate events. Never lift metric filters. */
export function candidatePredicates(node?: Filter): Predicate[] {
  if (!node) return [];
  if ('all' in node) return node.all.flatMap(candidatePredicates);
  if ('any' in node || 'not' in node) return [];
  return node.field.kind === 'property' && ['eq', 'in'].includes(node.op) ? [node] : [];
}

export function queryFields(query: AggregateQuery): FieldRef[] {
  const fields = new Map<string, FieldRef>();
  const add = (field?: FieldRef) => {
    if (field) fields.set(fieldKey(field), field);
  };
  query.groupBy.forEach(g => {
    add(g.field);
  });
  query.metrics.forEach(m => {
    add(m.field);
    m.fields?.forEach(add);
    visitFilter(m.filter, p => add(p.field));
  });
  visitFilter(query.where, p => add(p.field));
  return [...fields.values()];
}

export function effectiveOrder(query: AggregateQuery) {
  const order = [...query.orderBy];
  for (const group of query.groupBy) {
    if (!order.some(o => o.field === group.id))
      order.push({ field: group.id, direction: 'asc', nulls: 'last' });
  }
  return order;
}

export class AggregateQueryError extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 400,
    public details?: unknown,
  ) {
    super(message);
  }
}
