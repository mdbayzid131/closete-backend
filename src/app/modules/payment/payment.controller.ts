import { Request, Response } from 'express';
import { StatusCodes } from 'http-status-codes';
import config from '../../../config';
import catchAsync from '../../../shared/catchAsync';
import { verifyMamoWebhookSignature } from '../../../integrations/mamo';
import { logger } from '../../../shared/logger';
import { OrderService } from '../order/order.service';
import { ConnectService } from './connect.service';
import { JwtPayload } from 'jsonwebtoken';

const mamoWebhook = catchAsync(async (req: Request, res: Response) => {
  const signature = req.headers['mamo-signature'] as string | undefined;
  const rawBody = Buffer.isBuffer(req.body)
    ? req.body
    : typeof req.body === 'string'
      ? req.body
      : JSON.stringify(req.body ?? {});

  if (config.mamo.webhookSecret) {
    const valid = verifyMamoWebhookSignature(
      rawBody,
      signature,
      config.mamo.webhookSecret,
    );
    if (!valid) {
      logger.error('Mamo webhook signature verification failed');
      return res
        .status(StatusCodes.BAD_REQUEST)
        .send('Mamo webhook signature verification failed');
    }
  }

  let payload: any;
  try {
    payload = Buffer.isBuffer(req.body)
      ? JSON.parse(req.body.toString('utf8'))
      : typeof req.body === 'string'
        ? JSON.parse(req.body)
        : req.body;
  } catch (error) {
    logger.error('Failed to parse Mamo webhook payload', error);
    return res.status(StatusCodes.BAD_REQUEST).send('Invalid JSON payload');
  }

  const eventType = String(payload?.event_type || '').toLowerCase();
  const status = String(payload?.status || '').toLowerCase();

  if (
    eventType === 'payment.succeeded' ||
    eventType === 'charge.succeeded' ||
    status === 'captured'
  ) {
    await OrderService.handleMamoPaymentSucceeded({
      paymentId: String(payload?.id || ''),
      paymentLinkId: String(payload?.payment_link_id || ''),
      amount: Number(payload?.amount ?? 0),
      currency: String(payload?.amount_currency || 'AED'),
      externalId: payload?.external_id ? String(payload.external_id) : undefined,
      customData: (payload?.custom_data || {}) as Record<string, string>,
    });
  } else if (
    eventType === 'payment.failed' ||
    eventType === 'charge.failed' ||
    status === 'failed'
  ) {
    const linkId = payload?.payment_link_id
      ? String(payload.payment_link_id)
      : '';
    if (linkId) {
      await OrderService.handlePaymentFailed(linkId);
    }
  }

  res.status(StatusCodes.OK).json({ received: true });
});

const verifyMamoOrderPayment = catchAsync(
  async (req: Request, res: Response) => {
    const user = req.user as JwtPayload;
    const transactionId =
      typeof req.body?.transactionId === 'string'
        ? req.body.transactionId
        : typeof req.query?.transactionId === 'string'
          ? req.query.transactionId
          : undefined;
    const result = await OrderService.verifyMamoOrderPayment(
      req.params.orderId,
      user.id,
      transactionId,
    );
    res.status(StatusCodes.OK).json({ success: true, data: result });
  },
);

const mamoReturn = catchAsync(async (req: Request, res: Response) => {
  const transactionId = String(
    req.query.transactionId || req.query.chargeUID || '',
  );
  const paymentLinkId = String(req.query.paymentLinkId || '');
  const orderNumber = String(req.query.orderNumber || '');
  const purpose = String(req.query.purpose || '');

  if (transactionId && purpose !== 'save_card') {
    await OrderService.confirmMamoFromReturn({
      transactionId,
      paymentLinkId,
      orderNumber,
    }).catch(err => {
      logger.warn('Mamo return confirmation warning', err);
    });
  }

  const queryParams = new URLSearchParams({
    status: String(req.query.status || 'captured'),
    ...(transactionId ? { transactionId } : {}),
    ...(paymentLinkId ? { paymentLinkId } : {}),
    ...(orderNumber ? { orderNumber } : {}),
    ...(purpose ? { purpose } : {}),
  });
  res.redirect(`closete://mamo-return?${queryParams.toString()}`);
});

const mamoFailure = catchAsync(async (req: Request, res: Response) => {
  const paymentLinkId = String(req.query.paymentLinkId || '');
  const orderNumber = String(req.query.orderNumber || '');
  const purpose = String(req.query.purpose || '');
  if (paymentLinkId && purpose !== 'save_card') {
    await OrderService.handlePaymentFailed(paymentLinkId).catch(() => undefined);
  }
  const queryParams = new URLSearchParams({
    status: String(req.query.status || 'failed'),
    ...(paymentLinkId ? { paymentLinkId } : {}),
    ...(orderNumber ? { orderNumber } : {}),
    ...(purpose ? { purpose } : {}),
  });
  res.redirect(`closete://mamo-failure?${queryParams.toString()}`);
});

const createOnboardingLink = catchAsync(async (req: Request, res: Response) => {
  const userId = (req.user as JwtPayload).id;
  const result = await ConnectService.registerMamoPayoutAccount(userId, {
    recipientType: req.body?.recipientType,
    firstName: req.body?.firstName,
    lastName: req.body?.lastName,
    businessName: req.body?.businessName,
    iban: String(req.body?.iban || ''),
  });
  res.status(StatusCodes.OK).json({ success: true, data: result });
});

const connectStatus = catchAsync(async (req: Request, res: Response) => {
  const result = await ConnectService.accountStatus((req.user as JwtPayload).id);
  res.status(StatusCodes.OK).json({ success: true, data: result });
});

const disconnectAccount = catchAsync(async (req: Request, res: Response) => {
  const result = await ConnectService.disconnectAccount((req.user as JwtPayload).id);
  res.status(StatusCodes.OK).json({ success: true, data: result });
});

export const PaymentController = {
  mamoWebhook,
  verifyMamoOrderPayment,
  mamoReturn,
  mamoFailure,
  createOnboardingLink,
  connectStatus,
  disconnectAccount,
};
