import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@/generated/prisma/client';
import type { CompiledQuery } from '@/lib/aggregate-query/compiler';
import { AggregateQueryError } from '@/lib/aggregate-query/plan';
import clickhouse from '@/lib/clickhouse';
import prisma from '@/lib/prisma';

export async function runAggregateSql(
  compiled: CompiledQuery,
  options: { signal?: AbortSignal; timeoutMs: number; estimate?: boolean },
): Promise<Record<string, any>[]> {
  const { signal, timeoutMs, estimate } = options;
  signal?.throwIfAborted();
  if (compiled.backend === 'clickhouse') {
    const client = estimate ? await clickhouse.connect() : clickhouse.connectAggregate(timeoutMs);
    const queryId = `aggregate-${randomUUID()}`;
    const controller = new AbortController();
    let completed = false,
      timedOut = false,
      cancellation: Promise<unknown> | undefined;
    const cancel = () => {
      if (completed || cancellation) return;
      controller.abort();
      // Aborting the HTTP socket alone does not guarantee cancellation on the server.
      cancellation = client
        .command({
          query: 'KILL QUERY WHERE query_id = {id:String} SYNC',
          query_params: { id: queryId },
          clickhouse_settings: { max_execution_time: 2 },
        })
        .catch(() => undefined);
    };
    signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      cancel();
    }, timeoutMs);
    try {
      signal?.throwIfAborted();
      const result = await client.query({
        query: `${estimate ? 'EXPLAIN ESTIMATE ' : ''}${compiled.sql}`,
        query_params: compiled.params,
        query_id: queryId,
        abort_signal: controller.signal,
        format: 'JSONEachRow',
        clickhouse_settings: {
          max_execution_time: Math.max(1, Math.ceil(timeoutMs / 1000)),
          max_memory_usage: '268435456',
          max_bytes_before_external_group_by: '67108864',
          max_bytes_before_external_sort: '67108864',
          join_use_nulls: 1,
          output_format_json_quote_64bit_integers: 1,
          date_time_output_format: 'iso',
          readonly: '1',
        },
      });
      return await result.json();
    } catch (error) {
      if (timedOut)
        throw new AggregateQueryError(
          'QUERY_TIMEOUT',
          'The query exceeded the execution time budget.',
          504,
        );
      throw error;
    } finally {
      completed = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      await cancellation;
    }
  }
  const primary = (
    '$primary' in prisma.client ? prisma.client.$primary() : prisma.client
  ) as PrismaClient;
  return primary.$transaction(
    async tx => {
      await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
      await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${Math.floor(timeoutMs)}`);
      await tx.$executeRawUnsafe("SET LOCAL lock_timeout = '1000ms'");
      await tx.$executeRawUnsafe("SET LOCAL work_mem = '16MB'");
      const connectionTag = `aggregate-${randomUUID()}`;
      await tx.$queryRawUnsafe(
        "SELECT set_config('application_name', $1::text, true)",
        connectionTag,
      );
      const [connection] = await tx.$queryRawUnsafe<Array<{ pid: number }>>(
        'SELECT pg_backend_pid() AS pid',
      );
      let completed = false,
        cancellation: Promise<unknown> | undefined;
      const cancel = () => {
        if (completed || cancellation) return;
        cancellation = primary
          .$queryRawUnsafe(
            'SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE pid = $1::integer AND application_name = $2::text',
            connection.pid,
            connectionTag,
          )
          .catch(() => undefined);
      };
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        signal?.throwIfAborted();
        return await tx.$queryRawUnsafe(
          `${estimate ? 'EXPLAIN (FORMAT JSON, ANALYZE FALSE) ' : ''}${compiled.sql}`,
          ...compiled.values,
        );
      } finally {
        completed = true;
        signal?.removeEventListener('abort', cancel);
        // The transaction-local tag also protects reused connections if Prisma times out first.
        await cancellation;
      }
    },
    { maxWait: 1000, timeout: timeoutMs + 5000 },
  );
}

export function databaseError(error: any, aborted = false): AggregateQueryError {
  if (error instanceof AggregateQueryError) return error;
  const message = String(error?.message || '');
  if (aborted || /abort/i.test(error?.name || ''))
    return new AggregateQueryError('QUERY_CANCELLED', 'The query was cancelled.', 499);
  if (
    /statement timeout|TIMEOUT|time limit|Query execution was interrupted|57014|P2028/i.test(
      message + error?.code,
    )
  )
    return new AggregateQueryError(
      'QUERY_TIMEOUT',
      'The query exceeded the execution time budget.',
      504,
    );
  if (/overflow|22003|DECIMAL_OVERFLOW/i.test(message))
    return new AggregateQueryError(
      'NUMERIC_OVERFLOW',
      'Numeric result exceeds the precision contract.',
      422,
    );
  if (/MEMORY_LIMIT|TOO_MANY_ROWS/i.test(message))
    return new AggregateQueryError(
      'QUERY_LIMIT_EXCEEDED',
      'The query exceeded the database resource budget.',
      422,
    );
  return new AggregateQueryError(
    'DATABASE_UNAVAILABLE',
    'Aggregate analytics are temporarily unavailable.',
    503,
  );
}
