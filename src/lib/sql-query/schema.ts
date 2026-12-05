import { astMapper, parse, toSql } from 'pgsql-ast-parser';
import { z } from 'zod';
import { AggregateQueryError } from '@/lib/aggregate-query/plan';

export const sqlQuerySchema = z.strictObject({
  sql: z.string().min(1).max(16384),
  parameters: z
    .array(z.union([z.string().max(8192), z.boolean(), z.null()]))
    .max(100)
    .default([]),
  maxRows: z.number().int().min(1).max(1000).default(100),
});
export type SqlQuery = z.infer<typeof sqlQuerySchema>;
export const analyticsTables = ['website_event', 'event_data', 'session', 'session_data'] as const;
const functions = new Set([
  'count',
  'sum',
  'avg',
  'min',
  'max',
  'round',
  'floor',
  'ceil',
  'ceiling',
  'abs',
  'lower',
  'upper',
  'length',
  'char_length',
  'octet_length',
  'btrim',
  'ltrim',
  'rtrim',
  'substring',
  'replace',
  'split_part',
  'concat',
  'concat_ws',
  'date_trunc',
  'date_part',
  'to_char',
  'to_timestamp',
  'timezone',
  'now',
  'row_number',
  'rank',
  'dense_rank',
  'lag',
  'lead',
  'first_value',
  'last_value',
  'coalesce',
  'nullif',
  'greatest',
  'least',
]);
const specialFunctions = new Set(['coalesce', 'nullif', 'greatest', 'least']);
const types = new Set([
  'text',
  'varchar',
  'character varying',
  'char',
  'character',
  'boolean',
  'bool',
  'smallint',
  'int2',
  'integer',
  'int',
  'int4',
  'bigint',
  'int8',
  'numeric',
  'decimal',
  'real',
  'float4',
  'double precision',
  'float8',
  'uuid',
  'date',
  'timestamp',
  'timestamptz',
  'timestamp with time zone',
  'timestamp without time zone',
  'interval',
  'time',
  'timetz',
  'json',
  'jsonb',
]);
const selections = new Set(['select', 'with', 'union', 'union all', 'values']);
const safeNodes = new Set([
  ...selections,
  'table',
  'statement',
  'call',
  'ref',
  'parameter',
  'list',
  'array',
  'null',
  'extract',
  'integer',
  'numeric',
  'string',
  'boolean',
  'case',
  'binary',
  'unary',
  'cast',
  'member',
  'keyword',
  'arrayIndex',
  'array select',
  'ternary',
  'overlay',
  'substring',
  'constant',
  'INNER JOIN',
  'LEFT JOIN',
  'RIGHT JOIN',
  'FULL JOIN',
  'CROSS JOIN',
]);
const reject = () => {
  throw new AggregateQueryError(
    'INVALID_SQL',
    'Use one supported read-only SELECT over analytics tables; functions and types are restricted.',
  );
};

/** Validate the complete AST, then execute only re-emitted SQL. Never execute unparsed input. */
export function compileSqlQuery(input: SqlQuery): string {
  try {
    const statements = parse(input.sql);
    if (statements.length !== 1) reject();
    let nodes = 0;
    const bound = (node: unknown, depth = 0) => {
      if (++nodes > 5000 || depth > 40) reject();
      if (node && typeof node === 'object') {
        // Inspect every subtree independently of the mapper's traversal coverage.
        if ('type' in node && typeof node.type === 'string' && !safeNodes.has(node.type)) reject();
        Object.values(node).forEach(v => {
          bound(v, depth + 1);
        });
      }
    };
    bound(statements);
    let ctes = new Set<string>();
    const parameters = new Set<number>();
    const mapper = astMapper(m => ({
      statement(node) {
        if (!selections.has(node.type)) reject();
        return m.super().statement(node);
      },
      select(node) {
        if (!selections.has(node.type)) reject();
        return m.super().select(node);
      },
      selection(node) {
        if (node.for || node.skip) reject();
        return m.super().selection({
          ...node,
          distinct: Array.isArray(node.distinct)
            ? node.distinct.map(expr => m.expr(expr))
            : node.distinct,
        });
      },
      with(node) {
        const parent = ctes;
        ctes = new Set(parent);
        try {
          const bind = node.bind.map(binding => {
            const statement = m.statement(binding.statement) as typeof binding.statement;
            ctes.add(binding.alias.name);
            return { ...binding, statement };
          });
          return { ...node, bind, in: m.statement(node.in) as typeof node.in };
        } finally {
          ctes = parent;
        }
      },
      fromTable(node) {
        if (!node.name.schema && ctes.has(node.name.name)) return m.super().fromTable(node);
        if (
          (node.name.schema && node.name.schema !== 'public') ||
          !analyticsTables.includes(node.name.name as any)
        )
          reject();
        return m.super().fromTable({ ...node, name: { ...node.name, schema: 'public' } });
      },
      fromCall() {
        return reject();
      },
      call(node) {
        if (
          (node.function.schema && node.function.schema !== 'pg_catalog') ||
          !functions.has(node.function.name)
        )
          reject();
        return m.super().call({
          ...node,
          over: node.over
            ? {
                ...node.over,
                partitionBy: node.over.partitionBy?.map(expr => m.expr(expr)),
                orderBy: node.over.orderBy?.map(order => ({ ...order, by: m.expr(order.by) })),
              }
            : undefined,
          function: {
            name: node.function.name,
            ...(specialFunctions.has(node.function.name) ? {} : { schema: 'pg_catalog' }),
          },
        });
      },
      dataType(node) {
        if ('arrayOf' in node) return { ...node, arrayOf: m.dataType(node.arrayOf) };
        if (
          (node.schema && node.schema !== 'pg_catalog') ||
          !types.has(node.name) ||
          node.doubleQuoted
        )
          reject();
        return m.super().dataType(node);
      },
      cast(node) {
        return m.super().cast({ ...node, to: m.dataType(node.to) });
      },
      binary(node) {
        if (node.opSchema) reject();
        return m.super().binary(node);
      },
      unary(node) {
        if (node.opSchema) reject();
        return m.super().unary(node);
      },
      parameter(node) {
        const index = Number(node.name.slice(1));
        if (!Number.isInteger(index) || index < 1 || index > input.parameters.length) reject();
        parameters.add(index);
        return node;
      },
      constant(node) {
        if (node.type === 'constant') return { ...node, dataType: m.dataType(node.dataType) };
        // The parser represents numeric literals as JS numbers. Require parameters for exact decimals/bigints.
        if (
          node.type === 'numeric' ||
          (node.type === 'integer' && !Number.isSafeInteger(node.value))
        )
          throw new AggregateQueryError(
            'INVALID_SQL',
            'Pass decimal and large integer values as string parameters with explicit SQL casts.',
          );
        return m.super().constant(node);
      },
    }));
    const result = mapper.statement(statements[0]);
    if (parameters.size !== input.parameters.length) reject();
    return toSql.statement(result);
  } catch (error) {
    if (error instanceof AggregateQueryError) throw error;
    return reject();
  }
}
