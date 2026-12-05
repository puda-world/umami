import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { AggregateQueryError } from '@/lib/aggregate-query/plan';
import { analyticsTables, compileSqlQuery, type SqlQuery } from './schema';

export const sqlLimits = { timeoutMs: 10000, responseBytes: 2 * 1024 * 1024 };
export async function executeSqlQuery(input: SqlQuery, signal: AbortSignal) {
  const sql = compileSqlQuery(input);
  const connectionString = process.env.SQL_QUERY_DATABASE_URL;
  if (!connectionString)
    throw new AggregateQueryError(
      'SQL_NOT_CONFIGURED',
      'A dedicated read-only PostgreSQL connection is required.',
      503,
    );
  const tag = `admin-sql-${randomUUID()}`;
  // A separate connection is closed after each query: no SQL session state returns to a pool.
  const options = {
    connectionString,
    connectionTimeoutMillis: 2000,
    application_name: tag,
    statement_timeout: sqlLimits.timeoutMs,
    query_timeout: sqlLimits.timeoutMs + 1000,
  };
  const client = new Client(options);
  client.on('error', () => undefined);
  let cancellation: Promise<unknown> | undefined, pid: number | undefined;
  const cancel = () => {
    if (!pid || cancellation) return;
    cancellation = (async () => {
      const control = new Client({ ...options, application_name: `${tag}-cancel` });
      control.on('error', () => undefined);
      try {
        await control.connect();
        await control.query(
          'SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE pid = $1 AND application_name = $2',
          [pid, tag],
        );
      } finally {
        await control.end().catch(() => undefined);
      }
    })().catch(() => undefined);
  };
  try {
    signal.throwIfAborted();
    await client.connect();
    await client.query('BEGIN READ ONLY');
    await client.query('SET LOCAL search_path = pg_catalog');
    await client.query("SET LOCAL statement_timeout = '10000ms'");
    await client.query("SET LOCAL lock_timeout = '1000ms'");
    await client.query("SET LOCAL idle_in_transaction_session_timeout = '12000ms'");
    await client.query("SET LOCAL work_mem = '16MB'");
    await client.query("SET LOCAL timezone = 'UTC'");
    const guard = await client.query(`SELECT pg_backend_pid() AS pid,
      EXISTS (SELECT 1 FROM pg_roles r WHERE pg_has_role(current_user, r.oid, 'MEMBER')
        AND (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls
          OR r.rolname IN ('pg_read_server_files', 'pg_write_server_files', 'pg_execute_server_program'))) AS privileged,
      EXISTS (SELECT 1 FROM pg_namespace n WHERE n.nspname NOT LIKE 'pg_temp_%'
        AND has_schema_privilege(current_user, n.oid, 'CREATE')) AS can_create,
      EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','f')
        AND (pg_has_role(current_user, c.relowner, 'MEMBER') OR has_table_privilege(current_user, c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER'))) AS can_write`);
    const access = guard.rows[0];
    pid = access.pid;
    if (access.privileged || access.can_create || access.can_write)
      throw new AggregateQueryError(
        'SQL_NOT_CONFIGURED',
        'The SQL connection must use an unprivileged read-only role without schema creation or table ownership.',
        503,
      );
    const tables = await client.query(
      `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relname=ANY($1::text[]) AND c.relkind IN ('r','p')`,
      [analyticsTables],
    );
    if (tables.rows.length !== analyticsTables.length)
      throw new AggregateQueryError(
        'SQL_NOT_CONFIGURED',
        'The analytics tables must be regular PostgreSQL tables.',
        503,
      );
    signal.addEventListener('abort', cancel, { once: true });
    signal.throwIfAborted();
    const result = await client.query({
      text: `SELECT * FROM (${sql}) AS sql_result LIMIT ${input.maxRows + 1}`,
      values: input.parameters,
      queryMode: 'extended',
      rowMode: 'array',
      // All PostgreSQL text representations remain exact, including int8/numeric/JSON values.
      types: { getTypeParser: () => value => value },
    } as any);
    signal.throwIfAborted();
    const data = {
      columns: result.fields.map(f => ({ name: f.name, dataTypeOid: f.dataTypeID })),
      rows: result.rows.slice(0, input.maxRows),
      truncated: result.rows.length > input.maxRows,
      maxRows: input.maxRows,
      valueEncoding: 'postgresql-text' as const,
    };
    if (Buffer.byteLength(JSON.stringify(data)) > sqlLimits.responseBytes)
      throw new AggregateQueryError(
        'QUERY_LIMIT_EXCEEDED',
        'The result exceeds 2 MiB. Select fewer columns or rows.',
        422,
      );
    return data;
  } finally {
    signal.removeEventListener('abort', cancel);
    await cancellation;
    // Closing the dedicated session rolls back the read-only transaction, even on cancellation.
    await client.end().catch(() => undefined);
  }
}
