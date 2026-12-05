import { expect, test } from 'vitest';
import { compileSqlQuery, sqlQuerySchema } from './schema';
const compile = (sql: string, parameters: (string | boolean | null)[] = []) =>
  compileSqlQuery(sqlQuerySchema.parse({ sql, parameters }));

test.each([
  'select count(*) from website_event',
  'select data_key, sum(number_value) from event_data where data_type=2 group by data_key order by sum(number_value) desc',
  'with a as (select event_id from website_event), b as (select * from a) select * from b',
  'select * from (select * from event_data) a join website_event e on a.website_event_id=e.event_id',
  'select count(distinct session_id), count(*) over () from website_event',
  "select coalesce(nullif(string_value,''),'none'), date_trunc('day',created_at) from event_data",
  'select 1 union all select 2',
])('accepts bounded read-only SQL: %s', sql => expect(compile(sql)).toBeTruthy());

test('qualifies tables/functions and preserves bound exact amounts and hostile strings', () => {
  const result = compile(
    'select sum(number_value) + $1::numeric from event_data where string_value=$2',
    ['9007199254740993.12345678', "'); DELETE FROM event_data; --"],
  );
  expect(result).toContain('public');
  expect(result).toContain('pg_catalog');
  expect(result).toContain('$1');
  expect(result).not.toContain('9007199254740993');
});

test.each([
  'select 1; delete from event_data',
  'delete from event_data',
  'copy event_data to stdout',
  'with a as (delete from event_data returning *) select * from a',
  'select * from website_event for update',
  'select 1 into temp evil',
  'select * from "user"',
  'select * from pg_authid',
  'select * from pg_catalog.pg_roles',
  'select * from other.website_event',
  "select pg_read_file('/etc/passwd')",
  "select set_config('transaction_read_only','off',true)",
  'select pg_advisory_lock(1)',
  'select pg_sleep(10)',
  "select nextval('sequence')",
  'select public.sum(1)',
  "select * from dblink('secret','query')",
  "select 'x'::public.evil",
  "select 'x'::public.evil[]",
  'select 1 operator(public.+) 1',
  'select row_number() over (order by pg_sleep(1)) from website_event',
  'select row_number() over (partition by pg_sleep(1)) from website_event',
  'select distinct on (pg_sleep(1)) event_id from website_event',
  'select distinct on ((select password from public."user" limit 1)) event_id from website_event',
  "select 'x'::regclass",
  'select 1.234567890123456789',
  'select 9007199254740993',
  'with a as (select * from "user") select * from a',
  'select * from (with "user" as (select 1) select * from "user") a, "user"',
  'with recursive a(n) as (select 1 union all select n+1 from a) select * from a',
  'select * from generate_series(1,1000000)',
])('rejects unsupported or unsafe SQL: %s', sql => expect(() => compile(sql)).toThrow());

test('bounds parameters, body and output rows', () => {
  expect(() => compile('select $1')).toThrow();
  expect(() => compile('select $2', ['1', '2'])).toThrow();
  expect(() => compile('select 1', ['unused'])).toThrow();
  expect(() => sqlQuerySchema.parse({ sql: 'select 1', maxRows: 1001 })).toThrow();
  expect(() => sqlQuerySchema.parse({ sql: 'select $1', parameters: [1.2] })).toThrow();
  expect(() => sqlQuerySchema.parse({ sql: ' '.repeat(16385) })).toThrow();
});
