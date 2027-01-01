'use client';

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { Banknote, Eye, FileText, XCircle } from 'lucide-react';
import { Badge, Button, Card, EmptyState, Modal, Select, Spinner } from '@/components/ui/primitives';
import { useToast } from '@/components/ui/Toast';
import { formatDateTime, formatINR } from '@/lib/utils';

interface AdminOrderRow {
  id: string;
  orderNumber: number;
  status: string;
  subtotalPaise: number;
  taxAmountPaise: number;
  serviceChargePaise: number;
  discountAmountPaise: number;
  totalAmountPaise: number;
  pricingSnapshot?: { promo?: { code?: string } } | null;
  paymentStatus: string;
  preferredPaymentMethod: string | null;
  specialInstructions: string | null;
  createdAt: string;
  tableNumber: string | null;
  receiptId: string | null;
  receiptNumber: string | null;
  items: Array<{
    id: string;
    itemNameSnapshot: string;
    quantity: number;
    voidedQuantity?: number;
    voidStatus?: 'ACTIVE' | 'PARTIALLY_VOIDED' | 'VOIDED';
    voidReasons?: string[];
    totalPricePaise: number;
  }>;
}

export default function AdminOrdersPage() {
  const { toast } = useToast();
  const [loading, setLoading] = useState(true);
  const [orders, setOrders] = useState<AdminOrderRow[]>([]);
  const [total, setTotal] = useState(0);
  const [status, setStatus] = useState('ALL');
  const [paymentStatus, setPaymentStatus] = useState('ALL');
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<AdminOrderRow | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [voidingItemId, setVoidingItemId] = useState<string | null>(null);
  const [voidQty, setVoidQty] = useState(1);
  const [voidReason, setVoidReason] = useState('');
  const [managerOverride, setManagerOverride] = useState(false);

  const loadOrders = useCallback(async () => {
    try {
      const params = new URLSearchParams({ status, paymentStatus, search });
      const res = await fetch(`/api/admin/orders?${params.toString()}`, { cache: 'no-store' });
      const json = await res.json();
      if (res.ok) {
        setOrders(json.orders || []);
        setTotal(json.total || 0);
      }
    } finally {
      setLoading(false);
    }
  }, [paymentStatus, search, status]);

  useEffect(() => {
    const t = setTimeout(() => void loadOrders(), 0);
    return () => clearTimeout(t);
  }, [loadOrders]);

  const handleConfirmCash = async (orderId: string) => {
    setBusyId(orderId);
    try {
      const res = await fetch(`/api/staff/orders/${orderId}/confirm-cash`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const json = await res.json();
      if (!res.ok) {
        toast({ title: json.error || 'Could not confirm cash', kind: 'error' });
        return;
      }
      toast({ title: 'Cash payment confirmed', kind: 'success' });
      setSelected(null);
      await loadOrders();
    } finally {
      setBusyId(null);
    }
  };

  const handleCancelOrder = async (orderId: string) => {
    setBusyId(orderId);
    try {
      const res = await fetch(`/api/orders/${orderId}/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'CANCELLED', notes: 'Cancelled by manager' }),
      });
      const json = await res.json();
      if (!res.ok) {
        toast({ title: json.error || 'Cannot cancel order', kind: 'error' });
        return;
      }
      toast({ title: 'Order cancelled', kind: 'info' });
      setSelected(null);
      await loadOrders();
    } finally {
      setBusyId(null);
    }
  };

  const handleVoidItem = async (order: AdminOrderRow, itemId: string) => {
    setBusyId(`void:${itemId}`);
    try {
      const res = await fetch(`/api/admin/orders/${order.id}/items/${itemId}/void`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          quantity: voidQty,
          reason: voidReason.trim(),
          idempotencyKey:
            typeof crypto !== 'undefined' && crypto.randomUUID
              ? crypto.randomUUID()
              : `void-${itemId}-${Date.now()}`,
          managerOverride,
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        toast({ title: json.error || 'Could not void item', kind: 'error' });
        return;
      }
      toast({
        title: json.voided?.parentOrderStatusTransitioned
          ? 'Item voided — order cancelled'
          : 'Item voided',
        kind: 'success',
      });
      setVoidingItemId(null);
      setVoidQty(1);
      setVoidReason('');
      setManagerOverride(false);
      setSelected(null);
      await loadOrders();
    } finally {
      setBusyId(null);
    }
  };

  if (loading) return <Spinner label="Loading orders ledger..." />;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-medium text-[#171717]">Orders management</h1>
        <p className="text-sm text-[#525252]">
          Searchable restaurant order ledger ({total} matching orders)
        </p>
      </div>

      <Card className="p-4 grid gap-3 sm:grid-cols-4">
        <input
          type="search"
          aria-label="Search by order number or table"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Order # or Table..."
          className="h-10 rounded-lg border border-[#171717]/15 px-3 text-sm"
        />
        <Select aria-label="Order status filter" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="ALL">All order statuses</option>
          <option value="PLACED">Placed</option>
          <option value="ACCEPTED">Accepted</option>
          <option value="PREPARING">Preparing</option>
          <option value="READY">Ready</option>
          <option value="SERVED">Served</option>
          <option value="COMPLETED">Completed</option>
          <option value="CANCELLED">Cancelled</option>
        </Select>
        <Select
          aria-label="Payment status filter"
          value={paymentStatus}
          onChange={(e) => setPaymentStatus(e.target.value)}
        >
          <option value="ALL">All payment states</option>
          <option value="PENDING">Pending</option>
          <option value="SUCCESS">Paid (Success)</option>
          <option value="FAILED">Failed</option>
          <option value="REFUNDED">Refunded</option>
        </Select>
        <Button variant="outline" onClick={() => void loadOrders()}>
          Apply filters
        </Button>
      </Card>

      {orders.length === 0 ? (
        <EmptyState title="No orders found" subtitle="Adjust filters or wait for table orders." />
      ) : (
        <Card className="overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <caption className="sr-only">Restaurant orders list</caption>
              <thead className="bg-[#fafafa] text-xs font-medium text-[#737373] border-b border-[#171717]/8">
                <tr>
                  <th scope="col" className="px-4 py-3">Order</th>
                  <th scope="col" className="px-4 py-3">Table</th>
                  <th scope="col" className="px-4 py-3">Status</th>
                  <th scope="col" className="px-4 py-3">Payment</th>
                  <th scope="col" className="px-4 py-3">Total</th>
                  <th scope="col" className="px-4 py-3">Placed</th>
                  <th scope="col" className="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#171717]/8">
                {orders.map((o) => (
                  <tr key={o.id} className="hover:bg-[#fafafa]">
                    <td className="px-4 py-3 font-mono font-semibold text-[#171717]">
                      #{o.orderNumber}
                    </td>
                    <td className="px-4 py-3 text-xs text-[#525252]">
                      Table {o.tableNumber || '—'}
                    </td>
                    <td className="px-4 py-3">
                      <Badge
                        tone={
                          o.status === 'CANCELLED'
                            ? 'red'
                            : o.status === 'COMPLETED' || o.status === 'SERVED'
                            ? 'green'
                            : 'amber'
                        }
                      >
                        {o.status}
                      </Badge>
                    </td>
                    <td className="px-4 py-3">
                      <Badge tone={o.paymentStatus === 'SUCCESS' ? 'green' : 'amber'}>
                        {o.paymentStatus}
                      </Badge>
                    </td>
                    <td className="px-4 py-3 font-mono tabular-nums font-medium">
                      {formatINR(o.totalAmountPaise)}
                    </td>
                    <td className="px-4 py-3 text-xs text-[#525252]">
                      {formatDateTime(o.createdAt)}
                    </td>
                    <td className="px-4 py-3 text-right space-x-1.5">
                      <Button size="sm" variant="outline" onClick={() => setSelected(o)}>
                        <Eye className="h-3.5 w-3.5" strokeWidth={1.75} />
                        Details
                      </Button>
                      {o.receiptId && (
                        <Link
                          href={`/api/receipts/${o.receiptId}/pdf`}
                          className="inline-flex h-8 items-center gap-1 rounded-lg border border-[#171717]/15 px-2.5 text-xs font-medium text-[#171717] hover:bg-[#f4f4f5]"
                        >
                          <FileText className="h-3.5 w-3.5" strokeWidth={1.75} />
                          PDF
                        </Link>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      <Modal
        isOpen={Boolean(selected)}
        onClose={() => {
          setSelected(null);
          setVoidingItemId(null);
        }}
        title={selected ? `Order #${selected.orderNumber} (Table ${selected.tableNumber || '—'})` : ''}
      >
        {selected && (
          <div className="space-y-4">
            <div className="divide-y divide-[#171717]/8 text-sm">
              {selected.items.map((it) => {
                const voidedQty = it.voidedQuantity ?? 0;
                const remainingQty = Math.max(0, it.quantity - voidedQty);
                const voidStatus = it.voidStatus ?? 'ACTIVE';
                const canVoid =
                  remainingQty > 0 && !['COMPLETED', 'CANCELLED'].includes(selected.status);
                const needsOverride = ['PREPARING', 'READY', 'SERVED'].includes(selected.status);
                return (
                  <div key={it.id} className="py-2 space-y-1.5">
                    <div className="flex items-start justify-between gap-2">
                      <div className="space-y-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className={voidStatus === 'VOIDED' ? 'line-through text-[#737373]' : ''}>
                            {it.quantity}× {it.itemNameSnapshot}
                          </span>
                          {voidStatus !== 'ACTIVE' && (
                            <Badge tone={voidStatus === 'VOIDED' ? 'red' : 'amber'}>
                              {voidStatus === 'VOIDED'
                                ? 'Voided'
                                : `${voidedQty}/${it.quantity} voided`}
                            </Badge>
                          )}
                        </div>
                        {it.voidReasons && it.voidReasons.length > 0 && (
                          <p className="text-xs text-[#737373]">
                            Void reason: {it.voidReasons.join('; ')}
                          </p>
                        )}
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <span className="font-mono tabular-nums">{formatINR(it.totalPricePaise)}</span>
                        {canVoid && (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => {
                              setVoidingItemId(voidingItemId === it.id ? null : it.id);
                              setVoidQty(1);
                              setVoidReason('');
                              setManagerOverride(false);
                            }}
                          >
                            Void
                          </Button>
                        )}
                      </div>
                    </div>
                    {voidingItemId === it.id && (
                      <div className="rounded-lg border border-[#171717]/10 bg-[#fafafa] p-3 space-y-2 text-xs">
                        <div className="grid gap-2 sm:grid-cols-3">
                          <label className="space-y-1">
                            <span className="block text-[#525252]">Qty (max {remainingQty})</span>
                            <input
                              type="number"
                              min={1}
                              max={remainingQty}
                              value={voidQty}
                              onChange={(e) =>
                                setVoidQty(
                                  Math.max(1, Math.min(remainingQty, Number(e.target.value) || 1))
                                )
                              }
                              className="h-8 w-full rounded border border-[#171717]/15 bg-white px-2"
                            />
                          </label>
                          <label className="space-y-1 sm:col-span-2">
                            <span className="block text-[#525252]">Reason (required)</span>
                            <input
                              type="text"
                              value={voidReason}
                              onChange={(e) => setVoidReason(e.target.value)}
                              placeholder="e.g. Guest changed mind"
                              className="h-8 w-full rounded border border-[#171717]/15 bg-white px-2"
                            />
                          </label>
                        </div>
                        {needsOverride && (
                          <label className="flex items-center gap-2 text-amber-800">
                            <input
                              type="checkbox"
                              checked={managerOverride}
                              onChange={(e) => setManagerOverride(e.target.checked)}
                            />
                            Manager override (order is already {selected.status})
                          </label>
                        )}
                        <div className="flex justify-end gap-2">
                          <Button size="sm" variant="outline" onClick={() => setVoidingItemId(null)}>
                            Cancel
                          </Button>
                          <Button
                            size="sm"
                            variant="danger"
                            loading={busyId === `void:${it.id}`}
                            disabled={
                              voidReason.trim().length < 3 || (needsOverride && !managerOverride)
                            }
                            onClick={() => void handleVoidItem(selected, it.id)}
                          >
                            Confirm void
                          </Button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            <div className="border-t border-[#171717]/8 pt-3 text-xs space-y-1 text-[#525252]">
              <div className="flex justify-between">
                <span>Subtotal</span>
                <span>{formatINR(selected.subtotalPaise)}</span>
              </div>
              {selected.discountAmountPaise > 0 && (
                <div className="flex justify-between text-emerald-700">
                  <span>
                    {selected.pricingSnapshot?.promo?.code
                      ? `Discount (${selected.pricingSnapshot.promo.code})`
                      : 'Discount'}
                  </span>
                  <span>−{formatINR(selected.discountAmountPaise)}</span>
                </div>
              )}
              <div className="flex justify-between">
                <span>Tax</span>
                <span>{formatINR(selected.taxAmountPaise)}</span>
              </div>
              {selected.serviceChargePaise > 0 && (
                <div className="flex justify-between">
                  <span>Service charge</span>
                  <span>{formatINR(selected.serviceChargePaise)}</span>
                </div>
              )}
              <div className="flex justify-between text-sm font-semibold text-[#171717] pt-1">
                <span>Total</span>
                <span>{formatINR(selected.totalAmountPaise)}</span>
              </div>
            </div>
            <div className="flex flex-wrap justify-end gap-2 pt-2">
              {selected.status !== 'CANCELLED' && selected.paymentStatus !== 'SUCCESS' && (
                <Button
                  size="sm"
                  variant="primary"
                  loading={busyId === selected.id}
                  onClick={() => void handleConfirmCash(selected.id)}
                >
                  <Banknote className="h-3.5 w-3.5" strokeWidth={1.75} />
                  Confirm cash
                </Button>
              )}
              {['PLACED', 'ACCEPTED', 'PREPARING'].includes(selected.status) && (
                <Button
                  size="sm"
                  variant="danger"
                  loading={busyId === selected.id}
                  onClick={() => void handleCancelOrder(selected.id)}
                >
                  <XCircle className="h-3.5 w-3.5" strokeWidth={1.75} />
                  Cancel order
                </Button>
              )}
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
