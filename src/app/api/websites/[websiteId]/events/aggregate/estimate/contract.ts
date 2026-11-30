import { z } from 'zod';
import { querySchema } from '@/lib/aggregate-query/schema';
import { defineOperation } from '@/openapi/operation';
import { jsonResponse } from '@/openapi/schemas';
import { aggregateErrors, aggregatePathSchema } from '../contract';
import { assessmentSchema } from '../response-schema';

export const operations = [
  defineOperation({
    method: 'post',
    path: '/api/websites/{websiteId}/events/aggregate/estimate',
    audience: 'public',
    auth: 'bearer',
    operation: {
      operationId: 'estimateEventAggregate',
      summary: 'Assess an aggregate query without executing it',
      description:
        'Uses the same query contract as execution. Static analysis or bounded database EXPLAIN produces advisory estimates; unavailable values remain null. Never runs EXPLAIN ANALYZE.',
      tags: ['Websites'],
      requestParams: {
        path: aggregatePathSchema,
        query: z.object({ mode: z.enum(['static', 'plan']).default('plan') }),
      },
      requestBody: { required: true, content: { 'application/json': { schema: querySchema } } },
      responses: { '200': jsonResponse(assessmentSchema), ...aggregateErrors },
    },
  }),
];
