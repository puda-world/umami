import { z } from 'zod';
import { orderSchema } from '@/lib/aggregate-query/schema';

const range = z.object({ startAt: z.number(), endAt: z.number() });
export const aggregateResultSchema = z
  .object({
    version: z.literal(1),
    columns: z.array(
      z.object({
        id: z.string(),
        role: z.enum(['dimension', 'metric']),
        type: z.enum(['string', 'number', 'boolean', 'date', 'integer', 'decimal']),
        nullable: z.boolean(),
        encoding: z.literal('string').optional(),
        scale: z.number().optional(),
      }),
    ),
    rows: z.array(z.record(z.string(), z.union([z.string(), z.boolean(), z.null()]))),
    page: z.object({
      limit: z.number(),
      offset: z.number(),
      includeTotal: z.boolean(),
      hasMore: z.boolean(),
      totalGroups: z.string().optional(),
    }),
    meta: z.object({
      requestedRange: range,
      effectiveRange: range,
      timezone: z.string(),
      countDistinctMode: z.literal('exact'),
      consistency: z.literal('live'),
      effectiveOrderBy: z.array(orderSchema),
      generatedAt: z.string(),
      queryId: z.string(),
      truncated: z.literal(false),
      execution: z.object({ durationMs: z.number(), returnedGroups: z.number() }),
    }),
  })
  .meta({ id: 'EventAggregateResult' });
export type AggregateResult = z.infer<typeof aggregateResultSchema>;

const estimateValue = z
  .object({ value: z.string(), source: z.literal('planner'), confidence: z.literal('low') })
  .nullable();
export const assessmentSchema = z
  .object({
    version: z.literal(1),
    assessmentId: z.string(),
    queryHash: z.string(),
    mode: z.enum(['static', 'plan']),
    modelVersion: z.string(),
    policyVersion: z.string(),
    evaluatedAt: z.string(),
    expiresAt: z.string(),
    complexity: z.object({
      level: z.enum(['low', 'medium', 'high', 'unknown']),
      confidence: z.enum(['low', 'unknown']),
    }),
    structure: z.object({
      groupDimensions: z.number(),
      metrics: z.number(),
      propertyKeys: z.number(),
      exactDistinctMetrics: z.number(),
      multiFieldDistinctMetrics: z.number(),
      maxDistinctFields: z.number(),
      filterNodes: z.number(),
      filterDepth: z.number(),
      orBranches: z.number(),
      negations: z.number(),
      textSearchFilters: z.number(),
      listValues: z.number(),
      requiresMetricSort: z.boolean(),
      includesGroupCount: z.boolean(),
      requiresSessionJoin: z.boolean(),
    }),
    estimates: z.object({
      status: z.enum(['available', 'partial', 'unavailable', 'notRequested']),
      candidateEvents: estimateValue,
      groupsBeforeHaving: estimateValue,
      readRows: estimateValue,
      memoryBytes: z.null(),
      durationMs: z.null(),
    }),
    decision: z.object({
      status: z.enum(['allowed', 'warning', 'blocked', 'unknown']),
      blockers: z.array(z.string()),
      warnings: z.array(z.string()),
    }),
    suggestions: z.array(
      z.object({ code: z.string(), path: z.string(), changesResult: z.boolean() }),
    ),
  })
  .meta({ id: 'EventAggregateAssessment' });

export const capabilitiesSchema = z
  .object({
    version: z.literal(1),
    enabled: z.boolean(),
    backend: z.enum(['postgresql', 'clickhouse']),
    fields: z.array(
      z.object({
        name: z.string(),
        type: z.string(),
        groupable: z.boolean(),
        filterable: z.boolean(),
        distinctOnly: z.boolean(),
      }),
    ),
    metrics: z.array(z.string()),
    propertyTypes: z.array(z.string()),
    timeUnits: z.array(z.string()),
    estimateModes: z.array(z.string()),
    limits: z.record(z.string(), z.union([z.number(), z.string()])),
    storageTimestampPrecision: z.enum(['second', 'microsecond']),
    modelVersion: z.string(),
    consistency: z.literal('live'),
  })
  .meta({ id: 'EventAggregateCapabilities' });
export type Capabilities = z.infer<typeof capabilitiesSchema>;
