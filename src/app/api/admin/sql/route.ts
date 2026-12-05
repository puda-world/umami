import { handleSqlQuery } from '@/lib/sql-query/service';

export const runtime = 'nodejs';
export async function POST(request: Request) {
  return handleSqlQuery(request);
}
