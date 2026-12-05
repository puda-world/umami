import { builtinFields, type FieldRef, fieldKey, fieldType } from './fields';
import { candidatePredicates, effectiveOrder, queryFields } from './plan';
import type { AggregateQuery, Filter, Metric } from './schema';

export type Backend = 'postgresql' | 'clickhouse';
export interface CompiledQuery {
  sql: string;
  params: Record<string, unknown>;
  values: unknown[];
  backend: Backend;
}

export function compileAggregate(
  query: AggregateQuery,
  websiteId: string,
  backend: Backend,
): CompiledQuery {
  const pg = backend === 'postgresql';
  const values: unknown[] = [];
  const params: Record<string, unknown> = {};
  const bind = (value: unknown, type = 'String') => {
    const index = values.push(value) - 1;
    params[`v${index}`] = value;
    const cast = { UUID: 'uuid', DateTime64: 'timestamptz', Decimal: 'numeric', String: 'text' }[
      type
    ];
    return pg
      ? `$${index + 1}::${cast}`
      : type === 'Decimal'
        ? `toDecimal256({v${index}:String}, 8)`
        : `{v${index}:${type === 'DateTime64' ? "DateTime64(3, 'UTC')" : type}}`;
  };
  const text = (expr: string) => (pg ? `(${expr})::text` : `CAST(${expr}, 'Nullable(String)')`);
  const number = (expr: string, scale = 4) =>
    pg ? `(${expr})::numeric(38,${scale})` : `toDecimal256(${expr}, ${scale})`;
  const truth = pg ? 'TRUE' : '1';
  const zero = pg ? '0' : 'toUInt64(0)';
  const dateParam = (time: number) =>
    bind(
      pg
        ? new Date(time).toISOString()
        : new Date(time).toISOString().replace('T', ' ').replace('Z', ''),
      'DateTime64',
    );
  const site = bind(websiteId, 'UUID');
  const candidates = pg ? candidatePredicates(query.where) : [];
  const fields = queryFields(query);
  const properties = fields.filter(
    (f): f is Extract<FieldRef, { kind: 'property' }> => f.kind === 'property',
  );
  const builtins = fields.filter(
    (f): f is Extract<FieldRef, { kind: 'builtin' }> => f.kind === 'builtin',
  );
  const ref = new Map<string, string>();
  fields.forEach(f => {
    ref.set(
      fieldKey(f),
      f.kind === 'builtin' ? `b${builtins.indexOf(f)}` : `p${properties.indexOf(f)}`,
    );
  });
  const col = (field: FieldRef) => {
    const value = ref.get(fieldKey(field));
    if (!value) throw new Error('Unregistered aggregate field.');
    return pg && fieldType(field) === 'string' ? `(${value} COLLATE "C")` : value;
  };
  const hasSession = builtins.some(f => 'session' in builtinFields[f.name]);
  const baseColumns = builtins.map((f, i) => {
    const definition = builtinFields[f.name];
    const source = pg && 'session' in definition ? 's' : 'e';
    let expr = `${source}.${definition.column}`;
    if (f.name === 'eventType')
      expr =
        "CASE e.event_type WHEN 1 THEN 'pageview' WHEN 2 THEN 'custom' WHEN 3 THEN 'link' WHEN 4 THEN 'pixel' WHEN 5 THEN 'performance' ELSE 'unknown' END";
    else if ('identifier' in definition) expr = text(expr);
    else if (definition.type === 'string') expr = `nullif(${expr}, '')`;
    return `${expr} AS b${i}`;
  });
  const eventWhere = [
    `e.website_id = ${site}`,
    `e.created_at >= ${dateParam(query.range.startAt)}`,
    `e.created_at < ${dateParam(query.range.endAt)}`,
  ];
  if (query.events.type !== 'all')
    eventWhere.push(`e.event_type = ${query.events.type === 'custom' ? 2 : 1}`);
  if (query.events.names)
    eventWhere.push(`e.event_name IN (${query.events.names.map(n => bind(n)).join(', ')})`);
  const ctes = [
    `base AS ${pg ? (candidates.length ? 'NOT MATERIALIZED ' : 'MATERIALIZED ') : ''}(SELECT e.event_id${baseColumns.length ? `, ${baseColumns.join(', ')}` : ''} FROM website_event e ${pg && hasSession ? 'LEFT JOIN session s ON s.session_id = e.session_id AND s.website_id = e.website_id' : ''} WHERE ${eventWhere.join(' AND ')})`,
  ];
  if (candidates.length) {
    const predicates = candidates.map(node => {
      const field = node.field as Extract<FieldRef, { kind: 'property' }>;
      const typeId = { string: 1, number: 2, boolean: 3, date: 4 }[field.type];
      const source =
        field.type === 'number'
          ? 'd.number_value'
          : field.type === 'date'
            ? 'd.date_value'
            : '(d.string_value COLLATE "C")';
      const args = (node.op === 'eq' ? [node.value] : node.values).map(value =>
        field.type === 'date'
          ? dateParam(Date.parse(String(value)))
          : bind(
              typeof value === 'boolean' ? String(value) : value,
              field.type === 'number' ? 'Decimal' : 'String',
            ),
      );
      return `EXISTS (SELECT 1 FROM event_data d WHERE d.website_id = ${site} AND d.website_event_id = base.event_id AND d.data_key = ${bind(field.key)} AND d.data_type = ${typeId} AND ${source} IN (${args.join(', ')}))`;
    });
    ctes.push(`candidates AS MATERIALIZED (SELECT * FROM base WHERE ${predicates.join(' AND ')})`);
  }
  const selectedBase = candidates.length ? 'candidates' : 'base';

  if (properties.length) {
    const propColumns = properties.flatMap((p, i) => {
      const key = `d.data_key = ${bind(p.key)}`;
      const source =
        p.type === 'number'
          ? number('d.number_value')
          : p.type === 'date'
            ? 'd.date_value'
            : 'd.string_value';
      const typeId = { string: 1, number: 2, boolean: 3, date: 4 }[p.type];
      const condition = `${key} AND d.data_type = ${typeId}${p.type === 'boolean' ? " AND d.string_value IN ('true', 'false')" : ''}`;
      return [
        `max(CASE WHEN ${condition} THEN ${source} ELSE NULL END) AS p${i}`,
        `${pg ? `count(*) FILTER (WHERE ${key})` : `countIf(${key})`} AS c${i}`,
      ];
    });
    ctes.push(
      `props AS ${pg ? 'MATERIALIZED ' : ''}(SELECT d.${pg ? 'website_event_id' : 'event_id'} AS event_id, ${propColumns.join(', ')} FROM event_data d INNER JOIN ${pg ? selectedBase : '(SELECT DISTINCT event_id FROM base)'} selected ON selected.event_id = d.${pg ? 'website_event_id' : 'event_id'} WHERE d.website_id = ${site} AND d.data_key IN (${[...new Set(properties.map(p => p.key))].map(k => bind(k)).join(', ')}) GROUP BY d.${pg ? 'website_event_id' : 'event_id'})`,
    );
  }
  ctes.push(
    `facts AS (SELECT base.*${properties.length ? `, ${properties.flatMap((_, i) => [`props.p${i} AS p${i}`, `coalesce(props.c${i}, 0) AS c${i}`]).join(', ')}` : ''} FROM ${selectedBase} base ${properties.length ? 'LEFT JOIN props ON props.event_id = base.event_id' : ''})`,
  );

  const predicate = (node: Filter<any> | undefined, having = false): string => {
    if (!node) return truth;
    if ('all' in node) return `(${node.all.map(n => predicate(n, having)).join(' AND ')})`;
    if ('any' in node) return `(${node.any.map(n => predicate(n, having)).join(' OR ')})`;
    if ('not' in node) return `(NOT ${predicate(node.not, having)})`;
    const expr = having
      ? `m${query.metrics.findIndex(m => m.id === node.metric)}`
      : col(node.field);
    const type = having ? 'number' : fieldType(node.field);
    const present =
      !having && node.field.kind === 'property'
        ? `c${properties.findIndex(f => fieldKey(f) === fieldKey(node.field))} > 0`
        : `${expr} IS NOT NULL`;
    if (node.op === 'exists') return `(${present})`;
    if (node.op === 'missing') return `(NOT (${present}))`;
    if (node.op === 'isValid') return `(${expr} IS NOT NULL)`;
    const val = (v: unknown) =>
      type === 'date'
        ? dateParam(Date.parse(String(v)))
        : bind(typeof v === 'boolean' ? String(v) : v, type === 'number' ? 'Decimal' : 'String');
    let condition: string;
    if (node.op === 'in' || node.op === 'notIn')
      condition = `${expr} ${node.op === 'notIn' ? 'NOT ' : ''}IN (${node.values.map(val).join(', ')})`;
    else if (['contains', 'startsWith', 'endsWith'].includes(node.op)) {
      const value = val(node.value);
      if (node.op === 'contains')
        condition = pg ? `position(${value} in ${expr}) > 0` : `position(${expr}, ${value}) > 0`;
      else {
        const side = node.op === 'startsWith' ? 'left' : 'right';
        condition = pg
          ? `${side}(${expr}, length(${value})) = ${value}`
          : `${node.op}(${expr}, ${value})`;
      }
    } else
      condition = `${expr} ${{ eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' }[node.op]} ${val(node.value)}`;
    return `coalesce((${condition}), ${pg ? 'FALSE' : '0'})`;
  };
  const where = [
    predicate(query.where),
    ...query.groupBy.filter(g => g.missing === 'exclude').map(g => `${col(g.field)} IS NOT NULL`),
  ];
  ctes.push(`filtered AS (SELECT * FROM facts WHERE ${where.join(' AND ')})`);

  const groups = query.groupBy.map((g, i) => {
    let expr = col(g.field);
    if (g.unit) {
      const unit = bind(g.unit),
        timezone = bind(query.timezone);
      // date_trunc(timestamptz, zone) preserves the two distinct DST fallback hours.
      expr = pg
        ? `date_trunc(${unit}, ${expr}, ${timezone})`
        : `toDateTime(dateTrunc(${unit}, ${expr}, ${timezone}), ${timezone})`;
    }
    return `${expr} AS g${i}`;
  });
  const metricSql = (metric: Metric) => {
    const expr = metric.field ? col(metric.field) : '';
    const condition = predicate(metric.filter);
    const count = metric.field
      ? pg
        ? `count(${expr}) FILTER (WHERE ${condition})`
        : `countIf((${condition}) AND ${expr} IS NOT NULL)`
      : pg
        ? `count(*) FILTER (WHERE ${condition})`
        : `countIf(${condition})`;
    if (metric.op === 'count') return count;
    if (metric.op === 'countDistinct' && metric.fields) {
      const columns = metric.fields.map(col);
      // Typed tuples preserve boundaries; incomplete tuples never contribute on either backend.
      const valid = `(${condition}) AND ${columns.map(c => `${c} IS NOT NULL`).join(' AND ')}`;
      return pg
        ? `count(DISTINCT ROW(${columns.join(', ')})) FILTER (WHERE ${valid})`
        : `uniqExactIf(tuple(${columns.join(', ')}), ${valid})`;
    }
    if (metric.op === 'countDistinct')
      return pg
        ? `count(DISTINCT ${expr}) FILTER (WHERE ${condition})`
        : `uniqExactIf(${expr}, (${condition}) AND ${expr} IS NOT NULL)`;
    const sum = pg
      ? `coalesce(sum(${expr}) FILTER (WHERE ${condition}), 0)`
      : `coalesce(sumIf(${expr}, ${condition}), toDecimal256(0, 4))`;
    if (metric.op === 'sum') return number(sum);
    if (metric.op === 'avg')
      return pg
        ? `round((${sum}) / nullif(${count}, 0), 8)::numeric(38,8)`
        : `if(${count} = 0, NULL, toDecimal256(round(divideDecimal(toDecimal256(${sum}, 4), toDecimal256(greatest(${count}, 1), 0), 9), 8), 8))`;
    return pg
      ? number(`${metric.op}(${expr}) FILTER (WHERE ${condition})`)
      : `if(${count} = 0, NULL, ${metric.op}If(${expr}, ${condition}))`;
  };
  const metrics = query.metrics.map((m, i) => `${metricSql(m)} AS m${i}`);
  ctes.push(
    `grouped AS ${pg ? 'MATERIALIZED ' : ''}(SELECT ${[...groups, ...metrics].join(', ')} FROM filtered ${groups.length ? `GROUP BY ${groups.map((_, i) => `g${i}`).join(', ')}` : ''})`,
  );
  ctes.push(`eligible AS (SELECT * FROM grouped WHERE ${predicate(query.having, true)})`);
  const order = effectiveOrder(query).map(o => {
    const groupIndex = query.groupBy.findIndex(g => g.id === o.field);
    let column =
      groupIndex >= 0 ? `g${groupIndex}` : `m${query.metrics.findIndex(m => m.id === o.field)}`;
    if (pg && groupIndex >= 0 && fieldType(query.groupBy[groupIndex].field) === 'string')
      column += ' COLLATE "C"';
    return `${column} ${o.direction.toUpperCase()} NULLS ${o.nulls.toUpperCase()}`;
  });
  ctes.push(
    `paged AS (SELECT *, row_number() OVER (${order.length ? `ORDER BY ${order.join(', ')}` : ''}) AS _position FROM eligible ${order.length ? `ORDER BY ${order.join(', ')}` : ''} LIMIT ${query.page.limit + 1} OFFSET ${query.page.offset})`,
  );

  const dataColumns = [
    ...query.groupBy.map((g, i) => {
      const value = `g${i}`;
      const formatted = g.unit
        ? pg
          ? `to_char(${value} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`
          : `formatDateTime(${value}, '%Y-%m-%dT%TZ', 'UTC')`
        : text(value);
      return { name: value, sql: formatted };
    }),
    ...query.metrics.map((_, i) => ({ name: `m${i}`, sql: text(`m${i}`) })),
  ];
  const diagnostics = {
    _groups: '(SELECT count(*) FROM grouped)',
    _total: query.page.includeTotal ? '(SELECT count(*) FROM eligible)' : 'NULL',
    // PostgreSQL event_id and the joined session_id are primary keys: base is unique already.
    _duplicates: pg ? zero : '(SELECT count(*) - uniqExact(event_id) FROM base)',
    // Preserve the original pre-WHERE diagnostic scope, including properties of excluded events.
    // Only keys/counts are needed here; avoid pivoting every value of those events.
    _ambiguous: candidates.length
      ? `(SELECT count(*) FROM (SELECT d.website_event_id, d.data_key FROM event_data d INNER JOIN base ON base.event_id = d.website_event_id WHERE d.website_id = ${site} AND d.data_key IN (${[...new Set(properties.map(p => p.key))].map(k => bind(k)).join(', ')}) GROUP BY d.website_event_id, d.data_key HAVING count(*) > 1) ambiguous)`
      : properties.length
        ? `(SELECT count(*) FROM props WHERE ${properties.map((_, i) => `c${i} > 1`).join(' OR ')})`
        : zero,
  };
  const sql = `WITH ${ctes.join(',\n')}\nSELECT 'row' AS _kind, _position, ${[...dataColumns.map(c => `${c.sql} AS ${c.name}`), ...Object.keys(diagnostics).map(k => `${text('NULL')} AS ${k}`)].join(', ')} FROM paged\nUNION ALL\nSELECT 'meta' AS _kind, 0 AS _position, ${[...dataColumns.map(c => `${text('NULL')} AS ${c.name}`), ...Object.entries(diagnostics).map(([k, expr]) => `${text(expr)} AS ${k}`)].join(', ')} ORDER BY _kind, _position`;
  return { sql, params, values, backend };
}
