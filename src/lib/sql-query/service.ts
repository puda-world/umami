import { createHash, randomUUID } from 'node:crypto';
import debug from 'debug';
import { z } from 'zod';
import { acquireBudget } from '@/lib/aggregate-query/limits';
import { AggregateQueryError } from '@/lib/aggregate-query/plan';
import { readQueryBody } from '@/lib/query-body';
import { parseRequest } from '@/lib/request';
import { databaseError } from '@/queries/sql/events/getEventAggregate';
import { executeSqlQuery } from './executor';
import { compileSqlQuery, sqlQuerySchema } from './schema';

const log = debug('umami:admin-sql');
const response = (data: unknown, status = 200) =>
  Response.json(data, {
    status,
    headers: {
      'Cache-Control': 'private, no-store',
      ...(status === 429 ? { 'Retry-After': '3' } : {}),
    },
  });

export async function handleSqlQuery(request: Request) {
  const queryId = randomUUID(),
    started = Date.now();
  const diagnostics: Record<string, unknown> = { queryId };
  let release: (() => Promise<void>) | undefined;
  try {
    if (process.env.ENABLE_SQL_QUERY_API !== '1')
      throw new AggregateQueryError('FEATURE_DISABLED', 'SQL queries are not enabled.', 404);
    const { auth, error } = await parseRequest(
      new Request(request.url, { method: 'GET', headers: request.headers }),
    );
    if (error) {
      const result = error() as Response;
      result.headers.set('Cache-Control', 'private, no-store');
      diagnostics.status = result.status;
      return result;
    }
    if (!auth?.user?.isAdmin || auth.authType === 'api-key')
      throw new AggregateQueryError(
        'FORBIDDEN',
        'An administrator login session is required.',
        403,
      );
    diagnostics.subjectId = auth.user.id;
    const input = sqlQuerySchema.parse(await readQueryBody(request));
    compileSqlQuery(input);
    diagnostics.queryHash = createHash('sha256').update(input.sql).digest('hex');
    release = await acquireBudget(auth.user.id, 'admin-sql', false);
    const data = await executeSqlQuery(input, request.signal);
    diagnostics.returnedRows = data.rows.length;
    return response({ ...data, queryId });
  } catch (error) {
    const code = String((error as { code?: string })?.code || '');
    const issue =
      error instanceof AggregateQueryError
        ? error
        : error instanceof z.ZodError
          ? new AggregateQueryError('INVALID_QUERY', 'Invalid SQL request.', 400)
          : request.signal.aborted
            ? databaseError(error, true)
            : code.startsWith('42') || code.startsWith('22') || code === '25006'
              ? new AggregateQueryError(
                  'INVALID_SQL',
                  'The SQL statement is invalid or is not permitted.',
                  400,
                )
              : databaseError(error);
    diagnostics.status = issue.status;
    diagnostics.errorCode = issue.code;
    return response(
      { error: { code: issue.code, message: issue.message, status: issue.status, queryId } },
      issue.status,
    );
  } finally {
    if (release) await release().catch(() => undefined);
    log({ ...diagnostics, status: diagnostics.status || 200, durationMs: Date.now() - started });
  }
}
