import { NextResponse } from 'next/server';
import { getAuthenticatedUser, resolveActorContext } from '@/lib/auth/session';
import { jsonError } from '@/lib/http/responses';
import {
  listUserNotifications,
  markAllNotificationsRead,
  markNotificationRead,
} from '@/services/notifications';

async function notificationActor(request: Request) {
  if (new URL(request.url).searchParams.get('scope') !== 'customer') return resolveActorContext();
  const user = await getAuthenticatedUser();
  return user ? { userId: user.id, restaurantId: null } : null;
}

export async function GET(request: Request) {
  try {
    const actor = await notificationActor(request);
    if (!actor) {
      return NextResponse.json({ notifications: [] });
    }
    const items = await listUserNotifications(actor.userId, actor.restaurantId);
    return NextResponse.json({ notifications: items });
  } catch (err) {
    return jsonError(err);
  }
}

export async function PATCH(request: Request) {
  try {
    const actor = await notificationActor(request);
    if (!actor) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const body = (await request.json().catch(() => ({}))) as { notificationId?: string };
    if (body.notificationId) {
      await markNotificationRead(actor.userId, body.notificationId, actor.restaurantId);
    } else {
      await markAllNotificationsRead(actor.userId, actor.restaurantId);
    }
    return NextResponse.json({ ok: true });
  } catch (err) {
    return jsonError(err);
  }
}
