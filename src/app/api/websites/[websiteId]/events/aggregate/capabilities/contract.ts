import { defineOperation } from '@/openapi/operation';
import { jsonResponse } from '@/openapi/schemas';
import { aggregateErrors, aggregatePathSchema } from '../contract';
import { capabilitiesSchema } from '../response-schema';

export const operations = [
  defineOperation({
    method: 'get',
    path: '/api/websites/{websiteId}/events/aggregate/capabilities',
    audience: 'public',
    auth: 'bearer',
    operation: {
      operationId: 'getEventAggregateCapabilities',
      summary: 'Get aggregate fields, metrics and limits',
      tags: ['Websites'],
      requestParams: { path: aggregatePathSchema },
      responses: { '200': jsonResponse(capabilitiesSchema), ...aggregateErrors },
    },
  }),
];
