import { fireEvent } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';
import { parseAggregateQuery } from '@/lib/aggregate-query/schema';
import { render, screen, waitFor } from '@/test/render';
import { AggregateQueryPage } from './AggregateQueryPage';

const api = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn() }));
vi.mock('@/components/hooks/useApi', () => ({
  useApi: () => ({
    get: api.get,
    post: api.post,
    useQuery: () => ({
      isPending: false,
      data: { enabled: true, limits: { timeoutMs: 15000, maxGroups: 100000 } },
    }),
  }),
}));
const input = () =>
  parseAggregateQuery({
    version: 1,
    range: { startAt: 1793491200000, endAt: 1794096000000 },
    metrics: [{ id: 'events', op: 'count' }],
  });
const estimate = () => ({
  assessmentId: 'test',
  expiresAt: new Date(Date.now() + 60000).toISOString(),
  complexity: { level: 'unknown', confidence: 'unknown' },
  estimates: {},
  structure: { metrics: 1, propertyKeys: 0 },
  decision: { status: 'unknown', warnings: ['INCOMPLETE_ESTIMATE'] },
  suggestions: [],
});
const result = () => ({
  version: 1,
  columns: [{ id: 'events', role: 'metric', type: 'integer' }],
  rows: [{ events: '9007199254740993' }],
  page: { offset: 0, limit: 20, hasMore: false },
  meta: { execution: { durationMs: 10 }, queryId: 'test-query' },
});
beforeEach(() => {
  api.post
    .mockReset()
    .mockImplementation(async path => (path.includes('/estimate') ? estimate() : result()));
});

test('does not auto-run, evaluates then executes the same query, preserves large integers', async () => {
  const { user } = render(<AggregateQueryPage websiteId="website-1" />);
  expect(api.post).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: 'Run query' }));
  await waitFor(() => expect(api.post).toHaveBeenCalledTimes(2));
  expect(api.post.mock.calls[0][1]).toEqual(api.post.mock.calls[1][1]);
  expect(api.post.mock.calls[0][0]).toContain('/estimate');
  expect(await screen.findByText('9007199254740993')).toBeInTheDocument();
  fireEvent(window, new Event('focus'));
  expect(api.post).toHaveBeenCalledTimes(2);
});
test('invalid JSON stays editable and cannot execute or silently switch to visual mode', async () => {
  const { user } = render(<AggregateQueryPage websiteId="website-1" />);
  await user.click(screen.getAllByRole('button', { name: 'JSON' })[0]);
  fireEvent.change(screen.getByRole('textbox', { name: 'JSON request' }), {
    target: { value: '{"version":999' },
  });
  expect(screen.getByRole('button', { name: 'Run query' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Visual' })).toBeDisabled();
  expect(screen.getByRole('textbox', { name: 'JSON request' })).toHaveValue('{"version":999');
  expect(api.post).not.toHaveBeenCalled();
});
test('nested filters and decimal values round-trip between JSON and visual editing', async () => {
  const { user } = render(<AggregateQueryPage websiteId="website-1" />);
  const query = {
    ...input(),
    where: {
      any: [
        {
          field: { kind: 'property', key: 'amount', type: 'number' },
          op: 'gt',
          value: '9007199254740993.125',
        },
        { not: { field: { kind: 'property', key: 'region', type: 'string' }, op: 'exists' } },
      ],
    },
  };
  await user.click(screen.getAllByRole('button', { name: 'JSON' })[0]);
  fireEvent.change(screen.getByRole('textbox', { name: 'JSON request' }), {
    target: { value: JSON.stringify(query) },
  });
  await user.click(screen.getByRole('button', { name: 'Visual' }));
  expect(screen.getByRole('textbox', { name: 'Value' })).toHaveValue('9007199254740993.125');
  await user.click(screen.getAllByRole('button', { name: 'JSON' })[0]);
  const exported = JSON.parse(
    (screen.getByRole('textbox', { name: 'JSON request' }) as HTMLTextAreaElement).value,
  );
  expect(exported.where).toEqual(query.where);
});
test('cancel aborts transport and a late response cannot publish results', async () => {
  let finish: (value: unknown) => void;
  api.post.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = resolve;
      }),
  );
  const { user } = render(<AggregateQueryPage websiteId="website-1" />);
  await user.click(screen.getByRole('button', { name: 'Run query' }));
  await user.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(api.post.mock.calls[0][3].signal.aborted).toBe(true);
  finish(estimate());
  await waitFor(() => expect(screen.getByText('Query cancelled.')).toBeInTheDocument());
  expect(api.post).toHaveBeenCalledTimes(1);
});

test('tuple distinct imports, edits, bounds field count, executes and returns to single-field mode', async () => {
  const { user } = render(<AggregateQueryPage websiteId="website-1" />);
  const fields = [
    { kind: 'property', key: 'product', type: 'string' },
    { kind: 'builtin', name: 'sessionId' },
  ];
  const query = { ...input(), metrics: [{ id: 'visitors', op: 'countDistinct', fields }] };
  await user.click(screen.getAllByRole('button', { name: 'JSON' })[0]);
  fireEvent.change(screen.getByRole('textbox', { name: 'JSON request' }), {
    target: { value: JSON.stringify(query) },
  });
  await user.click(screen.getByRole('button', { name: 'Visual' }));
  expect(screen.getByRole('textbox', { name: 'Property key' })).toHaveValue('product');
  await user.click(screen.getByRole('button', { name: 'Add distinct field' }));
  fireEvent.change(screen.getAllByRole('textbox', { name: 'Property key' })[1], {
    target: { value: 'category' },
  });
  await user.click(screen.getByRole('button', { name: 'Add distinct field' }));
  fireEvent.change(screen.getAllByRole('textbox', { name: 'Property key' })[2], {
    target: { value: 'variant' },
  });
  expect(screen.getByRole('button', { name: 'Add distinct field' })).toBeDisabled();
  await user.click(screen.getAllByRole('button', { name: 'Remove distinct field' })[3]);
  await user.click(screen.getAllByRole('button', { name: 'Remove distinct field' })[2]);
  await user.click(screen.getByRole('button', { name: 'Run query' }));
  await waitFor(() => expect(api.post).toHaveBeenCalledTimes(2));
  expect(api.post.mock.calls[1][1].metrics[0]).toEqual(query.metrics[0]);
  await user.click(screen.getAllByRole('button', { name: 'Remove distinct field' })[0]);
  await user.click(screen.getAllByRole('button', { name: 'JSON' })[0]);
  const exported = JSON.parse(
    (screen.getByRole('textbox', { name: 'JSON request' }) as HTMLTextAreaElement).value,
  );
  expect(exported.metrics[0]).toEqual({ id: 'visitors', op: 'countDistinct', field: fields[1] });
});
