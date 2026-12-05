import { builtinFields } from './fields';
import { queryFields } from './plan';
import type { AggregateQuery, Filter, HavingPredicate, Predicate } from './schema';

export interface PlanEstimates {
  status: 'available' | 'partial' | 'unavailable' | 'notRequested';
  candidateEvents: { value: string; source: 'planner'; confidence: 'low' } | null;
  groupsBeforeHaving: { value: string; source: 'planner'; confidence: 'low' } | null;
  readRows: { value: string; source: 'planner'; confidence: 'low' } | null;
  memoryBytes: null;
  durationMs: null;
}
export const emptyEstimates = (status: PlanEstimates['status']): PlanEstimates => ({
  status,
  candidateEvents: null,
  groupsBeforeHaving: null,
  readRows: null,
  memoryBytes: null,
  durationMs: null,
});

export function normalizePlan(rows: any[], backend: 'postgresql' | 'clickhouse'): PlanEstimates {
  const estimates = emptyEstimates('partial');
  const value = (n: unknown) => {
    const s = String(n);
    return /^\d+$/.test(s)
      ? { value: s, source: 'planner' as const, confidence: 'low' as const }
      : null;
  };
  if (backend === 'clickhouse') {
    const counts = rows.map(r => r.rows).filter(n => /^\d+$/.test(String(n)));
    if (counts.length) estimates.readRows = value(counts.reduce((sum, n) => sum + BigInt(n), 0n));
  } else {
    const plan = rows[0]?.['QUERY PLAN'];
    const parsed = typeof plan === 'string' ? JSON.parse(plan) : plan;
    const visit = (node: any) => {
      if (!node || typeof node !== 'object') return;
      if (node['Relation Name'] === 'website_event' && node['Plan Rows'] !== undefined) {
        const candidate = value(node['Plan Rows']);
        if (
          candidate &&
          (!estimates.candidateEvents ||
            BigInt(candidate.value) > BigInt(estimates.candidateEvents.value))
        )
          estimates.candidateEvents = candidate;
      }
      if (node['Subplan Name'] === 'CTE grouped')
        estimates.groupsBeforeHaving = value(node['Plan Rows']);
      Object.values(node).forEach(v => {
        if (Array.isArray(v)) v.forEach(visit);
        else if (v && typeof v === 'object') visit(v);
      });
    };
    visit(parsed);
  }
  if (!estimates.candidateEvents && !estimates.groupsBeforeHaving && !estimates.readRows)
    estimates.status = 'unavailable';
  return estimates;
}

export function assessQuery(
  query: AggregateQuery,
  estimates: PlanEstimates,
  mode: 'static' | 'plan',
  queryHash: string,
  maxGroups: number,
) {
  const fields = queryFields(query);
  const exactDistinctMetrics = query.metrics.filter(m => m.op === 'countDistinct').length;
  const multiFieldDistinctMetrics = query.metrics.filter(
    m => m.op === 'countDistinct' && m.fields,
  ).length;
  const maxDistinctFields = Math.max(
    0,
    ...query.metrics.filter(m => m.op === 'countDistinct').map(m => m.fields?.length || 1),
  );
  const requiresMetricSort = query.orderBy.some(o => query.metrics.some(m => m.id === o.field));
  const filters = {
    nodes: 0,
    depth: 0,
    orBranches: 0,
    negations: 0,
    textSearches: 0,
    listValues: 0,
  };
  const inspect = (node?: Filter<Predicate | HavingPredicate>, depth = 1) => {
    if (!node) return;
    filters.nodes++;
    filters.depth = Math.max(filters.depth, depth);
    if ('all' in node)
      node.all.forEach(child => {
        inspect(child, depth + 1);
      });
    else if ('any' in node) {
      filters.orBranches += node.any.length;
      node.any.forEach(child => {
        inspect(child, depth + 1);
      });
    } else if ('not' in node) {
      filters.negations++;
      inspect(node.not, depth + 1);
    } else {
      filters.listValues += node.values?.length || 0;
      if (['contains', 'startsWith', 'endsWith'].includes(node.op)) filters.textSearches++;
    }
  };
  inspect(query.where);
  inspect(query.having);
  query.metrics.forEach(metric => {
    inspect(metric.filter);
  });
  const warnings: string[] = [];
  if (exactDistinctMetrics) warnings.push('EXACT_DISTINCT_STATE');
  if (multiFieldDistinctMetrics) warnings.push('MULTI_FIELD_DISTINCT_STATE');
  if (requiresMetricSort) warnings.push('GLOBAL_METRIC_SORT');
  if (query.page.includeTotal) warnings.push('GROUP_COUNT_BRANCH');
  if (query.page.offset >= 1000) warnings.push('DEEP_OFFSET');
  if (filters.orBranches || filters.negations) warnings.push('COMPLEX_FILTER_LOGIC');
  if (filters.textSearches) warnings.push('TEXT_SEARCH_FILTER');
  if (filters.listValues > 100) warnings.push('LARGE_FILTER_LIST');
  const hasEvidence = estimates.candidateEvents && estimates.groupsBeforeHaving;
  if (!hasEvidence) warnings.push('INCOMPLETE_ESTIMATE');
  const largeGroups =
    estimates.groupsBeforeHaving &&
    BigInt(estimates.groupsBeforeHaving.value) > BigInt(Math.min(50000, maxGroups));
  const largeInput =
    estimates.candidateEvents && BigInt(estimates.candidateEvents.value) > 1000000n;
  if (largeGroups) warnings.push('HIGH_GROUP_CARDINALITY');
  if (largeInput) warnings.push('LARGE_EVENT_RANGE');
  const level =
    largeGroups || largeInput
      ? 'high'
      : !hasEvidence
        ? 'unknown'
        : warnings.length
          ? 'medium'
          : 'low';
  const now = Date.now();
  return {
    version: 1 as const,
    queryHash,
    mode,
    modelVersion: 'aggregate-cost-v1',
    policyVersion: `aggregate-budget-v1-${maxGroups}`,
    evaluatedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 60000).toISOString(),
    complexity: { level, confidence: mode === 'plan' ? 'low' : 'unknown' },
    structure: {
      groupDimensions: query.groupBy.length,
      metrics: query.metrics.length,
      propertyKeys: new Set(fields.filter(f => f.kind === 'property').map(f => f.key)).size,
      exactDistinctMetrics,
      multiFieldDistinctMetrics,
      maxDistinctFields,
      filterNodes: filters.nodes,
      filterDepth: filters.depth,
      orBranches: filters.orBranches,
      negations: filters.negations,
      textSearchFilters: filters.textSearches,
      listValues: filters.listValues,
      requiresMetricSort,
      includesGroupCount: query.page.includeTotal,
      requiresSessionJoin: fields.some(
        f => f.kind === 'builtin' && 'session' in builtinFields[f.name],
      ),
    },
    estimates,
    // Estimates are advisory: uncalibrated planner guesses must not deny otherwise valid requests.
    decision: {
      status: level === 'unknown' ? 'unknown' : warnings.length ? 'warning' : 'allowed',
      blockers: [] as string[],
      warnings,
    },
    suggestions: [
      ...(largeInput ? [{ code: 'NARROW_TIME_RANGE', path: '/range', changesResult: true }] : []),
      ...(query.page.includeTotal
        ? [{ code: 'OMIT_GROUP_COUNT', path: '/page/includeTotal', changesResult: true }]
        : []),
      ...(largeGroups ? [{ code: 'FEWER_GROUPS', path: '/groupBy', changesResult: true }] : []),
    ],
  };
}
export type Assessment = ReturnType<typeof assessQuery> & { assessmentId: string };
