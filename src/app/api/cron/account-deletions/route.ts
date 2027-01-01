import { NextResponse } from 'next/server';
import { processDueAccountDeletions } from '@/services/account-deletion';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  const authorization = request.headers.get('authorization');
  if (!secret || authorization !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  try {
    return NextResponse.json(await processDueAccountDeletions());
  } catch {
    return NextResponse.json({ error: 'Account deletion worker failed.' }, { status: 500 });
  }
}
