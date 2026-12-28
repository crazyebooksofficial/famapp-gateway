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

/**
 * Does a credited amount belong to this order?
 *
 * The buyer is quoted baseAmount + unique paise (e.g. Rs 43.20). Buyers very
 * often type the round figure instead (Rs 43.00), and some UPI apps strip the
 * paise. Both are the same payment for the same order, so accept either the
 * quoted amount or the base amount, plus any overpayment up to Rs 1.
 */
export function amountMatchesOrder(order, amount) {
  const amt = Number(amount);
  if (!Number.isFinite(amt) || amt <= 0) return false;
  const charged = Number(order.amount);
  const base = Number(order.baseAmount ?? order.amount);
  const withinOneRupee = amt + 0.01 >= base && amt <= Math.max(charged, base) + 1.0;
  if (!withinOneRupee) return false;
  return Math.abs(amt - charged) < 0.01 || Math.abs(amt - base) < 0.01 || (amt > base && amt <= base + 1.0);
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
        amountMatchesOrder(o, amt) &&
        isAfterOrderCreated(o, transaction)
    );
    if (directOrder) {
      directOrder.latePayment = directOrder.status === 'EXPIRED';
      directOrder.status = 'PAID';
      directOrder.paidAt = transaction.receivedAt;
      directOrder.transactionId = transaction.txId;
      directOrder.matchedAmount = Number(transaction.amount);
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
        amountMatchesOrder(o, amt) &&
        isAfterOrderCreated(o, transaction)
    );

  if (pendingOrder) {
    pendingOrder.status = 'PAID';
    pendingOrder.paidAt = transaction.receivedAt;
    pendingOrder.transactionId = transaction.txId;
    pendingOrder.latePayment = false;
    pendingOrder.matchedAmount = Number(transaction.amount);
    transaction.matchedOrderId = pendingOrder.orderId;
    return pendingOrder;
  }

  // Priority 3: Late payment recovery within 60 minutes
  // (was 30 - a buyer stuck on a bank OTP can easily cross half an hour)
  const lateCutoff = Date.now() - 60 * 60 * 1000;
  const expiredOrder = db.orders.find(
    (o) =>
      o.status === 'EXPIRED' &&
      amountMatchesOrder(o, amt) &&
      new Date(o.createdAt).getTime() >= lateCutoff &&
      isAfterOrderCreated(o, transaction)
  );

  if (expiredOrder) {
    expiredOrder.status = 'PAID';
    expiredOrder.paidAt = transaction.receivedAt;
    expiredOrder.transactionId = transaction.txId;
    expiredOrder.latePayment = true;
    expiredOrder.matchedAmount = Number(transaction.amount);
    transaction.matchedOrderId = expiredOrder.orderId;
    return expiredOrder;
  }

  return null;
}

/**
 * Record a PAID order that we learned about from Supabase rather than from our
 * own store. Used when this process lost data/db.json (Render restart, redeploy
 * or free-tier spin-down) and a buyer had already paid.
 */
export function adoptPaidOrder(db, { orderId, purchaseId, amount, baseAmount, transaction }) {
  const existing = db.orders.find((o) => o.orderId === orderId);
  const paidAt = transaction?.receivedAt || new Date().toISOString();
  const transactionId = transaction?.txId || null;
  if (existing) {
    existing.status = 'PAID';
    existing.paidAt = paidAt;
    existing.transactionId = transactionId;
    existing.recovered = true;
    return existing;
  }
  const order = {
    orderId,
    sessionId: orderId,
    deviceId: null,
    baseAmount: Number(baseAmount ?? amount),
    amount: Number(amount),
    note: orderId,
    metadata: { purchaseId },
    status: 'PAID',
    latePayment: true,
    recovered: true,
    upiLink: '',
    createdAt: transaction?.emailAt || paidAt,
    expiresAt: null,
    paidAt,
    transactionId,
  };
  db.orders.unshift(order);
  return order;
}
