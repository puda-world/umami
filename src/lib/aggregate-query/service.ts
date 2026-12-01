import { createHash, randomUUID } from 'node:crypto';
import debug from 'debug';
import { z } from 'zod';
import prisma from '@/lib/prisma';
import redis from '@/lib/redis';
import { parseRequest, setWebsiteDate } from '@/lib/request';
import { canViewWebsite } from '@/permissions/website';
import { databaseError, runAggregateSql } from '@/queries/sql/events/getEventAggregate';
import { type Backend, compileAggregate } from './compiler';
import { type Assessment, assessQuery, emptyEstimates, normalizePlan } from './estimate';
import { builtinFields, metricOps, timeUnits } from './fields';
import { acquireBudget, runtimeLimits } from './limits';
import { AggregateQueryError } from './plan';
import { formatAggregateResult } from './result';
import { parseAggregateQuery, protocolLimits } from './schema';

export const aggregateEnabled = () => process.env.ENABLE_AGGREGATE_API === '1';
const backend = (): Backend => (process.env.CLICKHOUSE_URL ? 'clickhouse' : 'postgresql');
const cache = new Map<string, Assessment>();
const log = debug('umami:aggregate');

export function aggregateCapabilities() {
  return {
    version: 1,
    enabled: aggregateEnabled(),
    backend: backend(),
    fields: Object.entries(builtinFields).map(([name, f]) => ({
      name,
      type: f.type,
      groupable: !('identifier' in f),
      filterable: !('identifier' in f),
      distinctOnly: 'identifier' in f,
    })),
    metrics: metricOps,
    propertyTypes: ['string', 'number', 'boolean', 'date'],
    timeUnits,
    estimateModes: ['static', 'plan'],
    limits: { ...protocolLimits, ...runtimeLimits() },
    storageTimestampPrecision: backend() === 'clickhouse' ? 'second' : 'microsecond',
    modelVersion: 'aggregate-cost-v1',
    consistency: 'live',
  };
}

async function authorize(request: Request, websiteId: string) {
  if (!aggregateEnabled())
    throw new AggregateQueryError('FEATURE_DISABLED', 'Aggregate queries are not enabled.', 404);
  if (!z.uuid().safeParse(websiteId).success)
    throw new AggregateQueryError('INVALID_QUERY', 'Invalid website id.');
  // Authentication uses the existing 2FA guard without allowing its JSON parser to read an unbounded body.
  const { auth, error } = await parseRequest(
    new Request(request.url, { headers: request.headers, method: 'GET' }),
  );
  if (error) return { response: error() as Response };
  // Aggregate access must come from the user, never from an accompanying public share token.
  if (!auth?.user || !(await canViewWebsite({ user: auth.user }, websiteId)))
    throw new AggregateQueryError('FORBIDDEN', 'You cannot query this website.', 403);
  const website = await prisma.client.website.findUnique({ where: { id: websiteId } });
  if (!website || website.deletedAt)
    throw new AggregateQueryError('FORBIDDEN', 'You cannot query this website.', 403);
  return { auth, website };
}

async function readBody(request: Request) {
  const length = Number(request.headers.get('content-length') || 0);
  if (length > protocolLimits.bodyBytes)
    throw new AggregateQueryError('QUERY_TOO_LARGE', 'Query body exceeds 64 KiB.', 413);
  if (!request.body) throw new AggregateQueryError('INVALID_QUERY', 'A JSON query is required.');
  const reader = request.body.getReader(),
    chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      request.signal.throwIfAborted();
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > protocolLimits.bodyBytes) {
        await reader.cancel();
        throw new AggregateQueryError('QUERY_TOO_LARGE', 'Query body exceeds 64 KiB.', 413);
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new AggregateQueryError('INVALID_QUERY', 'Invalid JSON.');
  }
}

const response = (data: unknown, status = 200) =>
  Response.json(data, {
    status,
    headers: {
      'Cache-Control': 'private, no-store',
      ...(status === 429 ? { 'Retry-After': '3' } : {}),
    },
  });

export async function handleAggregate(
  request: Request,
  websiteId: string,
  operation: 'execute' | 'estimate' | 'capabilities',
) {
  const queryId = randomUUID();
  let release: (() => Promise<void>) | undefined;
  const started = Date.now();
  const diagnostics: Record<string, unknown> = {
    queryId,
    websiteId,
    operation,
    version: 1,
    backend: backend(),
    analyticalQueries: 0,
  };
  try {
    const context = await authorize(request, websiteId);
    if (context.response) {
      diagnostics.status = context.response.status;
      context.response.headers.set('Cache-Control', 'private, no-store');
      return context.response;
    }
    diagnostics.subjectId = context.auth.user.id;
    if (operation === 'capabilities') return response(aggregateCapabilities());
    const mode = new URL(request.url).searchParams.get('mode') || 'plan';
    if (operation === 'estimate' && !['static', 'plan'].includes(mode))
      throw new AggregateQueryError('INVALID_QUERY', 'Unknown estimate mode.');
    const query = parseAggregateQuery(await readBody(request));
    const requested = { ...query.range };
    const dates = await setWebsiteDate(websiteId, {
      startDate: new Date(query.range.startAt),
      endDate: new Date(query.range.endAt),
    });
    query.range.startAt = Math.max(+dates.startDate, context.website.resetAt?.getTime() || 0);
    const limits = runtimeLimits();
    const signature = JSON.stringify({
      query,
      websiteId,
      user: context.auth.user.id,
      role: context.auth.user.role,
      resetAt: context.website.resetAt,
      backend: backend(),
      limits,
      mode,
      version: 'aggregate-v1',
    });
    const queryHash = createHash('sha256').update(signature).digest('hex');
    diagnostics.queryHash = queryHash;
    const key = `aggregate:assessment:${queryHash}`;
    release = await acquireBudget(context.auth.user.id, websiteId, operation === 'estimate');
    if (operation === 'estimate') {
      const cached: Assessment = redis.enabled ? await redis.client.get(key) : cache.get(key);
      if (cached && Date.parse(cached.expiresAt) > Date.now()) {
        diagnostics.cacheHit = true;
        return response(cached);
      }
      let estimates = emptyEstimates(mode === 'static' ? 'notRequested' : 'unavailable');
      if (mode === 'plan') {
        try {
          const plan = compileAggregate(query, websiteId, backend());
          diagnostics.analyticalQueries = 1;
          estimates = normalizePlan(
            await runAggregateSql(plan, {
              estimate: true,
              timeoutMs: limits.estimateTimeoutMs,
              signal: request.signal,
            }),
            plan.backend,
          );
        } catch (error) {
          if (request.signal.aborted)
            throw error; /* An unavailable estimate must remain explicit, never a zero cost. */
        }
      }
      const assessment: Assessment = {
        ...assessQuery(query, estimates, mode as 'static' | 'plan', queryHash, limits.maxGroups),
        assessmentId: queryId,
      };
      if (redis.enabled) await redis.client.set(key, assessment, 60);
      else {
        for (const [id, value] of cache)
          if (Date.parse(value.expiresAt) <= Date.now()) cache.delete(id);
        if (cache.size >= 1000) cache.delete(cache.keys().next().value);
        cache.set(key, assessment);
      }
      return response(assessment);
    }
    const compiled = compileAggregate(query, websiteId, backend());
    diagnostics.analyticalQueries = 1;
    const rows = await runAggregateSql(compiled, {
      timeoutMs: limits.timeoutMs,
      signal: request.signal,
    });
    const data = formatAggregateResult(rows, query, requested, queryId, limits.maxGroups);
    diagnostics.returnedGroups = data.rows.length;
    return response({
      ...data,
      meta: {
        ...data.meta,
        execution: { durationMs: Date.now() - started, returnedGroups: data.rows.length },
      },
    });
  } catch (error) {
    const issue =
      error instanceof z.ZodError
        ? new AggregateQueryError(
            'INVALID_QUERY',
            'The aggregate query is invalid.',
            400,
            error.issues,
          )
        : error instanceof Error && /Query nesting/.test(error.message)
          ? new AggregateQueryError('INVALID_QUERY', error.message)
          : databaseError(error, request.signal.aborted);
    diagnostics.status = issue.status;
    diagnostics.errorCode = issue.code;
    return response(
      {
        error: {
          code: issue.code,
          message: issue.message,
          status: issue.status,
          details: issue.details,
          queryId,
        },
      },
      issue.status,
    );
  } finally {
    if (release) await release().catch(() => undefined);
    log({
      ...diagnostics,
      status: diagnostics.status || 200,
      durationMs: Date.now() - started,
      cancelled: request.signal.aborted,
    });
  }
}
