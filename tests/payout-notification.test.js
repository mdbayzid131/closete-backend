const assert = require('node:assert/strict');
const test = require('node:test');
const { User } = require('../dist/app/modules/user/user.model.js');
const mamo = require('../dist/integrations/mamo.js');
const { ConnectService } = require('../dist/app/modules/payment/connect.service.js');
const { NotificationService } = require('../dist/app/modules/notification/notification.service.js');
const { Notification } = require('../dist/app/modules/notification/notification.model.js');

function setup(t, { connected = true, ready = false } = {}) {
  const notifications = [];
  const user = {
    _id: 'seller-1',
    mamoRecipientId: connected && ready ? 'REP-1' : undefined,
    mamoBankSummary: connected && ready
      ? { accountHolderName: 'Seller User', ibanLast4: '3456', country: 'AE' }
      : undefined,
  };
  t.mock.method(User, 'findOne', () => ({ select: async () => user }));
  t.mock.method(mamo, 'retrieveMamoRecipient', async () => ({ id: 'REP-1' }));
  t.mock.method(Notification, 'exists', async () => null);
  const capture = async payload => { notifications.push(payload); return payload; };
  t.mock.method(NotificationService, 'safeCreateNotification', capture);
  t.mock.method(NotificationService, 'createNotification', capture);
  return { notifications };
}

for (const connected of [false, true]) {
  test(`reservation reminds only the unverified seller (connected: ${connected})`, async t => {
    const { notifications } = setup(t, { connected, ready: false });
    await ConnectService.notifyPayoutRequiredForReservation('seller-1', 'order-1');
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].recipientId, 'seller-1');
    assert.equal(notifications[0].title, 'Verify payout details');
    assert.equal(notifications[0].eventKey, 'order:order-1:payout-verification-required');
    assert.equal(notifications[0].data.section, 'payout_details');
  });
}

test('verified sellers receive no reminder on reservation', async t => {
  const { notifications } = setup(t, { connected: true, ready: true });
  await ConnectService.notifyPayoutRequiredForReservation('seller-1', 'order-1');
  assert.deepEqual(notifications, []);
  const status = await ConnectService.accountStatus('seller-1');
  assert.equal(status.payoutsEnabled, true);
  assert.equal(status.provider, 'mamo');
});

test('Mamo API 404 marks status disconnected without throwing', async t => {
  const { notifications } = setup(t, { connected: true, ready: true });
  t.mock.method(mamo, 'retrieveMamoRecipient', async () => {
    throw new mamo.MamoApiError('Not found', 404);
  });
  const status = await ConnectService.accountStatus('seller-1');
  assert.equal(status.connected, false);
  assert.equal(status.payoutsEnabled, false);
  assert.deepEqual(notifications, []);
});
