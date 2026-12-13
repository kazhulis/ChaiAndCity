import 'dotenv/config';
import { isIP } from 'node:net';
import { isAbsolute } from 'node:path';

function required(name) {
  const value = process.env[name];
  if (!value?.trim() || /^(?:(?:ck|cs)_)?replace_me$/i.test(value.trim())) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function httpsUrl(name, value) {
  const url = URL.canParse(value) ? new URL(value) : null;
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error(`${name} must be an HTTPS URL without credentials, a query or a fragment.`);
  }
  return url;
}

function publicHttpsUrl(name) {
  const url = httpsUrl(name, required(name));
  const host = url.hostname.replace(/\.$/, '');
  if (isIP(host.replace(/^\[|\]$/g, '')) || !host.includes('.') || /\.(?:localhost|local|test|invalid|example)$/.test(host)) {
    throw new Error(`${name} must use a public DNS hostname.`);
  }
  return url;
}

const shippingCountries = (process.env.SHIPPING_COUNTRIES || process.env.SHIPPING_COUNTRY || 'LV')
  .split(',')
  .map((country) => country.trim().toUpperCase())
  .filter(Boolean);

if (!shippingCountries.length || shippingCountries.some((country) => !/^[A-Z]{2}$/.test(country))) {
  throw new Error('SHIPPING_COUNTRIES must contain comma-separated ISO 3166-1 alpha-2 country codes.');
}

// Who supplies shipping rates, pickup points and shipments: 'makecommerce' (default) or 'swotzy'.
const shippingProvider = (process.env.SHIPPING_PROVIDER || 'makecommerce').toLowerCase();
if (!['makecommerce', 'swotzy'].includes(shippingProvider)) throw new Error('SHIPPING_PROVIDER must be makecommerce or swotzy.');

export const config = {
  shippingProvider,
  port: Number(process.env.PORT || 3001),
  frontendUrl: process.env.FRONTEND_URL || 'http://localhost:5173',
  nodeEnv: process.env.NODE_ENV || 'development',
  orderDataDir: process.env.ORDER_DATA_DIR,
  woocommerce: {
    enabled: process.env.WOOCOMMERCE_ENABLED === 'true',
    url: process.env.WOOCOMMERCE_URL,
    consumerKey: process.env.WOOCOMMERCE_CONSUMER_KEY,
    consumerSecret: process.env.WOOCOMMERCE_CONSUMER_SECRET,
    paymentMethod: process.env.WOOCOMMERCE_PAYMENT_METHOD || undefined,
  },
  makecommerce: {
    enabled: process.env.MAKECOMMERCE_ENABLED === 'true',
    shopId: process.env.MAKECOMMERCE_SHOP_ID,
    secretKey: process.env.MAKECOMMERCE_SECRET_KEY,
    apiUrl: process.env.MAKECOMMERCE_API_URL
      || (process.env.MAKECOMMERCE_TEST === 'false' ? 'https://api.maksekeskus.ee' : 'https://api.test.maksekeskus.ee'),
    shippingEnabled: process.env.MAKECOMMERCE_SHIPPING_ENABLED === 'true',
    shippingApiUrl: process.env.MAKECOMMERCE_SHIPPING_API_URL
      || (process.env.MAKECOMMERCE_TEST === 'false' ? 'https://shipping.makecommerce.net' : 'https://shipping.test.makecommerce.net'),
    shippingManagerUrl: process.env.MAKECOMMERCE_SHIPPING_MANAGER_URL
      || (process.env.MAKECOMMERCE_TEST === 'false' ? 'https://shipping-manager.makecommerce.net' : 'https://shipping-manager.test.makecommerce.net'),
    shopInstance: process.env.MAKECOMMERCE_SHOP_INSTANCE || 'chaiandcity-web',
    shippingSetupToken: process.env.MAKECOMMERCE_SHIPPING_SETUP_TOKEN,
    country: shippingCountries[0],
    shippingCountries: [...new Set(shippingCountries)],
    itemWeightGrams: Number(process.env.ITEM_WEIGHT_GRAMS || 100),
    publicApiUrl: (process.env.PUBLIC_API_URL || `http://localhost:${process.env.PORT || 3001}`).replace(/\/$/, ''),
  },
  swotzy: {
    enabled: process.env.SWOTZY_ENABLED === 'true',
    apiUrl: process.env.SWOTZY_API_URL || 'https://api.swotzy.com/public',
    // HTTP Basic credentials: apiUser + apiToken (or SWOTZY_API_TOKEN as "user:password").
    apiUser: process.env.SWOTZY_API_USER || '',
    apiToken: process.env.SWOTZY_API_TOKEN,
    currency: process.env.SWOTZY_CURRENCY || 'EUR',
    rateZip: process.env.SWOTZY_RATE_ZIP || '',
    // Carriers checked for parcel lockers; keep the list short to stay within Swotzy rate limits.
    parcelCarriers: (process.env.SWOTZY_PARCEL_CARRIERS || 'OMNIVA,DPD,LATVIJAS_PASTS,VENIPAK,ITELLA')
      .split(',').map((carrier) => carrier.trim().toUpperCase()).filter((carrier) => /^[A-Z_]+$/.test(carrier)),
    // Overrides only; anything left empty is read from the WooCommerce store settings.
    sender: {
      full_name: process.env.SWOTZY_SENDER_NAME,
      company: process.env.SWOTZY_SENDER_COMPANY || null,
      phone: process.env.SWOTZY_SENDER_PHONE,
      email: process.env.SWOTZY_SENDER_EMAIL,
      address1: process.env.SWOTZY_SENDER_ADDRESS,
      zip: process.env.SWOTZY_SENDER_ZIP,
      city: process.env.SWOTZY_SENDER_CITY,
      country: process.env.SWOTZY_SENDER_COUNTRY,
    },
    package: {
      length: Number(process.env.SWOTZY_PACKAGE_LENGTH_CM || 20),
      width: Number(process.env.SWOTZY_PACKAGE_WIDTH_CM || 15),
      height: Number(process.env.SWOTZY_PACKAGE_HEIGHT_CM || 10),
    },
  },
  webhookSecrets: {
    woocommerce: process.env.WOOCOMMERCE_WEBHOOK_SECRET,
    payment: process.env.PAYMENT_WEBHOOK_SECRET,
  },
};

export function assertProductionConfig() {
  if (config.makecommerce.enabled) {
    required('MAKECOMMERCE_SHOP_ID');
    required('MAKECOMMERCE_SECRET_KEY');
  }
  if (config.nodeEnv !== 'production') return;

  const frontend = publicHttpsUrl('FRONTEND_URL');
  if (frontend.pathname !== '/') throw new Error('FRONTEND_URL must be the storefront origin.');
  config.frontendUrl = frontend.origin;
  if (!isAbsolute(required('ORDER_DATA_DIR'))) {
    throw new Error('ORDER_DATA_DIR must be an absolute path on persistent storage.');
  }
  if (!config.woocommerce.enabled) throw new Error('Production checkout requires WOOCOMMERCE_ENABLED=true.');
  httpsUrl('WOOCOMMERCE_URL', required('WOOCOMMERCE_URL'));
  required('WOOCOMMERCE_CONSUMER_KEY');
  required('WOOCOMMERCE_CONSUMER_SECRET');

  if (config.makecommerce.enabled) {
    if (process.env.MAKECOMMERCE_TEST !== 'false') {
      throw new Error('Production checkout requires MAKECOMMERCE_TEST=false.');
    }
    publicHttpsUrl('PUBLIC_API_URL');
    const api = httpsUrl('MAKECOMMERCE_API_URL', config.makecommerce.apiUrl);
    if (/(^|\.)test\./.test(api.hostname)) throw new Error('MAKECOMMERCE_API_URL must use the live environment.');
  } else {
    required('WOOCOMMERCE_WEBHOOK_SECRET');
  }

  if (config.shippingProvider === 'swotzy') {
    if (!config.swotzy.enabled) throw new Error('Swotzy shipping requires SWOTZY_ENABLED=true.');
    httpsUrl('SWOTZY_API_URL', config.swotzy.apiUrl);
    const token = required('SWOTZY_API_TOKEN');
    if (!config.swotzy.apiUser.trim() && !/^[^:]+:.+$/.test(token)) {
      throw new Error('Set SWOTZY_API_USER or provide a user:password value in SWOTZY_API_TOKEN.');
    }
    if (config.swotzy.currency !== 'EUR') throw new Error('Production checkout requires SWOTZY_CURRENCY=EUR.');
  } else {
    if (!config.makecommerce.enabled || !config.makecommerce.shippingEnabled) {
      throw new Error('MakeCommerce shipping requires MAKECOMMERCE_ENABLED=true and MAKECOMMERCE_SHIPPING_ENABLED=true.');
    }
    const api = httpsUrl('MAKECOMMERCE_SHIPPING_API_URL', config.makecommerce.shippingApiUrl);
    if (/(^|\.)test\./.test(api.hostname)) {
      throw new Error('MAKECOMMERCE_SHIPPING_API_URL must use the live environment.');
    }
  }

  if (!Number.isFinite(config.makecommerce.itemWeightGrams) || config.makecommerce.itemWeightGrams <= 0) {
    throw new Error('ITEM_WEIGHT_GRAMS must be a positive number.');
  }
}
