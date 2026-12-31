'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, Mail, RefreshCw, AlertCircle, Clock } from 'lucide-react';
import { Badge, Button, Card, Spinner } from '@/components/ui/primitives';
import { useToast } from '@/components/ui/Toast';
import { formatDateTime } from '@/lib/utils';
import type { ReceiptEmailDeliveryRecord } from '@/types/database';

interface ReceiptEmailStatusPayload {
  orderId: string;
  restaurantId: string;
  eligible: boolean;
  ineligibleReason: string | null;
  verifiedEmail: boolean;
  verifiedEmailMasked: string | null;
  hasActivePending?: boolean;
  canSend: boolean;
  cooldownRemainingSeconds: number;
  latestDelivery: ReceiptEmailDeliveryRecord | null;
  deliveries: ReceiptEmailDeliveryRecord[];
}

export interface ReceiptEmailCardProps {
  orderId: string;
  restaurantId?: string;
  pollIntervalMs?: number;
}

const MAX_PENDING_POLL_ATTEMPTS = 45;

function makeIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `rcpt-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

export function ReceiptEmailCard({ orderId, restaurantId, pollIntervalMs = 3000 }: ReceiptEmailCardProps) {
  const { toast } = useToast();
  const [loading, setLoading] = useState(true);
  const [authRequired, setAuthRequired] = useState(false);
  const [status, setStatus] = useState<ReceiptEmailStatusPayload | null>(null);
  const [loadError, setLoadError] = useState('');
  const [sending, setSending] = useState(false);
  const [actionError, setActionError] = useState('');
  const [retryable, setRetryable] = useState(false);
  const pendingKeyRef = useRef<string | null>(null);

  const query = restaurantId ? `?restaurantId=${encodeURIComponent(restaurantId)}` : '';
  const endpoint = `/api/customer/orders/${encodeURIComponent(orderId)}/receipt-email`;

  const loadStatus = useCallback(async () => {
    if (!orderId) return;
    try {
      const res = await fetch(`${endpoint}${query}`, { cache: 'no-store' });
      if (res.status === 401) {
        setAuthRequired(true);
        setStatus(null);
        setLoadError('');
        return;
      }
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        setLoadError(json?.error || 'Could not check receipt email status.');
        return;
      }
      setAuthRequired(false);
      setLoadError('');
      setStatus(json as ReceiptEmailStatusPayload);
    } catch {
      setLoadError('Network error while checking receipt email status.');
    } finally {
      setLoading(false);
    }
  }, [endpoint, orderId, query]);

  useEffect(() => {
    let cancelled = false;
    if (!orderId) return;
    fetch(`${endpoint}${query}`, { cache: 'no-store' })
      .then(async (res) => {
        if (cancelled) return;
        if (res.status === 401) {
          setAuthRequired(true);
          setStatus(null);
          setLoadError('');
          return;
        }
        const json = await res.json().catch(() => null);
        if (cancelled) return;
        if (!res.ok) {
          setLoadError(json?.error || 'Could not check receipt email status.');
          return;
        }
        setAuthRequired(false);
        setLoadError('');
        setStatus(json as ReceiptEmailStatusPayload);
      })
      .catch(() => {
        if (!cancelled) {
          setLoadError('Network error while checking receipt email status.');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [endpoint, orderId, query]);

  const shouldPollPending =
    !sending &&
    status !== null &&
    status.latestDelivery?.status === 'PENDING' &&
    status.hasActivePending !== false &&
    !status.canSend;

  useEffect(() => {
    if (!shouldPollPending || !orderId) return;
    let cancelled = false;
    let attempts = 0;

    const timer = setInterval(() => {
      if (cancelled) return;
      attempts += 1;
      if (attempts > MAX_PENDING_POLL_ATTEMPTS) {
        clearInterval(timer);
        setStatus((prev) =>
          prev && prev.latestDelivery?.status === 'PENDING'
            ? {
                ...prev,
                hasActivePending: false,
                canSend: prev.eligible && prev.verifiedEmail && prev.cooldownRemainingSeconds === 0,
              }
            : prev
        );
        return;
      }

      fetch(`${endpoint}${query}`, { cache: 'no-store' })
        .then(async (res) => {
          if (cancelled) return;
          if (res.status === 401) {
            clearInterval(timer);
            setAuthRequired(true);
            return;
          }
          if (!res.ok) return;
          const json = (await res.json().catch(() => null)) as ReceiptEmailStatusPayload | null;
          if (cancelled || !json) return;

          setStatus(json);
          const nextLatest = json.latestDelivery;
          const stillPending =
            nextLatest?.status === 'PENDING' &&
            json.hasActivePending !== false &&
            !json.canSend;

          if (!stillPending) {
            clearInterval(timer);
            if (nextLatest?.status === 'SENT') {
              setActionError('');
              setRetryable(false);
              toast({
                title: nextLatest.isResend
                  ? 'Receipt resent to your email.'
                  : 'Receipt sent to your email.',
                kind: 'success',
              });
            } else if (nextLatest?.status === 'FAILED') {
              setActionError(nextLatest.failureMessage || 'Could not send receipt email.');
              setRetryable(nextLatest.retryable);
            }
          }
        })
        .catch(() => {
          // Transient polling error; retry on the next tick.
        });
    }, pollIntervalMs);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [endpoint, orderId, pollIntervalMs, query, shouldPollPending, toast]);

  useEffect(() => {
    if (!status || status.cooldownRemainingSeconds <= 0) return;
    const timer = setInterval(() => {
      setStatus((prev) => {
        if (!prev || prev.cooldownRemainingSeconds <= 0) return prev;
        const nextCooldown = Math.max(0, prev.cooldownRemainingSeconds - 1);
        return {
          ...prev,
          cooldownRemainingSeconds: nextCooldown,
          canSend:
            prev.eligible &&
            prev.verifiedEmail &&
            !(prev.latestDelivery?.status === 'PENDING' && prev.hasActivePending !== false) &&
            nextCooldown === 0,
        };
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [status]);

  const handleSend = async () => {
    if (sending) return;
    setSending(true);
    setActionError('');
    setRetryable(false);

    // Reuse the idempotency key after a network error; generate a fresh one for a new attempt/resend.
    const idempotencyKey = pendingKeyRef.current ?? makeIdempotencyKey();
    pendingKeyRef.current = idempotencyKey;

    try {
      const payload: Record<string, string> = { idempotencyKey };
      if (restaurantId) payload.restaurantId = restaurantId;

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await res.json().catch(() => null);

      if (res.status === 401) {
        pendingKeyRef.current = null;
        setAuthRequired(true);
        return;
      }

      if (res.status === 503 && json?.delivery) {
        // Recorded failure on server: next retry should use a fresh key.
        pendingKeyRef.current = null;
        const delivery = json.delivery as ReceiptEmailDeliveryRecord;
        setStatus((prev) =>
          prev
            ? {
                ...prev,
                latestDelivery: delivery,
                deliveries: [delivery, ...prev.deliveries.filter((d) => d.id !== delivery.id)],
                hasActivePending: false,
                cooldownRemainingSeconds: 0,
                canSend: prev.eligible && prev.verifiedEmail,
              }
            : prev
        );
        setActionError(json.error || delivery.failureMessage || 'Could not send receipt email.');
        setRetryable(Boolean(json.retryable ?? delivery.retryable));
        toast({ title: 'Receipt email failed. You can retry.', kind: 'error' });
        return;
      }

      if (!res.ok) {
        pendingKeyRef.current = null;
        const msg = json?.error || 'Could not send receipt email right now.';
        setActionError(msg);
        setRetryable(res.status === 429 || res.status >= 500);
        toast({ title: msg, kind: 'error' });
        return;
      }

      pendingKeyRef.current = null;
      const delivery = json?.delivery as ReceiptEmailDeliveryRecord | undefined;
      const nextCooldown = typeof json?.cooldownRemainingSeconds === 'number' ? json.cooldownRemainingSeconds : 0;
      if (delivery) {
        setStatus((prev) =>
          prev
            ? {
                ...prev,
                verifiedEmailMasked: json.verifiedEmailMasked ?? prev.verifiedEmailMasked,
                latestDelivery: delivery,
                deliveries: [delivery, ...prev.deliveries.filter((d) => d.id !== delivery.id)],
                hasActivePending: delivery.status === 'PENDING',
                cooldownRemainingSeconds: nextCooldown,
                canSend:
                  prev.eligible &&
                  prev.verifiedEmail &&
                  delivery.status !== 'PENDING' &&
                  nextCooldown === 0,
              }
            : prev
        );
      }

      if (delivery?.status === 'PENDING') {
        toast({ title: 'Receipt email is being sent.', kind: 'info' });
      } else if (json?.deduplicated && delivery?.status === 'SENT') {
        toast({ title: 'Receipt was already sent recently.', kind: 'info' });
      } else {
        toast({
          title: delivery?.isResend ? 'Receipt resent to your email.' : 'Receipt sent to your email.',
          kind: 'success',
        });
      }
    } catch {
      // Network error: keep pendingKeyRef so a retry replays safely without duplicate sends.
      setActionError('Network error while sending receipt email. Please retry.');
      setRetryable(true);
      toast({ title: 'Network error. Please retry.', kind: 'error' });
    } finally {
      setSending(false);
    }
  };

  if (loading) {
    return (
      <Card className="p-5">
        <Spinner label="Checking receipt email status..." />
      </Card>
    );
  }

  if (authRequired) {
    return (
      <Card className="p-5 flex items-start gap-3">
        <Mail className="h-4 w-4 text-[#737373] mt-0.5 shrink-0" strokeWidth={1.75} />
        <div className="space-y-1 text-xs text-[#525252]">
          <p className="text-sm font-semibold text-[#171717]">Email receipt</p>
          <p>Sign in with a verified email address to receive or resend this receipt by email.</p>
        </div>
      </Card>
    );
  }

  if (loadError || !status) {
    return (
      <Card className="p-5 space-y-3">
        <div className="flex items-start gap-2.5 text-xs text-amber-800" role="alert">
          <AlertCircle className="h-4 w-4 mt-0.5 shrink-0" strokeWidth={1.75} />
          <p>{loadError || 'Receipt email status is unavailable.'}</p>
        </div>
        <Button variant="outline" size="sm" onClick={() => void loadStatus()}>
          <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.75} />
          Try again
        </Button>
      </Card>
    );
  }

  const latest = status.latestDelivery;
  const hasSent = latest?.status === 'SENT' || status.deliveries.some((d) => d.status === 'SENT');
  const isStalePending =
    !sending &&
    latest?.status === 'PENDING' &&
    (status.hasActivePending === false || status.canSend);
  const isActivePending = sending || (latest?.status === 'PENDING' && !isStalePending);
  const showFailure = Boolean(actionError || latest?.status === 'FAILED' || isStalePending);
  const failureText =
    actionError ||
    latest?.failureMessage ||
    (isStalePending ? 'The previous receipt email attempt timed out. You can retry now.' : '');
  const cooldown = status.cooldownRemainingSeconds;
  const buttonDisabled = isActivePending || !status.eligible || !status.verifiedEmail || cooldown > 0;
  const buttonLabel = isActivePending
    ? 'Sending receipt...'
    : latest?.status === 'FAILED' || isStalePending || (actionError && retryable)
    ? 'Retry email'
    : hasSent
    ? 'Resend receipt'
    : 'Email receipt';

  return (
    <Card className="p-5 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Mail className="h-4 w-4 text-[#c2410c]" strokeWidth={1.75} />
          <h2 className="text-sm font-semibold text-[#171717]">Email receipt</h2>
        </div>
        {latest?.status === 'SENT' && <Badge tone="green">Receipt emailed</Badge>}
        {isActivePending && <Badge tone="blue">Sending</Badge>}
        {!isActivePending && isStalePending && <Badge tone="amber">Timed out</Badge>}
        {!isActivePending && !isStalePending && latest?.status === 'FAILED' && (
          <Badge tone="amber">Delivery failed</Badge>
        )}
      </div>

      {!status.verifiedEmail ? (
        <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800" role="status">
          Verify your account email address before requesting a receipt by email.
        </p>
      ) : !status.eligible ? (
        <p className="rounded-lg bg-[#fafafa] px-3 py-2 text-xs text-[#525252]" role="status">
          {status.ineligibleReason || 'This order is not eligible for receipt emails.'}
        </p>
      ) : (
        <p className="text-xs text-[#525252]">
          {hasSent ? 'Sent to ' : 'Will be sent to '}
          <span className="font-mono font-medium text-[#171717]">
            {status.verifiedEmailMasked || 'your verified email'}
          </span>
          {latest?.status === 'SENT' && latest.completedAt
            ? ` · ${formatDateTime(latest.completedAt)}`
            : ''}
        </p>
      )}

      {latest?.status === 'SENT' && !showFailure && (
        <div className="flex items-center gap-2 text-xs text-emerald-700" role="status" aria-live="polite">
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
          <span>
            {latest.isResend
              ? 'Receipt resent to your verified email.'
              : 'Receipt sent to your verified email.'}
          </span>
        </div>
      )}

      {isActivePending && (
        <div className="flex items-center gap-2 text-xs text-[#525252]" role="status" aria-live="polite">
          <Clock className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
          <span>Sending receipt email. Please wait...</span>
        </div>
      )}

      {showFailure && !isActivePending && (
        <div
          className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900"
          role="alert"
        >
          <AlertCircle className="h-4 w-4 mt-0.5 shrink-0" strokeWidth={1.75} />
          <span>{failureText}</span>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <Button
          size="sm"
          variant={hasSent && !showFailure ? 'outline' : 'primary'}
          loading={isActivePending}
          disabled={buttonDisabled}
          onClick={() => void handleSend()}
        >
          {hasSent || showFailure ? (
            <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.75} />
          ) : (
            <Mail className="h-3.5 w-3.5" strokeWidth={1.75} />
          )}
          {buttonLabel}
        </Button>
        {cooldown > 0 && status.verifiedEmail && status.eligible && (
          <span className="text-xs text-[#737373]" role="status">
            You can resend in {cooldown}s
          </span>
        )}
      </div>
    </Card>
  );
}
