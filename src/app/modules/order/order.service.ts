import {
  buildConfirmedOrderFilter,
  orderHistorySortStages,
} from './order-history.util';
import mongoose from 'mongoose';
import { StatusCodes } from 'http-status-codes';
import { JwtPayload } from 'jsonwebtoken';
import config from '../../../config';
import {
  ORDER_OUTCOME,
  ORDER_STATUS,
  PAYMENT_STATUS,
  PAYOUT_STATUS,
} from '../../../enums/order';
import { USER_ROLES } from '../../../enums/user';
import { ISSUE_TYPE } from '../../../enums/issue';
import ApiError from '../../../errors/ApiError';
import {
  chargeMamoSavedCard,
  createMamoPaymentLink,
  createMamoPayout,
  createMamoRefund,
  deactivateMamoPaymentLink,
  retrieveMamoPayment,
  retrieveMamoPaymentLink,
} from '../../../integrations/mamo';
import { logger } from '../../../shared/logger';
import QueryBuilder, { normalizePagination } from '../../builder/QueryBuilder';
import { Product } from '../product/product.model';
import { invalidateProductCaches } from '../product/product-state-sync';
import {
  ORDER_STATUS_TRANSITIONS,
  REFUND_TRIGGER_STATUSES,
} from './order.constant';
import { IDeliveryDetails } from './order.interface';
import { Order } from './order.model';
import { User } from '../user/user.model';
import { ConnectService } from '../payment/connect.service';
import { PaymentMethodService } from '../payment-method/payment-method.service';
import { Issue } from '../issue/issue.model';
import { buildOrderDetails } from './order.presenter';
import { NotificationEvent } from '../notification/notification.event';
import { synchronizeProductStatusMutation } from '../product/product-state-sync';
import { UserPenaltyService } from '../user/user-penalty.service';
import { withOrderWorkflowLock } from './order-workflow-lock';
import { assertIssueStage, isOperationalOutcome } from '../issue/issue-workflow';

const AUTHENTICATION_FAILURE_OUTCOMES = new Set<ORDER_OUTCOME>([
  ORDER_OUTCOME.AUTHENTICATION_FAILED,
  ORDER_OUTCOME.COUNTERFEIT,
]);
const DELIVERY_REJECTION_OUTCOMES = new Set<ORDER_OUTCOME>([
  ORDER_OUTCOME.NOT_AS_DESCRIBED,
  ORDER_OUTCOME.CONDITION_DIFFERS,
  ORDER_OUTCOME.BUYER_CHANGED_MIND,
  ORDER_OUTCOME.OTHERS,
]);

export const refundAmountForOutcome = (
  order: { price: number; sellerPayout: number },
  outcome: ORDER_OUTCOME,
) => order.price;

const generateOrderNumber = () => {
  const random = Math.floor(100 + Math.random() * 900);
  return `CLT-${Date.now().toString().slice(-8)}${random}`;
};

const syncBuyerProfileFromDelivery = async (
  buyerId?: string,
  deliveryDetails?: IDeliveryDetails,
) => {
  if (!buyerId || !deliveryDetails) return;
  const buyerUpdate: Record<string, any> = {};
  if (
    deliveryDetails.phone &&
    typeof deliveryDetails.phone === 'string' &&
    deliveryDetails.phone.trim().length > 0
  ) {
    buyerUpdate.phone = deliveryDetails.phone.trim();
    buyerUpdate.contact = deliveryDetails.phone.trim();
  }
  const buyerLocation = deliveryDetails.location || deliveryDetails.city;
  if (
    buyerLocation &&
    typeof buyerLocation === 'string' &&
    buyerLocation.trim().length > 0
  ) {
    buyerUpdate.location = buyerLocation.trim();
  }
  if (
    deliveryDetails.country &&
    typeof deliveryDetails.country === 'string' &&
    deliveryDetails.country.trim().length > 0
  ) {
    buyerUpdate.country = deliveryDetails.country.trim();
  }
  if (
    deliveryDetails.address &&
    typeof deliveryDetails.address === 'string' &&
    deliveryDetails.address.trim().length > 0
  ) {
    buyerUpdate.address = deliveryDetails.address.trim();
  }
  if (
    deliveryDetails.name &&
    typeof deliveryDetails.name === 'string' &&
    deliveryDetails.name.trim().length > 0
  ) {
    buyerUpdate.name = deliveryDetails.name.trim();
  }
  if (Object.keys(buyerUpdate).length > 0) {
    await User.findByIdAndUpdate(buyerId, { $set: buyerUpdate }).catch(
      () => undefined,
    );
  }
};

const createOrderPaymentLink = async (params: {
  orderNumber: string;
  productId: string;
  productName?: string;
  price: number;
  buyerId: string;
  buyerName?: string;
  buyerEmail?: string;
}) => {
  const nameParts = (params.buyerName || '').trim().split(/\s+/);
  const returnBase = `${config.mamo.publicUrl}/api/v1/payment/mamo`;
  return createMamoPaymentLink({
    title: `Order ${params.orderNumber}`,
    description: params.productName ? `Closete: ${params.productName}` : undefined,
    amount: params.price,
    currency: config.mamo.currency,
    returnUrl: `${returnBase}/return?orderNumber=${encodeURIComponent(params.orderNumber)}`,
    failureReturnUrl: `${returnBase}/failure?orderNumber=${encodeURIComponent(params.orderNumber)}`,
    externalId: params.orderNumber,
    customData: {
      orderNumber: params.orderNumber,
      productId: params.productId,
      buyerId: params.buyerId,
    },
    email: params.buyerEmail,
    firstName: nameParts[0] || undefined,
    lastName: nameParts.slice(1).join(' ') || undefined,
  });
};

const checkoutOrder = async (
  productId: string,
  buyerId: string,
  deliveryDetails: IDeliveryDetails,
  note?: string,
  savedCardId?: string,
) => {
  const product = await Product.findById(productId);
  if (!product) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'Product not found');
  }

  if (product.seller.toString() === buyerId) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      'You cannot buy your own listing',
    );
  }

  const now = new Date();

  // 1. If product is reserved but reservation window has passed, auto-release it
  if (
    product.status === 'reserved' &&
    product.reservationExpiresAt &&
    new Date(product.reservationExpiresAt) <= now
  ) {
    await Order.updateMany(
      {
        product: product._id,
        status: ORDER_STATUS.PENDING_PAYMENT,
      },
      {
        $set: { status: ORDER_STATUS.CANCELLED },
        $push: {
          statusHistory: {
            status: ORDER_STATUS.CANCELLED,
            note: 'Reservation expired; released for new checkout',
            changedAt: now,
          },
        },
      },
    );
    product.status = 'live';
    product.buyer = undefined;
    product.reservationExpiresAt = undefined;
    await synchronizeProductStatusMutation(
      Product.findByIdAndUpdate(
        product._id,
        {
          $set: { status: 'live' },
          $unset: { buyer: 1, reservationExpiresAt: 1 },
        },
        { new: true },
      ),
      { productId: product._id.toString(), status: 'live' },
    );
  }

  // 2. If product is currently reserved:
  if (product.status === 'reserved') {
    // If reserved by the SAME buyer -> Re-entrant checkout! Reuse/refresh existing pending order
    if (product.buyer?.toString() === buyerId) {
      const existingOrder = await Order.findOne({
        product: product._id,
        buyer: buyerId,
        status: ORDER_STATUS.PENDING_PAYMENT,
      }).sort({ createdAt: -1 });

      if (existingOrder) {
        let existingLink: Awaited<ReturnType<typeof retrieveMamoPaymentLink>> | undefined;
        if (
          existingOrder.payment?.provider === 'mamo' &&
          existingOrder.payment?.paymentIntentId
        ) {
          try {
            existingLink = await retrieveMamoPaymentLink(
              existingOrder.payment.paymentIntentId,
            );
          } catch (e) {
            logger.warn('Failed to retrieve existing Mamo payment link for re-entrant checkout', e);
          }
        }

        const newExpiry = new Date(Date.now() + 15 * 60 * 1000);

        if (existingLink && existingLink.active && existingLink.payment_url) {
          await Product.findByIdAndUpdate(product._id, {
            $set: { reservationExpiresAt: newExpiry },
          });

          if (deliveryDetails) {
            existingOrder.deliveryDetails = deliveryDetails;
          }
          if (note !== undefined) {
            existingOrder.note = note.trim();
          }
          await existingOrder.save();

          await syncBuyerProfileFromDelivery(buyerId, deliveryDetails);

          return {
            order: existingOrder,
            paymentUrl: existingLink.payment_url,
            paymentLinkId: existingLink.id,
          };
        }

        const buyer = await User.findById(buyerId).select('name email');
        const refreshedLink = await createOrderPaymentLink({
          orderNumber: existingOrder.orderNumber,
          productId: String(product._id),
          productName: product.name,
          price: product.price,
          buyerId,
          buyerName: buyer?.name,
          buyerEmail: buyer?.email,
        });

        existingOrder.payment = {
          provider: 'mamo',
          paymentIntentId: refreshedLink.id,
          paymentUrl: refreshedLink.payment_url,
          status: PAYMENT_STATUS.PENDING,
        };
        if (deliveryDetails) {
          existingOrder.deliveryDetails = deliveryDetails;
        }
        if (note !== undefined) {
          existingOrder.note = note.trim();
        }
        await existingOrder.save();

        await Product.findByIdAndUpdate(product._id, {
          $set: { reservationExpiresAt: newExpiry },
        });

        await syncBuyerProfileFromDelivery(buyerId, deliveryDetails);

        return {
          order: existingOrder,
          paymentUrl: refreshedLink.payment_url,
          paymentLinkId: refreshedLink.id,
        };
      }
    }

    // Reserved by a DIFFERENT buyer
    throw new ApiError(StatusCodes.CONFLICT, 'This item is being purchased');
  }

  // 3. Only live listings can start a new order.
  if (product.status !== 'live') {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      'This item is no longer available',
    );
  }

  const platformFee = Number(
    ((product.price * config.platform.feePercentage) / 100).toFixed(2),
  );
  const sellerPayout = Number((product.price - platformFee).toFixed(2));
  const orderNumber = generateOrderNumber();

  const reservationExpiresAt = new Date(Date.now() + 15 * 60 * 1000);
  const reservedProduct = await synchronizeProductStatusMutation(
    Product.findOneAndUpdate(
      {
        _id: product._id,
        status: 'live',
      },
      {
        $set: {
          status: 'reserved',
          buyer: buyerId,
          reservationExpiresAt,
        },
      },
      { new: true },
    ),
    { productId: product._id.toString(), status: 'reserved' },
  );
  if (!reservedProduct) {
    throw new ApiError(StatusCodes.CONFLICT, 'This item is being purchased');
  }

  let paymentLink: Awaited<ReturnType<typeof createMamoPaymentLink>> | undefined;
  try {
    const buyer = await User.findById(buyerId).select('name email +savedCards');
    const verifiedSavedCard =
      savedCardId &&
      (buyer?.savedCards ?? []).find(c => c.id === savedCardId);

    if (verifiedSavedCard) {
      try {
        const directCharge = await chargeMamoSavedCard({
          cardId: verifiedSavedCard.id,
          amount: product.price,
          currency: config.mamo.currency,
          idempotencyKey: `checkout-card:${orderNumber}:${verifiedSavedCard.id}`,
        });
        const chargeStatus = String(directCharge.status || '').toLowerCase();

        if (chargeStatus === 'captured') {
          const order = await Order.create({
            orderNumber,
            product: product._id,
            buyer: buyerId,
            seller: product.seller,
            price: product.price,
            platformFee,
            sellerPayout,
            note: note?.trim(),
            deliveryDetails,
            payment: {
              provider: 'mamo',
              paymentIntentId: directCharge.id,
              mamoPaymentId: directCharge.id,
              status: PAYMENT_STATUS.PAID,
            },
            payoutStatus: PAYOUT_STATUS.PENDING,
            status: ORDER_STATUS.RESERVED,
            statusHistory: [
              { status: ORDER_STATUS.PENDING_PAYMENT, changedAt: new Date() },
              { status: ORDER_STATUS.RESERVED, changedAt: new Date() },
            ],
          });

          await synchronizeProductStatusMutation(
            Product.findByIdAndUpdate(
              product._id,
              {
                $set: { status: 'reserved', buyer: buyerId },
                $unset: { reservationExpiresAt: 1 },
              },
              { new: true },
            ),
            { productId: product._id.toString(), status: 'reserved' },
          );
          await syncBuyerProfileFromDelivery(buyerId, deliveryDetails);
          void NotificationEvent.paymentSucceeded(order);
          void ConnectService.notifyPayoutRequiredForReservation(
            order.seller.toString(),
            order._id.toString(),
          );
          void NotificationEvent.wishlistAvailabilityChanged(
            order.product.toString(),
            false,
            order._id.toString(),
            [order.buyer.toString(), order.seller.toString()],
          );

          return {
            order,
            paymentStatus: 'captured',
            paymentId: directCharge.id,
          };
        }

        if (
          chargeStatus === 'confirmation_required' &&
          directCharge.redirect_url
        ) {
          const order = await Order.create({
            orderNumber,
            product: product._id,
            buyer: buyerId,
            seller: product.seller,
            price: product.price,
            platformFee,
            sellerPayout,
            note: note?.trim(),
            deliveryDetails,
            payment: {
              provider: 'mamo',
              paymentIntentId: directCharge.id,
              mamoPaymentId: directCharge.id,
              paymentUrl: directCharge.redirect_url,
              status: PAYMENT_STATUS.PENDING,
            },
            payoutStatus: PAYOUT_STATUS.PENDING,
            status: ORDER_STATUS.PENDING_PAYMENT,
            statusHistory: [
              { status: ORDER_STATUS.PENDING_PAYMENT, changedAt: new Date() },
            ],
          });

          await syncBuyerProfileFromDelivery(buyerId, deliveryDetails);

          return {
            order,
            paymentUrl: directCharge.redirect_url,
            paymentLinkId: directCharge.id,
          };
        }
      } catch (err) {
        logger.warn('Direct saved card charge failed, falling back to Mamo payment link', err);
      }
    }

    paymentLink = await createOrderPaymentLink({
      orderNumber,
      productId: String(product._id),
      productName: product.name,
      price: product.price,
      buyerId,
      buyerName: buyer?.name,
      buyerEmail: buyer?.email,
    });

    const order = await Order.create({
      orderNumber,
      product: product._id,
      buyer: buyerId,
      seller: product.seller,
      price: product.price,
      platformFee,
      sellerPayout,
      note: note?.trim(),
      deliveryDetails,
      payment: {
        provider: 'mamo',
        paymentIntentId: paymentLink.id,
        paymentUrl: paymentLink.payment_url,
        status: PAYMENT_STATUS.PENDING,
      },
      payoutStatus: PAYOUT_STATUS.PENDING,
      status: ORDER_STATUS.PENDING_PAYMENT,
      statusHistory: [
        { status: ORDER_STATUS.PENDING_PAYMENT, changedAt: new Date() },
      ],
    });

    await syncBuyerProfileFromDelivery(buyerId, deliveryDetails);

    return {
      order,
      paymentUrl: paymentLink.payment_url,
      paymentLinkId: paymentLink.id,
    };
  } catch (error) {
    if (paymentLink) {
      await deactivateMamoPaymentLink(paymentLink.id).catch(() => undefined);
    }
    await synchronizeProductStatusMutation(
      Product.findOneAndUpdate(
        { _id: product._id, buyer: buyerId, reservationExpiresAt },
        {
          $set: { status: 'live' },
          $unset: { buyer: 1, reservationExpiresAt: 1 },
        },
      ),
      { productId: product._id.toString(), status: 'live' },
    );
    throw error;
  }
};

type SuccessfulPayment = {
  id: string;
  amountReceived: number;
  currency: string;
  metadata: Record<string, string>;
};

export const paymentMatchesOrder = (
  payment: SuccessfulPayment,
  order: {
    price: number;
    orderNumber: string;
    productId: string;
    buyerId: string;
  },
  currency: string,
) =>
  payment.amountReceived === Math.round(order.price * 100) &&
  payment.currency.toLowerCase() === currency.toLowerCase() &&
  payment.metadata.orderNumber === order.orderNumber &&
  payment.metadata.productId === order.productId &&
  payment.metadata.buyerId === order.buyerId;

const handlePaymentSucceeded = async (payment: SuccessfulPayment) => {
  const paymentIntentId = payment.id;
  const expectedOrder = await Order.findOne({
    'payment.paymentIntentId': paymentIntentId,
  });
  if (!expectedOrder) return;

  const validPayment = paymentMatchesOrder(
    payment,
    {
      price: expectedOrder.price,
      orderNumber: expectedOrder.orderNumber,
      productId: expectedOrder.product.toString(),
      buyerId: expectedOrder.buyer.toString(),
    },
    config.mamo.currency,
  );
  if (!validPayment) {
    await createMamoRefund(paymentIntentId).catch(() => undefined);
    await Order.findByIdAndUpdate(expectedOrder._id, {
      $set: {
        'payment.status': PAYMENT_STATUS.REFUNDED,
        status: ORDER_STATUS.CANCELLED,
      },
    });
    await synchronizeProductStatusMutation(
      Product.findOneAndUpdate(
        { _id: expectedOrder.product, buyer: expectedOrder.buyer },
        {
          $set: { status: 'live' },
          $unset: { buyer: 1, reservationExpiresAt: 1 },
        },
      ),
      { productId: expectedOrder.product.toString(), status: 'live' },
    );
    void NotificationEvent.orderStatusChanged(
      expectedOrder,
      ORDER_STATUS.CANCELLED,
    );
    void NotificationEvent.wishlistAvailabilityChanged(
      expectedOrder.product.toString(),
      true,
      `${expectedOrder._id.toString()}:invalid-payment`,
    );
    return;
  }

  const order = await Order.findOneAndUpdate(
    {
      'payment.paymentIntentId': paymentIntentId,
      'payment.status': PAYMENT_STATUS.PENDING,
      status: ORDER_STATUS.PENDING_PAYMENT,
    },
    {
      $set: {
        'payment.status': PAYMENT_STATUS.PAID,
        status: ORDER_STATUS.RESERVED,
      },
      $push: {
        statusHistory: {
          status: ORDER_STATUS.RESERVED,
          changedAt: new Date(),
        },
      },
    },
    { new: true },
  );
  if (!order) {
    const staleOrder = await Order.findOne({
      'payment.paymentIntentId': paymentIntentId,
      status: { $in: [ORDER_STATUS.CANCELLED] },
    });
    if (staleOrder) {
      await createMamoRefund(paymentIntentId).catch(() => undefined);
      const refundedOrder = await Order.findOneAndUpdate(
        {
          _id: staleOrder._id,
          status: { $in: [ORDER_STATUS.CANCELLED] },
        },
        {
          $set: {
            'payment.status': PAYMENT_STATUS.REFUNDED,
            status: ORDER_STATUS.CANCELLED,
          },
          $push: {
            statusHistory: {
              status: ORDER_STATUS.CANCELLED,
              note: 'Late payment was automatically refunded',
              changedAt: new Date(),
            },
          },
        },
        { new: true },
      );
      if (refundedOrder) {
        void NotificationEvent.orderStatusChanged(
          refundedOrder,
          ORDER_STATUS.CANCELLED,
        );
      }
    }
    return;
  }

  await synchronizeProductStatusMutation(
    Product.findByIdAndUpdate(order.product, {
      $set: { status: 'reserved', buyer: order.buyer },
      $unset: { reservationExpiresAt: 1 },
    }),
    { productId: order.product.toString(), status: 'reserved' },
  );
  void NotificationEvent.paymentSucceeded(order);
  void ConnectService.notifyPayoutRequiredForReservation(
    order.seller.toString(), order._id.toString(),
  );
  void NotificationEvent.wishlistAvailabilityChanged(
    order.product.toString(),
    false,
    order._id.toString(),
    [order.buyer.toString(), order.seller.toString()],
  );
};

const handlePaymentFailed = async (paymentIntentId: string) => {
  const order = await Order.findOne({
    'payment.paymentIntentId': paymentIntentId,
  });
  if (!order || order.payment.status === PAYMENT_STATUS.PAID) {
    return;
  }

  order.payment.status = PAYMENT_STATUS.FAILED;
  if (order.status === ORDER_STATUS.PENDING_PAYMENT) {
    order.status = ORDER_STATUS.CANCELLED;
    order.statusHistory.push({
      status: ORDER_STATUS.CANCELLED,
      note: 'Payment failed on Mamo Pay',
      changedAt: new Date(),
    });
  }
  await order.save();
  await synchronizeProductStatusMutation(
    Product.findOneAndUpdate(
      { _id: order.product, buyer: order.buyer, status: { $in: ['secured', 'reserved'] } },
      {
        $set: { status: 'live' },
        $unset: { buyer: 1, reservationExpiresAt: 1 },
      },
    ),
    { productId: order.product.toString(), status: 'live' },
  );
  void NotificationEvent.paymentFailed(order);
};

const reconcilePendingOrder = async (order: any) => {
  if (
    !order ||
    order.status !== ORDER_STATUS.PENDING_PAYMENT ||
    !order.payment?.mamoPaymentId
  ) {
    return order;
  }
  try {
    const confirmed = await confirmMamoFromReturn({
      transactionId: order.payment.mamoPaymentId,
      paymentLinkId: order.payment.paymentIntentId,
      orderNumber: order.orderNumber,
    });
    if (confirmed) {
      return await Order.findById(order._id)
        .populate('product')
        .populate('buyer', 'name email contact phone location country image avatar')
        .populate('seller', 'name email contact phone location country image avatar');
    }
  } catch (error) {
    logger.warn('Failed to auto-reconcile pending order with Mamo Pay', error);
  }
  return order;
};

type MamoSuccessfulPayment = {
  paymentId: string;
  paymentLinkId: string;
  amount: number;
  currency: string;
  externalId?: string;
  customData?: Record<string, string>;
};

const handleMamoPaymentSucceeded = async (payment: MamoSuccessfulPayment) => {
  const expectedOrder = await Order.findOne(
    payment.paymentLinkId
      ? { 'payment.paymentIntentId': payment.paymentLinkId }
      : payment.externalId
        ? { orderNumber: payment.externalId }
        : { _id: null },
  );
  if (!expectedOrder) return;

  const amountValid =
    Math.round(Number(payment.amount) * 100) ===
    Math.round(expectedOrder.price * 100);
  const currencyValid =
    payment.currency.toUpperCase() === config.mamo.currency.toUpperCase();

  if (!amountValid || !currencyValid) {
    if (payment.paymentId) {
      await createMamoRefund(payment.paymentId, payment.amount).catch(
        () => undefined,
      );
    }
    await Order.findByIdAndUpdate(expectedOrder._id, {
      $set: {
        'payment.status': PAYMENT_STATUS.REFUNDED,
        'payment.mamoPaymentId': payment.paymentId,
        status: ORDER_STATUS.CANCELLED,
      },
    });
    await synchronizeProductStatusMutation(
      Product.findOneAndUpdate(
        { _id: expectedOrder.product, buyer: expectedOrder.buyer },
        {
          $set: { status: 'live' },
          $unset: { buyer: 1, reservationExpiresAt: 1 },
        },
      ),
      { productId: expectedOrder.product.toString(), status: 'live' },
    );
    void NotificationEvent.orderStatusChanged(
      expectedOrder,
      ORDER_STATUS.CANCELLED,
    );
    return;
  }

  const order = await Order.findOneAndUpdate(
    {
      _id: expectedOrder._id,
      'payment.status': { $in: [PAYMENT_STATUS.PENDING, PAYMENT_STATUS.FAILED] },
      status: ORDER_STATUS.PENDING_PAYMENT,
    },
    {
      $set: {
        'payment.status': PAYMENT_STATUS.PAID,
        ...(payment.paymentId
          ? { 'payment.mamoPaymentId': payment.paymentId }
          : {}),
        status: ORDER_STATUS.RESERVED,
      },
      $push: {
        statusHistory: {
          status: ORDER_STATUS.RESERVED,
          changedAt: new Date(),
        },
      },
    },
    { new: true },
  );

  if (!order) {
    const staleOrder = await Order.findOne({
      _id: expectedOrder._id,
      status: ORDER_STATUS.CANCELLED,
    });
    if (staleOrder && payment.paymentId) {
      await createMamoRefund(payment.paymentId, payment.amount).catch(
        () => undefined,
      );
      await Order.findByIdAndUpdate(staleOrder._id, {
        $set: {
          'payment.status': PAYMENT_STATUS.REFUNDED,
          'payment.mamoPaymentId': payment.paymentId,
        },
      });
    }
    return;
  }

  await synchronizeProductStatusMutation(
    Product.findByIdAndUpdate(order.product, {
      $set: { status: 'reserved', buyer: order.buyer },
      $unset: { reservationExpiresAt: 1 },
    }),
    { productId: order.product.toString(), status: 'reserved' },
  );
  void NotificationEvent.paymentSucceeded(order);
  void ConnectService.notifyPayoutRequiredForReservation(
    order.seller.toString(),
    order._id.toString(),
  );
  void NotificationEvent.wishlistAvailabilityChanged(
    order.product.toString(),
    false,
    order._id.toString(),
    [order.buyer.toString(), order.seller.toString()],
  );
};

const confirmMamoFromReturn = async (params: {
  transactionId: string;
  paymentLinkId?: string;
  orderNumber?: string;
}) => {
  const mamoPayment = await retrieveMamoPayment(params.transactionId);
  if (String(mamoPayment.status || '').toLowerCase() !== 'captured') {
    return null;
  }
  await handleMamoPaymentSucceeded({
    paymentId: mamoPayment.id,
    paymentLinkId:
      String(mamoPayment.payment_link_id || params.paymentLinkId || ''),
    amount: Number(mamoPayment.amount ?? 0),
    currency: String(mamoPayment.amount_currency || config.mamo.currency),
    externalId:
      (mamoPayment.external_id ? String(mamoPayment.external_id) : undefined) ||
      params.orderNumber,
    customData: (mamoPayment.custom_data || {}) as Record<string, string>,
  });
  if (mamoPayment.payment_method?.card_id) {
    const paidOrder = await Order.findOne({
      'payment.mamoPaymentId': mamoPayment.id,
    }).select('buyer');
    if (paidOrder?.buyer) {
      await PaymentMethodService.saveCardFromMamoPayment(
        paidOrder.buyer.toString(),
        mamoPayment,
      ).catch(() => undefined);
    }
  }
  return mamoPayment;
};

const verifyMamoOrderPayment = async (
  orderId: string,
  userId: string,
  transactionId?: string,
) => {
  const order = await Order.findById(orderId);
  if (!order) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'Order not found');
  }
  if (order.buyer.toString() !== userId) {
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      "You don't have permission to verify this order",
    );
  }
  if (order.payment?.status === PAYMENT_STATUS.PAID) {
    return order;
  }

  const txId = transactionId || order.payment?.mamoPaymentId;
  if (txId) {
    await confirmMamoFromReturn({
      transactionId: txId,
      paymentLinkId: order.payment?.paymentIntentId,
      orderNumber: order.orderNumber,
    });
  }

  return await Order.findById(orderId)
    .populate('product')
    .populate('buyer', 'name email contact phone location country image avatar')
    .populate('seller', 'name email contact phone location country image avatar');
};

const confirmPayment = async (orderId: string, user: JwtPayload) => {
  const order = await Order.findById(orderId);
  if (!order) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'Order not found');
  }

  const buyerId = order.buyer?._id?.toString() ?? order.buyer?.toString();
  const isAdmin =
    user.role === USER_ROLES.ADMIN || user.role === USER_ROLES.SUPER_ADMIN;
  if (!isAdmin && buyerId !== user.id) {
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      "You don't have permission to confirm this order",
    );
  }

  if (
    order.status !== ORDER_STATUS.PENDING_PAYMENT &&
    order.payment?.status === PAYMENT_STATUS.PAID
  ) {
    return order;
  }

  if (!order.payment?.paymentIntentId) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      'No payment intent associated with this order',
    );
  }

  if (order.payment.mamoPaymentId) {
    await confirmMamoFromReturn({
      transactionId: order.payment.mamoPaymentId,
      paymentLinkId: order.payment.paymentIntentId,
      orderNumber: order.orderNumber,
    });
  }
  return await Order.findById(orderId)
    .populate('product')
    .populate('buyer', 'name email contact phone location country image avatar')
    .populate('seller', 'name email contact phone location country image avatar');
};

const toOrderListItem = (order: any) => {
  const prod = order.product || {};
  return {
    _id: order._id,
    orderNumber: order.orderNumber,
    status: order.status === 'secured' ? 'reserved' : order.status,
    price: order.price,
    outcome: order.outcome || null,
    note: order.note || null,
    cancellationReason: order.cancellationReason || order.note || null,
    product: {
      _id: prod._id,
      name: prod.name,
      brand: prod.brand,
      price: prod.price ?? order.price,
      images: prod.images || (prod.image ? [prod.image] : []),
      status: prod.status,
    },
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
  };
};

const getMyOrders = async (
  userId: string,
  role: 'buyer' | 'seller',
  query: Record<string, unknown>,
) => {
  const historyOwnerId = mongoose.isValidObjectId(userId)
    ? new mongoose.Types.ObjectId(userId)
    : userId;
  const owner = role === 'seller'
    ? { seller: historyOwnerId }
    : { buyer: historyOwnerId };
  // Reconcile successful wallet payments before hiding unfinished attempts.
  const pending = await Order.find({ ...owner, status: ORDER_STATUS.PENDING_PAYMENT })
    .sort({ createdAt: -1 }).limit(20).lean();
  for (const order of pending) await reconcilePendingOrder(order);
  const filter = buildConfirmedOrderFilter(owner);

  const { page, limit } = normalizePagination(query);
  const [orderedIds, total] = await Promise.all([
    Order.aggregate([
      { $match: filter },
      ...orderHistorySortStages(query),
    ]),
    Order.countDocuments(filter),
  ]);
  const ids = orderedIds.map(row => row._id);
  const unorderedResult = ids.length
    ? await Order.find({ _id: { $in: ids } })
        .select('_id orderNumber status price product payment outcome note cancellationReason createdAt updatedAt')
        .populate('product', '_id name brand price images image status')
        .lean()
    : [];
  const resultById = new Map(
    unorderedResult.map(order => [order._id.toString(), order]),
  );
  const result = ids
    .map(id => resultById.get(id.toString()))
    .filter(Boolean);
  const meta = { total, limit, page, totalPage: Math.ceil(total / limit) };

  return { result: (result || []).map(toOrderListItem), meta };
};

const getOrderById = async (orderId: string, user: JwtPayload) => {
  let order = await Order.findById(orderId)
    .populate('product')
    .populate('buyer', 'name email phone contact location country image avatar')
    .populate('seller', 'name email phone contact location country image avatar');

  if (!order) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'Order not found');
  }

  if (
    order.status === ORDER_STATUS.PENDING_PAYMENT &&
    order.payment?.paymentIntentId
  ) {
    const reconciled = await reconcilePendingOrder(order);
    if (reconciled) {
      order = reconciled;
    }
  }

  if (!order) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'Order not found');
  }

  const isAdmin =
    user.role === USER_ROLES.ADMIN || user.role === USER_ROLES.SUPER_ADMIN;
  const buyerId = order.buyer?._id?.toString() ?? order.buyer?.toString();
  const sellerId = order.seller?._id?.toString() ?? order.seller?.toString();
  const isParty =
    buyerId === user.id || sellerId === user.id;

  if (!isAdmin && !isParty) {
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      "You don't have permission to view this order",
    );
  }

  const productId =
    order.product?._id?.toString() ?? order.product?.toString() ?? null;
  const latestIssue = productId
    ? await Issue.findOne({ product: productId })
        .sort({ createdAt: -1 })
        .lean()
    : null;

  return buildOrderDetails({
    order,
    openIssue: latestIssue,
    viewer: { id: user.id, role: user.role },
    currency: config.mamo.currency.toUpperCase(),
  });
};

type IOrderSchedulePayload = {
  pickupWindow?: { start: string; end: string };
  estimatedDeliveryAt?: string;
  note?: string;
};

const updateOrderSchedule = async (
  orderId: string,
  payload: IOrderSchedulePayload,
  user: JwtPayload,
) => {
  if (
    user.role !== USER_ROLES.ADMIN &&
    user.role !== USER_ROLES.SUPER_ADMIN
  ) {
    throw new ApiError(StatusCodes.FORBIDDEN, 'Admin access is required');
  }

  const order = await Order.findById(orderId);
  if (!order) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'Order not found');
  }
  if (
    order.status === ORDER_STATUS.CANCELLED ||
    order.status === ORDER_STATUS.DELIVERED
  ) {
    throw new ApiError(
      StatusCodes.CONFLICT,
      'A terminal order schedule cannot be changed',
    );
  }

  const pickupWindow = payload.pickupWindow
    ? {
        start: new Date(payload.pickupWindow.start),
        end: new Date(payload.pickupWindow.end),
      }
    : undefined;
  const estimatedDeliveryAt = payload.estimatedDeliveryAt
    ? new Date(payload.estimatedDeliveryAt)
    : undefined;

  if (
    pickupWindow &&
    (!Number.isFinite(pickupWindow.start.getTime()) ||
      !Number.isFinite(pickupWindow.end.getTime()) ||
      pickupWindow.end <= pickupWindow.start)
  ) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Invalid pickup window');
  }
  if (
    estimatedDeliveryAt &&
    !Number.isFinite(estimatedDeliveryAt.getTime())
  ) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      'Invalid estimated delivery date',
    );
  }

  const pickupEnd = pickupWindow?.end ?? order.pickupWindow?.end;
  const deliveryAt = estimatedDeliveryAt ?? order.estimatedDeliveryAt;
  if (
    deliveryAt &&
    pickupEnd &&
    deliveryAt < pickupEnd
  ) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      'Estimated delivery must be after the pickup window',
    );
  }

  const updatedOrder = await Order.findByIdAndUpdate(
    orderId,
    {
      $set: {
        ...(pickupWindow ? { pickupWindow } : {}),
        ...(estimatedDeliveryAt ? { estimatedDeliveryAt } : {}),
        ...(payload.note !== undefined ? { note: payload.note.trim() } : {}),
      },
    },
    { new: true },
  );
  if (updatedOrder) {
    void NotificationEvent.orderScheduleUpdated(
      updatedOrder,
      (updatedOrder.get('updatedAt') as Date).getTime().toString(),
    );
  }

  return getOrderById(orderId, user);
};

const getAllOrdersForAdmin = async (query: Record<string, unknown>) => {
  const filterQuery: Record<string, unknown> = { ...query };
  if (!filterQuery.status) {
    filterQuery.status = {
      // Admin order history includes cancelled orders; only abandoned unpaid
      // payment attempts stay out of the dashboard.
      $nin: [ORDER_STATUS.PENDING_PAYMENT],
    };
  }

  const orderQuery = new QueryBuilder(Order.find(), filterQuery)
    .filter()
    .sort()
    .paginate();

  const [rawResult, meta] = await Promise.all([
    orderQuery.modelQuery
      .populate('product')
      .populate('activeIssue', 'reason issueType outcome resolved')
      .populate('buyer', 'name email contact location phone')
      .populate('seller', 'name email contact location phone +mamoRecipientId verified')
      .lean(),
    orderQuery.getPaginationInfo(),
  ]);

  const result = rawResult.map((order: any) => {
    delete order.workflowLease;
    if (order.seller && typeof order.seller === 'object') {
      const hasRecipient = Boolean(order.seller.mamoRecipientId);
      delete order.seller.mamoRecipientId;
      order.seller.payoutsEnabled = hasRecipient;
    }
    return order;
  });

  return { result, meta };
};

const resolvePolicyOutcome = (
  currentStatus: ORDER_STATUS,
  targetStatus: ORDER_STATUS,
  requestedOutcome?: ORDER_OUTCOME,
) => {
  if (targetStatus !== ORDER_STATUS.CANCELLED) {
    return undefined;
  }

  if (requestedOutcome) {
    return requestedOutcome;
  }

  if (
    currentStatus === ORDER_STATUS.COLLECTED ||
    currentStatus === ORDER_STATUS.VERIFICATION
  ) {
    return ORDER_OUTCOME.AUTHENTICATION_FAILED;
  }

  if (currentStatus === ORDER_STATUS.DISPATCHED) {
    return ORDER_OUTCOME.BUYER_CHANGED_MIND;
  }

  return ORDER_OUTCOME.OTHERS;
};


const refundOrderPayment = async (
  order: InstanceType<typeof Order>,
  refundAmount: number,
) => {
  if (order.payoutTransferId && order.payoutStatus === PAYOUT_STATUS.PAID) {
    order.payoutStatus = PAYOUT_STATUS.REVERSED;
  }

  if (order.payment.status === PAYMENT_STATUS.PAID && order.payment.mamoPaymentId) {
    await createMamoRefund(order.payment.mamoPaymentId, refundAmount);
    order.payment.status = PAYMENT_STATUS.REFUNDED;
  }

  order.refundAmount = refundAmount;
  order.handlingFeeCharged = Number(
    Math.max(0, order.price - refundAmount).toFixed(2),
  );
};

const applyOutcomePenalty = async (
  order: InstanceType<typeof Order>,
  outcome: ORDER_OUTCOME,
) => {
  if (
    AUTHENTICATION_FAILURE_OUTCOMES.has(outcome) ||
    outcome === ORDER_OUTCOME.NOT_AS_DESCRIBED ||
    outcome === ORDER_OUTCOME.CONDITION_DIFFERS
  ) {
    await UserPenaltyService.recordSellerOffence(
      order.seller.toString(),
      outcome,
      order._id.toString(),
    );
  } else if (outcome === ORDER_OUTCOME.BUYER_CHANGED_MIND) {
    await UserPenaltyService.recordUnjustifiedBuyerRejection(
      order.buyer.toString(),
    );
  }
};

const updateOrderStatusWithinWorkflow = async (
  orderId: string,
  targetStatus: ORDER_STATUS,
  note: string | undefined,
  adminId: string,
  requestedOutcome?: ORDER_OUTCOME,
  createPolicyIssue = true,
) => {
  const order = await Order.findById(orderId);
  if (!order) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'Order not found');
  }

  if ((order.status as any) === 'secured') {
    order.status = ORDER_STATUS.RESERVED;
  }
  if ((targetStatus as any) === 'secured') {
    targetStatus = ORDER_STATUS.RESERVED;
  }

  const allowedTransitions = ORDER_STATUS_TRANSITIONS[order.status] || [];
  if (!allowedTransitions.includes(targetStatus)) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      `Cannot move order from "${order.status}" to "${targetStatus}"`,
    );
  }

  const outcome = resolvePolicyOutcome(
    order.status,
    targetStatus,
    requestedOutcome,
  );

  if (outcome) {
    if (isOperationalOutcome(outcome) && outcome !== ORDER_OUTCOME.CONDITION_DIFFERS) {
      throw new ApiError(400, 'Unavailable issues do not refund or cancel an order.');
    }
    assertIssueStage(order.status, outcome);
  }



  if (outcome) {
    if (outcome === ORDER_OUTCOME.CONDITION_DIFFERS) {
      order.conditionNote = note;
    }
    order.returnStatus = [ORDER_STATUS.RESERVED].includes(order.status)
      ? 'with_seller' : 'awaiting_return';
    await refundOrderPayment(
      order,
      refundAmountForOutcome(order, outcome),
    );
    order.outcome = outcome;
    if (
      outcome === ORDER_OUTCOME.AUTHENTICATION_FAILED ||
      outcome === ORDER_OUTCOME.COUNTERFEIT ||
      outcome === ORDER_OUTCOME.NOT_AS_DESCRIBED ||
      outcome === ORDER_OUTCOME.CONDITION_DIFFERS
    ) {
      order.returnShippingPayer = 'seller';
    }
    const rejectProduct = [
      ORDER_OUTCOME.AUTHENTICATION_FAILED,
      ORDER_OUTCOME.COUNTERFEIT,
      ORDER_OUTCOME.NOT_AS_DESCRIBED,
      ORDER_OUTCOME.CONDITION_DIFFERS,
    ].includes(outcome);
    await synchronizeProductStatusMutation(
      Product.findByIdAndUpdate(order.product, {
        $set: { status: rejectProduct ? 'rejected' : 'live' },
        $unset: { buyer: 1, reservationExpiresAt: 1 },
      }),
      { productId: order.product.toString(), status: rejectProduct ? 'rejected' : 'live' },
    );
  } else if (REFUND_TRIGGER_STATUSES.includes(targetStatus)) {
    if (order.payment.status === PAYMENT_STATUS.PAID) {
      if (order.payment.mamoPaymentId) {
        await createMamoRefund(order.payment.mamoPaymentId);
      }
      order.payment.status = PAYMENT_STATUS.REFUNDED;
    }
    await synchronizeProductStatusMutation(
      Product.findByIdAndUpdate(order.product, {
        $set: { status: 'live' },
        $unset: { buyer: 1, reservationExpiresAt: 1 },
      }),
      { productId: order.product.toString(), status: 'live' },
    );
  }

  if (
    targetStatus === ORDER_STATUS.DELIVERED
  ) {
    await synchronizeProductStatusMutation(
      Product.findByIdAndUpdate(order.product, { $set: { status: 'sold' } }),
      { productId: order.product.toString(), status: 'sold' },
    );
  }

  order.status = targetStatus;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  order.statusHistory.push({
    status: targetStatus,
    note,
    changedAt: new Date(),
    changedBy: adminId,
  } as any);

  await order.save();
  invalidateProductCaches(order.product.toString());
  if (outcome) {
    if (createPolicyIssue) {
      await Issue.findOneAndUpdate(
        { product: order.product, resolved: false },
        {
          $setOnInsert: {
            order: order._id,
            orderNumber: order.orderNumber,
            product: order.product,
            buyer: order.buyer,
            seller: order.seller,
            issueType: AUTHENTICATION_FAILURE_OUTCOMES.has(outcome)
              ? ISSUE_TYPE.VERIFICATION_FAILED
              : ISSUE_TYPE.BUYER_REFUSED,
            outcome,
            reason: note?.trim() || outcome.replace(/_/g, ' '),
            admin: adminId,
            resolved: true,
          },
        },
        { upsert: true },
      );
    }
    if (AUTHENTICATION_FAILURE_OUTCOMES.has(outcome)) await applyOutcomePenalty(order, outcome);
    if (AUTHENTICATION_FAILURE_OUTCOMES.has(outcome)) {
      await NotificationEvent.authenticationFailed(
        order,
        outcome as
          | ORDER_OUTCOME.AUTHENTICATION_FAILED
          | ORDER_OUTCOME.COUNTERFEIT,
      );
    } else if ([ORDER_OUTCOME.BUYER_CANCELLED, ORDER_OUTCOME.SELLER_CANCELLED].includes(outcome)) {
      await NotificationEvent.orderCancellation(order, outcome);
    } else {
      await NotificationEvent.deliveryRejected(
        order,
        outcome as
          | ORDER_OUTCOME.NOT_AS_DESCRIBED
          | ORDER_OUTCOME.CONDITION_DIFFERS
          | ORDER_OUTCOME.BUYER_CHANGED_MIND
          | ORDER_OUTCOME.OTHERS,
      );
    }
  } else {
    await NotificationEvent.orderStatusChanged(order, targetStatus);
  }
  return order;
};

const updateOrderStatus = async (
  orderId: string, targetStatus: ORDER_STATUS, note: string | undefined,
  adminId: string, requestedOutcome?: ORDER_OUTCOME, createPolicyIssue = true,
) => withOrderWorkflowLock(orderId, async () => {
  const issue = await Issue.exists({ order: orderId, resolved: false });
  if (issue) throw new ApiError(409, 'Resolve the active issue using its available actions first.');
  if (targetStatus === ORDER_STATUS.DELIVERED) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      'Use the confirm-delivery action so delivery and seller payout are processed together',
    );
  }
  return updateOrderStatusWithinWorkflow(orderId, targetStatus, note, adminId, requestedOutcome, createPolicyIssue);
});

const confirmDeliveryAndPayout = async (orderId: string, adminId: string) =>
  withOrderWorkflowLock(orderId, async () => {
    const issue = await Issue.exists({ order: orderId, resolved: false });
    if (issue) {
      throw new ApiError(
        StatusCodes.CONFLICT,
        'Resolve the active issue before confirming delivery',
      );
    }

    const order = await Order.findById(orderId);
    if (!order) {
      throw new ApiError(StatusCodes.NOT_FOUND, 'Order not found');
    }

    // A repeated request after a successful confirmation is safe and does not
    // create another Mamo payout or duplicate notifications.
    if (
      order.status === ORDER_STATUS.DELIVERED &&
      order.payoutStatus === PAYOUT_STATUS.PAID
    ) {
      return order;
    }

    if (
      ![ORDER_STATUS.DISPATCHED].includes(
        order.status,
      )
    ) {
      throw new ApiError(
        StatusCodes.BAD_REQUEST,
        `Cannot confirm delivery while order is "${order.status}"`,
      );
    }
    if (order.payment.status !== PAYMENT_STATUS.PAID) {
      throw new ApiError(
        StatusCodes.CONFLICT,
        'The buyer payment is not settled; delivery cannot be confirmed',
      );
    }

    const seller = await User.findById(order.seller).select('+mamoRecipientId');
    if (!seller?.mamoRecipientId) {
      throw new ApiError(
        StatusCodes.CONFLICT,
        'Seller has not connected a Mamo Pay payout account (IBAN)',
      );
    }

    order.payoutStatus = PAYOUT_STATUS.PROCESSING;
    order.payoutFailureReason = undefined;
    await order.save();

    try {
      const payout = await createMamoPayout({
        amount: order.sellerPayout,
        reason: `Seller payout for order ${order.orderNumber}`,
        recipientId: seller.mamoRecipientId,
        idempotencyKey: `seller-payout:${order.orderNumber}`,
      });
      const transferId =
        payout.disbursements?.[0]?.id ||
        payout.disbursements?.[0]?.identifier ||
        payout.id ||
        `mamo-payout:${order.orderNumber}`;

      await synchronizeProductStatusMutation(
        Product.findByIdAndUpdate(order.product, { $set: { status: 'sold' } }),
        { productId: order.product.toString(), status: 'sold' },
      );

      order.payoutTransferId = transferId;
      order.payoutStatus = PAYOUT_STATUS.PAID;
      order.payoutFailureReason = undefined;
      order.status = ORDER_STATUS.DELIVERED;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      order.statusHistory.push({
        status: ORDER_STATUS.DELIVERED,
        note: 'Delivery confirmed; seller payout released automatically',
        changedAt: new Date(),
        changedBy: adminId,
      } as any);
      await order.save();
      invalidateProductCaches(order.product.toString());

      void NotificationEvent.orderStatusChanged(order, ORDER_STATUS.DELIVERED);
      void NotificationEvent.payoutPaid(order);
      return order;
    } catch (error) {
      // Keep the order in dispatch when payout cannot be completed. The admin
      // can safely retry the same confirmation after the payout issue is fixed.
      order.payoutStatus = PAYOUT_STATUS.FAILED;
      order.payoutFailureReason =
        error instanceof Error ? error.message : 'Mamo Pay payout failed';
      await order.save();
      const reason =
        error instanceof Error ? error.message : 'Mamo Pay payout failed';
      throw new ApiError(
        StatusCodes.BAD_REQUEST,
        `Delivery confirmation and payout could not be completed: ${reason}`,
      );
    }
  });

const paySeller = async (order: InstanceType<typeof Order>) => {
  if (order.payoutStatus === PAYOUT_STATUS.PAID) return order;
  if (order.status !== ORDER_STATUS.VERIFICATION) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      'Seller payout is only available after authentication passes',
    );
  }
  if (order.payment.status !== PAYMENT_STATUS.PAID) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'The buyer payment is not settled');
  }

  const seller = await User.findById(order.seller).select('+mamoRecipientId');
  if (!seller?.mamoRecipientId) {
    throw new ApiError(
      StatusCodes.CONFLICT,
      'Seller has not connected a Mamo Pay payout account (IBAN)',
    );
  }

  order.payoutStatus = PAYOUT_STATUS.PROCESSING;
  order.payoutFailureReason = undefined;
  await order.save();
  try {
    const payout = await createMamoPayout({
      amount: order.sellerPayout,
      reason: `Seller payout for order ${order.orderNumber}`,
      recipientId: seller.mamoRecipientId,
      idempotencyKey: `seller-payout:${order.orderNumber}`,
    });
    const transferId =
      payout.disbursements?.[0]?.id ||
      payout.disbursements?.[0]?.identifier ||
      payout.id ||
      `mamo-payout:${order.orderNumber}`;
    order.payoutTransferId = transferId;
    order.payoutStatus = PAYOUT_STATUS.PAID;
    await order.save();
    void NotificationEvent.payoutPaid(order);
    return order;
  } catch (error) {
    order.payoutStatus = PAYOUT_STATUS.FAILED;
    order.payoutFailureReason =
      error instanceof Error ? error.message : 'Mamo Pay payout failed';
    await order.save();
    const reason =
      error instanceof Error ? error.message : 'Mamo Pay payout failed';
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      `Seller payout could not be completed: ${reason}`,
    );
  }
};

const markPayoutPaid = async (orderId: string) => {
  const order = await Order.findById(orderId);
  if (!order) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'Order not found');
  }

  return paySeller(order);
};

const reportMissedCollection = async (orderId: string, adminId: string, note?: string) => {
  const { IssueService } = await import('../issue/issue.service');
  const issue = await IssueService.createIssue(undefined, orderId, ISSUE_TYPE.SELLER_UNAVAILABLE,
    ORDER_OUTCOME.SELLER_UNAVAILABLE, note || 'Seller unavailable for collection', adminId);
  return { issue, cancelled: false, order: await Order.findById(orderId) };
};
const cancelOrder = async (
  orderIdOrProductId: string,
  buyerId: string,
  options?: { onlyPending?: boolean },
) => {
  let order = mongoose.isValidObjectId(orderIdOrProductId)
    ? await Order.findById(orderIdOrProductId)
    : null;

  if (!order && mongoose.isValidObjectId(orderIdOrProductId)) {
    order = await Order.findOne({
      product: orderIdOrProductId,
      buyer: buyerId,
      status: ORDER_STATUS.PENDING_PAYMENT,
    }).sort({ createdAt: -1 });
  }

  if (!order) {
    if (mongoose.isValidObjectId(orderIdOrProductId)) {
      const reservedProduct = await synchronizeProductStatusMutation(
        Product.findOneAndUpdate(
          { _id: orderIdOrProductId, buyer: buyerId, status: 'reserved' },
          {
            $set: { status: 'live' },
            $unset: { buyer: 1, reservationExpiresAt: 1 },
          },
          { new: true },
        ),
        {
          productId: orderIdOrProductId.toString(),
          status: 'live',
        },
      );
      if (reservedProduct) {
        return { cancelled: true, message: 'Checkout reservation released' } as any;
      }
    }
    throw new ApiError(StatusCodes.NOT_FOUND, 'Order not found');
  }

  if (order.buyer.toString() !== buyerId) {
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      "You don't have permission to cancel this order",
    );
  }

  if (
    order.status !== ORDER_STATUS.RESERVED &&
    order.status !== ORDER_STATUS.PENDING_PAYMENT
  ) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      'Order can only be cancelled before collection',
    );
  }

  if (order.status === ORDER_STATUS.PENDING_PAYMENT) {
    const reconciled = await reconcilePendingOrder(order);
    if (reconciled && reconciled.status !== ORDER_STATUS.PENDING_PAYMENT) {
      throw new ApiError(
        StatusCodes.CONFLICT,
        'Payment has already been completed for this order',
      );
    }

    const cancelled = await Order.findOneAndUpdate(
      {
        _id: order._id,
        buyer: buyerId,
        status: ORDER_STATUS.PENDING_PAYMENT,
        'payment.status': PAYMENT_STATUS.PENDING,
      },
      {
        $set: { status: ORDER_STATUS.CANCELLED },
        $push: {
          statusHistory: {
            status: ORDER_STATUS.CANCELLED,
            changedAt: new Date(),
          },
        },
      },
      { new: true },
    );
    if (!cancelled) {
      throw new ApiError(
        StatusCodes.CONFLICT,
        'The payment state changed; refresh the order and try again',
      );
    }
    await deactivateMamoPaymentLink(cancelled.payment.paymentIntentId).catch(
      () => undefined,
    );
    await synchronizeProductStatusMutation(
      Product.findOneAndUpdate(
        { _id: cancelled.product, buyer: cancelled.buyer },
        {
          $set: { status: 'live' },
          $unset: { buyer: 1, reservationExpiresAt: 1 },
        },
      ),
      { productId: cancelled.product.toString(), status: 'live' },
    );
    return cancelled;
  }

  if (options?.onlyPending) {
    throw new ApiError(
      StatusCodes.CONFLICT,
      'Payment has already been completed for this order',
    );
  }

  return withOrderWorkflowLock(order._id.toString(), async () => {
    const active = await Issue.exists({ order: order._id, resolved: false });
    if (active) throw new ApiError(409, 'Please contact support to cancel an order with an open issue.');
    return updateOrderStatusWithinWorkflow(order._id.toString(), ORDER_STATUS.CANCELLED,
      'Buyer requested cancellation before collection', buyerId, ORDER_OUTCOME.BUYER_CANCELLED, false);
  });
};
const expirePendingOrders = async () => {
  const expired = await Order.find({
    status: ORDER_STATUS.PENDING_PAYMENT,
    createdAt: { $lte: new Date(Date.now() - 15 * 60 * 1000) },
  });

  for (const candidate of expired) {
    if (candidate.payment?.mamoPaymentId) {
      try {
        const confirmed = await confirmMamoFromReturn({
          transactionId: candidate.payment.mamoPaymentId,
          paymentLinkId: candidate.payment.paymentIntentId,
          orderNumber: candidate.orderNumber,
        });
        if (confirmed) {
          continue; // Paid and secured, do not cancel!
        }
      } catch (err) {
        logger.warn('Failed to verify Mamo payment before expiring order', err);
      }
    }

    const order = await Order.findOneAndUpdate(
      { _id: candidate._id, status: ORDER_STATUS.PENDING_PAYMENT },
      {
        $set: { status: ORDER_STATUS.CANCELLED },
        $push: {
          statusHistory: {
            status: ORDER_STATUS.CANCELLED,
            note: 'Payment window expired',
            changedAt: new Date(),
          },
        },
      },
      { new: true },
    );
    if (!order) continue;
    await deactivateMamoPaymentLink(order.payment.paymentIntentId).catch(
      () => undefined,
    );
    await synchronizeProductStatusMutation(
      Product.findOneAndUpdate(
        { _id: order.product, buyer: order.buyer },
        {
          $set: { status: 'live' },
          $unset: { buyer: 1, reservationExpiresAt: 1 },
        },
      ),
      { productId: order.product.toString(), status: 'live' },
    );
  }

  // Also clean up any orphaned reserved products where reservationExpiresAt has passed
  const expiredProducts = await Product.find({
    status: 'reserved',
    reservationExpiresAt: { $lte: new Date() },
  });
  for (const expProd of expiredProducts) {
    await synchronizeProductStatusMutation(
      Product.findByIdAndUpdate(
        expProd._id,
        {
          $set: { status: 'live' },
          $unset: { buyer: 1, reservationExpiresAt: 1 },
        },
        { new: true },
      ),
      { productId: expProd._id.toString(), status: 'live' },
    );
  }
};

export const OrderService = {
  checkoutOrder,
  handlePaymentSucceeded,
  handleMamoPaymentSucceeded,
  confirmMamoFromReturn,
  verifyMamoOrderPayment,
  handlePaymentFailed,
  confirmPayment,
  getMyOrders,
  getOrderById,
  updateOrderSchedule,
  getAllOrdersForAdmin,
  updateOrderStatus,
  updateOrderStatusWithinWorkflow,
  confirmDeliveryAndPayout,
  markPayoutPaid,
  reportMissedCollection,
  cancelOrder,
  expirePendingOrders,
};
