# Event aggregate queries

This fork provides a versioned, business-independent aggregate API and an in-app Query Builder. It operates on one website's events and scalar event properties. Existing analytics APIs and callers are unchanged. No data migration or new dependency is required.

## Enable and open

Build and deploy this fork using the usual Umami build process. Set `ENABLE_AGGREGATE_API=1` in the **running** Umami service and restart it. The website navigation then includes **Query Builder** (`/websites/{websiteId}/query`). The API and page return 404 while disabled. The switch is read at runtime; an upstream Umami image does not contain this feature.

The API accepts existing authenticated users/API keys and uses `canViewWebsite` with only the authenticated user, including existing team and 2FA restrictions. Access is allowed to administrators, website owners and authorized team members. Anonymous users and share-link-only authentication cannot use it; adding a share token to a logged-in request cannot grant access to another user's website. This is authenticated website access, not an administrator-only or network-private endpoint. All responses are `private, no-store`; no actual aggregate results are cached between requests.

| Method and path (relative to `/api/websites/{websiteId}`) | Purpose |
| --- | --- |
| `POST /events/aggregate` | Execute an aggregate query |
| `POST /events/aggregate/estimate?mode=static` | Validate and assess query structure without reading event data |
| `POST /events/aggregate/estimate?mode=plan` | Also inspect a non-executing database plan (default mode) |
| `GET /events/aggregate/capabilities` | Fields, metrics, backend and active limits |

OpenAPI and the generated API client include `queryEventAggregate`, `estimateEventAggregate`, and `getEventAggregateCapabilities`.

## Request example

The following groups purchases and views by product. Each metric can have its own event filter; sessions are counted once across the selected scope, not by adding daily counts.

```json
{
  "version": 1,
  "range": { "startAt": 1793491200000, "endAt": 1794096000000 },
  "timezone": "Asia/Shanghai",
  "events": { "type": "custom", "names": ["purchase", "view"] },
  "groupBy": [
    { "id": "product", "field": { "kind": "property", "key": "product", "type": "string" }, "missing": "include" }
  ],
  "metrics": [
    { "id": "events", "op": "count" },
    { "id": "sessions", "op": "countDistinct", "field": { "kind": "builtin", "name": "sessionId" } },
    {
      "id": "revenue", "op": "sum",
      "field": { "kind": "property", "key": "amount", "type": "number" },
      "filter": { "field": { "kind": "builtin", "name": "eventName" }, "op": "eq", "value": "purchase" }
    }
  ],
  "having": { "metric": "events", "op": "gte", "value": "1" },
  "orderBy": [{ "field": "revenue", "direction": "desc", "nulls": "last" }],
  "page": { "limit": 20, "offset": 0, "includeTotal": true }
}
```

Save as `query.json`, then use an existing Umami credential:

```sh
curl --request POST 'https://your-umami.example/api/websites/<websiteId>/events/aggregate' \
  --header 'Authorization: Bearer <token>' \
  --header 'Content-Type: application/json' \
  --data-binary @query.json
```

Use the same JSON with `/estimate?mode=plan` to assess it. Do not send SQL or an assessment result back in the request.

## Query and result semantics

`countDistinct` accepts the existing single `field`, or a `fields` array of **2–4 different typed field references**. The two forms are mutually exclusive; other metric operations cannot use `fields`. This is a backwards-compatible addition to protocol version 1. Capabilities exposes `limits.distinctFields: 4` so clients can detect support before using it.

For example, to count unique product/session pairs within each existing group:

```json
{
  "id": "productSessions",
  "op": "countDistinct",
  "fields": [
    { "kind": "property", "key": "product", "type": "string" },
    { "kind": "builtin", "name": "sessionId" }
  ],
  "filter": { "field": { "kind": "builtin", "name": "eventName" }, "op": "eq", "value": "view" }
}
```

Pairs are exact native typed tuples, never delimiter-concatenated strings. Repeated identical tuples count once across the selected period. Any missing or invalid typed component excludes that event from this metric on both backends. Empty custom strings remain valid values. Identifier fields may participate in tuple distinct but still cannot be grouped, filtered or returned individually. Per-metric filters, HAVING, sorting and pagination work as with scalar metrics; all referenced properties count against the existing 16-key budget.

PostgreSQL uses `count(DISTINCT ROW(...))` with an explicit non-null condition for every component; ClickHouse uses `uniqExactIf(tuple(...), ...)` with the same conditions. Multi-field distinct adds no per-field or per-group HTTP/SQL queries. It can increase distinct state cardinality and key width: the estimator reports `multiFieldDistinctMetrics`, `maxDistinctFields` and `MULTI_FIELD_DISTINCT_STATE`, without inventing a memory estimate. Deploy this Umami version before clients that send `fields`; existing single-field requests need no change or data migration.

- `range` is UTC epoch milliseconds, start-inclusive and end-exclusive. Boundaries must be whole seconds. Website reset/retention rules can raise the effective start; the response includes requested and effective ranges. `timezone` affects bucketing, not the underlying UTC range.
- `events.type` is `custom` (default), `pageview`, or `all`. Event names are available for `custom` only. `groupBy: []` returns one whole-scope aggregate row, unless HAVING removes it.
- Field references are `{kind:"builtin",name:"..."}` or `{kind:"property",key:"...",type:"string|number|boolean|date"}`. Get the built-in list from capabilities. Event/session/visit identifiers are available only to `countDistinct`, not as exposed group keys or filters. Session custom properties and arrays/objects are not supported.
- Date groups require `unit: "hour" | "day" | "week" | "month"`. Weeks start Monday. Bucket keys are UTC ISO instants representing local bucket starts, including distinct repeated hours across DST fallback. Empty buckets are not filled.
- `count` counts events; `count` with a field counts valid, non-null values of that declared type. `countDistinct` is exact on both backends. `sum`, `avg`, `min`, `max` require numeric properties. Each metric accepts `filter` using the same event-filter grammar as `where`.
- Filters support `{all:[...]}`, `{any:[...]}`, `{not:...}`, and typed leaf predicates. Operators: `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `in`, `notIn`, `contains`, `startsWith`, `endsWith`, `exists`, `missing`, `isValid`. The validator restricts combinations by type. Text matching is literal and case-sensitive; wildcard or regex syntax has no special meaning. `having` uses metric aliases instead of fields.
- Numeric filter values are decimal **strings**, never JSON numbers or exponent notation. Boolean values are JSON booleans; date values are whole-second ISO timestamps with an explicit offset. Numeric properties are not silently parsed from string properties.
- `exists` checks whether a property key is stored, even with the wrong type; `isValid` checks a valid value of the requested type. Missing/invalid typed comparisons are false before applying `not`. `missing: "include"` creates a null group; `exclude` removes events without that group's typed value. Empty built-in strings are normalized to missing; empty custom strings remain valid strings.
- Counts and all decimal results are returned as **strings**. Sum/min/max preserve four stored decimal places; average returns eight with half-away-from-zero rounding. The result contract is Decimal(38,4) or Decimal(38,8); overflow returns an explicit error. Missing sums/counts are zero; missing averages/min/max are null. Do not convert these strings to JavaScript Number for financial or exact-count use.
- Results contain `columns`, `rows`, `page`, and `meta`. Sorting applies to all eligible groups in the database before pagination. Remaining grouping keys provide deterministic tie-breaks; `meta.effectiveOrderBy` documents the actual order. `hasMore` uses one extra row; `includeTotal` adds an exact count after HAVING.
- Pagination is **live**, not a fixed snapshot. New events can change ranking between page requests. A smaller page limit does not avoid grouping all matching events. There is no complete export or cursor/snapshot guarantee.
- Properties are consolidated by event before aggregation. Duplicate source events or multiple rows for a requested property on the same event are rejected, even if the offending group would be outside the returned page. The API never silently multiplies totals or chooses an arbitrary duplicate.

## Assessment, limits and diagnostics

Assessment and execution share schema validation, authorization, effective ranges and SQL compilation. `static` reads no event or property rows (authentication still needs website/user data). PostgreSQL plan mode uses `EXPLAIN (FORMAT JSON, ANALYZE FALSE)`; ClickHouse uses `EXPLAIN ESTIMATE`. Neither runs a preliminary COUNT, samples events, or issues a query per group.

Structure includes referenced properties, group/metric counts, exact-distinct metrics, filter nodes/depth, OR/NOT/text predicates, value-list size, session joins, global metric sort and total-group work. Warnings explain these costs. PostgreSQL returns planner candidate-event and group estimates when available; ClickHouse reports estimated raw reads but not a fabricated group cardinality. Unknown counts, memory and duration remain `null`; unknown cost is never displayed as zero.

Plan estimates are advisory, with low confidence. A failed/unsupported plan becomes `partial`/`unavailable` and can still execute within hard budgets. This release does not implement mandatory-plan admission or plan-threshold blocking. Structural invalidity returns 400/413; runtime budgets can return 422/429/504. The estimate cache lasts 60 seconds and includes user, site, role, query, effective range/reset, backend, mode and limit versions. Authorization is rechecked on every hit. Aggregate results are not cached.

Hard protocol limits: 64 KiB JSON, 366 days, four grouping dimensions, twelve metrics, sixteen distinct property keys, five filter levels, 100 filter nodes, 2,000 list values across the query (500 per list), 100 rows per page and offset 10,000. Inputs cannot raise these limits.

| Runtime environment variable | Default | Maximum |
| --- | --- | --- |
| `AGGREGATE_TIMEOUT_MS` | 600000 | 600000 |
| `AGGREGATE_ESTIMATE_TIMEOUT_MS` | 2000 | 5000 |
| `AGGREGATE_MAX_GROUPS` | 100000 | 1000000 |
| `AGGREGATE_USER_CONCURRENCY` | 2 | 8 |
| `AGGREGATE_SITE_CONCURRENCY` | 4 | 16 |
| `AGGREGATE_GLOBAL_CONCURRENCY` | 8 | 32 |

Set `AGGREGATE_TIMEOUT_MS` on the Umami service and restart all its replicas. Each execution (including each page) defaults to ten minutes. The capabilities endpoint publishes the effective value as `limits.timeoutMs` for Query Builder and Strapi. Strapi caches capabilities for one minute. Any proxy between the services must allow enough time for the response. Plan estimation retains its separate short deadline.

Assessment has independent concurrency budgets (user/site/global: 1/2/4) and 20 requests per user per minute. When `REDIS_URL` is configured, leases and rate limits are atomic shared Redis operations. Without Redis, limits are local to the running service process; capabilities reports `concurrencyScope`. Configure Redis for coordinated budgets across replicas. Assessment and execution budgets are separate and both consume database capacity.

PostgreSQL runs read-only transactions with statement/lock timeouts and 16 MiB work memory per operation. ClickHouse enforces execution and 256 MiB query memory limits, with 64 MiB external aggregation/sort thresholds. Maximum-group diagnostics reject an oversized result after aggregation, not before scanning; timeout and database resource limits remain necessary.

Browser cancellation propagates to the HTTP request and database. PostgreSQL cancellation matches a unique transaction-local connection tag as well as PID, preventing late cancellation from targeting a reused connection. ClickHouse uses a unique query ID and sends a targeted kill. Database-enforced limits remain a fallback if cancellation delivery fails. Allow the service database user to cancel its own queries.

Set `DEBUG=umami:aggregate` to log query ID, protocol version, operation, backend, subject/site IDs, query fingerprint, analytical query count, cache hit, duration, result size and cancellation/error status. These diagnostics exclude raw SQL, filter values, credentials and EXPLAIN output. One analytical SQL statement is issued per execution; authentication, transaction setup and cancellation are separate control queries. Database internals may read a CTE more than once.

## Query Builder

The panel uses Umami's existing components, responsive layout and light/dark themes, with English and Simplified Chinese translations. Initial load fetches capabilities only. Visual and JSON modes use the same schema. Nested filters, metric filters, numeric strings and unknown/invalid JSON survive editing without silent conversion. For `countDistinct`, use **Add distinct field** to build a tuple; removing all but one field restores the single-field form. Property keys/types are entered explicitly; no unbounded property-discovery query is issued.

Run assesses the frozen request first unless a fresh matching assessment already exists. Editing invalidates the displayed assessment; old responses cannot overwrite a newer request. No automatic reruns occur on focus or reconnection. Cancel aborts the request. Column sorting and pagination execute on the server using the displayed result's query; edited drafts remain separate until Run is clicked. Mobile navigation switches between editing, assessment and results.

Import/download requests as JSON, copy JSON/cURL/fetch, or download the current result page. Generated examples contain a token placeholder. Imported files cannot choose an arbitrary endpoint or headers. Drafts are not persisted; server-side favorites, query sharing and full exports are outside this release.

## PostgreSQL query optimization

The compiler derives necessary positive equality/IN predicates from `where` conjunctions for any typed property key. It does not recognize business names or move metric filters into the global filter. OR/NOT branches and other operators remain in the final filter; safe sibling conjuncts can still narrow candidates. All final predicates and grouping exclusions are preserved. ClickHouse SQL remains on the original path.

With eligible predicates, a non-materialized base allows PostgreSQL to combine event and property conditions, and a materialized candidate set limits the expensive property-value pivot to matching events. A separate key/count-only check retains the original pre-WHERE duplicate-property diagnostic scope, including excluded events and wrong-type duplicate rows. Without eligible predicates the original property pivot remains. PostgreSQL skips the redundant base event-ID distinct and duplicate-event diagnostic because event_id and the joined session_id have primary-key uniqueness. This does not remove metric-level session or tuple distincts. No new index or schema migration is required.

The API/result/error contract is unchanged. The earlier compiler is frozen under `src/lib/aggregate-query/__fixtures__/compiler-before-pushdown.ts` for real database differential tests, not a production fallback. Each PostgreSQL and ClickHouse integration case compares rows, columns, pagination and error codes/messages with that baseline. Tests cover positive filters, typed/missing values, mixed boolean logic, metric filters, exact amounts, hidden duplicates, site isolation and pagination. Do not replace or regenerate the frozen compiler when editing the production planner.

An optional synthetic benchmark seeds 50,000 events and 200,000 property rows in the disposable PostgreSQL database, compares results, and measures `EXPLAIN (ANALYZE, BUFFERS)`. A local three-run sample reduced pivoted events from 50,000 to 404 and median execution time from approximately 771 ms to 224 ms. This is a synthetic warm-run sample, not a production latency guarantee. Duplicate-property validation still scans the original candidate scope, and broad filters may save less work.

```sh
AGGREGATE_BENCHMARK=1 AGGREGATE_TEST_DATABASE_URL='postgresql://umami:umami-local-test@127.0.0.1:55432/umami_aggregate_test' \
  TZ=UTC node node_modules/vitest/vitest.mjs run src/lib/aggregate-query/pushdown-benchmark.integration.test.ts --silent=false --reporter=verbose
```

The separate administrator SQL endpoint is documented in [admin-sql-query.md](admin-sql-query.md); application clients should keep using this scoped, typed aggregate API.

## Verification

Use Node and pnpm versions required by this repository. Run `pnpm install --frozen-lockfile`, generate Prisma, and build workspace packages first. Unit/UI tests are included in `TZ=UTC pnpm test`; the existing date/crypto tests assume a UTC process timezone. `pnpm exec tsc --noEmit` is required separately because the existing Next build skips TypeScript errors.

Real backend tests require **disposable local databases named `umami_aggregate_test`**; the suite rejects other hosts/database names. It creates synthetic websites/users/events and initializes the two ClickHouse raw tables. Do not point it at a shared environment.

```sh
docker run -d --name umami-aggregate-pg -p 127.0.0.1:55432:5432 \
  --tmpfs /var/lib/postgresql/data \
  -e POSTGRES_USER=umami -e POSTGRES_PASSWORD=umami-local-test \
  -e POSTGRES_DB=umami_aggregate_test postgres:15-alpine
docker run -d --name umami-aggregate-ch -p 127.0.0.1:58123:8123 \
  --tmpfs /var/lib/clickhouse \
  -e CLICKHOUSE_USER=umami -e CLICKHOUSE_PASSWORD=umami-local-test \
  -e CLICKHOUSE_DB=umami_aggregate_test -e CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT=1 \
  clickhouse/clickhouse-server:25.8

# After both containers are ready:
export AGGREGATE_TEST_DATABASE_URL='postgresql://umami:umami-local-test@127.0.0.1:55432/umami_aggregate_test'
export AGGREGATE_TEST_CLICKHOUSE_URL='http://umami:umami-local-test@127.0.0.1:58123/umami_aggregate_test'
DATABASE_URL="$AGGREGATE_TEST_DATABASE_URL" pnpm exec prisma migrate deploy
AGGREGATE_INTEGRATION=1 AGGREGATE_BROWSER_FIXTURE=/tmp/aggregate-fixture.json \
  pnpm exec vitest run src/lib/aggregate-query/aggregate.integration.test.ts
```

The optional fixture path creates a unique synthetic user owning the test website, for repeatable browser verification. It does not change the admin password. Keep that temporary credential file outside the repository.

Start a local dev server against this PostgreSQL database with `ENABLE_AGGREGATE_API=1`, `APP_SECRET=aggregate-local-test-only`, `CLICKHOUSE_URL=` and `REDIS_URL=`. Use port 3333, then run `python3 scripts/test-aggregate-browser.py --fixture /tmp/aggregate-fixture.json`. This requires Python Playwright and a local Chrome installation. The script blocks external browser requests and tests no auto-run, visual/JSON round trips, real execution, assessment reuse, global sorting, pagination, invalid JSON, mobile layout, dark mode and anonymous rejection. It saves screenshots in `/tmp`.

Backend tests cover both databases, exact sessions, empty/null and wrong-type values, per-metric filters, HAVING, global ordering, pagination, site isolation, planner estimates, values above 2^53, negative average rounding, DST/week buckets, hidden duplicate data, cancellation and timeouts. Unit/UI tests additionally cover permissions/2FA through the existing guard, reset ranges, bounded JSON, injection resistance, assessment isolation and stale-response cancellation.

Stop the dev server and remove the two disposable containers and fixture when done. No staging or production data is used by these tests.
