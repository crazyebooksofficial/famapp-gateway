import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = path.resolve('data');
const DB_PATH = path.join(DATA_DIR, 'db.json');

const DEFAULT_DB = {
  orders: [],
  transactions: [],
  processedEmailIds: [],
};

function ensureDb() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(DB_PATH)) {
    fs.writeFileSync(DB_PATH, JSON.stringify(DEFAULT_DB, null, 2));
  }
}

export function readDb() {
  ensureDb();
  try {
    const raw = fs.readFileSync(DB_PATH, 'utf-8');
    const parsed = JSON.parse(raw);
    return {
      orders: Array.isArray(parsed.orders) ? parsed.orders : [],
      transactions: Array.isArray(parsed.transactions) ? parsed.transactions : [],
      processedEmailIds: Array.isArray(parsed.processedEmailIds) ? parsed.processedEmailIds : [],
    };
  } catch {
    return { orders: [], transactions: [], processedEmailIds: [] };
  }
}

export function writeDb(db) {
  ensureDb();
  if (Array.isArray(db.orders) && db.orders.length > 200) db.orders = db.orders.slice(0, 200);
  if (Array.isArray(db.transactions) && db.transactions.length > 200) db.transactions = db.transactions.slice(0, 200);
  fs.writeFileSync(DB_PATH, JSON.stringify(db, null, 2));
}

export function expireOldOrders(db, expiryMinutes = 5) {
  const now = Date.now();
  const cutoff = expiryMinutes * 60 * 1000;
  let changed = false;

  for (const order of db.orders) {
    if (order.status === 'PENDING' && now - new Date(order.createdAt).getTime() > cutoff) {
      order.status = 'EXPIRED';
      changed = true;
    }
  }
  return changed;
}

function isAfterOrderCreated(order, transaction) {
  const txTimeStr = transaction.emailAt || transaction.receivedAt;
  const txMs = Date.parse(txTimeStr || '');
  const ordMs = Date.parse(order.createdAt || '');
  if (!Number.isFinite(txMs) || !Number.isFinite(ordMs)) return true;
  // Allow 2-minute clock skew between Gmail SMTP server and Render
  return txMs >= ordMs - 2 * 60 * 1000;
}

/**
 * Matches an incoming credit amount against:
 * 1) Direct FAM_XXXXXXXX orderId hint if present in email/notification
 * 2) Oldest PENDING order with exact amount (created before/near email time)
 * 3) Recently EXPIRED order (last 30 mins) so late payments aren't lost
 */
export function matchOrderForTransaction(db, transaction) {
  const amt = Number(transaction.amount);
  const rawUpper = `${transaction.orderHint || ''} ${transaction.raw || ''}`.toUpperCase();

  // Priority 1: Direct session/orderId match if UPI note (tn) appeared in notification/email
  const idMatch = rawUpper.match(/FAM_[A-F0-9]{8}/);
  if (idMatch) {
    const directOrder = db.orders.find(
      (o) =>
        o.orderId === idMatch[0] &&
        (o.status === 'PENDING' || o.status === 'EXPIRED') &&
        Math.abs(Number(o.amount) - amt) < 0.01 &&
        isAfterOrderCreated(o, transaction)
    );
    if (directOrder) {
      directOrder.latePayment = directOrder.status === 'EXPIRED';
      directOrder.status = 'PAID';
      directOrder.paidAt = transaction.receivedAt;
      directOrder.transactionId = transaction.txId;
      transaction.matchedOrderId = directOrder.orderId;
      return directOrder;
    }
  }

  // Priority 2: Match oldest PENDING order with exact amount
  const pendingOrder = [...db.orders]
    .reverse()
    .find(
      (o) =>
        o.status === 'PENDING' &&
        Math.abs(Number(o.amount) - amt) < 0.01 &&
        isAfterOrderCreated(o, transaction)
    );

  if (pendingOrder) {
    pendingOrder.status = 'PAID';
    pendingOrder.paidAt = transaction.receivedAt;
    pendingOrder.transactionId = transaction.txId;
    pendingOrder.latePayment = false;
    transaction.matchedOrderId = pendingOrder.orderId;
    return pendingOrder;
  }

  // Priority 3: Late payment recovery within 30 minutes
  const lateCutoff = Date.now() - 30 * 60 * 1000;
  const expiredOrder = db.orders.find(
    (o) =>
      o.status === 'EXPIRED' &&
      Math.abs(Number(o.amount) - amt) < 0.01 &&
      new Date(o.createdAt).getTime() >= lateCutoff &&
      isAfterOrderCreated(o, transaction)
  );

  if (expiredOrder) {
    expiredOrder.status = 'PAID';
    expiredOrder.paidAt = transaction.receivedAt;
    expiredOrder.transactionId = transaction.txId;
    expiredOrder.latePayment = true;
    transaction.matchedOrderId = expiredOrder.orderId;
    return expiredOrder;
  }

  return null;
}