import { z } from 'zod';
import { sqlQuerySchema } from '@/lib/sql-query/schema';
import { defineOperation } from '@/openapi/operation';
import { apiErrorSchema, jsonResponse } from '@/openapi/schemas';

export const operations = [
  defineOperation({
    method: 'post',
    path: '/api/admin/sql',
    audience: 'internal',
    auth: 'bearer',
    operation: {
      operationId: 'queryAdminSql',
      summary: 'Run an administrator read-only analytics SQL query',
      description:
        'Requires an administrator login session, ENABLE_SQL_QUERY_API=1 and a dedicated read-only SQL_QUERY_DATABASE_URL. PostgreSQL SELECT/CTEs over analytics tables only. API keys/share tokens are rejected. Results contain text/null cells to preserve precision. This global administrative endpoint is not scoped to a website or reset date.',
      tags: ['Administration'],
      requestBody: { required: true, content: { 'application/json': { schema: sqlQuerySchema } } },
      responses: {
        200: jsonResponse(
          z.object({
            columns: z.array(z.object({ name: z.string(), dataTypeOid: z.number() })),
            rows: z.array(z.array(z.string().nullable())),
            truncated: z.boolean(),
            maxRows: z.number(),
            valueEncoding: z.literal('postgresql-text'),
            queryId: z.uuid(),
          }),
        ),
        ...Object.fromEntries(
          [400, 401, 403, 404, 413, 422, 429, 499, 503, 504].map(code => [
            code,
            jsonResponse(apiErrorSchema),
          ]),
        ),
      },
    },
  }),
];
