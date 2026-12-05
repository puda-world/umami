import { beforeEach, expect, test, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ auth: vi.fn(), execute: vi.fn() }));
vi.mock('@/lib/request', () => ({ parseRequest: mocks.auth }));
vi.mock('./executor', () => ({ executeSqlQuery: mocks.execute }));
vi.mock('@/lib/redis', () => ({ default: { enabled: false } }));
vi.mock('@/lib/prisma', () => ({ default: { client: {} } }));
import { handleSqlQuery } from './service';
const request = (body: unknown = { sql: 'select count(*) from website_event' }) =>
  new Request('http://localhost/api/admin/sql', {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json' },
  });
beforeEach(() => {
  vi.stubEnv('ENABLE_SQL_QUERY_API', '1');
  mocks.auth.mockReset().mockResolvedValue({ auth: { user: { id: 'admin-test', isAdmin: true } } });
  mocks.execute
    .mockReset()
    .mockResolvedValue({
      columns: [{ name: 'count', dataTypeOid: 20 }],
      rows: [['9007199254740993']],
      maxRows: 100,
      truncated: false,
      valueEncoding: 'postgresql-text',
    });
});
test('defaults off and never executes without administrator login and completed 2FA', async () => {
  vi.stubEnv('ENABLE_SQL_QUERY_API', '');
  expect((await handleSqlQuery(request())).status).toBe(404);
  vi.stubEnv('ENABLE_SQL_QUERY_API', '1');
  for (const status of [401, 403]) {
    mocks.auth.mockResolvedValue({ error: () => Response.json({ error: 'auth' }, { status }) });
    expect((await handleSqlQuery(request())).status).toBe(status);
  }
  for (const auth of [
    { shareToken: {} },
    { user: { id: 'u', isAdmin: false } },
    { user: { id: 'u', isAdmin: true }, authType: 'api-key' },
  ]) {
    mocks.auth.mockResolvedValue({ auth });
    expect((await handleSqlQuery(request())).status).toBe(403);
  }
  expect(mocks.execute).not.toHaveBeenCalled();
});
test('returns exact text values without caches and keeps the authentication parser away from the SQL body', async () => {
  const result = await handleSqlQuery(request());
  expect(result.status).toBe(200);
  expect(result.headers.get('cache-control')).toBe('private, no-store');
  expect((await result.json()).rows).toEqual([['9007199254740993']]);
  expect(mocks.auth.mock.calls[0][0].method).toBe('GET');
  expect(mocks.auth.mock.calls[0][0].body).toBeNull();
});
test('rejects unsafe or oversized input before opening a SQL connection', async () => {
  expect((await handleSqlQuery(request({ sql: 'delete from event_data' }))).status).toBe(400);
  expect((await handleSqlQuery(request({ sql: 'x'.repeat(66000) }))).status).toBe(413);
  expect(mocks.execute).not.toHaveBeenCalled();
});
test('database errors exclude SQL, parameters and credentials from the response', async () => {
  mocks.execute.mockRejectedValue(
    Object.assign(new Error('secret-db/password SQL bind private-value'), { code: '42601' }),
  );
  const result = await handleSqlQuery(request());
  expect(result.status).toBe(400);
  expect(await result.text()).not.toMatch(/secret-db|private-value|password/);
});
