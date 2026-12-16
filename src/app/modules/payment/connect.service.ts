import { StatusCodes } from 'http-status-codes';
import ApiError from '../../../errors/ApiError';
import {
  createMamoRecipient,
  deleteMamoRecipient,
  MamoApiError,
  retrieveMamoRecipient,
} from '../../../integrations/mamo';
import { errorLogger } from '../../../shared/logger';
import { User } from '../user/user.model';
import { NotificationEvent } from '../notification/notification.event';
import { Notification } from '../notification/notification.model';

export type IMamoBankSetupPayload = {
  recipientType?: 'individual' | 'business';
  firstName?: string;
  lastName?: string;
  businessName?: string;
  iban: string;
};

const normalizeIban = (iban: string) => iban.replace(/\s+/g, '').toUpperCase();

const validateIban = (iban: string) => {
  const normalized = normalizeIban(iban);
  if (!/^[A-Z]{2}[0-9]{2}[A-Z0-9]{11,30}$/.test(normalized)) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      'Please enter a valid IBAN (e.g. AE070331234567890123456)',
    );
  }
  return normalized;
};

const accountStatus = async (userId: string) => {
  const user = await User.findOne({
    _id: userId,
    status: 'active',
    verified: true,
  }).select('+mamoRecipientId +mamoBankSummary +mamoPayoutNotifiedRecipientId');

  if (!user) {
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      'Account is not eligible for seller payouts',
    );
  }

  if (!user.mamoRecipientId) {
    return {
      connected: false,
      detailsSubmitted: false,
      payoutsEnabled: false,
      chargesEnabled: false,
      provider: 'mamo' as const,
      bankSummary: null,
    };
  }

  try {
    await retrieveMamoRecipient(user.mamoRecipientId);
  } catch (error) {
    if (error instanceof MamoApiError && error.status === 404) {
      return {
        connected: false,
        detailsSubmitted: false,
        payoutsEnabled: false,
        chargesEnabled: false,
        provider: 'mamo' as const,
        bankSummary: null,
      };
    }
    errorLogger.warn(
      `[MAMO_PAYOUT] Failed to verify recipient ${user.mamoRecipientId}: ${
        error instanceof Error ? error.message : 'Unknown error'
      }`,
    );
  }

  return {
    connected: true,
    detailsSubmitted: true,
    payoutsEnabled: true,
    chargesEnabled: true,
    provider: 'mamo' as const,
    bankSummary: user.mamoBankSummary ?? null,
    requirementsDue: [] as string[],
  };
};

const registerMamoPayoutAccount = async (
  userId: string,
  payload: IMamoBankSetupPayload,
) => {
  const user = await User.findOne({
    _id: userId,
    status: 'active',
    verified: true,
  }).select('+mamoRecipientId +mamoPayoutNotifiedRecipientId');

  if (!user) {
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      'Account is not eligible for seller payouts',
    );
  }

  const normalizedIban = validateIban(payload.iban || '');
  const recipientType = payload.recipientType ?? 'individual';

  const nameParts = (user.name || 'Seller User').trim().split(/\s+/);
  const firstName = payload.firstName?.trim() || nameParts[0] || 'Seller';
  const lastName =
    payload.lastName?.trim() || nameParts.slice(1).join(' ') || 'User';
  const businessName = payload.businessName?.trim() || user.name || 'Seller';

  let recipient;
  try {
    recipient = await createMamoRecipient({
      recipientType,
      firstName,
      lastName,
      businessName,
      email: user.email,
      iban: normalizedIban,
      relationship: 'vendor',
    });
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : 'Unable to register bank account with Mamo Pay';
    errorLogger.error(`[MAMO_PAYOUT] createMamoRecipient failed: ${message}`);
    throw new ApiError(StatusCodes.BAD_REQUEST, message);
  }

  // Remove previous Mamo recipient if the seller is updating their IBAN
  if (user.mamoRecipientId && user.mamoRecipientId !== recipient.id) {
    await deleteMamoRecipient(user.mamoRecipientId).catch(() => undefined);
  }

  const accountHolderName =
    recipientType === 'business'
      ? businessName
      : `${firstName} ${lastName}`.trim();

  const bankSummary = {
    accountHolderName,
    ibanLast4: normalizedIban.slice(-4),
    country: normalizedIban.slice(0, 2),
  };

  await User.findByIdAndUpdate(userId, {
    $set: {
      mamoRecipientId: recipient.id,
      mamoBankSummary: bankSummary,
      mamoPayoutNotifiedRecipientId: recipient.id,
    },
  });

  try {
    const alreadyNotified = await Notification.exists({
      recipient: userId,
      eventKey: `seller:${userId}:payout-connected`,
    });
    if (!alreadyNotified) {
      await NotificationEvent.sellerPayoutConnected(userId, recipient.id);
    }
  } catch (error) {
    errorLogger.error(
      `[MAMO_PAYOUT] Connected notification failed: ${
        error instanceof Error ? error.message : 'Unknown error'
      }`,
    );
  }

  return {
    connected: true,
    detailsSubmitted: true,
    payoutsEnabled: true,
    chargesEnabled: true,
    provider: 'mamo' as const,
    bankSummary,
    requirementsDue: [] as string[],
  };
};

const assertPayoutReady = async (userId: string) => {
  const status = await accountStatus(userId);
  if (!status.connected || !status.detailsSubmitted || !status.payoutsEnabled) {
    throw new ApiError(
      StatusCodes.CONFLICT,
      'Complete Mamo Pay bank payout setup (IBAN) before creating a product listing',
    );
  }
};

const notifyPayoutRequiredForReservation = async (
  userId: string,
  orderId: string,
) => {
  try {
    const status = await accountStatus(userId);
    if (!status.connected || !status.detailsSubmitted || !status.payoutsEnabled) {
      await NotificationEvent.sellerOnboardingRequired(userId, orderId);
    }
  } catch (error) {
    errorLogger.error(
      `[MAMO_PAYOUT] Reservation payout check failed: ${
        error instanceof Error ? error.message : 'Unknown error'
      }`,
    );
  }
};

const disconnectAccount = async (userId: string) => {
  const user = await User.findById(userId).select('+mamoRecipientId');
  if (!user) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'User not found');
  }

  if (user.mamoRecipientId) {
    await deleteMamoRecipient(user.mamoRecipientId).catch(err => {
      errorLogger.warn(
        `[MAMO_PAYOUT] Failed to delete recipient ${user.mamoRecipientId}: ${
          err instanceof Error ? err.message : 'Unknown error'
        }`,
      );
    });
  }

  await User.findByIdAndUpdate(userId, {
    $unset: {
      mamoRecipientId: 1,
      mamoBankSummary: 1,
    },
  });

  return { success: true, message: 'Payout account disconnected successfully' };
};

export const ConnectService = {
  accountStatus,
  registerMamoPayoutAccount,
  assertPayoutReady,
  disconnectAccount,
  notifyPayoutRequiredForReservation,
};
