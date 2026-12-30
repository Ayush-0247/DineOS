'use client';

import Link from 'next/link';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useLocale } from '@/contexts/LocaleContext';
import type { NotificationModel } from '@/types/database';

const endpoint = '/api/notifications?scope=customer';

export function OrderNotifications({ userId }: { userId: string }) {
  const { t } = useLocale();
  const { data = [], refetch } = useQuery({
    queryKey: ['customer-order-notifications', userId],
    queryFn: async (): Promise<NotificationModel[]> => {
      const response = await fetch(endpoint, { cache: 'no-store' });
      if (!response.ok) throw new Error('Could not load order updates');
      return (await response.json()).notifications;
    },
    refetchInterval: 15_000,
  });
  const markRead = useMutation({
    mutationFn: async (notificationId: string) => {
      const response = await fetch(endpoint, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ notificationId }),
      });
      if (!response.ok) throw new Error('Could not mark update as read');
    },
    onSuccess: () => refetch(),
  });

  if (!data.length) return null;
  const unread = data.filter(item => !item.isRead).length;
  return (
    <details className="mx-auto w-full max-w-5xl px-4 pt-3 text-sm sm:px-6">
      <summary className="cursor-pointer font-medium">
        {t('orders.live')} {unread > 0 && <span className="text-[#a33910]">({unread})</span>}
      </summary>
      <ul className="mt-2 max-h-56 divide-y divide-black/10 overflow-auto rounded-lg bg-white">
        {data.map(item => item.link && (
          <li key={item.id}>
            <Link
              className="block px-3 py-2 hover:underline"
              href={item.link}
              onClick={() => { if (!item.isRead) markRead.mutate(item.id); }}
            >
              {!item.isRead && <span className="mr-2 text-[#a33910]">●</span>}
              {item.title} · {item.body}
            </Link>
          </li>
        ))}
      </ul>
    </details>
  );
}
