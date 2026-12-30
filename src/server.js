import 'dotenv/config';
import crypto from 'node:crypto';
import cors from 'cors';
import express from 'express';
import { parseFamNotification } from './parser.js';
import { parseWithAI } from './aiParser.js';
import { expireOldOrders, matchOrderForTransaction, readDb, writeDb } from './store.js';
import { notifySupabaseWebhook, pollGmailOnce, pollerStatus, recoverFromSupabase, startEmailPoller } from './emailPoller.js';

const app = express();
const PORT = Number(process.env.SERVER_PORT) || Number(process.env.PORT) || 3000;
const API_KEY = process.env.API_KEY || '';
const UPI_ID = process.env.UPI_ID || 'yourname@fam';
const MERCHANT_NAME = process.env.MERCHANT_NAME || 'FamStore';
const ORDER_EXPIRY_MINUTES = Number(process.env.ORDER_EXPIRY_MINUTES) || 5;

const DEFAULT_ALLOWED_ORIGINS = [
  'https://crazyebooksofficial.github.io',
  'http://localhost:8765',
  'http://127.0.0.1:8765',
  'http://localhost:3000',
];
const ALLOWED_ORIGINS = new Set([
  ...DEFAULT_ALLOWED_ORIGINS,
  ...String(process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
]);
app.use(cors({
  origin(origin, cb) {
    // Allow non-browser server-to-server calls (Apps Script, Supabase Edge, curl)
    if (!origin) return cb(null, true);
    if (ALLOWED_ORIGINS.has(origin)) return cb(null, true);
    return cb(Object.assign(new Error('Origin not allowed by CORS'), { status: 403 }));
  },
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'x-api-key', 'x-ingest-secret', 'x-event-id', 'x-idempotency-key', 'x-webhook-timestamp', 'x-ingest-timestamp'],
  maxAge: 600,
}));

// Lightweight bounded replay-protection cache (no Redis/external store)
const REPLAY_TTL_MS = 24 * 60 * 60 * 1000;
const REPLAY_MAX_KEYS = 2000;
const MAX_TIMESTAMP_SKEW_MS = Math.max(60, Number(process.env.WEBHOOK_MAX_SKEW_SEC) || 600) * 1000;
const seenWebhookEvents = new Map();

function pruneReplayCache(nowMs) {
  for (const [k, exp] of seenWebhookEvents) {
    if (exp <= nowMs) seenWebhookEvents.delete(k);
    else break;
  }
  while (seenWebhookEvents.size > REPLAY_MAX_KEYS) {
    const oldestKey = seenWebhookEvents.keys().next().value;
    if (oldestKey === undefined) break;
    seenWebhookEvents.delete(oldestKey);
  }
}

function parseHeaderTimestampMs(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (/^\d{10}$/.test(s)) return Number(s) * 1000;
  if (/^\d{13}$/.test(s)) return Number(s);
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) ? parsed : NaN;
}

function checkWebhookTimestamp(req) {
  const hdr = req.headers['x-webhook-timestamp'] || req.headers['x-ingest-timestamp'];
  if (!hdr) return { ok: true, tsMs: null };
  const tsMs = parseHeaderTimestampMs(hdr);
  if (!Number.isFinite(tsMs)) {
    return { ok: false, status: 400, error: 'Invalid webhook timestamp header' };
  }
  if (Math.abs(Date.now() - tsMs) > MAX_TIMESTAMP_SKEW_MS) {
    return { ok: false, status: 401, error: 'Webhook timestamp outside allowed window' };
  }
  return { ok: true, tsMs };
}

function isDuplicateEvent(eventKey) {
  const k = String(eventKey || '').trim();
  if (!k) return false;
  const now = Date.now();
  pruneReplayCache(now);
  const exp = seenWebhookEvents.get(k);
  return typeof exp === 'number' && exp > now;
}

function markEventSeen(eventKey) {
  const k = String(eventKey || '').trim();
  if (!k) return;
  const now = Date.now();
  seenWebhookEvents.set(k, now + REPLAY_TTL_MS);
  pruneReplayCache(now);
}
app.use(express.json({ limit: '256kb' }));
app.use(express.text({ type: 'text/plain', limit: '256kb' }));
app.use((req, _res, next) => {
  if (typeof req.body === 'string' && req.body.trim()) {
    try { req.body = JSON.parse(req.body); } catch (_e) { /* handled below */ }
  }
  next();
});
app.use((err, _req, res, next) => {
  if (err && (err instanceof SyntaxError || err.type === 'entity.parse.failed')) {
    return res.status(400).json({ ok: false, error: 'Invalid JSON body' });
  }
  if (err) {
    return res.status(err.status || 500).json({ ok: false, error: err.message || 'Server error' });
  }
  return next();
});

function requireApiKey(req, res, next) {
  if (!API_KEY) return next();
  const provided = String(req.headers['x-api-key'] || req.query.apiKey || '');
  if (!timingSafeSecretEqual(provided, API_KEY)) {
    return res.status(401).json({ ok: false, error: 'Invalid or missing x-api-key' });
  }
  return next();
}

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'famapp-gateway',
    version: '3.4.4',
    time: new Date().toISOString(),
    emailPoller: pollerStatus,
  });
});

// 1. Create a payment order / session (5-min expiry)
// Accepts optional `takenAmounts` from Supabase sales_log so unique paise never
// collide right after a Render restart!
app.post('/api/orders', requireApiKey, (req, res) => {
  const { amount, note = '', metadata = {}, uniquePaise = true, deviceId = null, forceNew = false, takenAmounts = [] } = req.body || {};
  const parsedAmount = Number(amount);

  if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
    return res.status(400).json({ ok: false, error: 'Valid positive amount is required' });
  }

  const db = readDb();
  expireOldOrders(db, ORDER_EXPIRY_MINUTES);
  const baseAmount = Math.round(parsedAmount * 100) / 100;
  const purchaseId = metadata?.purchaseId || null;
  const nowIso = new Date().toISOString();

  if (!forceNew && deviceId) {
    const existing = db.orders.find(
      (o) =>
        o.status === 'PENDING' &&
        o.deviceId === deviceId &&
        Math.abs(Number(o.baseAmount ?? o.amount) - baseAmount) < 0.01 &&
        (!purchaseId || o.metadata?.purchaseId === purchaseId) &&
        Date.parse(o.expiresAt || '') > Date.now() + 20_000
    );
    if (existing) {
      return res.status(200).json({ ok: true, reused: true, serverTime: nowIso, order: existing });
    }
  }

  if (deviceId) {
    for (const o of db.orders) {
      if (o.status === 'PENDING' && o.deviceId === deviceId) {
        const ageMs = Date.now() - Date.parse(o.createdAt || '');
        if (forceNew || ageMs > 30_000) {
          o.status = 'EXPIRED';
        }
      }
    }
  }

  let finalAmount = baseAmount;
  if (uniquePaise) {
    const activeAmounts = new Set(
      db.orders.filter((o) => o.status === 'PENDING').map((o) => Number(o.amount).toFixed(2))
    );
    if (Array.isArray(takenAmounts)) {
      for (const a of takenAmounts) {
        const n = Number(a);
        if (Number.isFinite(n) && n > 0) activeAmounts.add(n.toFixed(2));
      }
    }
    for (let p = 0; p <= 99; p++) {
      const candidate = Math.round((baseAmount + p / 100) * 100) / 100;
      if (!activeAmounts.has(candidate.toFixed(2))) {
        finalAmount = candidate;
        break;
      }
    }
  }

  const orderId = `FAM_${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  const createdAtMs = Date.now();
  const expiresAt = new Date(createdAtMs + ORDER_EXPIRY_MINUTES * 60 * 1000).toISOString();

  const upiParams = new URLSearchParams({
    pa: UPI_ID,
    pn: MERCHANT_NAME,
    am: finalAmount.toFixed(2),
    cu: 'INR',
    tn: note || orderId,
  });

  const order = {
    orderId,
    sessionId: orderId,
    deviceId,
    baseAmount,
    amount: finalAmount,
    note: note || orderId,
    metadata,
    status: 'PENDING',
    latePayment: false,
    upiLink: `upi://pay?${upiParams.toString()}`,
    createdAt: new Date(createdAtMs).toISOString(),
    expiresAt,
    paidAt: null,
    transactionId: null,
  };

  db.orders.unshift(order);
  writeDb(db);

  return res.status(201).json({ ok: true, serverTime: new Date(createdAtMs).toISOString(), order });
});

app.get('/api/orders/:orderId', (req, res) => {
  const db = readDb();
  if (expireOldOrders(db, ORDER_EXPIRY_MINUTES)) {
    writeDb(db);
  }

  const order = db.orders.find((o) => o.orderId === req.params.orderId);
  if (!order) {
    return res.status(404).json({ ok: false, error: 'Order not found' });
  }

  return res.json({
    ok: true,
    serverTime: new Date().toISOString(),
    orderId: order.orderId,
    sessionId: order.sessionId || order.orderId,
    status: order.status,
    paid: order.status === 'PAID',
    latePayment: Boolean(order.latePayment),
    baseAmount: order.baseAmount ?? order.amount,
    amount: order.amount,
    expiresAt: order.expiresAt || null,
    paidAt: order.paidAt,
    transactionId: order.transactionId,
  });
});

app.post('/api/orders/:orderId/cancel', (req, res) => {
  const db = readDb();
  const order = db.orders.find((o) => o.orderId === req.params.orderId);
  if (!order) {
    return res.status(404).json({ ok: false, error: 'Order not found' });
  }
  if (order.status === 'PAID') {
    return res.status(400).json({ ok: false, error: 'Order is already paid' });
  }

  order.status = 'CANCELLED';
  order.cancelledAt = new Date().toISOString();
  writeDb(db);

  return res.json({
    ok: true,
    orderId: order.orderId,
    sessionId: order.sessionId || order.orderId,
    status: 'CANCELLED',
  });
});

app.get('/api/orders', requireApiKey, (_req, res) => {
  const db = readDb();
  if (expireOldOrders(db, ORDER_EXPIRY_MINUTES)) {
    writeDb(db);
  }
  res.json({ ok: true, serverTime: new Date().toISOString(), orders: db.orders.slice(0, 50) });
});

app.post('/api/webhook/notification', requireApiKey, async (req, res) => {
  const tsCheck = checkWebhookTimestamp(req);
  if (!tsCheck.ok) return res.status(tsCheck.status).json({ ok: false, error: tsCheck.error });
  const eventKey = String(req.headers['x-event-id'] || req.headers['x-idempotency-key'] || req.body?.event_id || '').trim();
  if (eventKey && isDuplicateEvent('notif:' + eventKey)) {
    return res.status(200).json({ ok: true, duplicate: true, matched: false, reason: 'replay_ignored' });
  }
  const { title = '', text = '', packageName = '' } = req.body || {};

  let parsed = parseFamNotification({ title, text });
  if (!parsed) {
    parsed = await parseWithAI({ title, text });
  }
  if (!parsed) {
    return res.status(200).json({
      ok: true,
      matched: false,
      reason: 'Notification ignored (not an incoming credit)',
    });
  }

  const db = readDb();
  expireOldOrders(db, ORDER_EXPIRY_MINUTES);

  const txId = `TX_${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  const transaction = {
    txId,
    amount: parsed.amount,
    sender: parsed.sender,
    utr: parsed.utr,
    orderHint: parsed.orderHint || null,
    packageName,
    raw: parsed.raw,
    receivedAt: new Date().toISOString(),
    matchedOrderId: null,
  };

  if (eventKey) markEventSeen('notif:' + eventKey);
  const matchedOrder = matchOrderForTransaction(db, transaction);
  db.transactions.unshift(transaction);
  if (!matchedOrder) {
    if (!Array.isArray(db.unmatchedCredits)) db.unmatchedCredits = [];
    db.unmatchedCredits.unshift(transaction);
    db.unmatchedCredits = db.unmatchedCredits.slice(0, 40);
  }
  writeDb(db);

  if (matchedOrder) {
    notifySupabaseWebhook(matchedOrder).catch(() => {});
  } else {
    recoverFromSupabase(db, transaction)
      .then((recovered) => {
        if (recovered) {
          db.unmatchedCredits = (db.unmatchedCredits || []).filter((u) => u.txId !== txId);
          writeDb(db);
        }
      })
      .catch(() => {});
  }

  return res.json({
    ok: true,
    matched: Boolean(matchedOrder),
    latePayment: Boolean(matchedOrder?.latePayment),
    orderId: matchedOrder ? matchedOrder.orderId : null,
    transaction,
  });
});

let lastForcedPollMs = 0;
app.post('/api/poll-now', requireApiKey, async (_req, res) => {
  const user = process.env.GMAIL_USER;
  const pass = process.env.GMAIL_APP_PASSWORD;
  if (!user || !pass) return res.status(400).json({ ok: false, error: 'Gmail credentials not configured' });
  const now = Date.now();
  if (now - lastForcedPollMs < 8000) {
    return res.json({ ok: true, debounced: true, emailPoller: pollerStatus });
  }
  lastForcedPollMs = now;
  try {
    const out = await pollGmailOnce({ user, pass, expiryMinutes: ORDER_EXPIRY_MINUTES, forceScan: true });
    return res.json({ ok: true, ...out, emailPoller: pollerStatus });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message, emailPoller: pollerStatus });
  }
});

function timingSafeSecretEqual(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (!ba.length || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

// QR-only payment ingestion endpoint protected by x-ingest-secret.
// Accepts { amount, txn_id, utr, source_profile, received_at } and forwards atomically
// to Supabase famapp-payment Edge Function (dedupe by txn_id/utr, match pending order,
// or log into unmatched_credits with no auto-unlock).
app.post('/api/gmail-payment-ingest', async (req, res) => {
  const configuredSecret = String(process.env.INGEST_SECRET || process.env.API_KEY || '').trim();
  if (!configuredSecret) {
    return res.status(503).json({ ok: false, error: 'INGEST_SECRET is not configured' });
  }
  const provided = String(req.headers['x-ingest-secret'] || '').trim();
  if (!timingSafeSecretEqual(provided, configuredSecret)) {
    return res.status(401).json({ ok: false, error: 'Invalid or missing x-ingest-secret' });
  }

  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    return res.status(400).json({ ok: false, error: 'JSON object body required' });
  }
  const tsCheck = checkWebhookTimestamp(req);
  if (!tsCheck.ok) return res.status(tsCheck.status).json({ ok: false, error: tsCheck.error });

  const { amount, txn_id = null, utr = null, order_ref = null, source_profile = 'unknown', received_at = null, event_id = null } = req.body;
  const parsedAmount = Number(amount);
  if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
    return res.status(400).json({ ok: false, error: 'Valid positive amount is required' });
  }
  if (received_at) {
    const recvMs = Date.parse(String(received_at));
    if (!Number.isFinite(recvMs) || recvMs > Date.now() + MAX_TIMESTAMP_SKEW_MS) {
      return res.status(400).json({ ok: false, error: 'Invalid or future received_at timestamp' });
    }
  }
  const eventKey = String(req.headers['x-event-id'] || req.headers['x-idempotency-key'] || event_id || txn_id || utr || '').trim();
  if (eventKey && isDuplicateEvent('ingest:' + eventKey)) {
    return res.status(200).json({ ok: true, duplicate: true, reason: 'replay_ignored' });
  }

  const webhookUrl = process.env.SUPABASE_WEBHOOK_URL || 'https://ikrrdcyoeyzwedebgzbn.supabase.co/functions/v1/famapp-payment';
  const gwKey = String(process.env.API_KEY || '').trim();
  try {
    const resp = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-ingest-secret': configuredSecret,
        ...(gwKey ? { 'x-gateway-key': gwKey } : {}),
        ...(eventKey ? { 'x-event-id': eventKey } : {}),
        ...(tsCheck.tsMs ? { 'x-webhook-timestamp': String(tsCheck.tsMs) } : {}),
      },
      body: JSON.stringify({
        action: 'gmail_ingest',
        amount: Math.round(parsedAmount * 100) / 100,
        txn_id: txn_id ? String(txn_id).trim() : null,
        utr: utr ? String(utr).trim() : null,
        order_ref: order_ref ? String(order_ref).trim().toUpperCase() : null,
        source_profile: String(source_profile || 'unknown').trim().toLowerCase(),
        received_at: received_at || new Date().toISOString(),
      }),
      signal: AbortSignal.timeout(15000),
    });
    const data = await resp.json().catch(() => ({ ok: false, error: 'Invalid response from Supabase ingest' }));
    if (resp.ok && data?.ok && eventKey) markEventSeen('ingest:' + eventKey);
    return res.status(resp.status).json(data);
  } catch (err) {
    return res.status(502).json({ ok: false, error: err?.message || 'Supabase ingest failed' });
  }
});

app.get('/api/transactions', requireApiKey, (_req, res) => {
  const db = readDb();
  res.json({ ok: true, transactions: db.transactions.slice(0, 50), unmatchedCredits: (db.unmatchedCredits || []).slice(0, 20) });
});

app.use((_req, res) => {
  res.status(404).json({ ok: false, error: 'Not found' });
});

app.use((err, _req, res, _next) => {
  res.status(err?.status || 500).json({ ok: false, error: err?.message || 'Internal server error' });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`FamApp Gateway v3.4.4 running on http://0.0.0.0:${PORT}`);
  startEmailPoller({ expiryMinutes: ORDER_EXPIRY_MINUTES });
});
