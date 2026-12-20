import { randomUUID } from 'node:crypto';
import redis from '@/lib/redis';
import { AggregateQueryError } from './plan';

const maxQueryTimeoutMs = 10 * 60 * 1000;

const integer = (key: string, fallback: number, max: number) => {
  const n = Number(process.env[key]);
  return Number.isSafeInteger(n) && n > 0 ? Math.min(n, max) : fallback;
};
export function runtimeLimits() {
  return {
    timeoutMs: integer('AGGREGATE_TIMEOUT_MS', maxQueryTimeoutMs, maxQueryTimeoutMs),
    estimateTimeoutMs: integer('AGGREGATE_ESTIMATE_TIMEOUT_MS', 2000, 5000),
    maxGroups: integer('AGGREGATE_MAX_GROUPS', 100000, 1000000),
    userConcurrency: integer('AGGREGATE_USER_CONCURRENCY', 2, 8),
    siteConcurrency: integer('AGGREGATE_SITE_CONCURRENCY', 4, 16),
    globalConcurrency: integer('AGGREGATE_GLOBAL_CONCURRENCY', 8, 32),
    concurrencyScope: redis.enabled ? 'shared' : 'process',
  };
}

const leases = new Map<string, Map<string, number>>();
const rates = new Map<string, { count: number; until: number }>();
const acquireScript = `
for i,key in ipairs(KEYS) do
  redis.call('ZREMRANGEBYSCORE',key,'-inf',ARGV[1])
  if redis.call('ZCARD',key) >= tonumber(ARGV[3+i]) then return 0 end
end
local ttl = tonumber(ARGV[2]) - tonumber(ARGV[1])
for _,key in ipairs(KEYS) do
  redis.call('ZADD',key,ARGV[2],ARGV[3])
  redis.call('PEXPIRE',key,math.max(ttl,redis.call('PTTL',key)))
end
return 1`;

export async function acquireBudget(user: string, site: string, estimate: boolean) {
  const limits = runtimeLimits(),
    now = Date.now(),
    token = randomUUID();
  const ttl = (estimate ? limits.estimateTimeoutMs : limits.timeoutMs) + 10000;
  const kind = estimate ? 'estimate' : 'execute';
  const keys = [
    `aggregate:{budget}:${kind}:global`,
    `aggregate:{budget}:${kind}:site:${site}`,
    `aggregate:{budget}:${kind}:user:${user}`,
  ];
  const capacities = estimate
    ? [4, 2, 1]
    : [limits.globalConcurrency, limits.siteConcurrency, limits.userConcurrency];
  const rateKey = `aggregate:{budget}:rate:${kind}:${user}`;
  const reject = () => {
    throw new AggregateQueryError(
      'QUERY_RATE_LIMITED',
      'Too many aggregate requests. Please retry shortly.',
      429,
    );
  };
  if (redis.enabled) {
    await redis.client.connect();
    if (estimate) {
      const count = await redis.client.client.eval(
        "local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('PEXPIRE',KEYS[1],60000) end; return n",
        { keys: [rateKey], arguments: [] },
      );
      if (Number(count) > 20) reject();
    }
    const acquired = await redis.client.client.eval(acquireScript, {
      keys,
      arguments: [String(now), String(now + ttl), token, ...capacities.map(String)],
    });
    if (!Number(acquired)) reject();
    return async () => {
      await redis.client.client.eval(
        "for _,key in ipairs(KEYS) do redis.call('ZREM',key,ARGV[1]) end; return 1",
        { keys, arguments: [token] },
      );
    };
  }
  for (const [key, values] of leases) {
    for (const [id, expiry] of values) if (expiry <= now) values.delete(id);
    if (!values.size) leases.delete(key);
  }
  for (const [key, value] of rates) if (value.until <= now) rates.delete(key);
  if (estimate) {
    const rate = rates.get(rateKey) || { count: 0, until: now + 60000 };
    rates.set(rateKey, rate);
    if (++rate.count > 20) reject();
  }
  if (keys.some((key, i) => (leases.get(key)?.size || 0) >= capacities[i])) reject();
  keys.forEach(key => {
    const values = leases.get(key) || new Map();
    values.set(token, now + ttl);
    leases.set(key, values);
  });
  return async () => {
    keys.forEach(key => {
      leases.get(key)?.delete(token);
    });
  };
}
