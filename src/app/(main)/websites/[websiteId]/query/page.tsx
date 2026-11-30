import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { AggregateQueryPage } from './AggregateQueryPage';

export default async function Page({ params }: { params: Promise<{ websiteId: string }> }) {
  if (process.env.ENABLE_AGGREGATE_API !== '1') notFound();
  return <AggregateQueryPage websiteId={(await params).websiteId} />;
}
export const metadata: Metadata = { title: 'Query Builder' };
