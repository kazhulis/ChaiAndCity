import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';

let database;
let transactionOpen = false;

export function initializeStore() {
  if (database) return;
  const directory = config.orderDataDir || path.join(path.dirname(fileURLToPath(import.meta.url)), 'data');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, 'orders.sqlite');
  fs.closeSync(fs.openSync(file, 'a', 0o600));
  const connection = new DatabaseSync(file);
  try {
    connection.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS payment_events (
        id TEXT PRIMARY KEY, order_id TEXT, transaction_id TEXT, status TEXT NOT NULL,
        received_at TEXT NOT NULL, review_reason TEXT
      );
      CREATE TABLE IF NOT EXISTS migrations (name TEXT PRIMARY KEY);
    `);
    database = connection;
    transact(() => {
      if (connection.prepare("SELECT 1 FROM migrations WHERE name = 'legacy_orders_json'").get()) return;
      const legacyFile = path.join(directory, 'orders.json');
      if (fs.existsSync(legacyFile)) {
        const legacy = JSON.parse(fs.readFileSync(legacyFile, 'utf8'));
        if (!legacy || typeof legacy !== 'object' || Array.isArray(legacy)) throw new Error('Invalid legacy orders data.');
        for (const [id, order] of Object.entries(legacy)) {
          if (!order || String(order.id) !== id) throw new Error('Invalid legacy order record.');
          if (order.paymentStatus === 'paid' && order.shippingStatus === 'not_created') {
            order.shippingStatus = 'requires_review';
            order.shipmentError = 'Migrated paid order. Verify fulfillment with the carrier before booking a shipment.';
          }
          connection.prepare('INSERT INTO orders (id, body) VALUES (?, ?)').run(id, JSON.stringify(order));
        }
      }
      connection.prepare("INSERT INTO migrations (name) VALUES ('legacy_orders_json')").run();
    });
  } catch (error) {
    database = undefined;
    connection.close();
    throw error;
  }
}

export function closeStore() {
  database?.close();
  database = undefined;
}

export function transact(operation) {
  initializeStore();
  if (transactionOpen) return operation();
  database.exec('BEGIN IMMEDIATE');
  transactionOpen = true;
  try {
    const result = operation();
    database.exec('COMMIT');
    return result;
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  } finally {
    transactionOpen = false;
  }
}

export function saveOrder(order) {
  initializeStore();
  database.prepare('INSERT INTO orders (id, body) VALUES (?, ?)').run(String(order.id), JSON.stringify(order));
  return order;
}

export function getOrder(id) {
  initializeStore();
  const row = database.prepare('SELECT body FROM orders WHERE id = ?').get(String(id));
  return row && JSON.parse(row.body);
}

export function updateOrder(id, changes) {
  return transact(() => {
    const current = getOrder(id);
    if (!current) return undefined;
    const updated = { ...current, ...changes };
    database.prepare('UPDATE orders SET body = ? WHERE id = ?').run(JSON.stringify(updated), String(id));
    return updated;
  });
}

export function recordPaymentEvent(id, event, apply) {
  return transact(() => {
    const result = database.prepare(`
      INSERT INTO payment_events (id, order_id, transaction_id, status, received_at)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING
    `).run(id, event.orderId, event.transactionId, event.status, new Date().toISOString());
    if (!result.changes) return;
    const reason = apply();
    if (reason) database.prepare('UPDATE payment_events SET review_reason = ? WHERE id = ?').run(reason, id);
    return reason;
  });
}

export function getWorkOrderIds(now) {
  initializeStore();
  return database.prepare(`
    SELECT id FROM orders WHERE
      (json_extract(body, '$.paymentSyncStatus') = 'pending'
        AND coalesce(json_extract(body, '$.paymentSyncNextAt'), 0) <= ?)
      OR (json_extract(body, '$.paymentSyncStatus') = 'working'
        AND json_extract(body, '$.paymentSyncLeaseUntil') <= ?)
      OR (json_extract(body, '$.paymentStatus') = 'paid'
        AND coalesce(json_extract(body, '$.paymentSyncStatus'), 'synced') = 'synced'
        AND json_extract(body, '$.shippingStatus') = 'not_created')
      OR json_extract(body, '$.shippingStatus') = 'creating'
  `).all(now, now).map(({ id }) => id);
}

export function claimPaymentLookups(now) {
  return transact(() => {
    const orders = database.prepare(`
      SELECT body FROM orders WHERE
        json_extract(body, '$.transactionId') IS NOT NULL
        AND coalesce(json_extract(body, '$.paymentProvider'), 'makecommerce') = 'makecommerce'
        AND json_extract(body, '$.paymentStatus') IN ('pending', 'cancelled', 'failed', 'expired')
        AND json_extract(body, '$.createdAt') >= ?
        AND coalesce(json_extract(body, '$.paymentLookupNextAt'), 0) <= ?
      ORDER BY coalesce(json_extract(body, '$.paymentLookupNextAt'), 0) LIMIT 5
    `).all(new Date(now - 7 * 24 * 60 * 60_000).toISOString(), now);
    return orders.map(({ body }) => {
      const order = JSON.parse(body);
      const recent = now - Date.parse(order.createdAt) < 60 * 60_000;
      const interval = recent ? 5 * 60_000 : 60 * 60_000;
      return updateOrder(order.id, { paymentLookupNextAt: now + interval });
    });
  });
}

export function getReviewItems() {
  initializeStore();
  const events = database.prepare(`
    SELECT 'payment_event' AS kind, order_id AS orderId, transaction_id AS transactionId,
           review_reason AS reason, received_at AS at
    FROM payment_events WHERE review_reason IS NOT NULL ORDER BY received_at
  `).all();
  const issues = database.prepare(`
    SELECT body FROM orders WHERE json_extract(body, '$.checkoutError') IS NOT NULL
      OR json_extract(body, '$.paymentSyncError') IS NOT NULL
      OR json_extract(body, '$.refundShippingReview') IS NOT NULL
      OR json_extract(body, '$.shippingStatus') IN ('creating', 'requires_review')
  `).all().flatMap(({ body }) => {
    const order = JSON.parse(body);
    const items = [];
    if (order.checkoutError && !order.transactionId) items.push({
      kind: 'checkout', orderId: String(order.id), reason: order.checkoutError,
    });
    if (order.paymentSyncError) items.push({
      kind: 'payment_sync', orderId: String(order.id), transactionId: order.transactionId, reason: order.paymentSyncError,
    });
    if (['creating', 'requires_review'].includes(order.shippingStatus)) items.push({
      kind: 'shipment', orderId: String(order.id), reason: order.shipmentError || 'Shipment registration in progress.',
    });
    if (order.refundShippingReview) items.push({
      kind: 'shipment', orderId: String(order.id), reason: order.refundShippingReview,
    });
    return items;
  });
  return [...events, ...issues];
}
