import { NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth/session';
import { getAppOrigin } from '@/lib/http/origin';
import { jsonError } from '@/lib/http/responses';
import { createServerClient } from '@/lib/supabase/server';
import {
  AccountDeletionError,
  cancelAccountDeletion,
  getAccountDeletionStatus,
  requestAccountDeletion,
} from '@/services/account-deletion';

function isSameOriginMutation(request: Request): boolean {
  const expectedOrigin = getAppOrigin(request);
  const originHeader = request.headers.get('origin');
  if (originHeader) {
    return originHeader === expectedOrigin;
  }
  const refererHeader = request.headers.get('referer');
  if (refererHeader) {
    try {
      return new URL(refererHeader).origin === expectedOrigin;
    } catch {
      return false;
    }
  }
  return false;
}

export async function GET(request: Request) {
  try {
    const user = await requireAuth();
    const url = new URL(request.url);
    const requestedCustomerId = url.searchParams.get('customerId') ?? url.searchParams.get('userId');
    if (requestedCustomerId && requestedCustomerId !== user.id) {
      return NextResponse.json(
        { error: 'You may only inspect your own account deletion status.' },
        { status: 403 }
      );
    }

    const status = await getAccountDeletionStatus(user.id);
    return NextResponse.json(status, {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (err) {
    if (err instanceof AccountDeletionError) {
      return NextResponse.json({ error: err.message }, { status: err.statusCode });
    }
    return jsonError(err);
  }
}

export async function POST(request: Request) {
  try {
    if (!isSameOriginMutation(request)) {
      return NextResponse.json({ error: 'Cross-origin deletion requests are forbidden.' }, { status: 403 });
    }

    const user = await requireAuth();
    const body = (await request.json().catch(() => ({}))) as {
      customerId?: string;
      userId?: string;
      confirmationPhrase?: string;
    };

    const targetId = body.customerId ?? body.userId;
    if (targetId && targetId !== user.id) {
      return NextResponse.json(
        { error: 'You may only request deletion for your own account.' },
        { status: 403 }
      );
    }

    let lastSignInAt: string | null | undefined;
    const supabase = await createServerClient();
    if (supabase) {
      const { data } = await supabase.auth.getUser();
      lastSignInAt = data.user?.last_sign_in_at;
    }

    const result = await requestAccountDeletion(user, {
      confirmationPhrase: body.confirmationPhrase,
      lastSignInAt,
    });

    return NextResponse.json(result, {
      status: 201,
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (err) {
    if (err instanceof AccountDeletionError) {
      return NextResponse.json({ error: err.message }, { status: err.statusCode });
    }
    return jsonError(err);
  }
}

export async function DELETE(request: Request) {
  try {
    if (!isSameOriginMutation(request)) {
      return NextResponse.json({ error: 'Cross-origin cancellation requests are forbidden.' }, { status: 403 });
    }

    const user = await requireAuth();
    const url = new URL(request.url);
    const requestedCustomerId = url.searchParams.get('customerId') ?? url.searchParams.get('userId');
    if (requestedCustomerId && requestedCustomerId !== user.id) {
      return NextResponse.json(
        { error: 'You may only cancel your own account deletion request.' },
        { status: 403 }
      );
    }

    const result = await cancelAccountDeletion(user.id);
    return NextResponse.json(result, {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (err) {
    if (err instanceof AccountDeletionError) {
      return NextResponse.json({ error: err.message }, { status: err.statusCode });
    }
    return jsonError(err);
  }
}
