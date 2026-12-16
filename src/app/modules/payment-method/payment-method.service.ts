import { StatusCodes } from 'http-status-codes';
import config from '../../../config';
import ApiError from '../../../errors/ApiError';
import {
  createMamoPaymentLink,
  MamoPaymentResponse,
  retrieveMamoPayment,
} from '../../../integrations/mamo';
import { User } from '../user/user.model';

type IListPaymentMethodsQuery = {
  limit?: unknown;
  startingAfter?: unknown;
};

const assertEligibleUser = async (userId: string) => {
  const user = await User.findById(userId).select(
    '_id name email status verified +savedCards',
  );
  if (!user) {
    throw new ApiError(StatusCodes.UNAUTHORIZED, 'User account not found');
  }
  if (user.status !== 'active' || !user.verified) {
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      'Your account cannot manage payment methods',
    );
  }
  return user;
};

const parseCardBrand = (rawType?: string | null): string => {
  const upper = String(rawType || '').toUpperCase();
  if (upper.includes('VISA')) return 'Visa';
  if (upper.includes('MASTER')) return 'Mastercard';
  if (upper.includes('AMEX') || upper.includes('AMERICAN')) return 'Amex';
  if (upper.includes('MADA')) return 'Mada';
  return rawType ? rawType.trim() : 'Card';
};

const parseFunding = (rawType?: string | null): string => {
  const upper = String(rawType || '').toUpperCase();
  if (upper.includes('DEBIT')) return 'debit';
  if (upper.includes('PREPAID')) return 'prepaid';
  return 'credit';
};

const saveCardFromMamoPayment = async (
  userId: string,
  mamoPayment: MamoPaymentResponse,
) => {
  const pm = mamoPayment.payment_method;
  const cardId = pm?.card_id ? String(pm.card_id).trim() : '';
  const last4 = pm?.card_last4 ? String(pm.card_last4).trim() : '';
  if (!cardId || !last4) return null;

  const expMonth = Number(pm?.card_expiry_month) || 12;
  const rawYear = Number(pm?.card_expiry_year) || 2030;
  const expYear = rawYear < 100 ? 2000 + rawYear : rawYear;

  const cardRecord = {
    id: cardId,
    brand: parseCardBrand(pm?.type),
    last4,
    expMonth,
    expYear,
    funding: parseFunding(pm?.type),
    cardHolderName: pm?.card_holder_name || undefined,
    createdAt: new Date(),
  };

  await User.findByIdAndUpdate(userId, {
    $pull: { savedCards: { id: cardId } },
  });
  await User.findByIdAndUpdate(userId, {
    $push: { savedCards: cardRecord },
  });

  return cardRecord;
};

const getPaymentMethods = async (
  userId: string,
  query: IListPaymentMethodsQuery,
) => {
  const user = await assertEligibleUser(userId);
  const limit = Number(query.limit) || 20;
  const cards = (user.savedCards ?? []).slice(0, limit).map(card => ({
    id: card.id,
    brand: card.brand,
    last4: card.last4,
    expMonth: card.expMonth,
    expYear: card.expYear,
    funding: card.funding,
  }));

  return { paymentMethods: cards, hasMore: false, nextCursor: null };
};

const createSetupIntent = async (
  userId: string,
  _clientIdempotencyKey?: string,
) => {
  const user = await assertEligibleUser(userId);
  const nameParts = (user.name || '').trim().split(/\s+/);
  const returnBase = `${config.mamo.publicUrl}/api/v1/payment/mamo`;

  const link = await createMamoPaymentLink({
    title: 'Save Card',
    description: 'Verify and save your card securely with Mamo Pay (0.00 AED)',
    amount: 0,
    currency: config.mamo.currency,
    returnUrl: `${returnBase}/return?purpose=save_card`,
    failureReturnUrl: `${returnBase}/failure?purpose=save_card`,
    externalId: `SAVE-CARD-${userId}-${Date.now()}`,
    customData: { purpose: 'save_card', userId },
    email: user.email,
    firstName: nameParts[0] || undefined,
    lastName: nameParts.slice(1).join(' ') || undefined,
    saveCard: 'required',
  });

  return {
    paymentUrl: link.payment_url,
    paymentLinkId: link.id,
  };
};

const confirmMamoCard = async (userId: string, transactionId: string) => {
  await assertEligibleUser(userId);
  const payment = await retrieveMamoPayment(transactionId);
  const status = String(payment.status || '').toLowerCase();
  if (
    status !== 'captured' &&
    status !== 'card_verified' &&
    status !== 'authorized'
  ) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      `Card verification was not completed (${payment.status})`,
    );
  }

  const savedCard = await saveCardFromMamoPayment(userId, payment);
  if (!savedCard) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      'Mamo Pay did not return a saved card token for this verification',
    );
  }

  return savedCard;
};

const deletePaymentMethod = async (
  userId: string,
  paymentMethodId: string,
) => {
  await assertEligibleUser(userId);
  await User.findByIdAndUpdate(userId, {
    $pull: { savedCards: { id: paymentMethodId } },
  });
  return { deleted: true };
};

export const PaymentMethodService = {
  getPaymentMethods,
  createSetupIntent,
  confirmMamoCard,
  saveCardFromMamoPayment,
  deletePaymentMethod,
};
