import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { getOrder, getReviewItems } from './store.js';
import { MakeCommerceService } from './services/makecommerceService.js';
import { WooCommerceService } from './services/woocommerceService.js';

if (!config.orderDataDir || !fs.existsSync(path.join(config.orderDataDir, 'orders.sqlite'))) {
  console.error('Set ORDER_DATA_DIR to the directory containing the running API\'s orders.sqlite database.');
  process.exitCode = 1;
} else if (process.argv[2]) {
  const orderId = process.argv[2];
  const order = getOrder(orderId);
  const result = { orderId, localOrderFound: Boolean(order) };
  if (order) {
    Object.assign(result, {
      transactionId: order.transactionId, amount: order.amount, localPaymentStatus: order.paymentStatus,
      localOrderStatus: order.status, paymentSyncStatus: order.paymentSyncStatus, shippingStatus: order.shippingStatus,
    });
    if (order.transactionId && config.makecommerce.enabled) {
      try {
        const transaction = await new MakeCommerceService().getTransaction(order.transactionId);
        result.makecommerce = {
          id: transaction.id, reference: transaction.reference, status: transaction.status,
          amount: transaction.amount, currency: transaction.currency,
        };
      } catch (error) { result.makecommerceError = error.message; }
    }
  }
  if (config.woocommerce.enabled) {
    try {
      const wooOrder = await new WooCommerceService().getOrder(orderId);
      result.woocommerce = { status: wooOrder.status, transactionId: wooOrder.transaction_id, paidAt: wooOrder.date_paid };
    } catch (error) { result.woocommerceError = error.message; }
  }
  result.reviewItems = getReviewItems().filter((item) => String(item.orderId) === orderId);
  console.log(JSON.stringify(result, null, 2));
} else {
  const items = getReviewItems();
  console.log(items.length ? JSON.stringify(items, null, 2) : 'No orders currently require review.');
}
