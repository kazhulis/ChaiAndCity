import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chai-regression-'));
Object.assign(process.env, {
  NODE_ENV: 'test',
  ORDER_DATA_DIR: tempDir,
  FRONTEND_URL: 'http://localhost:5173',
  WOOCOMMERCE_ENABLED: 'true',
  WOOCOMMERCE_URL: 'https://woocommerce.invalid',
  WOOCOMMERCE_CONSUMER_KEY: 'test-key',
  WOOCOMMERCE_CONSUMER_SECRET: 'test-secret',
  WOOCOMMERCE_WEBHOOK_SECRET: 'test-woo-webhook-secret',
  MAKECOMMERCE_ENABLED: 'true',
  MAKECOMMERCE_SHIPPING_ENABLED: 'true',
  MAKECOMMERCE_SHOP_ID: 'test-shop',
  MAKECOMMERCE_SECRET_KEY: 'test-mc-secret',
  MAKECOMMERCE_API_URL: 'https://makecommerce.invalid',
  MAKECOMMERCE_SHIPPING_API_URL: 'https://shipping.invalid',
  SHIPPING_PROVIDER: 'makecommerce',
  SHIPPING_COUNTRIES: 'LV',
  SWOTZY_ENABLED: 'false',
});

const { validateOrder } = await import('../server/validation.js');
const { calculateTotal } = await import('../server/services/makecommerceService.js');
const { app, processPendingOrders } = await import('../server/index.js');
const { closeStore, getOrder, getReviewItems, saveOrder, updateOrder } = await import('../server/store.js');

const originalFetch = globalThis.fetch;
let nextOrderId = 1500;
let totalOverride = null;
let shippingFailure = false;
let loseWooPaidResponse = false;
let pauseWooPaidWrite;
const wooOrders = new Map();
const makeCommerceTransactions = new Map();
const calls = {
  wooCreated: 0, wooCancelled: 0, transactions: 0, paidUpdates: 0, shipments: 0,
  wooUpdates: [], refundRequests: 0,
};

function json(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

globalThis.fetch = async (input, options = {}) => {
  const url = new URL(String(input));
  const method = options.method || 'GET';
  if (url.hostname === 'woocommerce.invalid' && url.pathname.endsWith('/products')) {
    return json([{ id: 21, price: '12.00', regular_price: '12.00', on_sale: false, stock_status: 'instock' }]);
  }
  if (url.hostname === 'woocommerce.invalid' && url.pathname.endsWith('/orders') && method === 'POST') {
    calls.wooCreated += 1;
    const request = JSON.parse(options.body);
    const order = { ...request, id: ++nextOrderId, currency: 'EUR', total: totalOverride ?? '14.99', status: 'pending' };
    wooOrders.set(order.id, order);
    return json(order);
  }
  if (url.hostname === 'woocommerce.invalid' && /\/orders\/\d+$/.test(url.pathname) && method === 'GET') {
    const order = wooOrders.get(Number(url.pathname.split('/').pop()));
    return order ? json(order) : json({ message: 'Unknown order' }, 404);
  }
  if (url.hostname === 'woocommerce.invalid' && /\/orders\/\d+$/.test(url.pathname) && method === 'PUT') {
    const payload = JSON.parse(options.body);
    const id = Number(url.pathname.split('/').pop());
    const order = wooOrders.get(id);
    calls.wooUpdates.push({ id, payload });
    if (payload.status === 'cancelled') calls.wooCancelled += 1;
    if (payload.set_paid === true) {
      if (pauseWooPaidWrite) {
        const write = pauseWooPaidWrite;
        pauseWooPaidWrite = undefined;
        write.started.resolve();
        await write.release.promise;
      }
      calls.paidUpdates += 1;
      order.date_paid = new Date().toISOString();
      order.status = 'processing';
    }
    Object.assign(order, payload);
    if (payload.set_paid === true && loseWooPaidResponse) {
      loseWooPaidResponse = false;
      return json({ message: 'Simulated response lost after WooCommerce committed payment' }, 503);
    }
    return json(order);
  }
  if (url.hostname === 'woocommerce.invalid' && /\/orders\/\d+\/refunds/.test(url.pathname) && method === 'POST') {
    calls.refundRequests += 1;
    return json({ message: 'The provider already processed this refund' }, 500);
  }
  if (url.hostname === 'shipping.invalid' && url.pathname === '/rates' && method === 'POST') {
    return json({ pickuppoint: [{ carrier: 'omniva', title: 'Omniva', price: 299 }], courier: [] });
  }
  if (url.hostname === 'shipping.invalid' && url.pathname === '/pickuppoint/lv') {
    if (options.headers?.['makecommerce-carrier'] !== 'omniva') return json([]);
    return json([{ id: '12345', name: 'Test locker', address: 'Example Street 1', city: 'Riga' }]);
  }
  if (url.hostname === 'shipping.invalid' && url.pathname === '/shipments' && method === 'POST') {
    calls.shipments += 1;
    if (shippingFailure === 'rejected') return json({ trackingId: 'rejected-shipment', shipment: { status: 'FAILED' } });
    if (shippingFailure) throw new Error('Simulated carrier failure');
    return json({ trackingId: `shipment-${calls.shipments}`, shipment: { status: 'CREATED' } });
  }
  if (url.hostname === 'makecommerce.invalid' && url.pathname === '/v1/transactions' && method === 'POST') {
    calls.transactions += 1;
    const id = `transaction-${calls.transactions}`;
    const { transaction } = JSON.parse(options.body);
    makeCommerceTransactions.set(id, { id, ...transaction, status: 'PENDING' });
    const url = 'https://makecommerce.invalid/checkout';
    const links = calls.transactions % 2 ? { payment_methods: { other: [{ name: 'redirect', url }] } } : { _links: { Pay: { href: url } } };
    return json({ id, ...links });
  }
  if (url.hostname === 'makecommerce.invalid' && url.pathname.startsWith('/v1/transactions/') && method === 'GET') {
    const transaction = makeCommerceTransactions.get(url.pathname.split('/').pop());
    return transaction ? json(transaction) : json({ message: 'Unknown transaction' }, 404);
  }
  throw new Error(`Unexpected external call: ${method} ${url.hostname}${url.pathname}`);
};

const server = await new Promise((resolve) => {
  const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
});
const apiRoot = `http://127.0.0.1:${server.address().port}`;

async function api(endpoint, { method = 'GET', body, token, headers = {}, redirect } = {}) {
  return originalFetch(`${apiRoot}${endpoint}`, {
    method,
    redirect,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { 'x-order-status-token': token } : {}),
      ...headers,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

const orderPayload = () => ({
  customer: { firstName: 'Test', lastName: 'Customer', email: 'test@example.invalid', phone: '+37120000000' },
  delivery: { method: 'pickuppoint:omniva', country: 'LV', location: '12345' },
  items: [{ productId: 21, quantity: 1 }],
  termsAccepted: true,
  privacyAccepted: true,
});

function signedMessage(message) {
  const signed = JSON.stringify({ shop: process.env.MAKECOMMERCE_SHOP_ID, message_type: 'payment_return', ...message });
  return { json: signed, mac: crypto.createHash('sha512').update(signed + process.env.MAKECOMMERCE_SECRET_KEY).digest('hex').toUpperCase() };
}

function providerMessage(order, status, fields = {}) {
  return signedMessage({
    reference: String(order.id), transaction: order.transactionId, status, amount: '14.99', currency: 'EUR', ...fields,
  });
}

function notifyMakeCommerce(order, status, fields) {
  return api('/api/webhooks/makecommerce', { method: 'POST', body: providerMessage(order, status, fields) });
}

function notifyWooCommerce(body) {
  const signature = crypto.createHmac('sha256', process.env.WOOCOMMERCE_WEBHOOK_SECRET)
    .update(JSON.stringify(body)).digest('base64');
  return api('/api/webhooks/woocommerce', {
    method: 'POST', body, headers: { 'x-wc-webhook-signature': signature },
  });
}

function runNode(source, environment = process.env) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', source], { encoding: 'utf8', env: environment });
}

try {
  await test('production configuration rejects callback, test mode, and storage mistakes at startup', () => {
    const configUrl = new URL('../server/config.js', import.meta.url);
    const source = `import { assertProductionConfig } from ${JSON.stringify(configUrl.href)}; assertProductionConfig();`;
    const valid = {
      ...process.env,
      NODE_ENV: 'production',
      FRONTEND_URL: 'https://shop.example.com',
      PUBLIC_API_URL: 'https://api.example.com',
      WOOCOMMERCE_URL: 'https://woo.example.com',
      MAKECOMMERCE_TEST: 'false',
    };
    const success = runNode(source, valid);
    assert.equal(success.status, 0, success.stderr);
    for (const [key, value] of [
      ['PUBLIC_API_URL', 'http://localhost:3001'],
      ['FRONTEND_URL', 'http://localhost:5173'],
      ['MAKECOMMERCE_TEST', 'true'],
      ['ORDER_DATA_DIR', ''],
    ]) {
      const failure = runNode(source, { ...valid, [key]: value });
      assert.equal(failure.status, 1, `Invalid ${key} should fail startup`);
      assert.match(failure.stderr, new RegExp(key));
    }
  });

  await test('an existing JSON order stays available after database migration', () => {
    const legacyDir = path.join(tempDir, 'legacy');
    fs.mkdirSync(legacyDir);
    const legacyFile = path.join(legacyDir, 'orders.json');
    const order = {
      id: 7000,
      statusToken: 'y'.repeat(64),
      paymentProvider: 'makecommerce',
      transactionId: 'legacy-transaction',
      status: 'pending',
      paymentStatus: 'pending',
      shippingStatus: 'not_created',
    };
    const paid = { ...order, id: 7001, paymentStatus: 'paid', status: 'processing' };
    const legacy = { [order.id]: order, [paid.id]: paid };
    fs.writeFileSync(legacyFile, JSON.stringify(legacy));
    const storeUrl = new URL('../server/store.js', import.meta.url);
    const childScript = `
      import { getOrder } from ${JSON.stringify(storeUrl.href)};
      process.stdout.write(JSON.stringify([getOrder(${order.id}), getOrder(${paid.id})]));
    `;
    const environment = { ...process.env, ORDER_DATA_DIR: legacyDir };
    for (let launch = 0; launch < 2; launch += 1) {
      const child = runNode(childScript, environment);
      assert.equal(child.status, 0, child.stderr);
      const [restored, restoredPaid] = JSON.parse(child.stdout);
      for (const [field, value] of Object.entries(order)) assert.equal(restored[field], value);
      assert.equal(restoredPaid.paymentStatus, 'paid');
      assert.equal(restoredPaid.shippingStatus, 'requires_review');
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(legacyFile, 'utf8')), legacy);
  });

  await test('reject malformed cart items before summing quantities', async () => {
    for (const item of [null, {}, { productId: '21', quantity: 1 }, { productId: 21, quantity: '1' }]) {
      assert.throws(() => validateOrder({ ...orderPayload(), items: [item] }));
    }
    assert.throws(() => validateOrder({ ...orderPayload(), items: [{ productId: 21, quantity: 100 }, { productId: 21, quantity: 1 }] }));
    const invalid = await api('/api/payments/sessions', { method: 'POST', body: { ...orderPayload(), items: [null] } });
    assert.equal(invalid.status, 400);
  });

  await test('server-calculated totals reject invalid delivery prices', () => {
    assert.deepEqual(calculateTotal(orderPayload(), [{ id: 'pickuppoint:omniva', price: 2.99 }], { 21: 12 }), {
      subtotal: 12, shipping: 2.99, total: 14.99,
    });
    for (const price of [undefined, null, '', NaN, -1]) {
      assert.throws(() => calculateTotal(orderPayload(), [{ id: 'pickuppoint:omniva', price }], { 21: 12 }));
    }
  });

  await test('a removed pickup point is rejected before creating an order or payment', async () => {
    const payload = orderPayload();
    payload.delivery.location = 'retired-locker';
    const { wooCreated, transactions } = calls;
    const response = await api('/api/payments/sessions', { method: 'POST', body: payload });
    assert.equal(response.status, 400);
    assert.equal(calls.wooCreated, wooCreated);
    assert.equal(calls.transactions, transactions);
  });

  await test('mismatched WooCommerce totals cancel the order before creating a transaction', async () => {
    totalOverride = '12.00';
    const paymentCountBefore = calls.transactions;
    const response = await api('/api/payments/sessions', { method: 'POST', body: orderPayload() });
    totalOverride = null;
    assert.equal(response.status, 500);
    assert.equal(calls.wooCancelled, 1);
    assert.equal(calls.transactions, paymentCountBefore);
  });

  let session;
  await test('create checkout and protect order-status endpoint with secret token', async () => {
    const response = await api('/api/payments/sessions', { method: 'POST', body: orderPayload() });
    assert.equal(response.status, 201);
    session = await response.json();
    assert.match(session.statusToken, /^[0-9a-f]{64}$/);
    assert.equal((await api(`/api/orders/${session.orderId}`)).status, 404);
    assert.equal((await api(`/api/orders/${session.orderId}`, { token: 'x'.repeat(64) })).status, 404);
    const pending = await api(`/api/orders/${session.orderId}`, { token: session.statusToken });
    assert.equal((await pending.json()).paymentStatus, 'pending');
  });

  await test('signed incorrect amount does not mark order paid or create shipment', async () => {
    const existingPaid = calls.paidUpdates;
    const wrong = signedMessage({ reference: String(session.orderId), status: 'COMPLETED', amount: '11.99', transaction: 'transaction-1', currency: 'EUR' });
    assert.equal((await api('/api/webhooks/makecommerce', { method: 'POST', body: wrong })).status, 200);
    await processPendingOrders();
    assert.equal(calls.paidUpdates, existingPaid);
    assert.equal(calls.shipments, 0);
    assert.equal(getOrder(session.orderId).paymentStatus, 'pending');
  });

  await test('valid payment updates WooCommerce and creates exactly one shipment despite repeat notification', async () => {
    const message = signedMessage({ reference: String(session.orderId), status: 'COMPLETED', amount: '14.99', transaction: 'transaction-1', currency: 'EUR' });
    const responses = await Promise.all([api('/api/webhooks/makecommerce', { method: 'POST', body: message }), api('/api/webhooks/makecommerce', { method: 'POST', body: message })]);
    assert.ok(responses.every((response) => response.status === 200));
    assert.equal(calls.paidUpdates, 0);
    assert.equal(calls.shipments, 0);
    const storeUrl = new URL('../server/store.js', import.meta.url);
    const restarted = runNode(`
      import { getOrder } from ${JSON.stringify(storeUrl.href)};
      const { paymentStatus, transactionId } = getOrder(${JSON.stringify(session.orderId)});
      process.stdout.write(JSON.stringify({ paymentStatus, transactionId }));
    `);
    assert.equal(restarted.status, 0, restarted.stderr);
    assert.deepEqual(JSON.parse(restarted.stdout), { paymentStatus: 'paid', transactionId: 'transaction-1' });
    await Promise.all([processPendingOrders(), processPendingOrders()]);
    await processPendingOrders();
    assert.equal(calls.paidUpdates, 1);
    assert.equal(calls.shipments, 1);
    assert.equal(getOrder(session.orderId).paymentStatus, 'paid');
    assert.equal(getOrder(session.orderId).shippingStatus, 'registered');
    const confirmed = await api(`/api/orders/${session.orderId}`, { token: session.statusToken });
    assert.equal((await confirmed.json()).paymentStatus, 'paid');
    assert.equal(wooOrders.get(Number(session.orderId)).transaction_id, 'transaction-1');
  });

  await test('an unmatched confirmed payment is acknowledged and retained for review', async () => {
    const unknown = { id: 'unknown-order-100', transactionId: 'unknown-confirmed-transaction' };
    const { paidUpdates, shipments } = calls;
    for (let delivery = 0; delivery < 2; delivery += 1) {
      assert.equal((await notifyMakeCommerce(unknown, 'COMPLETED')).status, 200);
    }
    await processPendingOrders();
    const items = getReviewItems().filter((item) => item.kind === 'payment_event' && String(item.orderId) === unknown.id);
    assert.equal(items.length, 1);
    assert.equal(items[0].transactionId, unknown.transactionId);
    assert.equal(calls.paidUpdates, paidUpdates);
    assert.equal(calls.shipments, shipments);
  });

  await test('delayed WooCommerce pending webhook cannot undo a paid order', async () => {
    const stale = { id: Number(session.orderId), status: 'pending', date_paid: null };
    const previousShipments = calls.shipments;
    const response = await notifyWooCommerce(stale);
    assert.equal(response.status, 200);
    assert.equal(getOrder(session.orderId).paymentStatus, 'paid');
    assert.equal(calls.shipments, previousShipments);
  });

  await test('uncertain shipment creation is held for manual review instead of duplicated', async () => {
    const checkout = await api('/api/payments/sessions', { method: 'POST', body: orderPayload() });
    assert.equal(checkout.status, 201);
    const next = await checkout.json();
    shippingFailure = true;
    const message = signedMessage({ reference: String(next.orderId), status: 'COMPLETED', amount: '14.99', transaction: 'transaction-2', currency: 'EUR' });
    assert.equal((await api('/api/webhooks/makecommerce', { method: 'POST', body: message })).status, 200);
    await processPendingOrders();
    assert.equal(getOrder(next.orderId).paymentStatus, 'paid');
    assert.equal(getOrder(next.orderId).shippingStatus, 'requires_review');
    assert.ok(getReviewItems().some((item) => item.kind === 'shipment' && String(item.orderId) === String(next.orderId)));
    const shipmentCount = calls.shipments;
    assert.equal((await api('/api/webhooks/makecommerce', { method: 'POST', body: message })).status, 200);
    await processPendingOrders();
    assert.equal(calls.shipments, shipmentCount);
    shippingFailure = false;
  });

  async function startCheckout() {
    const response = await api('/api/payments/sessions', {
      method: 'POST', body: orderPayload(), headers: { 'x-forwarded-for': `192.0.2.${nextOrderId % 250 + 1}` },
    });
    assert.equal(response.status, 201);
    const { orderId } = await response.json();
    return getOrder(orderId);
  }

  await test('carrier rejection with a tracking ID still requires manual review', async () => {
    const order = saveOrder({ ...getOrder(session.orderId), id: 7002, shipmentId: null, shippingStatus: 'not_created' });
    shippingFailure = 'rejected';
    try { await processPendingOrders(); } finally { shippingFailure = false; }
    assert.equal(getOrder(order.id).shippingStatus, 'requires_review');
    assert.equal(getOrder(order.id).shipmentId, 'rejected-shipment');
    assert.ok(getReviewItems().some((item) => item.kind === 'shipment' && item.orderId === String(order.id)));
  });

  await test('the worker flags a shipment registration interrupted by a restart', async () => {
    const order = await startCheckout();
    const { shipments } = calls;
    updateOrder(order.id, {
      paymentStatus: 'paid',
      shippingStatus: 'creating',
      shippingAttemptedAt: '2025-01-01T00:00:00.000Z',
    });
    await processPendingOrders();
    assert.equal(getOrder(order.id).shippingStatus, 'requires_review');
    assert.ok(getReviewItems().some((item) => item.kind === 'shipment' && String(item.orderId) === String(order.id)));
    assert.equal(calls.shipments, shipments);
  });

  await test('partial and full refunds stay recorded despite older payment messages', async () => {
    const order = await startCheckout();
    assert.equal((await notifyMakeCommerce(order, 'COMPLETED')).status, 200);
    await processPendingOrders();
    const { paidUpdates, shipments, refundRequests } = calls;

    assert.equal((await notifyMakeCommerce(order, 'PART_REFUNDED')).status, 200);
    assert.equal(getOrder(order.id).paymentStatus, 'part_refunded');
    await processPendingOrders();
    assert.equal(wooOrders.get(Number(order.id)).status, 'processing');
    assert.ok(calls.wooUpdates.some(({ id, payload }) =>
      id === Number(order.id) && payload.meta_data?.some(({ key, value }) =>
        key === 'chai_makecommerce_payment_status' && value === 'part_refunded')));

    assert.equal((await notifyMakeCommerce(order, 'COMPLETED')).status, 200);
    assert.equal(getOrder(order.id).paymentStatus, 'part_refunded');
    assert.equal((await notifyMakeCommerce(order, 'REFUNDED')).status, 200);
    await processPendingOrders();
    assert.equal(wooOrders.get(Number(order.id)).status, 'refunded');
    for (const status of ['PART_REFUNDED', 'COMPLETED', 'REFUNDED']) {
      assert.equal((await notifyMakeCommerce(order, status)).status, 200);
    }
    await processPendingOrders();
    assert.equal(getOrder(order.id).paymentStatus, 'refunded');
    assert.deepEqual({ paidUpdates: calls.paidUpdates, shipments: calls.shipments, refundRequests: calls.refundRequests },
      { paidUpdates, shipments, refundRequests });
  });

  await test('a full refund before fulfillment suppresses shipment creation', async () => {
    const order = await startCheckout();
    const { paidUpdates, shipments } = calls;
    assert.equal((await notifyMakeCommerce(order, 'COMPLETED')).status, 200);
    assert.equal((await notifyMakeCommerce(order, 'REFUNDED')).status, 200);
    await processPendingOrders();
    assert.equal(wooOrders.get(Number(order.id)).status, 'refunded');
    assert.equal(calls.paidUpdates, paidUpdates);
    assert.equal(calls.shipments, shipments);
  });

  await test('a partial refund before fulfillment requests manual shipment review', async () => {
    const order = await startCheckout();
    const { shipments } = calls;
    assert.equal((await notifyMakeCommerce(order, 'COMPLETED')).status, 200);
    assert.equal((await notifyMakeCommerce(order, 'PART_REFUNDED')).status, 200);
    await processPendingOrders();
    assert.equal(getOrder(order.id).paymentStatus, 'part_refunded');
    assert.equal(getOrder(order.id).shippingStatus, 'requires_review');
    assert.ok(getReviewItems().some((item) => item.kind === 'shipment' && String(item.orderId) === String(order.id)));
    assert.equal(calls.shipments, shipments);
  });

  await test('a full refund arriving during a WooCommerce paid write prevents fulfillment', async () => {
    const order = await startCheckout();
    const { shipments } = calls;
    assert.equal((await notifyMakeCommerce(order, 'COMPLETED')).status, 200);
    const write = { started: Promise.withResolvers(), release: Promise.withResolvers() };
    pauseWooPaidWrite = write;
    const worker = processPendingOrders();
    try {
      await Promise.race([
        write.started.promise,
        worker.then(() => assert.fail('WooCommerce did not receive the paid update')),
      ]);
      assert.equal((await notifyMakeCommerce(order, 'REFUNDED')).status, 200);
      assert.equal(getOrder(order.id).paymentStatus, 'refunded');
    } finally {
      write.release.resolve();
      await worker;
      pauseWooPaidWrite = undefined;
    }

    await processPendingOrders();
    assert.equal(wooOrders.get(Number(order.id)).status, 'refunded');
    assert.equal(getOrder(order.id).paymentStatus, 'refunded');
    assert.equal(calls.shipments, shipments);
  });

  await test('the worker reconciles a committed WooCommerce payment after losing its response', async () => {
    const order = await startCheckout();
    const { paidUpdates, shipments } = calls;
    loseWooPaidResponse = true;
    assert.equal((await notifyMakeCommerce(order, 'COMPLETED')).status, 200);
    await processPendingOrders();
    assert.equal(getOrder(order.id).paymentStatus, 'paid');
    assert.equal(calls.paidUpdates, paidUpdates + 1);
    assert.equal(calls.shipments, shipments);

    await processPendingOrders({ now: Date.now() + 24 * 60 * 60_000 });
    assert.equal(calls.paidUpdates, paidUpdates + 1);
    assert.equal(calls.shipments, shipments + 1);
    assert.equal(getOrder(order.id).shippingStatus, 'registered');
  });

  await test('MakeCommerce approval leaves the order pending on both return and notification', async () => {
    const order = await startCheckout();
    const message = signedMessage({ reference: String(order.id), status: 'APPROVED', amount: '14.99', transaction: order.transactionId, currency: 'EUR' });
    const { paidUpdates, shipments } = calls;
    const returned = await api('/api/payments/return', { method: 'POST', body: message, redirect: 'manual' });
    assert.equal(returned.status, 303);
    assert.match(returned.headers.get('location'), /status=pending/);
    assert.equal((await api('/api/webhooks/makecommerce', { method: 'POST', body: message })).status, 200);
    assert.equal(getOrder(order.id).paymentStatus, 'pending');
    assert.equal(calls.paidUpdates, paidUpdates);
    assert.equal(calls.shipments, shipments);
  });

  await test('signed cancel return restores browser verification and recovers a missed completion notification', async () => {
    const order = await startCheckout();
    updateOrder(order.id, { statusToken: undefined });
    const transaction = makeCommerceTransactions.get(order.transactionId);
    transaction.status = 'COMPLETED';
    const body = new URLSearchParams(providerMessage(order, 'PENDING'));
    const returned = await originalFetch(`${apiRoot}/api/payments/cancel`, { method: 'POST', body, redirect: 'manual' });
    assert.equal(returned.status, 303);
    const params = new URL(returned.headers.get('location')).hash.split('?')[1];
    const result = new URLSearchParams(params);
    assert.equal(result.get('status'), 'success');
    assert.match(result.get('token'), /^[0-9a-f]{64}$/);
    assert.equal(result.get('token'), getOrder(order.id).statusToken);
    assert.equal(getOrder(order.id).paymentStatus, 'paid');
    const status = await api(`/api/orders/${order.id}`, { token: result.get('token') });
    assert.equal((await status.json()).paymentStatus, 'paid');
    const { paidUpdates, shipments } = calls;
    await processPendingOrders();
    assert.equal(calls.paidUpdates, paidUpdates + 1);
    assert.equal(calls.shipments, shipments + 1);
  });

  await test('authenticated status checks recover delayed completion without accepting a mismatched provider amount', async () => {
    const order = await startCheckout();
    const provider = makeCommerceTransactions.get(order.transactionId);
    provider.status = 'COMPLETED';
    provider.amount = '1.00';
    const token = getOrder(order.id).statusToken;
    assert.equal((await (await api(`/api/orders/${order.id}`, { token })).json()).paymentStatus, 'pending');
    provider.amount = '14.99';
    assert.equal((await (await api(`/api/orders/${order.id}`, { token })).json()).paymentStatus, 'paid');
    await processPendingOrders();
  });

  await test('a cancelled payment stays cancelled and a mismatched return does not expose a status token', async () => {
    const order = await startCheckout();
    makeCommerceTransactions.get(order.transactionId).status = 'CANCELLED';
    const { paidUpdates, shipments } = calls;
    const cancelled = await api('/api/payments/cancel', { method: 'POST', body: providerMessage(order, 'CANCELLED'), redirect: 'manual' });
    assert.match(cancelled.headers.get('location'), /status=cancelled/);
    assert.equal(getOrder(order.id).paymentStatus, 'cancelled');
    const mismatch = await api('/api/payments/cancel', { method: 'POST', body: providerMessage(order, 'CANCELLED', { transaction: 'another-transaction' }), redirect: 'manual' });
    assert.doesNotMatch(mismatch.headers.get('location'), /token=/);
    await processPendingOrders();
    assert.equal(calls.paidUpdates, paidUpdates);
    assert.equal(calls.shipments, shipments);
  });

  await test('MakeCommerce completion requires the stored transaction ID and EUR currency', async () => {
    const order = await startCheckout();
    const completion = { reference: String(order.id), status: 'COMPLETED', amount: '14.99', transaction: order.transactionId, currency: 'EUR' };
    const { paidUpdates, shipments } = calls;
    for (const fields of [{ transaction: undefined }, { transaction: 'different-transaction' }, { currency: undefined }, { currency: 'USD' }]) {
      const response = await api('/api/webhooks/makecommerce', {
        method: 'POST', body: signedMessage({ ...completion, ...fields }),
      });
      assert.equal(response.status, 200);
      assert.equal(getOrder(order.id).paymentStatus, 'pending');
    }
    assert.equal(calls.paidUpdates, paidUpdates);
    assert.equal(calls.shipments, shipments);
  });

  await test('WooCommerce cannot confirm payment for current or previously stored MakeCommerce orders', async () => {
    const { paidUpdates, shipments } = calls;
    const awaitingTransaction = await startCheckout();
    updateOrder(awaitingTransaction.id, { transactionId: undefined });
    const legacy = await startCheckout();
    updateOrder(legacy.id, { paymentProvider: undefined });

    for (const order of [awaitingTransaction, legacy]) {
      const body = { id: order.id, status: 'processing', date_paid: new Date().toISOString() };
      const response = await notifyWooCommerce(body);
      assert.equal(response.status, 200);
      assert.equal(getOrder(order.id).paymentStatus, 'pending');
      assert.equal(getOrder(order.id).shippingStatus, 'not_created');
    }
    assert.equal(calls.paidUpdates, paidUpdates);
    assert.equal(calls.shipments, shipments);
  });

  await test('WooCommerce-owned payment and refund webhooks preserve fulfillment and payment state', async () => {
    const order = saveOrder({
      ...orderPayload(),
      id: 7001,
      paymentProvider: 'woocommerce',
      status: 'pending',
      paymentStatus: 'pending',
      shippingStatus: 'not_created',
    });
    const { paidUpdates, shipments } = calls;
    const body = { id: order.id, status: 'processing', date_paid: new Date().toISOString() };
    assert.equal((await notifyWooCommerce(body)).status, 200);
    assert.equal(getOrder(order.id).paymentStatus, 'paid');
    assert.equal(calls.shipments, shipments);
    await processPendingOrders();
    assert.equal(getOrder(order.id).shippingStatus, 'registered');
    assert.equal(calls.shipments, shipments + 1);
    for (const status of ['refunded', 'processing', 'pending']) {
      assert.equal((await notifyWooCommerce({ ...body, status })).status, 200);
    }
    await processPendingOrders();
    assert.equal(getOrder(order.id).paymentStatus, 'refunded');
    assert.equal(calls.paidUpdates, paidUpdates);
    assert.equal(calls.shipments, shipments + 1);
  });
} finally {
  await new Promise((resolve) => server.close(resolve));
  globalThis.fetch = originalFetch;
  closeStore();
  fs.rmSync(tempDir, { recursive: true, force: true });
}
