# Administrator read-only SQL API

`POST /api/admin/sql` accepts caller-authored PostgreSQL analytics SQL. It is disabled by default, available only to a logged-in **Umami administrator**, and follows the existing authentication/2FA guard. Ordinary users, public share tokens and API keys cannot use it. No new UI is added.

This is a global administrative endpoint, not a website-scoped API. Administrators can read the four permitted analytics tables across websites; website permissions, reset dates, date limits and attribution rules are **not** automatically inserted into SQL. Use the existing website aggregate API for scoped application access. SQL predicates, including site and time, are the caller's responsibility.

## Enable

Set these server-only runtime variables and rebuild/restart Umami:

```dotenv
ENABLE_SQL_QUERY_API=1
SQL_QUERY_DATABASE_URL=postgresql://umami_sql_reader:YOUR_PASSWORD@postgres:5432/umami
```

The SQL endpoint always targets PostgreSQL via this independent connection; it does not run ClickHouse SQL, and never falls back to the application `DATABASE_URL`. A ClickHouse deployment may use it for PostgreSQL data only, not as a substitute for ClickHouse analytics.

Provision a dedicated role using a database administrator. For example, in `psql`:

```sql
CREATE ROLE umami_sql_reader LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
\password umami_sql_reader
GRANT CONNECT ON DATABASE umami TO umami_sql_reader;
GRANT USAGE ON SCHEMA public TO umami_sql_reader;
GRANT SELECT ON public.website_event, public.event_data, public.session, public.session_data TO umami_sql_reader;
```

Do not grant membership in other roles, table ownership, write privileges or schema CREATE. On databases where PUBLIC still has CREATE on the public schema, review existing writers before revoking that shared grant and granting CREATE explicitly to the migration owner. The endpoint rejects a role with inherited elevated privileges, schema creation, ownership or public-table writes. It also verifies that the permitted relations are regular/partitioned tables, not views or foreign tables. This check is repeated per request. SQL API configuration never changes application roles or database grants automatically.

## Request and response

Use an administrator login token, not an API key:

```http
POST /api/admin/sql
Authorization: Bearer <ADMIN_LOGIN_TOKEN>
Content-Type: application/json
```

```json
{
  "sql": "SELECT event_name, count(*) AS events FROM website_event WHERE website_id=$1::uuid AND created_at >= $2::timestamptz AND created_at < $3::timestamptz GROUP BY event_name ORDER BY events DESC, event_name",
  "parameters": ["YOUR_WEBSITE_UUID", "2026-11-01T00:00:00Z", "2026-12-01T00:00:00Z"],
  "maxRows": 100
}
```

`parameters` accepts only strings, booleans and null, up to 100 values. Cast monetary amounts, large integers, dates and UUIDs explicitly. Decimal literals and integers outside JavaScript's exact range are rejected because the SQL parser represents literals as JavaScript numbers; use `$1::numeric` with a string parameter instead. Parameter values never become SQL syntax.

```json
{
  "columns": [{"name":"event_name","dataTypeOid":1043},{"name":"events","dataTypeOid":20}],
  "rows": [["example_event","9007199254740993"]],
  "truncated": false,
  "maxRows": 100,
  "valueEncoding": "postgresql-text",
  "queryId": "00000000-0000-4000-8000-000000000001"
}
```

All non-null cells use PostgreSQL text encoding, including numeric, boolean, date and JSON columns. Array rows preserve duplicate column names and numeric precision. `maxRows` defaults to 100, has a hard maximum of 1000, and over-limit results set `truncated: true` (not a complete export). Use an explicit ORDER BY for stable output. Responses have `Cache-Control: private, no-store`.

## SQL subset and limits

- A SQL AST parser validates one SELECT, read-only non-recursive CTE, VALUES or UNION statement. Nested write CTEs, DDL, COPY, SELECT INTO, row locks and multiple statements are rejected. Only validated, re-emitted SQL is executed; original SQL text is never concatenated into the executed statement.
- Permitted tables: `public.website_event`, `public.event_data`, `public.session`, `public.session_data`. CTEs and subqueries may join these tables. Authentication/user/API-key tables, other schemas and table functions are excluded.
- Common aggregate, numeric, text, date and window functions are allow-listed in `src/lib/sql-query/schema.ts`. Non-special function calls are qualified as `pg_catalog`, and the search path is restricted to `pg_catalog`. User functions, configuration/file/network/advisory-lock functions and custom data types/operators are rejected. Unsupported PostgreSQL syntax is rejected rather than bypassing validation.
- 64 KiB request body; SQL text at most 16,384 characters; bounded AST depth/nodes; response at most 2 MiB. An oversized response is rejected, not silently truncated by bytes.
- Each execution gets a new dedicated database connection and a read-only transaction. Database statement timeout is 10 seconds, lock timeout 1 second, idle transaction timeout 12 seconds, work_mem 16 MiB per operation, timezone UTC. These are execution safeguards, not a guarantee of constant total query memory; administrators should still bound their SQL ranges and joins.
- Cancellation targets the exact backend PID plus a unique connection tag. The connection closes after each request, rolling back the transaction and discarding session state. Results are not cached.
- Concurrency shares the existing aggregate execution budgets under a separate `admin-sql` site key. With Redis the budgets coordinate across replicas; without Redis they are process-local. `DEBUG=umami:admin-sql` logs query ID/hash, administrator ID, duration, row count and error code, never raw SQL, parameters, credentials or database error details.

Typical errors: disabled `404`, missing login `401`, non-administrator/API-key `403`, invalid/unsupported SQL `400`, oversized body `413`, result limit `422`, concurrency `429`, cancelled `499`, missing/unsafe connection `503`, timeout `504`.

## Verification

Follow [the disposable database setup](aggregate-query.md#verification). Run:

```sh
TZ=UTC node node_modules/vitest/vitest.mjs run src/lib/sql-query src/lib/aggregate-query src/lib/api-key.test.ts
AGGREGATE_INTEGRATION=1 AGGREGATE_TEST_DATABASE_URL='postgresql://umami:umami-local-test@127.0.0.1:55432/umami_aggregate_test' \
  TZ=UTC node node_modules/vitest/vitest.mjs run src/lib/sql-query/executor.integration.test.ts
```

The real PostgreSQL tests create and remove a temporary read-only role, reject privileged credentials, verify database write denial, exact numeric parameters/results, CTEs, duplicate column names, row/byte limits, cancellation and the database timeout. Service tests cover administrator/2FA guard responses, rejected API-key/share-only sessions, bounded bodies, no-store and error redaction. No production database or grants are changed.
