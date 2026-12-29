import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = path.resolve('data');
const DB_PATH = path.join(DATA_DIR, 'db.json');

const DEFAULT_DB = {
  orders: [],
  transactions: [],
  processedEmailIds: [],
  unmatchedCredits: [],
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
      unmatchedCredits: Array.isArray(parsed.unmatchedCredits) ? parsed.unmatchedCredits : [],
    };
  } catch {
    return { orders: [], transactions: [], processedEmailIds: [], unmatchedCredits: [] };
  }
}

export function writeDb(db) {
  ensureDb();
  if (Array.isArray(db.orders) && db.orders.length > 200) db.orders = db.orders.slice(0, 200);
  if (Array.isArray(db.transactions) && db.transactions.length > 200) db.transactions = db.transactions.slice(0, 200);
  if (Array.isArray(db.unmatchedCredits) && db.unmatchedCredits.length > 40) db.unmatchedCredits = db.unmatchedCredits.slice(0, 40);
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
 * Accepts quoted unique-paise amount, rounded base amount, or slight overpayment up to ₹1.00.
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
 * 2) Exact quoted amount on PENDING order (newest first)
 * 3) Base/range match on PENDING order (only when unambiguous!)
 * 4) Recently EXPIRED order (last 60 mins) with exact/unambiguous match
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
      directOrder.matchedAmount = amt;
      transaction.matchedOrderId = directOrder.orderId;
      return directOrder;
    }
  }

  // Priority 2: Exact quoted amount match on PENDING order (newest first)
  const exactPending = db.orders.find(
    (o) =>
      o.status === 'PENDING' &&
      Math.abs(Number(o.amount) - amt) < 0.01 &&
      isAfterOrderCreated(o, transaction)
  );
  if (exactPending) {
    exactPending.status = 'PAID';
    exactPending.paidAt = transaction.receivedAt;
    exactPending.transactionId = transaction.txId;
    exactPending.latePayment = false;
    exactPending.matchedAmount = amt;
    transaction.matchedOrderId = exactPending.orderId;
    return exactPending;
  }

  // Priority 3: Base/range match on PENDING orders (only if unambiguous for a single purchaseId)
  const pendingCandidates = db.orders.filter(
    (o) => o.status === 'PENDING' && amountMatchesOrder(o, amt) && isAfterOrderCreated(o, transaction)
  );
  const uniquePendingPurchases = new Set(pendingCandidates.map((o) => o.metadata?.purchaseId || o.orderId));
  if (uniquePendingPurchases.size === 1 && pendingCandidates.length > 0) {
    const picked = pendingCandidates[0];
    picked.status = 'PAID';
    picked.paidAt = transaction.receivedAt;
    picked.transactionId = transaction.txId;
    picked.latePayment = false;
    picked.matchedAmount = amt;
    transaction.matchedOrderId = picked.orderId;
    return picked;
  }

  // Priority 4: Late payment recovery within 60 minutes (exact quoted first, then unambiguous range)
  const lateCutoff = Date.now() - 60 * 60 * 1000;
  const exactExpired = db.orders.find(
    (o) =>
      o.status === 'EXPIRED' &&
      Math.abs(Number(o.amount) - amt) < 0.01 &&
      new Date(o.createdAt).getTime() >= lateCutoff &&
      isAfterOrderCreated(o, transaction)
  );
  if (exactExpired) {
    exactExpired.status = 'PAID';
    exactExpired.paidAt = transaction.receivedAt;
    exactExpired.transactionId = transaction.txId;
    exactExpired.latePayment = true;
    exactExpired.matchedAmount = amt;
    transaction.matchedOrderId = exactExpired.orderId;
    return exactExpired;
  }

  const expiredCandidates = db.orders.filter(
    (o) =>
      o.status === 'EXPIRED' &&
      amountMatchesOrder(o, amt) &&
      new Date(o.createdAt).getTime() >= lateCutoff &&
      isAfterOrderCreated(o, transaction)
  );
  const uniqueExpiredPurchases = new Set(expiredCandidates.map((o) => o.metadata?.purchaseId || o.orderId));
  if (uniqueExpiredPurchases.size === 1 && expiredCandidates.length > 0) {
    const picked = expiredCandidates[0];
    picked.status = 'PAID';
    picked.paidAt = transaction.receivedAt;
    picked.transactionId = transaction.txId;
    picked.latePayment = true;
    picked.matchedAmount = amt;
    transaction.matchedOrderId = picked.orderId;
    return picked;
  }

  return null;
}

/**
 * Record a PAID order learned from Supabase after a Render restart.
 */
export function adoptPaidOrder(db, { orderId, purchaseId, amount, baseAmount, transaction }) {
  const existing = db.orders.find((o) => o.orderId === orderId);
  const paidAt = transaction?.receivedAt || new Date().toISOString();
  const transactionId = transaction?.txId || null;
  if (existing) {
    existing.status = 'PAID';
    existing.paidAt = paidAt;
    existing.transactionId = transactionId;
    existing.matchedAmount = Number(amount);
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
    matchedAmount: Number(amount),
  };
  db.orders.unshift(order);
  return order;
}
