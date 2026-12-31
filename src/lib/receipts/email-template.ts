import type { DocumentType, ReceiptSnapshotData } from '@/types/database';

export const RECEIPT_EMAIL_FAILURE_CODES = [
  'SMTP_NOT_CONFIGURED',
  'SMTP_AUTH_FAILED',
  'SMTP_CONNECTION_FAILED',
  'SMTP_TIMEOUT',
  'SMTP_REJECTED',
  'SMTP_SEND_FAILED',
  'PDF_GENERATION_FAILED',
] as const;

export type ReceiptEmailFailureCode = (typeof RECEIPT_EMAIL_FAILURE_CODES)[number];

export const SAFE_RECEIPT_FAILURE_MESSAGES: Record<ReceiptEmailFailureCode, string> = {
  SMTP_NOT_CONFIGURED:
    'Receipt email delivery is currently unavailable. Please download your PDF instead.',
  SMTP_AUTH_FAILED:
    'The email service could not authenticate right now. Please try again later or download your PDF.',
  SMTP_CONNECTION_FAILED:
    'Could not reach the email service. Please retry in a moment.',
  SMTP_TIMEOUT:
    'The email service took too long to respond. Please retry in a moment.',
  SMTP_REJECTED:
    'The email could not be delivered to your account address. Please download your PDF instead.',
  SMTP_SEND_FAILED:
    'We could not send your receipt email right now. Please retry shortly.',
  PDF_GENERATION_FAILED:
    'We could not prepare your receipt PDF right now. Please retry shortly.',
};

const KNOWN_CODES = new Set<string>(RECEIPT_EMAIL_FAILURE_CODES);

export function isReceiptEmailFailureCode(value: unknown): value is ReceiptEmailFailureCode {
  return typeof value === 'string' && KNOWN_CODES.has(value);
}

/**
 * Map Nodemailer / socket / SMTP errors strictly to a closed set of safe codes.
 * Raw messages, hostnames, credentials, and addresses are never returned.
 */
export function classifySmtpFailureCode(err: unknown): ReceiptEmailFailureCode {
  if (!err || typeof err !== 'object') return 'SMTP_SEND_FAILED';
  const record = err as { code?: unknown; responseCode?: unknown };
  const code = typeof record.code === 'string' ? record.code.toUpperCase() : '';
  const responseCode = typeof record.responseCode === 'number' ? record.responseCode : 0;

  if (code === 'EAUTH' || responseCode === 535 || responseCode === 534 || responseCode === 530) {
    return 'SMTP_AUTH_FAILED';
  }
  if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT' || responseCode === 421) {
    return 'SMTP_TIMEOUT';
  }
  if (
    code === 'ECONNECTION' ||
    code === 'ECONNREFUSED' ||
    code === 'ECONNRESET' ||
    code === 'EHOSTUNREACH' ||
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN' ||
    code === 'ESOCKET' ||
    code === 'ETLS'
  ) {
    return 'SMTP_CONNECTION_FAILED';
  }
  if (
    code === 'EENVELOPE' ||
    code === 'EMESSAGE' ||
    responseCode === 550 ||
    responseCode === 551 ||
    responseCode === 552 ||
    responseCode === 553 ||
    responseCode === 554
  ) {
    return 'SMTP_REJECTED';
  }
  return 'SMTP_SEND_FAILED';
}

export function sanitizeHeaderText(value: string, maxLength = 120): string {
  return value.replace(/[\r\n\t\0-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

export function sanitizeMessageId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = sanitizeHeaderText(value, 120);
  return cleaned || null;
}

export function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function maskEmailAddress(email: string): string {
  const trimmed = email.trim();
  const atIndex = trimmed.indexOf('@');
  if (atIndex <= 0 || atIndex === trimmed.length - 1) return '***';
  const local = trimmed.slice(0, atIndex);
  const domain = trimmed.slice(atIndex + 1);
  if (local.length <= 2) {
    return `${local[0]}***@${domain}`;
  }
  return `${local[0]}***${local[local.length - 1]}@${domain}`;
}

function formatReceiptMoney(paise: number, currency = 'INR'): string {
  const prefix = currency === 'INR' ? 'Rs. ' : `${sanitizeHeaderText(currency, 6)} `;
  return `${prefix}${(paise / 100).toFixed(2)}`;
}

function safeDocumentHeading(documentType: DocumentType): string {
  if (documentType === 'GST_TAX_INVOICE') return 'GST Tax Invoice';
  if (documentType === 'PAYMENT_RECEIPT') return 'Payment Receipt';
  return 'Order Confirmation';
}

export interface SafeReceiptEmailContent {
  subject: string;
  text: string;
  html: string;
}

/**
 * Build customer-safe plain-text and HTML email content strictly from persisted receipt snapshots.
 * Excludes secrets, credentials, payment gateway identifiers, card/UPI details, and customer PII.
 */
export function buildSafeReceiptEmailContent(params: {
  receiptNumber: string;
  documentType: DocumentType;
  generatedAtIso: string;
  snapshot: ReceiptSnapshotData;
}): SafeReceiptEmailContent {
  const { snapshot, documentType } = params;
  const receiptNumber = sanitizeHeaderText(params.receiptNumber, 64);
  const restaurantName = sanitizeHeaderText(snapshot.restaurant.name, 120);
  const currency = snapshot.restaurant.currency || 'INR';
  const heading = safeDocumentHeading(documentType);
  const generatedLabel = Number.isNaN(new Date(params.generatedAtIso).getTime())
    ? params.generatedAtIso
    : `${new Date(params.generatedAtIso).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

  const subject = `Your ${heading.toLowerCase()} ${receiptNumber} from ${restaurantName}`.slice(0, 160);
  const money = (paise: number) => formatReceiptMoney(paise, currency);

  const textLines: string[] = [
    `${heading} — ${receiptNumber}`,
    restaurantName,
  ];
  if (documentType === 'GST_TAX_INVOICE' && snapshot.restaurant.legalName) {
    textLines.push(`Legal Name: ${sanitizeHeaderText(snapshot.restaurant.legalName, 150)}`);
  }
  if (documentType === 'GST_TAX_INVOICE' && snapshot.restaurant.gstin) {
    textLines.push(`GSTIN: ${sanitizeHeaderText(snapshot.restaurant.gstin, 24)}`);
  }
  if (snapshot.restaurant.address) {
    textLines.push(sanitizeHeaderText(snapshot.restaurant.address, 240));
  }
  if (snapshot.restaurant.phone) {
    textLines.push(`Tel: ${sanitizeHeaderText(snapshot.restaurant.phone, 32)}`);
  }
  textLines.push('');
  textLines.push(
    `Order #${snapshot.order.orderNumber}` +
      (snapshot.order.tableNumber ? ` | Table ${sanitizeHeaderText(snapshot.order.tableNumber, 24)}` : '')
  );
  textLines.push(`Issued: ${generatedLabel}`);
  textLines.push('');
  textLines.push('Items:');
  for (const item of snapshot.items) {
    const line = `- ${item.quantity} x ${sanitizeHeaderText(item.name, 120)}: ${money(item.totalPricePaise)}`;
    textLines.push(line);
    if (item.customizations) {
      textLines.push(`  (${sanitizeHeaderText(item.customizations, 200)})`);
    }
  }
  textLines.push('');
  textLines.push(`Subtotal: ${money(snapshot.financials.subtotalPaise)}`);
  if (snapshot.financials.discountPaise > 0) {
    const promoLabel = snapshot.financials.promotion?.code
      ? `Discount (${sanitizeHeaderText(snapshot.financials.promotion.code, 40)})`
      : 'Discount';
    textLines.push(`${promoLabel}: -${money(snapshot.financials.discountPaise)}`);
  }
  textLines.push(`Tax (${snapshot.financials.taxRatePercent}%): ${money(snapshot.financials.taxPaise)}`);
  if (snapshot.financials.serviceChargePaise > 0) {
    textLines.push(`Service Charge: ${money(snapshot.financials.serviceChargePaise)}`);
  }
  textLines.push(`Total: ${money(snapshot.financials.totalPaise)}`);
  textLines.push(`Paid: ${money(snapshot.financials.paidPaise)} (${sanitizeHeaderText(snapshot.financials.paymentStatus, 24)})`);
  if (snapshot.financials.paymentMethod) {
    textLines.push(`Payment Method: ${sanitizeHeaderText(snapshot.financials.paymentMethod, 24)}`);
  }
  textLines.push('');
  textLines.push(`Thank you for dining at ${restaurantName}. Your PDF receipt (${receiptNumber}) is attached.`);

  const itemRowsHtml = snapshot.items
    .map((item) => {
      const customHtml = item.customizations
        ? `<div style="font-size:12px;color:#737373;margin-top:2px;">${escapeHtml(item.customizations)}</div>`
        : '';
      return `<tr>
        <td style="padding:8px 0;border-bottom:1px solid #eeeeee;font-size:14px;color:#171717;">
          ${escapeHtml(`${item.quantity} × ${item.name}`)}${customHtml}
        </td>
        <td style="padding:8px 0;border-bottom:1px solid #eeeeee;font-size:14px;color:#171717;text-align:right;white-space:nowrap;">
          ${escapeHtml(money(item.totalPricePaise))}
        </td>
      </tr>`;
    })
    .join('');

  const gstDetailsHtml =
    documentType === 'GST_TAX_INVOICE' && (snapshot.restaurant.legalName || snapshot.restaurant.gstin)
      ? `<p style="font-size:12px;color:#525252;margin:4px 0 0;">${escapeHtml(
          [
            snapshot.restaurant.legalName ? snapshot.restaurant.legalName : null,
            snapshot.restaurant.gstin ? `GSTIN: ${snapshot.restaurant.gstin}` : null,
          ]
            .filter(Boolean)
            .join(' · ')
        )}</p>`
      : '';

  const discountRowHtml =
    snapshot.financials.discountPaise > 0
      ? `<tr><td style="padding:4px 0;color:#15803d;">${escapeHtml(
          snapshot.financials.promotion?.code
            ? `Discount (${snapshot.financials.promotion.code})`
            : 'Discount'
        )}</td><td style="padding:4px 0;text-align:right;color:#15803d;">-${escapeHtml(
          money(snapshot.financials.discountPaise)
        )}</td></tr>`
      : '';

  const serviceChargeRowHtml =
    snapshot.financials.serviceChargePaise > 0
      ? `<tr><td style="padding:4px 0;color:#525252;">Service charge</td><td style="padding:4px 0;text-align:right;color:#525252;">${escapeHtml(
          money(snapshot.financials.serviceChargePaise)
        )}</td></tr>`
      : '';

  const paymentMethodLineHtml = snapshot.financials.paymentMethod
    ? ` (${escapeHtml(snapshot.financials.paymentMethod)})`
    : '';

  const html = `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#171717;background:#ffffff;border:1px solid #e5e5e5;border-radius:12px;">
  <p style="font-size:12px;letter-spacing:0.04em;text-transform:uppercase;color:#c2410c;font-weight:600;margin:0 0 6px;">${escapeHtml(heading)}</p>
  <h1 style="font-size:20px;font-weight:600;margin:0;">${escapeHtml(restaurantName)}</h1>
  ${gstDetailsHtml}
  ${snapshot.restaurant.address ? `<p style="font-size:12px;color:#737373;margin:4px 0 0;">${escapeHtml(snapshot.restaurant.address)}</p>` : ''}
  ${snapshot.restaurant.phone ? `<p style="font-size:12px;color:#737373;margin:2px 0 0;">Tel: ${escapeHtml(snapshot.restaurant.phone)}</p>` : ''}
  <div style="margin:16px 0;padding:10px 12px;background:#fafafa;border:1px solid #eeeeee;border-radius:8px;font-size:12px;color:#525252;">
    <div><strong style="color:#171717;">Receipt:</strong> ${escapeHtml(receiptNumber)}</div>
    <div><strong style="color:#171717;">Order:</strong> #${escapeHtml(String(snapshot.order.orderNumber))}${snapshot.order.tableNumber ? ` · Table ${escapeHtml(snapshot.order.tableNumber)}` : ''}</div>
    <div><strong style="color:#171717;">Issued:</strong> ${escapeHtml(generatedLabel)}</div>
  </div>
  <table style="width:100%;border-collapse:collapse;">
    <tbody>${itemRowsHtml}</tbody>
  </table>
  <table style="width:100%;border-collapse:collapse;margin-top:12px;font-size:13px;">
    <tbody>
      <tr><td style="padding:4px 0;color:#525252;">Subtotal</td><td style="padding:4px 0;text-align:right;color:#525252;">${escapeHtml(money(snapshot.financials.subtotalPaise))}</td></tr>
      ${discountRowHtml}
      <tr><td style="padding:4px 0;color:#525252;">Tax (${escapeHtml(String(snapshot.financials.taxRatePercent))}%)</td><td style="padding:4px 0;text-align:right;color:#525252;">${escapeHtml(money(snapshot.financials.taxPaise))}</td></tr>
      ${serviceChargeRowHtml}
      <tr><td style="padding:8px 0 4px;font-size:15px;font-weight:600;color:#171717;border-top:1px solid #e5e5e5;">Total</td><td style="padding:8px 0 4px;font-size:15px;font-weight:600;color:#171717;text-align:right;border-top:1px solid #e5e5e5;">${escapeHtml(money(snapshot.financials.totalPaise))}</td></tr>
      <tr><td style="padding:4px 0;color:#525252;">Paid${paymentMethodLineHtml}</td><td style="padding:4px 0;text-align:right;color:#525252;">${escapeHtml(money(snapshot.financials.paidPaise))} · ${escapeHtml(snapshot.financials.paymentStatus)}</td></tr>
    </tbody>
  </table>
  <p style="font-size:12px;color:#737373;margin:20px 0 0;">Thank you for dining at ${escapeHtml(restaurantName)}. Your PDF copy (${escapeHtml(receiptNumber)}) is attached to this email.</p>
</div>`;

  return { subject, text: textLines.join('\n'), html };
}
