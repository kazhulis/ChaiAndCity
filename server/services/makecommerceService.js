import crypto from 'node:crypto';
import { config } from '../config.js';
import { ValidationError } from '../errors.js';

const FREE_SHIPPING_OVER = 40;

export function calculateTotal(order, shippingOptions, productPrices) {
  const subtotal = order.items.reduce((sum, item) => {
    const price = productPrices[item.productId];
    if (price === undefined) throw new ValidationError('Pasūtījumā ir nezināma prece.');
    return sum + price * item.quantity;
  }, 0);
  const option = shippingOptions.find((entry) => entry.id === order.delivery.method);
  if (!option) throw new ValidationError('Nederīgs piegādes veids.');
  const quotedShipping = option.price === null || option.price === undefined || option.price === '' ? NaN : Number(option.price);
  if (!Number.isFinite(quotedShipping) || quotedShipping < 0) {
    throw new ValidationError('Piegādes cena nav pieejama.');
  }
  const shipping = subtotal > FREE_SHIPPING_OVER ? 0 : quotedShipping;
  return { subtotal, shipping, total: Math.round((subtotal + shipping) * 100) / 100 };
}

export function verifyMac(json, mac) {
  const secret = config.makecommerce.secretKey;
  if (!secret || typeof json !== 'string' || typeof mac !== 'string' || !/^[0-9a-f]{128}$/i.test(mac)) return false;
  const expected = crypto.createHash('sha512').update(json + secret).digest();
  return crypto.timingSafeEqual(Buffer.from(mac, 'hex'), expected);
}

export class MakeCommerceService {
  async getTransaction(transactionId) {
    const { shopId, secretKey, apiUrl } = config.makecommerce;
    const response = await fetch(`${apiUrl}/v1/transactions/${encodeURIComponent(transactionId)}`, {
      signal: AbortSignal.timeout(8_000),
      headers: { Authorization: `Basic ${Buffer.from(`${shopId}:${secretKey}`).toString('base64')}` },
    });
    if (!response.ok) throw new Error(`MakeCommerce transaction lookup failed with HTTP ${response.status}.`);
    return response.json();
  }

  async createTransaction({ orderId, amount, customer, ip, country, locale }) {
    const { shopId, secretKey, apiUrl, publicApiUrl } = config.makecommerce;
    const callback = (path) => ({ url: `${publicApiUrl}${path}`, method: 'POST' });
    const response = await fetch(`${apiUrl}/v1/transactions`, {
      method: 'POST',
      signal: AbortSignal.timeout(15_000),
      headers: {
        Authorization: `Basic ${Buffer.from(`${shopId}:${secretKey}`).toString('base64')}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        transaction: {
          amount: amount.toFixed(2),
          currency: 'EUR',
          reference: String(orderId),
          merchant_data: String(orderId),
          transaction_url: {
            return_url: callback('/api/payments/return'),
            cancel_url: callback('/api/payments/cancel'),
            notification_url: callback('/api/webhooks/makecommerce'),
          },
        },
        customer: { email: customer.email, ip: String(ip || '').replace(/^::ffff:/, ''), country: country || customer.country || 'lv', locale },
        app_info: { module: 'ChaiAndCity', module_version: '1.0.0', platform: 'Custom', platform_version: '1.0' },
      }),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok) {
      const details = (body?.errors || []).map((error) => `${error.resource}.${error.field}: ${error.type}`).join(', ');
      throw new Error(`MakeCommerce: ${body?.message || response.status}${details ? ` (${details})` : ''}`);
    }
    const redirect = body?.payment_methods?.other?.find((method) => method.name === 'redirect');
    const paymentUrl = redirect?.url || body?._links?.Pay?.href;
    if (!paymentUrl) throw new Error('MakeCommerce neatgrieza maksājuma saiti.');
    return { transactionId: body.id, paymentUrl };
  }
}
