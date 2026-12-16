const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');
const { Types } = require('mongoose');
const nodemailer = require('nodemailer');

test.mock.method(nodemailer, 'createTransport', () => ({
  verify() {},
  sendMail: async () => ({}),
}));

const mamo = require('../dist/integrations/mamo');
const { User } = require('../dist/app/modules/user/user.model');
const { Product } = require('../dist/app/modules/product/product.model');
const { Order } = require('../dist/app/modules/order/order.model');
const { Notification } = require('../dist/app/modules/notification/notification.model');
const { NotificationEvent } = require('../dist/app/modules/notification/notification.event');
const { ConnectService } = require('../dist/app/modules/payment/connect.service');
const { PaymentMethodService } = require('../dist/app/modules/payment-method/payment-method.service');
const { OrderService } = require('../dist/app/modules/order/order.service');

test('verifyMamoWebhookSignature validates HMAC-SHA256 hex signatures safely', () => {
  const secret = 'whsec_test_secret_123';
  const payload = JSON.stringify({ id: 'PAY-1', status: 'captured' });
  const validSig = crypto
    .createHmac('sha256', secret)
    .update(payload)
    .digest('hex');

  assert.equal(mamo.verifyMamoWebhookSignature(payload, validSig, secret), true);
  assert.equal(
    mamo.verifyMamoWebhookSignature(Buffer.from(payload), validSig, secret),
    true,
  );
  assert.equal(mamo.verifyMamoWebhookSignature(payload, 'bad_sig', secret), false);
  assert.equal(mamo.verifyMamoWebhookSignature(payload, undefined, secret), false);
  assert.equal(mamo.verifyMamoWebhookSignature(payload, validSig, ''), false);
});

test('PaymentMethodService creates 0-AED verification link and confirms CARD token', async t => {
  const userId = new Types.ObjectId().toString();
  const savedCards = [];
  const userDoc = {
    _id: userId,
    name: 'Bayzid Test',
    email: 'bayzid@example.com',
    status: 'active',
    verified: true,
    savedCards,
  };

  t.mock.method(User, 'findById', () => ({
    select: async () => userDoc,
  }));
  t.mock.method(User, 'findByIdAndUpdate', async (_id, update) => {
    if (update.$pull?.savedCards?.id) {
      const idx = savedCards.findIndex(c => c.id === update.$pull.savedCards.id);
      if (idx !== -1) savedCards.splice(idx, 1);
    }
    if (update.$push?.savedCards) {
      savedCards.push(update.$push.savedCards);
    }
    return userDoc;
  });

  let capturedLinkArgs;
  t.mock.method(mamo, 'createMamoPaymentLink', async args => {
    capturedLinkArgs = args;
    return {
      id: 'MB-LINK-SAVE1',
      payment_url: 'https://sandbox.dev.business.mamopay.com/pay/save-1',
      status: 'active',
      active: true,
      amount: 0,
      amount_currency: 'AED',
    };
  });

  const setup = await PaymentMethodService.createSetupIntent(userId);
  assert.equal(setup.paymentLinkId, 'MB-LINK-SAVE1');
  assert.equal(setup.paymentUrl, 'https://sandbox.dev.business.mamopay.com/pay/save-1');
  assert.equal(capturedLinkArgs.amount, 0);
  assert.equal(capturedLinkArgs.saveCard, 'required');
  assert.match(capturedLinkArgs.returnUrl, /purpose=save_card/);

  t.mock.method(mamo, 'retrieveMamoPayment', async txId => ({
    id: txId,
    status: 'card_verified',
    amount: 0,
    amount_currency: 'AED',
    payment_method: {
      card_id: 'CARD-999ABC',
      type: 'DEBIT MASTERCARD',
      card_last4: '1157',
      card_expiry_month: '01',
      card_expiry_year: '28',
      card_holder_name: 'Bayzid Test',
    },
  }));

  const card = await PaymentMethodService.confirmMamoCard(userId, 'PAY-VERIFY-1');
  assert.equal(card.id, 'CARD-999ABC');
  assert.equal(card.brand, 'Mastercard');
  assert.equal(card.funding, 'debit');
  assert.equal(card.last4, '1157');
  assert.equal(card.expMonth, 1);
  assert.equal(card.expYear, 2028);

  const list = await PaymentMethodService.getPaymentMethods(userId, {});
  assert.equal(list.paymentMethods.length, 1);
  assert.equal(list.paymentMethods[0].id, 'CARD-999ABC');

  await PaymentMethodService.deletePaymentMethod(userId, 'CARD-999ABC');
  assert.equal(savedCards.length, 0);
});

test('PaymentMethodService rejects failed verification or missing card_id', async t => {
  const userId = new Types.ObjectId().toString();
  t.mock.method(User, 'findById', () => ({
    select: async () => ({
      _id: userId,
      status: 'active',
      verified: true,
      savedCards: [],
    }),
  }));

  t.mock.method(mamo, 'retrieveMamoPayment', async () => ({
    id: 'PAY-FAIL',
    status: 'failed',
    amount: 0,
    amount_currency: 'AED',
  }));
  await assert.rejects(
    PaymentMethodService.confirmMamoCard(userId, 'PAY-FAIL'),
    /not completed/,
  );

  t.mock.method(mamo, 'retrieveMamoPayment', async () => ({
    id: 'PAY-NOCARD',
    status: 'captured',
    amount: 0,
    amount_currency: 'AED',
    payment_method: { card_id: null },
  }));
  await assert.rejects(
    PaymentMethodService.confirmMamoCard(userId, 'PAY-NOCARD'),
    /did not return a saved card token/,
  );
});

test('ConnectService validates IBAN, registers Mamo recipient, replaces old one, and disconnects cleanly', async t => {
  const userId = new Types.ObjectId().toString();
  const userState = {
    _id: userId,
    name: 'Seller Name',
    email: 'seller@example.com',
    status: 'active',
    verified: true,
    mamoRecipientId: 'REP-OLD',
  };

  t.mock.method(User, 'findOne', () => ({
    select: async () => userState,
  }));
  t.mock.method(User, 'findById', () => ({
    select: async () => userState,
  }));

  await assert.rejects(
    ConnectService.registerMamoPayoutAccount(userId, { iban: '123-BAD' }),
    /valid IBAN/,
  );

  let updatedFields;
  t.mock.method(User, 'findByIdAndUpdate', async (_id, update) => {
    updatedFields = update;
    if (update.$set) Object.assign(userState, update.$set);
    if (update.$unset) {
      for (const k of Object.keys(update.$unset)) delete userState[k];
    }
    return userState;
  });

  const deletedRecipients = [];
  t.mock.method(mamo, 'createMamoRecipient', async payload => {
    assert.equal(payload.iban, 'AE070331234567890123456');
    assert.equal(payload.relationship, 'vendor');
    return { id: 'REP-NEW-1' };
  });
  t.mock.method(mamo, 'deleteMamoRecipient', async id => {
    deletedRecipients.push(id);
    return {};
  });
  t.mock.method(Notification, 'exists', async () => null);
  let notified = 0;
  t.mock.method(NotificationEvent, 'sellerPayoutConnected', async () => {
    notified += 1;
  });

  const status = await ConnectService.registerMamoPayoutAccount(userId, {
    firstName: 'Seller',
    lastName: 'Name',
    iban: 'ae07 0331 2345 6789 0123 456',
  });

  assert.equal(status.connected, true);
  assert.equal(status.payoutsEnabled, true);
  assert.equal(status.provider, 'mamo');
  assert.equal(status.bankSummary.ibanLast4, '3456');
  assert.equal(status.bankSummary.country, 'AE');
  assert.deepEqual(deletedRecipients, ['REP-OLD']);
  assert.equal(notified, 1);
  assert.equal(updatedFields.$set.mamoRecipientId, 'REP-NEW-1');

  await ConnectService.disconnectAccount(userId);
  assert.deepEqual(deletedRecipients, ['REP-OLD', 'REP-NEW-1']);
  assert.equal(userState.mamoRecipientId, undefined);
});

test('OrderService checkout supports Mamo Payment Link and direct saved-card charge', async t => {
  const productId = new Types.ObjectId();
  const sellerId = new Types.ObjectId();
  const buyerId = new Types.ObjectId();

  const productDoc = {
    _id: productId,
    name: 'Luxury Bag',
    price: 1500,
    seller: sellerId,
    status: 'live',
  };

  t.mock.method(Product, 'findById', async () => productDoc);
  t.mock.method(Product, 'findOneAndUpdate', async () => ({
    ...productDoc,
    status: 'reserved',
    buyer: buyerId,
  }));
  t.mock.method(Product, 'findByIdAndUpdate', async () => ({
    ...productDoc,
    status: 'reserved',
    buyer: buyerId,
  }));
  t.mock.method(User, 'findByIdAndUpdate', async () => ({}));
  for (const name of [
    'paymentSucceeded',
    'wishlistAvailabilityChanged',
    'orderStatusChanged',
  ]) {
    t.mock.method(NotificationEvent, name, async () => {});
  }
  t.mock.method(
    ConnectService,
    'notifyPayoutRequiredForReservation',
    async () => {},
  );

  t.mock.method(User, 'findById', () => ({
    select: async () => ({
      _id: buyerId,
      name: 'Buyer One',
      email: 'buyer@example.com',
      savedCards: [{ id: 'CARD-SAVED-1', last4: '1157' }],
    }),
  }));

  let createdOrders = [];
  t.mock.method(Order, 'create', async doc => {
    const created = { ...doc, _id: new Types.ObjectId() };
    createdOrders.push(created);
    return created;
  });

  // 1) Standard Payment Link checkout
  t.mock.method(mamo, 'createMamoPaymentLink', async args => {
    assert.equal(args.amount, 1500);
    assert.equal(args.email, 'buyer@example.com');
    assert.equal(args.firstName, 'Buyer');
    return {
      id: 'MB-LINK-ORDER1',
      payment_url: 'https://sandbox.dev.business.mamopay.com/pay/order-1',
      status: 'active',
      active: true,
    };
  });

  const linkCheckout = await OrderService.checkoutOrder(
    productId.toString(),
    buyerId.toString(),
    { address: 'Street 1', location: 'Dubai', phone: '+971500000001' },
  );
  assert.equal(
    linkCheckout.paymentUrl,
    'https://sandbox.dev.business.mamopay.com/pay/order-1',
  );
  assert.equal(linkCheckout.paymentLinkId, 'MB-LINK-ORDER1');
  assert.equal(createdOrders[0].payment.provider, 'mamo');
  assert.equal(createdOrders[0].status, 'pending_payment');

  // 2) Saved card instant capture checkout
  t.mock.method(mamo, 'chargeMamoSavedCard', async args => {
    assert.equal(args.cardId, 'CARD-SAVED-1');
    assert.equal(args.amount, 1500);
    return { id: 'PAY-SAVED-1', status: 'captured', amount: 1500, amount_currency: 'AED' };
  });

  const savedCardCheckout = await OrderService.checkoutOrder(
    productId.toString(),
    buyerId.toString(),
    { address: 'Street 1', location: 'Dubai', phone: '+971500000001' },
    undefined,
    'CARD-SAVED-1',
  );
  assert.equal(savedCardCheckout.paymentStatus, 'captured');
  assert.equal(savedCardCheckout.paymentId, 'PAY-SAVED-1');
  assert.equal(createdOrders[1].status, 'reserved');
  assert.equal(createdOrders[1].payment.status, 'paid');
  assert.equal(createdOrders[1].payment.mamoPaymentId, 'PAY-SAVED-1');
});

test('OrderService handleMamoPaymentSucceeded validates AED amount and auto-refunds mismatches', async t => {
  const orderId = new Types.ObjectId();
  const productId = new Types.ObjectId();
  const buyerId = new Types.ObjectId();
  const sellerId = new Types.ObjectId();

  const expectedOrder = {
    _id: orderId,
    orderNumber: 'CLT-MAMO-1',
    product: productId,
    buyer: buyerId,
    seller: sellerId,
    price: 500,
    status: 'pending_payment',
    payment: { provider: 'mamo', paymentIntentId: 'MB-LINK-M1', status: 'pending' },
  };

  t.mock.method(Order, 'findOne', async () => expectedOrder);
  const refunded = [];
  t.mock.method(mamo, 'createMamoRefund', async (...args) => {
    refunded.push(args);
    return {};
  });
  let updatedArgs;
  t.mock.method(Order, 'findByIdAndUpdate', async (_id, update) => {
    updatedArgs = update;
    return expectedOrder;
  });
  t.mock.method(Product, 'findOneAndUpdate', async () => ({}));
  t.mock.method(NotificationEvent, 'orderStatusChanged', async () => {});

  // Mismatched amount (100 != 500) -> auto-refund & cancel
  await OrderService.handleMamoPaymentSucceeded({
    paymentId: 'PAY-BAD-AMT',
    paymentLinkId: 'MB-LINK-M1',
    amount: 100,
    currency: 'AED',
  });
  assert.equal(refunded.length, 1);
  assert.equal(refunded[0][0], 'PAY-BAD-AMT');
  assert.equal(updatedArgs.$set.status, 'cancelled');
  assert.equal(updatedArgs.$set['payment.status'], 'refunded');
});
