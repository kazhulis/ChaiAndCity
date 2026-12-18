import crypto from 'node:crypto';
import cors from 'cors';
import express from 'express';
import { assertProductionConfig, config } from './config.js';
import { ValidationError } from './errors.js';
import { acceptMakeCommercePayment, acceptWooCommerceOrder, createOrderProcessor, reconcileMakeCommercePayment } from './paymentWorkflow.js';
import { rateLimit } from './rateLimit.js';
import { MakeCommerceService, calculateTotal, verifyMac } from './services/makecommerceService.js';
import { MakeCommerceShippingService, isShippingCountrySupported, isShippingEnabled, parseOptionId } from './services/makecommerceShippingService.js';
import { SwotzyService } from './services/swotzyService.js';
import { WooCommerceService } from './services/woocommerceService.js';
import { claimPaymentLookups, getOrder, initializeStore, saveOrder, transact, updateOrder } from './store.js';
import { canonicalizeDelivery, validateOrder } from './validation.js';

assertProductionConfig();
initializeStore();
const app = express();
const woocommerce = new WooCommerceService();
const swotzy = new SwotzyService();
const makecommerce = new MakeCommerceService();
app.set('trust proxy', 1);

const allowedOrigins = [
  config.frontendUrl,
  ...(config.nodeEnv === 'production' ? [] : ['http://localhost:5173']),
];

app.use(cors({
  origin: allowedOrigins,
}));
app.use(express.json({ verify: (request, _response, buffer) => { request.rawBody = buffer; } }));
app.use(express.urlencoded({ extended: false }));

const readLimiter = rateLimit({ windowMs: 60_000, max: 120 });
const checkoutLimiter = rateLimit({ windowMs: 10 * 60_000, max: 15 });
const shippingSetupLimiter = rateLimit({ windowMs: 60 * 60_000, max: 5 });
app.use('/api/shipping', readLimiter);
app.use('/api/orders', readLimiter);
app.use('/api/products', readLimiter);

app.get('/api/products/prices', async (_request, response, next) => {
  try { response.json(await woocommerce.getPriceDetails()); } catch (error) { next(error); }
});

app.get('/api/health', (_request, response) => response.json({ ok: true, environment: config.nodeEnv }));

const mcShipping = new MakeCommerceShippingService();

// SHIPPING_PROVIDER=makecommerce (default) or swotzy decides who supplies rates, pickup points and shipments.
const useSwotzyShipping = config.shippingProvider === 'swotzy';

// Never silently fall back to mock shipping or a different provider.
async function createShipment(order) {
  if ((order.shipmentProvider || config.shippingProvider) === 'swotzy') {
    if (!config.swotzy.enabled) throw new Error('Swotzy shipping is not enabled.');
    return swotzy.createShipment(order);
  }
  if (!isShippingEnabled()) throw new Error('MakeCommerce Shipping is not enabled.');
  return mcShipping.createShipment(order);
}

const processPendingOrders = createOrderProcessor({
  wooCommerce: woocommerce, createShipment, shippingProvider: config.shippingProvider,
});

function loadPickupPoints(method, country) {
  if (useSwotzyShipping) return swotzy.getParcelLockers(method, country);
  return mcShipping.getPickupPoints(parseOptionId(method).carrier, country);
}

async function loadShippingOptions(itemCount = 1, country = config.makecommerce.country, method, parcelshopId) {
  if (!isShippingCountrySupported(country)) throw new ValidationError('Neatbalstīta piegādes valsts.');
  if (useSwotzyShipping) {
    if (!config.swotzy.enabled) throw new Error('Swotzy shipping is not enabled.');
    return swotzy.getShippingOptions(country, itemCount, method, parcelshopId);
  }
  if (!isShippingEnabled()) throw new Error('MakeCommerce Shipping is not enabled.');
  const count = Math.max(1, Math.min(Number.parseInt(itemCount, 10) || 1, 100));
  return mcShipping.getShippingOptions(count * config.makecommerce.itemWeightGrams, country);
}

app.get('/api/shipping/countries', (_request, response) => {
  const displayNames = new Intl.DisplayNames(['lv'], { type: 'region' });
  response.json(config.makecommerce.shippingCountries.map((code) => ({ code, name: displayNames.of(code) || code })));
});

app.post('/api/shipping/setup', shippingSetupLimiter, async (request, response, next) => {
  try {
    const setupToken = config.makecommerce.shippingSetupToken;
    const suppliedToken = request.header('authorization')?.replace(/^Bearer\s+/i, '');
    if (!setupToken) return response.status(503).json({ message: 'MakeCommerce pārvadājumu iestatīšana nav aktivizēta.' });
    if (setupToken.length < 32) return response.status(503).json({ message: 'Iestatīšanas tokenam jābūt vismaz 32 rakstzīmju garam.' });
    if (!suppliedToken) return response.status(401).json({ message: 'Ievadiet derīgu iestatīšanas tokenu.' });
    const expected = Buffer.from(setupToken);
    const received = Buffer.from(suppliedToken);
    if (received.length !== expected.length || !crypto.timingSafeEqual(received, expected)) {
      return response.status(401).json({ message: 'Ievadiet derīgu iestatīšanas tokenu.' });
    }
    if (!isShippingEnabled()) return response.status(503).json({ message: 'MakeCommerce Shipping API nav aktivizēts.' });
    const shopUrl = new URL(config.frontendUrl);
    if (shopUrl.protocol !== 'https:' || shopUrl.hostname === 'localhost') {
      throw new ValidationError('Iestatīšanai nepieciešams veikala publiskais HTTPS URL.');
    }
    const connection = await mcShipping.connectShop(shopUrl.origin);
    if (typeof connection?.jwt !== 'string' || !connection.jwt) {
      throw new Error('MakeCommerce connected the shop but did not return a Shipping Manager token.');
    }
    const managerUrl = new URL('/public/ui/', config.makecommerce.shippingManagerUrl);
    managerUrl.searchParams.set('jwt', connection.jwt);
    managerUrl.searchParams.set('locale', 'en');
    managerUrl.searchParams.set('platform', 'Custom');
    response.json({ managerUrl: managerUrl.toString() });
  } catch (error) { next(error); }
});

app.get('/api/shipping/options', async (request, response, next) => {
  try {
    if (Boolean(request.query.method) !== Boolean(request.query.parcelshop)) {
      throw new ValidationError('Lai aprēķinātu pakomāta cenu, jānorāda pārvadātājs un pakomāts.');
    }
    response.json(await loadShippingOptions(request.query.items, request.query.country, request.query.method, request.query.parcelshop));
  } catch (error) { next(error); }
});

app.get('/api/shipping/lockers', async (request, response, next) => {
  try {
    if (useSwotzyShipping || !isShippingEnabled()) {
      if (!isShippingCountrySupported(request.query.country)) throw new ValidationError('Neatbalstīta piegādes valsts.');
      return response.json(await swotzy.getParcelLockers(request.query.method, request.query.country));
    }
    const { type, carrier } = parseOptionId(request.query.method);
    if (type !== 'pickuppoint') return response.json([]);
    if (!isShippingCountrySupported(request.query.country)) throw new ValidationError('Neatbalstīta piegādes valsts.');
    response.json(await mcShipping.getPickupPoints(carrier, request.query.country));
  } catch (error) { next(error); }
});
app.post('/api/payments/sessions', checkoutLimiter, async (request, response, next) => {
  try {
    validateOrder(request.body);
    // A real payment must never be attached to a mock order.
    if (config.makecommerce.enabled && !config.woocommerce.enabled) {
      throw new ValidationError('Tiešsaistes maksājumiem jāaktivizē WooCommerce pasūtījumu izveide.');
    }
    const consentAcceptedAt = new Date().toISOString();
    const itemCount = request.body.items.reduce((sum, item) => sum + item.quantity, 0);
    // Price and shipping are always computed server-side; client-supplied amounts are ignored.
    const priceDetails = await woocommerce.getPriceDetails();
    if (request.body.items.some((item) => priceDetails[item.productId]?.inStock === false)) {
      throw new ValidationError('Kāda no precēm vairs nav noliktavā.');
    }
    const shippingOptions = await loadShippingOptions(
      itemCount,
      request.body.delivery.country,
      request.body.delivery.method,
      request.body.delivery.location,
    );
    const prices = Object.fromEntries(Object.entries(priceDetails).map(([id, details]) => [id, details.price]));
    const { shipping, total } = calculateTotal(request.body, shippingOptions, prices);
    const selectedShippingOption = shippingOptions.find((option) => option.id === request.body.delivery.method);
    const delivery = await canonicalizeDelivery(request.body.delivery, selectedShippingOption, loadPickupPoints);
    const orderRequest = {
      customer: Object.fromEntries(['firstName', 'lastName', 'email', 'phone'].map((field) =>
        [field, request.body.customer[field].trim()])),
      delivery: { ...delivery, cost: shipping },
      items: request.body.items.map(({ productId, quantity }) => ({ productId, quantity })),
      termsAccepted: true,
      privacyAccepted: true,
      consentAcceptedAt,
    };
    const wooOrder = await woocommerce.createOrder(orderRequest);
    if (config.woocommerce.enabled && (wooOrder.currency !== 'EUR' || !Number.isFinite(Number(wooOrder.total)) ||
        Math.round(Number(wooOrder.total) * 100) !== Math.round(total * 100) ||
        (!config.makecommerce.enabled && !isHttpsPaymentUrl(wooOrder.payment_url)))) {
      console.error('WooCommerce order cannot be used for checkout', { orderId: wooOrder.id });
      try { await woocommerce.cancelOrder(wooOrder.id); } catch (cancelError) {
        console.error(`Could not cancel mismatched WooCommerce order ${wooOrder.id}:`, cancelError);
      }
      throw new Error('WooCommerce did not return valid checkout details.');
    }
    const statusToken = crypto.randomBytes(32).toString('hex');
    const order = saveOrder({
      id: wooOrder.id,
      statusToken,
      wooCommerceOrderId: wooOrder.id,
      status: 'pending',
      paymentStatus: 'pending',
      paymentProvider: config.makecommerce.enabled ? 'makecommerce' : 'woocommerce',
      shippingStatus: 'not_created',
      shipmentProvider: config.shippingProvider,
      amount: total,
      paymentUrl: wooOrder.payment_url || null,
      customer: orderRequest.customer,
      delivery: orderRequest.delivery,
      items: orderRequest.items,
      termsAccepted: orderRequest.termsAccepted,
      privacyAccepted: orderRequest.privacyAccepted,
      consentAcceptedAt,
      createdAt: new Date().toISOString(),
    });
    if (config.makecommerce.enabled) {
      try {
        const transaction = await makecommerce.createTransaction({
          orderId: order.id,
          amount: total,
          customer: orderRequest.customer,
          ip: request.ip,
          country: orderRequest.delivery.country.toLowerCase(),
          locale: 'lv',
        });
        if (!transaction.transactionId || !isHttpsPaymentUrl(transaction.paymentUrl)) {
          throw new Error('MakeCommerce did not return valid checkout details.');
        }
        updateOrder(order.id, { paymentUrl: transaction.paymentUrl, transactionId: transaction.transactionId });
        order.paymentUrl = transaction.paymentUrl;
      } catch (error) {
        updateOrder(order.id, { checkoutError: 'Verify the MakeCommerce transaction before closing this WooCommerce order.' });
        console.error('Checkout could not start a MakeCommerce transaction', { orderId: order.id });
        throw error;
      }
    }
    response.status(201).json({ orderId: order.id, statusToken, checkoutUrl: order.paymentUrl, status: order.status });
  } catch (error) { next(error); }
});

function isHttpsPaymentUrl(value) {
  try { return new URL(value).protocol === 'https:'; } catch { return false; }
}

const paymentChecks = new Map();
async function checkMakeCommercePayment(order) {
  if (!config.makecommerce.enabled || !order?.transactionId ||
      !['pending', 'cancelled', 'failed', 'expired'].includes(order.paymentStatus)) return;
  if (paymentChecks.has(String(order.id))) return paymentChecks.get(String(order.id));
  const check = reconcileMakeCommercePayment(order, makecommerce).catch((error) => {
    console.error('MakeCommerce transaction lookup failed', { orderId: order.id, error: error.message });
  }).finally(() => paymentChecks.delete(String(order.id)));
  paymentChecks.set(String(order.id), check);
  return check;
}

app.get('/api/orders/:orderId', async (request, response, next) => {
  const order = getOrder(request.params.orderId);
  const token = request.header('x-order-status-token');
  const expected = order?.statusToken;
  // Do not reveal whether the order exists or its payment status without the secret token.
  if (!expected || !token || !/^[0-9a-f]{64}$/.test(token) ||
      !crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected))) {
    return response.status(404).json({ message: 'Pasūtījums nav atrasts.' });
  }
  try {
    await checkMakeCommercePayment(order);
    const current = getOrder(order.id);
    response.set('Cache-Control', 'no-store').json({ status: current.status, paymentStatus: current.paymentStatus });
  } catch (error) { next(error); }
});

function verifySignature(request, secret, headerName) {
  if (!secret) return false;
  const received = request.header(headerName);
  if (!received || !request.rawBody) return false;
  const expected = crypto.createHmac('sha256', secret).update(request.rawBody).digest('base64');
  const receivedBytes = Buffer.from(received);
  const expectedBytes = Buffer.from(expected);
  return receivedBytes.length === expectedBytes.length && crypto.timingSafeEqual(receivedBytes, expectedBytes);
}

app.post('/api/webhooks/woocommerce', async (request, response, next) => {
  try {
    if (!verifySignature(request, config.webhookSecrets.woocommerce, 'x-wc-webhook-signature')) return response.status(401).json({ message: 'Invalid webhook signature.' });
    acceptWooCommerceOrder(request.body, config.makecommerce.enabled);
    response.json({ received: true });
  } catch (error) { next(error); }
});

function parseSigned(body) {
  if (!verifyMac(body?.json, body?.mac)) return null;
  try { return JSON.parse(body.json); } catch { return null; }
}

function redirectToShop(response, status, orderId, statusToken) {
  const params = new URLSearchParams({ status, order: String(orderId || '') });
  // The fragment is available to the returning browser even when it opens a new tab.
  if (statusToken) params.set('token', statusToken);
  const url = `${config.frontendUrl.replace(/\/$/, '')}/#/maksajums?${params}`;
  response.set('Cache-Control', 'no-store').redirect(303, url);
}

// MakeCommerce POSTs the customer back here with form fields `json` and `mac`.
async function handleReturn(request, response) {
  const message = parseSigned(request.body);
  if (!message) return redirectToShop(response, 'failed', '');
  const initialOrder = getOrder(message.reference);
  const matches = initialOrder?.transactionId && initialOrder.transactionId === message.transaction &&
    (!initialOrder.paymentProvider || initialOrder.paymentProvider === 'makecommerce');
  console.info('MakeCommerce browser return', { orderId: message.reference, status: message.status, matched: Boolean(matches) });
  // Orders imported from the October backend predate browser verification tokens.
  const statusToken = matches ? transact(() => {
    const current = getOrder(initialOrder.id);
    return current.statusToken || updateOrder(current.id, { statusToken: crypto.randomBytes(32).toString('hex') }).statusToken;
  }) : undefined;
  try { acceptMakeCommercePayment(message, request.body.json); } catch (error) {
    console.error('MakeCommerce return handling failed', error);
    return redirectToShop(response, 'pending', message.reference, statusToken);
  }
  if (!matches) return redirectToShop(response, 'pending', message.reference);
  await checkMakeCommercePayment(getOrder(message.reference));
  const order = getOrder(message.reference);
  const status = order.paymentStatus === 'paid' ? 'success' : order.paymentStatus || 'pending';
  redirectToShop(response, status, message.reference, statusToken);
}
app.post(['/api/payments/return', '/api/payments/cancel'], (request, response, next) => {
  handleReturn(request, response).catch(next);
});

app.post('/api/webhooks/makecommerce', (request, response) => {
  const message = parseSigned(request.body);
  if (!message) {
    console.warn('MakeCommerce notification rejected: invalid signature');
    return response.status(401).json({ message: 'Invalid signature.' });
  }
  try {
    console.info('MakeCommerce notification', { orderId: message.reference, status: message.status });
    acceptMakeCommercePayment(message, request.body.json);
    response.status(200).json({ received: true });
  } catch (error) {
    console.error('MakeCommerce notification handling failed', error);
    response.status(500).json({ message: 'Notification processing failed; retry required.' });
  }
});
app.use((error, _request, response, _next) => {
  console.error(error);
  if (error instanceof ValidationError) return response.status(400).json({ message: error.message });
  if (error.type === 'entity.parse.failed' || error.type === 'entity.too.large') return response.status(400).json({ message: 'Nederīgs pieprasījums.' });
  response.status(500).json({ message: 'Radās kļūda. Lūdzu, mēģini vēlreiz vēlāk.' });
});

export { app, processPendingOrders };
if (config.nodeEnv !== 'test') {
  app.listen(config.port, () => console.log(`CHAI AND CITY API listening on http://localhost:${config.port}`));
  async function pollOrders() {
    try {
      if (config.makecommerce.enabled) {
        await Promise.all(claimPaymentLookups(Date.now()).map(checkMakeCommercePayment));
      }
      await processPendingOrders();
    } catch (error) { console.error('Order processor stopped this pass:', error); }
    setTimeout(pollOrders, 5_000).unref();
  }
  setImmediate(pollOrders);
}
