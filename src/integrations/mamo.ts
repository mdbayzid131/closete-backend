import crypto from 'crypto';
import config from '../config';

export class MamoApiError extends Error {
  status: number;
  code?: string;
  details?: unknown;

  constructor(message: string, status: number, code?: string, details?: unknown) {
    super(message);
    this.name = 'MamoApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

async function mamoRequest<T>(
  path: string,
  options: {
    method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
    body?: Record<string, unknown>;
    idempotencyKey?: string;
  } = {},
): Promise<T> {
  const { method = 'GET', body, idempotencyKey } = options;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${config.mamo.apiKey}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (idempotencyKey) {
    headers['Idempotency-Key'] = idempotencyKey;
  }

  const response = await fetch(`${config.mamo.baseUrl}${path}`, {
    method,
    headers,
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

  const text = await response.text();
  let data: any = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
  }

  if (!response.ok) {
    const errorMsg =
      (Array.isArray(data?.errors) && data.errors.join(', ')) ||
      (Array.isArray(data?.messages) && data.messages.join(', ')) ||
      data?.message ||
      `Mamo Pay API error (${response.status})`;
    throw new MamoApiError(errorMsg, response.status, data?.error_code, data);
  }

  return data as T;
}

export type MamoPaymentLinkResponse = {
  id: string;
  payment_url: string;
  status: string;
  active: boolean;
  amount: number;
  amount_currency: string;
  external_id?: string | null;
  custom_data?: Record<string, unknown>;
};

export type MamoPaymentResponse = {
  id: string;
  status: string;
  amount: number;
  amount_currency: string;
  payment_link_id?: string | null;
  external_id?: string | null;
  redirect_url?: string | null;
  custom_data?: Record<string, unknown>;
  payment_method?: {
    card_id?: string | null;
    method?: string | null;
    type?: string | null;
    card_holder_name?: string | null;
    card_last4?: string | null;
    card_expiry_month?: string | null;
    card_expiry_year?: string | null;
  } | null;
  error_code?: string | null;
  error_message?: string | null;
};

export type MamoRecipientResponse = {
  id: string;
  identifier?: string;
  recipient_type: 'individual' | 'business';
  relationship: string;
  email: string;
  name?: string;
  bank?: {
    name?: string | null;
    country?: string | null;
    iban?: string | null;
    bic_code?: string | null;
  };
};

export type MamoPayoutResponse = {
  id?: string;
  status?: string;
  disbursements?: Array<{
    id?: string;
    identifier?: string;
    status?: string;
    amount?: number;
    recipient_id?: string;
  }>;
};

export const createMamoPaymentLink = async (params: {
  title: string;
  description?: string;
  amount: number;
  currency?: string;
  returnUrl: string;
  failureReturnUrl: string;
  externalId: string;
  customData?: Record<string, string>;
  email?: string;
  firstName?: string;
  lastName?: string;
  saveCard?: 'off' | 'required' | 'optional' | 'required_without_checkbox';
}) => {
  return mamoRequest<MamoPaymentLinkResponse>('/links', {
    method: 'POST',
    body: {
      title: params.title,
      ...(params.description ? { description: params.description } : {}),
      amount: Number(params.amount.toFixed(2)),
      amount_currency: (params.currency || config.mamo.currency).toUpperCase(),
      return_url: params.returnUrl,
      failure_return_url: params.failureReturnUrl,
      external_id: params.externalId,
      custom_data: params.customData ?? {},
      capacity: 1,
      link_type: 'standalone',
      enable_customer_details: false,
      send_customer_receipt: params.amount > 0,
      save_card: params.saveCard ?? 'optional',
      ...(params.email ? { email: params.email } : {}),
      ...(params.firstName ? { first_name: params.firstName } : {}),
      ...(params.lastName ? { last_name: params.lastName } : {}),
    },
  });
};

export const chargeMamoSavedCard = async (params: {
  cardId: string;
  amount: number;
  currency?: string;
  idempotencyKey?: string;
}) =>
  mamoRequest<MamoPaymentResponse>('/payments', {
    method: 'POST',
    idempotencyKey: params.idempotencyKey,
    body: {
      card_id: params.cardId,
      amount: Number(params.amount.toFixed(2)),
      currency: (params.currency || config.mamo.currency).toUpperCase(),
    },
  });

export const retrieveMamoPaymentLink = async (linkId: string) =>
  mamoRequest<MamoPaymentLinkResponse>(`/links/${encodeURIComponent(linkId)}`);

export const deactivateMamoPaymentLink = async (linkId: string) =>
  mamoRequest<MamoPaymentLinkResponse>(`/links/${encodeURIComponent(linkId)}`, {
    method: 'PATCH',
    body: { active: false },
  });

export const retrieveMamoMerchantProfile = async () =>
  mamoRequest<{
    business_name?: string;
    business_tag?: string;
    website?: string;
    account_status?: string;
  }>('/me');

export const retrieveMamoPayment = async (paymentId: string) =>
  mamoRequest<MamoPaymentResponse>(`/payments/${encodeURIComponent(paymentId)}`);

export const createMamoRefund = async (
  paymentId: string,
  amount?: number,
  idempotencyKey?: string,
) =>
  mamoRequest<{ id?: string; status?: string }>(`/payments/${encodeURIComponent(paymentId)}/refunds`, {
    method: 'POST',
    idempotencyKey:
      idempotencyKey ||
      `mamo-refund:${paymentId}:${amount !== undefined ? amount.toFixed(2) : 'full'}`,
    body: amount !== undefined ? { amount: Number(amount.toFixed(2)) } : {},
  });

export const createMamoRecipient = async (params: {
  recipientType?: 'individual' | 'business';
  firstName?: string;
  lastName?: string;
  businessName?: string;
  email: string;
  iban: string;
  relationship?: string;
}) => {
  const recipientType = params.recipientType ?? 'individual';
  return mamoRequest<MamoRecipientResponse>('/accounts/recipients', {
    method: 'POST',
    body: {
      recipient_type: recipientType,
      ...(recipientType === 'business'
        ? { business_name: params.businessName || params.firstName || 'Seller' }
        : {
            first_name: params.firstName || 'Seller',
            last_name: params.lastName || 'User',
          }),
      email: params.email,
      relationship: params.relationship ?? 'vendor',
      bank: {
        iban: params.iban.replace(/\s+/g, '').toUpperCase(),
      },
    },
  });
};

export const retrieveMamoRecipient = async (recipientId: string) =>
  mamoRequest<MamoRecipientResponse>(`/accounts/recipients/${encodeURIComponent(recipientId)}`);

export const deleteMamoRecipient = async (recipientId: string) =>
  mamoRequest<unknown>(`/accounts/recipients/${encodeURIComponent(recipientId)}`, {
    method: 'DELETE',
  });

export const createMamoPayout = async (params: {
  amount: number;
  reason: string;
  recipientId: string;
  idempotencyKey: string;
}) =>
  mamoRequest<MamoPayoutResponse>('/payouts', {
    method: 'POST',
    idempotencyKey: params.idempotencyKey,
    body: {
      disbursements: [
        {
          amount: Number(params.amount.toFixed(2)),
          reason: params.reason,
          recipient_id: params.recipientId,
        },
      ],
    },
  });

export const verifyMamoWebhookSignature = (
  rawBody: Buffer | string,
  signature: string | undefined,
  secret: string,
): boolean => {
  if (!signature || !secret) return false;
  const expected = crypto
    .createHmac('sha256', secret)
    .update(rawBody)
    .digest('hex');
  const sigBuf = Buffer.from(signature.trim());
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length) return false;
  return crypto.timingSafeEqual(sigBuf, expBuf);
};
