'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Download, LogOut, Trash2, User } from 'lucide-react';
import { Button, Card, Input, Spinner } from '@/components/ui/primitives';
import { useToast } from '@/components/ui/Toast';
import { useLocale } from '@/contexts/LocaleContext';

interface ProfileState {
  id: string;
  email: string | null;
  fullName: string | null;
  phone: string | null;
}

export default function CustomerProfilePage() {
  const router = useRouter();
  const { toast } = useToast();
  const { t } = useLocale();
  const [loading, setLoading] = useState(true);
  const [profile, setProfile] = useState<ProfileState | null>(null);
  const [fullName, setFullName] = useState('');
  const [phone, setPhone] = useState('');
  const [saving, setSaving] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState('');
  const [deletionStatus, setDeletionStatus] = useState<{
    gracePeriodDays: number;
    retentionPolicy: Array<{
      category: string;
      action: 'DELETE' | 'ANONYMISE' | 'RETAIN_MINIMAL';
      summary: string;
      rationale: string;
    }>;
    activeRequest: {
      id: string;
      status: 'PENDING' | 'CANCELLED' | 'PROCESSING' | 'COMPLETED' | 'FAILED';
      requestedAt: string;
      gracePeriodEndsAt: string;
    } | null;
  } | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState('');
  const [deletionBusy, setDeletionBusy] = useState(false);
  const [deletionError, setDeletionError] = useState('');

  useEffect(() => {
    fetch('/api/customer/profile', { cache: 'no-store' })
      .then(async (res) => {
        if (!res.ok) return null;
        return res.json();
      })
      .then((json) => {
        if (json?.profile) {
          setProfile(json.profile);
          setFullName(json.profile.fullName || '');
          setPhone(json.profile.phone || '');
          void fetch('/api/customer/account-deletion', { cache: 'no-store' })
            .then(async (r) => (r.ok ? r.json() : null))
            .then((delJson) => {
              if (delJson?.retentionPolicy) {
                setDeletionStatus(delJson);
              }
            })
            .catch(() => null);
        }
      })
      .finally(() => setLoading(false));
  }, []);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const res = await fetch('/api/customer/profile', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fullName, phone }),
      });
      const json = await res.json();
      if (!res.ok) {
        toast({ title: t('profile.saveFailed'), kind: 'error' });
        return;
      }
      setProfile(json.profile);
      toast({ title: t('profile.saved'), kind: 'success' });
    } finally {
      setSaving(false);
    }
  };

  const handleSignOut = async () => {
    await fetch('/api/auth/logout', { method: 'POST' });
    router.push('/login');
    router.refresh();
  };

  const handleExportData = async () => {
    setExportError('');
    setExporting(true);
    try {
      const res = await fetch('/api/customer/data-export', { cache: 'no-store' });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.error || 'Could not export your data. Please try again.');
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `dineos-data-export-${new Date().toISOString().slice(0, 10)}.json`;
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast({ title: 'Your data export download started.', kind: 'success' });
    } catch (err) {
      setExportError(
        err instanceof Error ? err.message : 'Could not export your data. Please try again.'
      );
    } finally {
      setExporting(false);
    }
  };

  const handleRequestDeletion = async (e: React.FormEvent) => {
    e.preventDefault();
    setDeletionError('');
    setDeletionBusy(true);
    try {
      const res = await fetch('/api/customer/account-deletion', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmationPhrase: deleteConfirm }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        setDeletionError(json?.error || 'Could not submit account deletion request.');
        return;
      }
      setDeletionStatus(json);
      setDeleteConfirm('');
      toast({ title: 'Account deletion scheduled.', kind: 'success' });
    } finally {
      setDeletionBusy(false);
    }
  };

  const handleCancelDeletion = async () => {
    setDeletionError('');
    setDeletionBusy(true);
    try {
      const res = await fetch('/api/customer/account-deletion', { method: 'DELETE' });
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        setDeletionError(json?.error || 'Could not cancel account deletion request.');
        return;
      }
      setDeletionStatus(json);
      toast({ title: 'Account deletion request cancelled.', kind: 'success' });
    } finally {
      setDeletionBusy(false);
    }
  };

  if (loading) return <Spinner label={t('profile.loading')} />;

  return (
    <div className="max-w-lg space-y-6">
      <div>
        <h1 className="text-2xl font-medium tracking-tight text-[#1f1b16]">{t('profile.title')}</h1>
        <p className="text-xs text-[#5e554a]">
          {t('profile.subtitle')}
        </p>
      </div>

      {!profile ? (
        <Card className="p-6 space-y-3">
          <div className="flex items-center gap-2 text-sm font-medium text-[#171717]">
            <User className="h-4 w-4 text-[#c2410c]" strokeWidth={1.75} />
            <span>{t('profile.guest')}</span>
          </div>
          <p className="text-xs text-[#525252]">
            {t('profile.guestDescription')}
          </p>
          <Link
            href="/login?next=/customer/profile"
            className="inline-flex min-h-10 items-center rounded-lg bg-[#c2410c] px-4 text-xs font-medium text-white"
          >
            {t('profile.signIn')}
          </Link>
        </Card>
      ) : (
        <Card className="p-6 space-y-5">
          <form onSubmit={handleSave} className="space-y-4">
            <Input label={t('profile.email')} value={profile.email || ''} disabled />
            <Input
              label={t('profile.fullName')}
              required
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
            />
            <Input
              label={t('profile.phone')}
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              placeholder="+91 98765 43210"
            />
            <div className="flex items-center justify-between pt-2">
              <Button type="button" variant="outline" onClick={handleSignOut}>
                <LogOut className="h-4 w-4" strokeWidth={1.75} />
                {t('profile.signOut')}
              </Button>
              <Button type="submit" loading={saving}>
                {t('profile.save')}
              </Button>
            </div>
          </form>
        </Card>
      )}

      {profile && (
        <Card className="p-6 space-y-3">
          <div>
            <h2 className="text-sm font-semibold text-[#171717]">Download your data</h2>
            <p className="mt-1 text-xs text-[#525252]">
              Export a portable JSON copy of your profile, orders, receipts metadata, payment
              summaries, and feedback across restaurants.
            </p>
          </div>
          {exportError && (
            <p role="alert" className="text-xs text-red-700">
              {exportError}
            </p>
          )}
          <div>
            <Button
              type="button"
              variant="outline"
              loading={exporting}
              onClick={() => void handleExportData()}
            >
              <Download className="h-4 w-4" strokeWidth={1.75} />
              {exportError ? 'Retry export' : 'Export my data (JSON)'}
            </Button>
          </div>
        </Card>
      )}

      {profile && (
        <Card className="p-6 space-y-4 border-red-200">
          <div>
            <h2 className="text-sm font-semibold text-[#171717]">Delete account</h2>
            <p className="mt-1 text-xs text-[#525252]">
              Request permanent deletion with a{' '}
              {deletionStatus?.gracePeriodDays ?? 14}-day cooling-off period. You can cancel any
              time before the grace period ends.
            </p>
          </div>

          <ul className="space-y-1.5 text-xs text-[#525252]">
            {(deletionStatus?.retentionPolicy ?? []).map((item) => (
              <li key={item.category}>
                <span className="font-medium text-[#171717]">{item.category}:</span>{' '}
                {item.summary}
              </li>
            ))}
          </ul>

          {deletionError && (
            <p role="alert" className="text-xs text-red-700">
              {deletionError}
            </p>
          )}

          {deletionStatus?.activeRequest?.status === 'PENDING' ? (
            <div className="space-y-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
              <p>
                Deletion scheduled for{' '}
                <strong>
                  {new Date(deletionStatus.activeRequest.gracePeriodEndsAt).toLocaleDateString()}
                </strong>
                .
              </p>
              <Button
                type="button"
                variant="outline"
                loading={deletionBusy}
                onClick={() => void handleCancelDeletion()}
              >
                Cancel deletion request
              </Button>
            </div>
          ) : (
            <>
              {deletionStatus?.activeRequest?.status === 'FAILED' && (
                <p
                  role="alert"
                  className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-800"
                >
                  Your previous deletion request could not be completed after several attempts
                  and needs review. You can submit a new request below, or contact support if
                  this keeps happening.
                </p>
              )}
              <form onSubmit={handleRequestDeletion} className="space-y-3">
                <Input
                  label='Type "DELETE MY ACCOUNT" to confirm'
                  value={deleteConfirm}
                  onChange={(e) => setDeleteConfirm(e.target.value)}
                  placeholder="DELETE MY ACCOUNT"
                />
                <Button type="submit" variant="outline" loading={deletionBusy}>
                  <Trash2 className="h-4 w-4 text-red-700" strokeWidth={1.75} />
                  Request account deletion
                </Button>
              </form>
            </>
          )}
        </Card>
      )}
    </div>
  );
}
