import { config } from '../config.js';

const CACHE_MS = 6 * 60 * 60 * 1000;
const RATE_CACHE_MS = 5 * 60 * 1000;
const cache = new Map();
const shippingAppInfo = Buffer.from(JSON.stringify({
  module: 'ChaiAndCity',
  module_version: '1.0.0',
  platform: 'Custom',
  platform_version: '1.0',
})).toString('base64');

function headers(extra = {}) {
  const { shopId, secretKey, shopInstance } = config.makecommerce;
  return {
    Authorization: `Basic ${Buffer.from(`${shopId}:${secretKey}`).toString('base64')}`,
    accept: 'application/json',
    'Content-Type': 'application/json',
    'makecommerce-shop-instance': shopInstance,
    'makecommerce-shipping-appinfo': shippingAppInfo,
    'makecommerce-user-locale': 'en',
    ...extra,
  };
}

async function request(path, options = {}) {
  const method = options.method || 'GET';
  const response = await fetch(`${config.makecommerce.shippingApiUrl}${path}`, {
    ...options, signal: options.signal || AbortSignal.timeout(15_000), headers: headers(options.headers),
  });
  const responseText = await response.text();
  let body;
  try {
    body = responseText ? JSON.parse(responseText) : null;
  } catch {
    body = null;
  }
  if (!response.ok) {
    const message = typeof body?.message === 'string' ? body.message : 'No provider error message.';
    const providerErrors = Array.isArray(body?.errors)
      ? body.errors.map((error) => [error?.code, error?.field, error?.message].filter(Boolean).join(': ')).filter(Boolean).slice(0, 5)
      : [];
    const requestId = response.headers.get('x-request-id') || response.headers.get('request-id');
    console.error('MakeCommerce Shipping API request failed', {
      method,
      path,
      status: response.status,
      message,
      errors: providerErrors,
      requestId,
    });
    throw new Error(`MakeCommerce Shipping API ${method} ${path} failed with HTTP ${response.status}: ${message}${requestId ? ` (request ${requestId})` : ''}`);
  }
  if (body === null) throw new Error(`MakeCommerce Shipping API ${method} ${path} returned an invalid JSON response.`);
  return body;
}

async function cached(key, loader, ttl = CACHE_MS) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.promise;
  const promise = Promise.resolve().then(loader);
  cache.set(key, { at: Date.now(), promise });
  promise.catch(() => { if (cache.get(key)?.promise === promise) cache.delete(key); });
  return promise;
}

export function isShippingEnabled() {
  return config.makecommerce.enabled && config.makecommerce.shippingEnabled;
}

export function isShippingCountrySupported(country) {
  return typeof country === 'string' && config.makecommerce.shippingCountries.includes(country);
}

// Option ids look like "pickuppoint:omniva" or "courier:dpd".
export function parseOptionId(id) {
  const [type, carrier] = String(id).split(':');
  return { type, carrier };
}

export class MakeCommerceShippingService {
  async connectShop(remoteAddress) {
    return request('/connect', {
      method: 'POST',
      body: JSON.stringify({ REMOTE_ADDR: remoteAddress }),
    });
  }

  async getShippingOptions(weight, country = config.makecommerce.country) {
    if (!isShippingCountrySupported(country)) throw new Error('Neatbalstīta piegādes valsts.');
    const rates = await cached(`rates:${country}:${weight}`, () => request('/rates', { method: 'POST', body: JSON.stringify({ weight, destination: country }) }), RATE_CACHE_MS);
    return ['pickuppoint', 'courier'].flatMap((type) => (rates?.[type] || []).map((rate) => ({
      id: `${type}:${rate.carrier}`,
      type,
      carrier: rate.carrier,
      name: rate.title,
      price: rate.price === null || rate.price === undefined || rate.price === '' ? null : Number(rate.price) / 100,
      image: rate.image,
    })));
  }

  async getPickupPoints(carrier, country = config.makecommerce.country) {
    if (!/^[a-z0-9_-]+$/i.test(carrier || '')) throw new Error('Nederīgs pārvadātājs.');
    if (!isShippingCountrySupported(country)) throw new Error('Neatbalstīta piegādes valsts.');
    const points = await cached(`points:${country}:${carrier}`, () => request(`/pickuppoint/${country.toLowerCase()}`, { headers: { 'makecommerce-carrier': carrier } }));
    return (points || []).map((point) => ({
      id: String(point.id),
      name: point.name,
      address: point.address,
      city: point.city,
    }));
  }
  // Registers the shipment in MakeCommerce so it appears under Deliveries in the shop's MakeCommerce tab.
  async createShipment(order) {
    const { type, carrier } = parseOptionId(order.delivery.method);
    if (!['pickuppoint', 'courier'].includes(type) || !carrier) throw new Error(`Unsupported MakeCommerce shipping method: ${order.delivery.method}`);
    const country = order.delivery.country;
    const address = order.delivery.address || {};
    const destination = type === 'pickuppoint'
      ? { id: String(order.delivery.location), country }
      : { zip: address.postcode, country, city: address.city, street: address.street };
    const created = await request('/shipments', {
      method: 'POST',
      headers: { 'makecommerce-carrier': carrier, 'makecommerce-method': type },
      body: JSON.stringify([{
        order: { id: String(order.id), reference: String(order.id) },
        destination,
        recipient: {
          name: `${order.customer.firstName} ${order.customer.lastName}`.trim(),
          phone: order.customer.phone,
          email: order.customer.email,
        },
      }]),
    });
    return { shipmentId: created.trackingId || created.shipment?.id || null, status: created.shipment?.status || 'CREATED' };
  }
}
