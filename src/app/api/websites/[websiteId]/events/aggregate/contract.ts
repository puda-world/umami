import { z } from 'zod';
import { querySchema } from '@/lib/aggregate-query/schema';
import { defineOperation } from '@/openapi/operation';
import { apiErrorSchema, jsonResponse } from '@/openapi/schemas';
import { aggregateResultSchema } from './response-schema';

export const aggregateErrors = Object.fromEntries(
  [400, 401, 403, 404, 413, 422, 429, 499, 503, 504].map(status => [
    status,
    jsonResponse(apiErrorSchema, 'Validation, access or resource error.'),
  ]),
);
export const aggregatePathSchema = z.object({ websiteId: z.uuid() });
export const operations = [
  defineOperation({
    method: 'post',
    path: '/api/websites/{websiteId}/events/aggregate',
    audience: 'public',
    auth: 'bearer',
    operation: {
      operationId: 'queryEventAggregate',
      summary: 'Aggregate website events',
      description:
        'Group by typed properties, compute multiple exact metrics, filter, globally sort and page. Time ranges are end-exclusive. Counts and decimals are returned as strings. Requires ENABLE_AGGREGATE_API=1; share tokens are not accepted.',
      tags: ['Websites'],
      requestParams: { path: aggregatePathSchema },
      requestBody: { required: true, content: { 'application/json': { schema: querySchema } } },
      responses: { '200': jsonResponse(aggregateResultSchema), ...aggregateErrors },
    },
  }),
];
