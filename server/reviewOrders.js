import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { getReviewItems } from './store.js';

if (!config.orderDataDir || !fs.existsSync(path.join(config.orderDataDir, 'orders.sqlite'))) {
  console.error('Set ORDER_DATA_DIR to the directory containing the running API\'s orders.sqlite database.');
  process.exitCode = 1;
} else {
  const items = getReviewItems();
  console.log(items.length ? JSON.stringify(items, null, 2) : 'No orders currently require review.');
}
