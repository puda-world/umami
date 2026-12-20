import { beforeEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  permission: vi.fn(),
  website: vi.fn(),
  sql: vi.fn(),
}));
vi.mock('@/lib/request', () => ({
  parseRequest: mocks.auth,
  setWebsiteDate: async (_site, dates) => dates,
}));
vi.mock('@/permissions/website', () => ({ canViewWebsite: mocks.permission }));
vi.mock('@/lib/prisma', () => ({
  default: { client: { website: { findUnique: mocks.website } } },
}));
vi.mock('@/lib/redis', () => ({ default: { enabled: false } }));
vi.mock('@/queries/sql/events/getEventAggregate', async importOriginal => ({
  ...(await importOriginal<any>()),
  runAggregateSql: mocks.sql,
}));

import { handleAggregate } from './service';

const site = 'bb8e2bd4-1380-420a-91cb-764a34d4fdbb';
const query = () => ({
  version: 1,
  range: { startAt: 1793491200000, endAt: 1794096000000 },
  metrics: [{ id: 'events', op: 'count' }],
});
const request = (body: unknown = query(), suffix = '') =>
  new Request(`http://localhost/api/websites/${site}/events/aggregate${suffix}`, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json' },
  });

beforeEach(() => {
  vi.stubEnv('ENABLE_AGGREGATE_API', '1');
  vi.stubEnv('CLICKHOUSE_URL', '');
  mocks.auth.mockReset().mockResolvedValue({ auth: { user: { id: 'user-test', role: 'user' } } });
  mocks.permission.mockReset().mockResolvedValue(true);
  mocks.website.mockReset().mockResolvedValue({ id: site, resetAt: null });
  mocks.sql.mockReset().mockResolvedValue([
    { _kind: 'meta', _groups: '1' },
    { _kind: 'row', m0: '9' },
  ]);
});

test.each([
  [undefined, 600_000],
  ['45000', 45_000],
  ['600001', 600_000],
  ['invalid', 600_000],
] as const)(
  'advertises and applies the same aggregate deadline for %s',
  async (setting, expected) => {
    vi.stubEnv('AGGREGATE_TIMEOUT_MS', setting);
    const caps = await (await handleAggregate(request(), site, 'capabilities')).json();
    expect(caps.limits.timeoutMs).toBe(expected);
    expect((await handleAggregate(request(), site, 'execute')).status).toBe(200);
    expect(mocks.sql.mock.calls[0][1].timeoutMs).toBe(expected);
  },
);

test('feature is explicitly enabled and every endpoint authorizes', async () => {
  vi.stubEnv('ENABLE_AGGREGATE_API', '');
  expect((await handleAggregate(request(), site, 'execute')).status).toBe(404);
  vi.stubEnv('ENABLE_AGGREGATE_API', '1');
  mocks.auth.mockResolvedValue({
    error: () => Response.json({ error: { code: 'unauthorized' } }, { status: 401 }),
  });
  for (const operation of ['execute', 'estimate', 'capabilities'] as const)
    expect((await handleAggregate(request(), site, operation)).status).toBe(401);
  expect(mocks.sql).not.toHaveBeenCalled();
});
test('share-only and cross-website access cannot query or estimate', async () => {
  mocks.auth.mockResolvedValue({ auth: { shareToken: { websiteId: site } } });
  expect((await handleAggregate(request(), site, 'execute')).status).toBe(403);
  mocks.auth.mockResolvedValue({ auth: { user: { id: 'other-user' } } });
  mocks.permission.mockResolvedValue(false);
  expect((await handleAggregate(request(), site, 'estimate')).status).toBe(403);
  expect(mocks.sql).not.toHaveBeenCalled();
});
test('a logged-in user cannot gain aggregate access through a share token', async () => {
  mocks.auth.mockResolvedValue({
    auth: { user: { id: 'other-user', role: 'user' }, shareToken: { websiteId: site } },
  });
  // The existing website permission helper accepts either user access or a matching share.
  mocks.permission.mockImplementation(
    async auth => auth.user?.id === 'user-test' || auth.shareToken?.websiteId === site,
  );
  for (const operation of ['execute', 'estimate', 'capabilities'] as const) {
    const response = await handleAggregate(request(), site, operation);
    expect(response.status).toBe(403);
  }
  expect(mocks.sql).not.toHaveBeenCalled();
  mocks.auth.mockResolvedValue({
    auth: { user: { id: 'user-test', role: 'user' }, shareToken: { websiteId: site } },
  });
  expect((await handleAggregate(request(), site, 'capabilities')).status).toBe(200);
});
test('bounds the body and AST before compiling', async () => {
  expect(
    (await handleAggregate(request({ padding: 'x'.repeat(66000) }), site, 'execute')).status,
  ).toBe(413);
  let condition: any = { field: { kind: 'builtin', name: 'eventName' }, op: 'exists' };
  for (let i = 0; i < 90; i++) condition = { not: condition };
  expect(
    (await handleAggregate(request({ ...query(), where: condition }), site, 'execute')).status,
  ).toBe(400);
  expect(
    (await handleAggregate(request({ ...query(), sql: 'SELECT 1' }), site, 'execute')).status,
  ).toBe(400);
  expect(mocks.sql).not.toHaveBeenCalled();
});
test('resetAt is enforced even when the caller submits an earlier range', async () => {
  const reset = new Date(1793577600000);
  mocks.website.mockResolvedValue({ id: site, resetAt: reset });
  const response = await handleAggregate(request(), site, 'execute');
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  const data = await response.json();
  expect(data.rows).toEqual([{ events: '9' }]);
  expect(data.meta.effectiveRange.startAt).toBe(+reset);
  expect(mocks.sql.mock.calls[0][0].values).toContain(reset.toISOString());
});
test('static assessment does not query event data and unavailable plans remain unknown', async () => {
  const staticResponse = await handleAggregate(
    request(query(), '/estimate?mode=static'),
    site,
    'estimate',
  );
  expect((await staticResponse.json()).estimates.status).toBe('notRequested');
  expect(mocks.sql).not.toHaveBeenCalled();
  mocks.sql.mockRejectedValue(new Error('planning is unavailable'));
  const response = await handleAggregate(request(query(), '/estimate?mode=plan'), site, 'estimate');
  const data = await response.json();
  expect(data.estimates.status).toBe('unavailable');
  expect(data.complexity.level).toBe('unknown');
  expect(mocks.sql.mock.calls[0][1].estimate).toBe(true);
});
test('changing query parameters invalidates cached assessment and authentication always reruns', async () => {
  const q = { ...query(), metrics: [{ id: 'different', op: 'count' }] };
  await handleAggregate(request(q, '/estimate?mode=plan'), site, 'estimate');
  await handleAggregate(request(q, '/estimate?mode=plan'), site, 'estimate');
  expect(mocks.sql).toHaveBeenCalledTimes(1);
  expect(mocks.permission).toHaveBeenCalledTimes(2);
  await handleAggregate(
    request({ ...q, page: { limit: 10 } }, '/estimate?mode=plan'),
    site,
    'estimate',
  );
  expect(mocks.sql).toHaveBeenCalledTimes(2);
});
test('database errors do not disclose SQL or query parameters', async () => {
  mocks.sql.mockRejectedValue(new Error('SELECT private_data FROM secret_table'));
  const response = await handleAggregate(request(), site, 'execute');
  expect(response.status).toBe(503);
  expect(await response.text()).not.toContain('secret_table');
});
