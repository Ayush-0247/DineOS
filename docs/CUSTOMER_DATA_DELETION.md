# Customer Account Deletion & Data Retention Policy

DineOS provides a self-service customer account deletion workflow from `/customer/profile` (`GET`/`POST`/`DELETE` `/api/customer/account-deletion`) backed by a configurable cooling-off grace period and an idempotent background anonymisation worker (`/api/cron/account-deletions`).

## Security & Verification Requirements

- **Authenticated ownership:** All deletion status, request, and cancellation endpoints require an active authenticated session (`requireAuth()`). Cross-account identifiers (`customerId` / `userId`) are rejected with `403`.
- **CSRF / same-origin protection:** Mutating requests (`POST`, `DELETE`) verify the `Origin` / `Referer` header against `getAppOrigin(request)`.
- **Identity & re-verification:** Requesting deletion requires typing the exact confirmation phrase (`DELETE MY ACCOUNT`) and passing the recent-authentication window check (`ACCOUNT_DELETION_REAUTH_MINUTES`, default `15` minutes, when `lastSignInAt` is available).

## Configurable Grace Period

- Controlled by `ACCOUNT_DELETION_GRACE_DAYS` (default `14` days, clamped to `1..90` days).
- While a request is `PENDING` and `grace_period_ends_at` has not elapsed, the customer can cancel the request from `/customer/profile` or `DELETE /api/customer/account-deletion`. Cancellation is rejected with `409` at or after the deadline: `cancelAccountDeletion()` checks the deadline and enforces it atomically in the cancellation update (`grace_period_ends_at > now`), and the RLS cancel policy carries the same condition, so an expired request cannot be cancelled even before the worker claims it.

## Data Retention & Anonymisation Matrix

| Data Category | Action After Grace Period | Rationale |
| --- | --- | --- |
| **Customer Profile (`profiles`)** | **Anonymised / Cleared:** `full_name` replaced with `'Deleted User'`, `phone` cleared to `NULL`, `email` replaced with `deleted-<id>@redacted.invalid`, `deleted_at` & `anonymized_at` timestamps set | Removes directly identifying PII while preserving internal foreign-key integrity |
| **Auth Account (`auth.users`)** | **Disabled & Scrubbed:** User banned (`876000h`), random unrecoverable password set, `email` replaced with `deleted-<id>@redacted.invalid`, `phone` & `user_metadata` scrubbed, all Auth sessions revoked (see below) | Prevents sign-in after deletion without triggering `ON DELETE CASCADE` on retained financial/audit rows |
| **Favourites (`customer_favourites`)** | **Deleted:** All saved menu favourites for the user are removed | Non-essential personal preference data |
| **Orders (`orders` & `order_items`)** | **Financials Retained, Notes Cleared:** Line items, tax, service charge, discount, and total amounts are retained; `special_instructions` is cleared to `NULL` | Tax, accounting, and restaurant reconciliation compliance |
| **Payments (`payments`)** | **Minimum Record Retained:** Payment ID, amount, method, status, and timestamp retained; no raw card/PII added | Payment reconciliation, refund, and chargeback defense |
| **Receipts (`receipts`)** | **Minimum Record Retained:** Receipt number, document type, and generation timestamp retained | Statutory invoice/receipt numbering continuity |
| **Feedback (`feedback`)** | **Anonymised:** Free-text `review` cleared to `NULL` while preserving aggregate numeric ratings (`overall_rating`, `food_rating`, `service_rating`, `wait_time_rating`) | Prevents free-text PII retention without corrupting restaurant rating aggregates |
| **Audit History (`staff_audit_logs`)** | **Minimum Non-PII Event Retained:** On completion the worker inserts one `customer.account_deletion_completed` event with `actor_user_id`, `entity_type = 'account_deletion_request'`, the request ID as `entity_id`, and the attempt count in `metadata` — without logging email, phone, or credentials | Security & compliance auditability |

## Session Revocation

- The worker does not call `auth.admin.signOut()`: that API requires the user's own JWT, which a cron worker does not have, and banning a user does not revoke existing sessions.
- After banning/scrubbing the Auth user, the worker calls the service-role-only `rpc_revoke_user_auth_sessions(p_user_id)` RPC (migration `00036_customer_account_deletion.sql`), which deletes the user's `auth.sessions` rows; their refresh tokens cascade from the sessions. No existing session can therefore be refreshed into a new access token, and the ban plus random password prevents signing in again. If revocation fails, the attempt fails and is retried — it is never silently ignored, and the request is not marked `COMPLETED`.
- Guarantee limit: an access JWT that was already issued cannot be revoked and remains valid until it expires (Supabase's default JWT expiry is about 1 hour). Session revocation bounds that window to the token's remaining lifetime; it does not retroactively invalidate the token itself.

## Worker Idempotency & Retries

- `processDueAccountDeletions()` processes `PENDING` requests past `grace_period_ends_at` (and `PROCESSING` retries under `MAX_DELETION_ATTEMPTS = 5`). Each request is claimed with an atomic compare-and-swap update guarded on its fetched `status` and `attempts` that also sets a 30-minute processing lease (`processing_lease_expires_at`). A request cancelled after the worker fetched it is never overwritten, and a second cron invocation that starts while the first worker is still processing cannot claim the same request — the claim update only matches a `PROCESSING` row whose lease has expired (or was never set), so the losing worker skips it and the request becomes eligible for retry only after the lease expires (which also recovers a worker that died mid-attempt). The lease is cleared when an attempt completes or fails, so a recorded failure can be retried by the next cron run without waiting for the lease.
- Already `COMPLETED` requests are skipped idempotently, and failures record a sanitized non-PII error summary while incrementing `attempts` for safe retry.
- **Retry exhaustion:** when an attempt fails at `MAX_DELETION_ATTEMPTS`, the request moves to the terminal `FAILED` state with `failed_at` and the sanitized `last_error` retained, instead of staying `PROCESSING` indefinitely. A stale `PROCESSING` request that already exhausted its attempts (e.g. its final failure update was lost) is swept to `FAILED` by the next worker run. `FAILED` is not an active status, so it does not block a fresh deletion request; an operator can also recover it after fixing the underlying cause by resetting it to `PROCESSING` with `attempts = 0` (clearing `failed_at`/`last_error`), after which the worker retries it. The worker summary reports these transitions as `exhausted`.
- The completion audit event is idempotent: a partial unique index (`uq_staff_audit_logs_account_deletion_completed`, in migration `00036_customer_account_deletion.sql`) allows only one `customer.account_deletion_completed` event per deletion request. If an attempt writes the event but fails before marking the request `COMPLETED`, the retry's insert hits that index and is treated as already recorded, so a request never produces duplicate completion events.
