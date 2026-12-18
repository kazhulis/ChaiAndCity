import crypto from 'node:crypto';
import { getOrder, getWorkOrderIds, recordPaymentEvent, transact, updateOrder } from './store.js';

const providerStatuses = new Map([
  ['COMPLETED', 'paid'], ['PART_REFUNDED', 'part_refunded'], ['REFUNDED', 'refunded'],
  ['CANCELLED', 'cancelled'], ['EXPIRED', 'expired'], ['FAILED', 'failed'],
]);
const captured = new Set(['paid', 'part_refunded', 'refunded']);
const syncLeaseMs = 2 * 60_000;
const shipmentReviewMs = 5 * 60_000;

function paymentAmount(value) {
  if (!['string', 'number'].includes(typeof value) || !/^\d+(?:\.\d{1,2})?$/.test(String(value))) return NaN;
  return Math.round(Number(value) * 100);
}

export function acceptMakeCommercePayment(message, rawMessage) {
  if (!message || typeof message !== 'object') return;
  const paymentStatus = providerStatuses.get(message.status);
  if (!paymentStatus) return;
  const orderId = ['string', 'number'].includes(typeof message.reference) ? String(message.reference) : null;
  const transactionId = typeof message.transaction === 'string' ? message.transaction : null;
  const eventId = crypto.createHash('sha256').update(rawMessage).digest('hex');
  const issue = recordPaymentEvent(eventId, { orderId, transactionId, status: paymentStatus }, () => {
    const order = orderId && getOrder(orderId);
    if (!order?.transactionId || !transactionId || transactionId !== order.transactionId ||
        (order.paymentProvider && order.paymentProvider !== 'makecommerce')) {
      return captured.has(paymentStatus) ? 'No matching order and MakeCommerce transaction.' : undefined;
    }
    if (captured.has(paymentStatus) && (message.currency !== 'EUR' ||
        (paymentStatus === 'paid' && paymentAmount(message.amount) !== paymentAmount(order.amount)))) {
      return 'MakeCommerce amount or currency does not match the order.';
    }
    const previous = order.paymentStatus;
    if (previous === paymentStatus || previous === 'refunded' ||
        (previous === 'part_refunded' && paymentStatus !== 'refunded') ||
        (captured.has(previous) && !captured.has(paymentStatus))) return;
    if (!captured.has(paymentStatus)) {
      updateOrder(order.id, { paymentStatus });
      return;
    }
    let deliveryReview = {};
    if (paymentStatus === 'part_refunded' && order.shippingStatus === 'not_created') {
      deliveryReview = {
        shippingStatus: 'requires_review', shipmentError: 'Confirm which items to fulfill after the partial refund.',
      };
    } else if (paymentStatus !== 'paid' && (order.shippingStatus === 'creating' || order.shipmentId)) {
      deliveryReview = { refundShippingReview: 'Check the existing shipment after the payment refund.' };
    }
    updateOrder(order.id, {
      ...deliveryReview,
      paymentStatus,
      ...(paymentStatus === 'refunded' ? { status: 'refunded' } : {}),
      paymentSyncVersion: (order.paymentSyncVersion || 0) + 1,
      paymentSyncStatus: order.paymentSyncStatus === 'working' ? 'working' : 'pending',
      paymentSyncNextAt: 0,
      paymentSyncAttempts: 0,
      paymentSyncError: null,
    });
  });
  if (issue) console.error('MakeCommerce payment requires review', { orderId, transactionId, reason: issue });
}

// Fetch the provider's current transaction state when a notification is late or missing.
export async function reconcileMakeCommercePayment(order, makecommerce) {
  if (!order?.transactionId || (order.paymentProvider && order.paymentProvider !== 'makecommerce') ||
      captured.has(order.paymentStatus)) return;
  const transaction = await makecommerce.getTransaction(order.transactionId);
  if (transaction?.id !== order.transactionId || String(transaction.reference) !== String(order.id) ||
      transaction.currency !== 'EUR' || paymentAmount(transaction.amount) !== paymentAmount(order.amount)) {
    throw new Error('MakeCommerce transaction identity, amount or currency does not match the order.');
  }
  const message = {
    reference: String(order.id), transaction: transaction.id, status: transaction.status,
    amount: transaction.amount, currency: transaction.currency,
  };
  acceptMakeCommercePayment(message, JSON.stringify(message));
  return transaction.status;
}

export function acceptWooCommerceOrder(message, makeCommerceEnabled) {
  if (!message?.id) return;
  transact(() => {
    const existing = getOrder(message.id);
    if (!existing || existing.paymentProvider === 'makecommerce' ||
        (!existing.paymentProvider && (existing.transactionId || makeCommerceEnabled))) return;
    if (existing.paymentStatus === 'refunded') return;
    if (message.status === 'refunded') {
      updateOrder(existing.id, {
        status: 'refunded', paymentStatus: 'refunded',
        ...(existing.shippingStatus === 'creating' || existing.shipmentId
          ? { refundShippingReview: 'Check the existing shipment after the payment refund.' } : {}),
      });
    } else if (!['failed', 'cancelled', 'trash'].includes(message.status) &&
        (message.date_paid || ['processing', 'completed'].includes(message.status))) {
      const status = existing.status === 'completed' ? 'completed' : message.status;
      updateOrder(existing.id, { status, paymentStatus: 'paid' });
    } else if (existing.paymentStatus !== 'paid' && ['pending', 'on-hold', 'failed', 'cancelled'].includes(message.status)) {
      updateOrder(existing.id, { status: message.status, paymentStatus: message.status });
    }
  });
}

function claimPaymentSync(orderId, now) {
  return transact(() => {
    const order = getOrder(orderId);
    const ready = order?.paymentSyncStatus === 'pending' && (order.paymentSyncNextAt || 0) <= now;
    const expired = order?.paymentSyncStatus === 'working' && order.paymentSyncLeaseUntil <= now;
    if (!ready && !expired) return;
    return updateOrder(orderId, {
      paymentSyncStatus: 'working',
      paymentSyncClaim: crypto.randomUUID(),
      paymentSyncLeaseUntil: now + syncLeaseMs,
    });
  });
}

function finishPaymentSync(claim, wooStatus, failed, now) {
  transact(() => {
    const current = getOrder(claim.id);
    if (current?.paymentSyncClaim !== claim.paymentSyncClaim) return;
    const released = { paymentSyncClaim: null, paymentSyncLeaseUntil: null };
    if (current.paymentSyncVersion !== claim.paymentSyncVersion) {
      updateOrder(claim.id, { ...released, paymentSyncStatus: 'pending', paymentSyncNextAt: 0 });
    } else if (failed) {
      const attempts = (current.paymentSyncAttempts || 0) + 1;
      const delay = Math.min(60 * 60_000, 30_000 * 2 ** Math.min(attempts - 1, 7));
      updateOrder(claim.id, {
        ...released, paymentSyncStatus: 'pending', paymentSyncAttempts: attempts, paymentSyncNextAt: now + delay,
        paymentSyncError: 'WooCommerce synchronization failed. Check WooCommerce and the MakeCommerce transaction.',
      });
    } else {
      updateOrder(claim.id, { ...released, status: wooStatus, paymentSyncStatus: 'synced', paymentSyncError: null });
    }
  });
}

function claimShipment(orderId, now) {
  return transact(() => {
    const order = getOrder(orderId);
    if (order?.shippingStatus === 'creating') {
      const started = Date.parse(order.shippingAttemptedAt);
      if (!Number.isFinite(started) || started + shipmentReviewMs <= now) {
        updateOrder(orderId, { shippingStatus: 'requires_review', shipmentError: 'Shipment registration was interrupted.' });
        console.error('Interrupted shipment requires review', { orderId });
      }
      return;
    }
    if (order?.paymentStatus !== 'paid' || order.shippingStatus !== 'not_created' || order.shipmentId ||
        (order.paymentSyncStatus && order.paymentSyncStatus !== 'synced')) return;
    return updateOrder(orderId, { shippingStatus: 'creating', shippingAttemptedAt: new Date(now).toISOString() });
  });
}

export function createOrderProcessor({ wooCommerce, createShipment, shippingProvider }) {
  async function synchronizePayment(orderId, now) {
    const claim = claimPaymentSync(orderId, now);
    if (!claim) return;
    try {
      const wooStatus = await wooCommerce.syncMakeCommercePayment(claim);
      finishPaymentSync(claim, wooStatus, false, now);
    } catch (error) {
      finishPaymentSync(claim, null, true, now);
      console.error('WooCommerce payment sync requires review', {
        orderId, transactionId: claim.transactionId, errorType: error?.name, providerStatus: error?.providerStatus,
      });
    }
  }

  async function registerShipment(orderId, now) {
    const order = claimShipment(orderId, now);
    if (!order) return;
    try {
      const shipment = await createShipment(order);
      if (!shipment?.status || !shipment.shipmentId || String(shipment.shipmentId).startsWith('mock-')) {
        throw new Error('Shipment identifier is missing.');
      }
      if (['failed', 'rejected', 'error', 'cancelled', 'canceled'].includes(String(shipment.status).toLowerCase())) {
        updateOrder(orderId, {
          shippingStatus: 'requires_review', shipmentId: shipment.shipmentId, shipmentProviderStatus: shipment.status,
          shipmentProvider: order.shipmentProvider || shippingProvider,
          shipmentError: 'The carrier reported that shipment registration failed.',
        });
        console.error('Carrier rejected shipment registration', { orderId, shipmentId: shipment.shipmentId });
        return;
      }
      updateOrder(orderId, {
        shippingStatus: 'registered', shipmentId: shipment.shipmentId, shipmentProviderStatus: shipment.status,
        shipmentProvider: order.shipmentProvider || shippingProvider,
        shipmentCreatedAt: new Date().toISOString(), shipmentError: null,
      });
    } catch (error) {
      updateOrder(orderId, {
        shippingStatus: 'requires_review', shipmentError: 'Check the carrier for an existing shipment before retrying.',
      });
      console.error('Shipment requires review', { orderId, errorType: error?.name });
    }
  }

  return async function processPendingOrders({ now } = {}) {
    const currentTime = () => now ?? Date.now();
    for (const orderId of getWorkOrderIds(currentTime())) {
      await synchronizePayment(orderId, currentTime());
      await registerShipment(orderId, currentTime());
    }
  };
}
