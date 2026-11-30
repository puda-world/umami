import { handleAggregate } from '@/lib/aggregate-query/service';

export const runtime = 'nodejs';
export async function GET(
  request: Request,
  { params }: { params: Promise<{ websiteId: string }> },
) {
  return handleAggregate(request, (await params).websiteId, 'capabilities');
}
