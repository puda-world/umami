import { AggregateQueryError } from '@/lib/aggregate-query/plan';

export async function readQueryBody(request: Request) {
  const length = Number(request.headers.get('content-length') || 0);
  if (length > 65536)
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
      if (bytes > 65536) {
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
