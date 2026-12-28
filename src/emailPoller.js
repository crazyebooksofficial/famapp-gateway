import crypto from 'node:crypto';
import { ImapFlow } from 'imapflow';
import { parseFamNotification } from './parser.js';
import { parseWithAI } from './aiParser.js';
import { adoptPaidOrder, expireOldOrders, matchOrderForTransaction, readDb, writeDb } from './store.js';

const ALLOWED_SENDER_HINTS = [
  'famapp',
  'fampay',
  'famx',
  'famcard',
  'triotech',
  'upi',
  'bank',
  'paytm',
  'phonepe',
  'gpay',
  'google pay',
  'navi',
];

const PAYMENT_SUBJECT_HINTS = [
  'famx',
  'fampay',
  'famapp',
  'you received',
  'money received',
  'payment received',
  'credited',
  'upi',
  '₹',
  'rs.',
  'rs ',
  'inr',
];

export const pollerStatus = {
  enabled: false,
  version: '3.3.0',
  intervalSec: 20,
  connected: false,
  throttled: false,
  lastThrottleAt: null,
  backoffUntil: null,
  lastPollAt: null,
  lastPollDurationMs: 0,
  lastPollError: null,
  lastScannedCount: 0,
  mailboxExists: 0,
  lastMatchedAt: null,
  totalMatched: 0,
  lastWebhookStatus: null,
  recentEvents: [],
};

function pushEvent(msg) {
  pollerStatus.recentEvents.unshift({ t: new Date().toISOString(), msg: String(msg).slice(0, 140) });
  if (pollerStatus.recentEvents.length > 12) pollerStatus.recentEvents.length = 12;
}

function decodeQuotedPrintable(input) {
  const unfolded = input.replace(/=\r?\n/g, '');
  const bytes = [];
  for (let i = 0; i < unfolded.length; i++) {
    if (unfolded[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(unfolded.slice(i + 1, i + 3))) {
      bytes.push(parseInt(unfolded.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      const code = unfolded.charCodeAt(i);
      if (code < 128) bytes.push(code);
      else {
        for (const b of Buffer.from(unfolded[i], 'utf8')) bytes.push(b);
      }
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function stripHtml(html) {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#8377;|&#x20b9;|&rupee;/gi, '₹')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractEmailBody(rawSource) {
  if (!rawSource) return '';
  const sepIdx = rawSource.search(/\r?\n\r?\n/);
  const headers = sepIdx >= 0 ? rawSource.slice(0, sepIdx) : '';
  const body = sepIdx >= 0 ? rawSource.slice(sepIdx).trim() : rawSource;

  const boundaryMatch = headers.match(/boundary="?([^";\r\n]+)"?/i);
  if (boundaryMatch) {
    const parts = body.split(`--${boundaryMatch[1]}`);
    const texts = [];
    for (const part of parts) {
      if (!part || part.startsWith('--')) continue;
      const pSep = part.search(/\r?\n\r?\n/);
      if (pSep < 0) continue;
      const pHdr = part.slice(0, pSep).toLowerCase();
      let pBody = part.slice(pSep).trim();
      if (!pHdr.includes('text/plain') && !pHdr.includes('text/html')) continue;
      if (pHdr.includes('quoted-printable')) {
        pBody = decodeQuotedPrintable(pBody);
      } else if (pHdr.includes('base64')) {
        try {
          pBody = Buffer.from(pBody.replace(/\s+/g, ''), 'base64').toString('utf8');
        } catch {
          // ignore
        }
      }
      texts.push(pHdr.includes('text/html') ? stripHtml(pBody) : pBody);
    }
    if (texts.length) return texts.join(' ').replace(/\s+/g, ' ').trim();
  }

  let decoded = body;
  const lowerHdr = headers.toLowerCase();
  if (lowerHdr.includes('content-transfer-encoding: quoted-printable')) {
    decoded = decodeQuotedPrintable(body);
  } else if (lowerHdr.includes('content-transfer-encoding: base64')) {
    try {
      decoded = Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8');
    } catch {
      // ignore
    }
  }
  return stripHtml(decoded);
}

function isLikelyPaymentEmail({ fromText = '', subject = '' }) {
  const fromLower = fromText.toLowerCase();
  const subjLower = subject.toLowerCase();
  if (subjLower.includes('monitor is down') || subjLower.includes('monitor is up') || fromLower.includes('uptimerobot')) {
    return false;
  }
  return ALLOWED_SENDER_HINTS.some((h) => fromLower.includes(h)) ||
    PAYMENT_SUBJECT_HINTS.some((h) => subjLower.includes(h));
}

function hasActiveOrRecentOrder(db) {
  const lateCutoff = Date.now() - 60 * 60 * 1000;
  return db.orders.some(
    (o) => o.status === 'PENDING' || (o.status === 'EXPIRED' && Date.parse(o.createdAt || '') >= lateCutoff)
  );
}

function supabaseWebhookUrl() {
  return process.env.SUPABASE_WEBHOOK_URL || 'https://ikrrdcyoeyzwedebgzbn.supabase.co/functions/v1/famapp-payment';
}

async function callEdge(body) {
  const webhookUrl = supabaseWebhookUrl();
  const apiKey = process.env.API_KEY || '';
  if (!webhookUrl || !apiKey) return null;
  try {
    const resp = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-gateway-key': apiKey },
      body: JSON.stringify(body),
    });
    const data = await resp.json().catch(() => null);
    return { status: resp.status, ok: resp.ok, data };
  } catch (err) {
    pushEvent(`edge call err: ${err.message}`);
    return null;
  }
}

/**
 * Ask Supabase which pending session this credit belongs to.
 *
 * This is the fix for the biggest failure mode we found: the gateway keeps its
 * orders in data/db.json, and Render wipes that file on every restart, redeploy
 * and free-tier spin-down. After a restart the gateway has no pending orders at
 * all, so a real payment arrives and matches nothing. Supabase keeps the
 * authoritative session list, so we ask it.
 */
export async function findSessionInSupabase(amount) {
  const res = await callEdge({ action: 'find_session', amount: Number(amount), window_minutes: 1440 });
  const session = res?.data?.session;
  if (!res?.ok || !session?.gateway_order_id || !session?.purchase_id) return null;
  return session;
}

/**
 * Settle a recovered session through the edge function, then keep a PAID copy
 * locally so the buyer's own status poll sees PAID too.
 */
export async function recoverFromSupabase(db, transaction) {
  const session = await findSessionInSupabase(transaction.amount);
  if (!session) return null;

  const res = await callEdge({
    action: 'gateway_webhook',
    gateway_order_id: session.gateway_order_id,
    purchase_id: session.purchase_id,
    amount: Number(session.amount_charged ?? session.amount_expected ?? transaction.amount),
    base_amount: Number(session.amount_expected ?? transaction.amount),
    transaction_id: transaction.utr || transaction.txId || null,
    recovered: true,
  });

  pollerStatus.lastWebhookStatus = `RECOVERY ${res?.status ?? 'ERR'} (${session.gateway_order_id} -> ${session.purchase_id})`;
  if (!res?.ok) {
    pushEvent(`recovery failed ${session.gateway_order_id} -> ${session.purchase_id}`);
    return null;
  }

  const order = adoptPaidOrder(db, {
    orderId: session.gateway_order_id,
    purchaseId: session.purchase_id,
    amount: session.amount_charged ?? transaction.amount,
    baseAmount: session.amount_expected ?? transaction.amount,
    transaction,
  });
  pushEvent(`RECOVERED ${session.gateway_order_id} -> ${session.purchase_id} (₹${transaction.amount})`);
  return order;
}

export async function notifySupabaseWebhook(order) {
  const webhookUrl = process.env.SUPABASE_WEBHOOK_URL || 'https://ikrrdcyoeyzwedebgzbn.supabase.co/functions/v1/famapp-payment';
  const apiKey = process.env.API_KEY || '';
  const purchaseId = order?.metadata?.purchaseId || '';
  if (!webhookUrl || !apiKey || !purchaseId || !/^CEB-[0-9]{8}-[A-F0-9]{16}$/.test(purchaseId)) {
    return;
  }

  const payload = JSON.stringify({
    action: 'gateway_webhook',
    gateway_order_id: order.orderId,
    purchase_id: purchaseId,
    amount: order.matchedAmount ?? order.amount,
    base_amount: order.baseAmount ?? order.amount,
    transaction_id: order.transactionId || null,
    late_payment: Boolean(order.latePayment),
  });

  const delays = [0, 2500, 7000];
  for (let i = 0; i < delays.length; i++) {
    if (delays[i] > 0) await new Promise((r) => setTimeout(r, delays[i]));
    try {
      const resp = await fetch(webhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-gateway-key': apiKey,
        },
        body: payload,
      });
      const text = await resp.text().catch(() => '');
      pollerStatus.lastWebhookStatus = `${resp.status} (${order.orderId} -> ${purchaseId})`;
      if (resp.ok) {
        pushEvent(`webhook OK ${order.orderId} -> ${purchaseId}`);
        return;
      }
      console.warn(`[WEBHOOK] Attempt ${i + 1} HTTP ${resp.status}: ${text.slice(0, 160)}`);
    } catch (err) {
      pollerStatus.lastWebhookStatus = `ERR ${err.message}`;
      console.warn(`[WEBHOOK] Attempt ${i + 1} error: ${err.message}`);
    }
  }
  pushEvent(`webhook FAILED ${order.orderId} -> ${purchaseId}`);
}

let sharedClient = null;
let inboxLock = null;
let lastKnownInboxExists = -1;
let lastFullScanAtMs = 0;
let backoffUntilMs = 0;

async function destroySharedClient() {
  pollerStatus.connected = false;
  lastKnownInboxExists = -1;
  if (inboxLock) {
    try { inboxLock.release(); } catch { /* ignore */ }
    inboxLock = null;
  }
  if (!sharedClient) return;
  const c = sharedClient;
  sharedClient = null;
  try { c.close(); } catch { /* ignore */ }
}

async function getInboxClientAndLock(user, pass) {
  if (sharedClient && sharedClient.usable && inboxLock) {
    pollerStatus.connected = true;
    return sharedClient;
  }
  await destroySharedClient();

  // IMPORTANT: Gmail frequently includes informational [THROTTLED] tags on responses.
  // Do NOT abort or close/reconnect when we see [THROTTLED] — doing so creates an
  // infinite reconnect storm that freezes polling forever! Just record telemetry and let
  // the command finish patiently.
  const watchLog = (o) => {
    const msg = String(o?.msg || '');
    if (msg.includes('[THROTTLED]') || msg.includes('OVERQUOTA')) {
      pollerStatus.throttled = true;
      pollerStatus.lastThrottleAt = new Date().toISOString();
    }
  };

  const client = new ImapFlow({
    host: 'imap.gmail.com',
    port: 993,
    secure: true,
    auth: { user, pass },
    logger: { debug: watchLog, info: () => {}, warn: watchLog, error: watchLog },
    disableAutoIdle: true,
    disableCompression: true,
    connectionTimeout: 30000,
    greetingTimeout: 30000,
    socketTimeout: 120000,
  });
  client.on('error', (err) => {
    pollerStatus.lastPollError = `socket: ${err.message}`;
    pollerStatus.connected = false;
    inboxLock = null;
    if (sharedClient === client) sharedClient = null;
  });
  client.on('close', () => {
    pollerStatus.connected = false;
    inboxLock = null;
    if (sharedClient === client) sharedClient = null;
  });
  await client.connect();
  const lock = await client.getMailboxLock('INBOX', { readOnly: true });
  sharedClient = client;
  inboxLock = lock;
  pollerStatus.connected = true;
  lastKnownInboxExists = -1;
  pushEvent('IMAP connected (persistent EXAMINE INBOX)');
  return client;
}

async function scanSelectedFolder({ client, folder, db, seenSet, cutoffMs, maxCheck }) {
  let matchedCount = 0;
  let scannedCount = 0;
  let dbChanged = false;
  const matchedOrders = [];

  const exists = Number(client.mailbox?.exists || 0);
  if (folder === 'INBOX') pollerStatus.mailboxExists = exists;
  if (exists <= 0) return { matchedCount, scannedCount, dbChanged, matchedOrders };

  const startSeq = Math.max(1, exists - (maxCheck - 1));
  const seqRange = `${startSeq}:${exists}`;
  const msgs = await client.fetchAll(seqRange, { envelope: true, uid: true });
  scannedCount += msgs.length;

  const candidates = [];
  for (const msg of msgs) {
    const msgId = msg.envelope?.messageId || `${folder}:${msg.uid}`;
    if (seenSet.has(msgId)) continue;

    const msgDate = msg.envelope?.date instanceof Date ? msg.envelope.date.getTime() : Date.now();
    if (msgDate < cutoffMs) {
      db.processedEmailIds.push(msgId);
      seenSet.add(msgId);
      dbChanged = true;
      continue;
    }

    const fromList = msg.envelope?.from || [];
    const fromText = fromList.map((f) => `${f.name || ''} <${f.address || ''}>`).join(' ');
    const subject = msg.envelope?.subject || '';

    if (!isLikelyPaymentEmail({ fromText, subject })) {
      db.processedEmailIds.push(msgId);
      seenSet.add(msgId);
      dbChanged = true;
      continue;
    }

    candidates.push({ uid: msg.uid, msgId, fromText, subject, msgDate });
  }

  for (const c of candidates) {
    db.processedEmailIds.push(c.msgId);
    seenSet.add(c.msgId);
    if (db.processedEmailIds.length > 500) {
      db.processedEmailIds = db.processedEmailIds.slice(-300);
    }
    dbChanged = true;

    let cleanBody = '';
    let parsed = parseFamNotification({ title: c.subject, text: '' });

    if (!parsed) {
      try {
        const fetched = await client.fetchOne(c.uid, { source: true }, { uid: true });
        if (fetched?.source) {
          cleanBody = extractEmailBody(fetched.source.toString('utf8')).slice(0, 4000);
          parsed = parseFamNotification({ title: c.subject, text: cleanBody });
        }
      } catch (err) {
        pushEvent(`source fetch err uid=${c.uid}: ${err.message}`);
      }
    }

    if (!parsed) {
      parsed = await parseWithAI({ title: c.subject, text: cleanBody });
    }
    if (!parsed) {
      pushEvent(`ignored: ${c.subject}`);
      continue;
    }

    const txId = `TX_${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    const transaction = {
      txId,
      amount: parsed.amount,
      sender: parsed.sender || c.fromText.trim().slice(0, 60) || null,
      utr: parsed.utr || null,
      orderHint: parsed.orderHint || null,
      source: `email:${folder}`,
      raw: `${c.subject} | ${cleanBody.slice(0, 240)}`,
      emailAt: new Date(c.msgDate).toISOString(),
      receivedAt: new Date().toISOString(),
      matchedOrderId: null,
    };

    console.log(`[PAYMENT] tx ${transaction.amount} utr=${transaction.utr || '-'} emailAt=${transaction.emailAt} subj="${String(c.subject).slice(0, 70)}" pendingLocal=${(db.orders || []).filter((o) => o.status === 'PENDING').length}`);
    const matchedOrder = matchOrderForTransaction(db, transaction);
    if (matchedOrder) {
      matchedCount++;
      matchedOrders.push(matchedOrder);
      pollerStatus.lastMatchedAt = new Date().toISOString();
      pollerStatus.totalMatched++;
      pushEvent(`MATCHED ${matchedOrder.orderId} <- ₹${transaction.amount}`);
      console.log(`[AUTO-MATCH] ${matchedOrder.orderId} <- ₹${transaction.amount} (${c.subject})`);
    } else {
      // No local match. That is normal after a restart wiped our store, so ask
      // Supabase before giving up on a real payment.
      const recovered = await recoverFromSupabase(db, transaction);
      if (recovered) {
        matchedCount++;
        matchedOrders.push(recovered);
        pollerStatus.lastMatchedAt = new Date().toISOString();
        pollerStatus.totalMatched++;
        dbChanged = true;
      } else {
        const pendLeft = (db.orders || []).filter((o) => o.status === 'PENDING');
        console.log(`[NO-MATCH] tx ${transaction.amount} utr=${transaction.utr || '-'} emailAt=${transaction.emailAt} pending=${pendLeft.length} orders=${(db.orders || []).length}`);
        pushEvent(`tx ₹${transaction.amount} (no pending order): ${c.subject}`);
      }
    }

    db.transactions.unshift(transaction);
    if (db.transactions.length > 200) db.transactions = db.transactions.slice(0, 200);
  }

  return { matchedCount, scannedCount, dbChanged, matchedOrders };
}

export async function pollGmailOnce({ user, pass, expiryMinutes = 5, forceScan = false }) {
  const t0 = Date.now();
  const db = readDb();
  if (!Array.isArray(db.processedEmailIds)) db.processedEmailIds = [];
  const seenSet = new Set(db.processedEmailIds);
  let dbChanged = expireOldOrders(db, expiryMinutes);
  if (dbChanged) writeDb(db);

  // Always scan the mailbox. A restart wipes our local order book, so holding
  // nothing pending is exactly the state in which a real payment would be lost.
  if (!hasActiveOrRecentOrder(db)) {
    console.log(`[POLL-SCAN] no local orders, scanning anyway (orders=${(db.orders || []).length})`);
  }

  const client = await getInboxClientAndLock(user, pass);
  await client.noop();
  const currentExists = Number(client.mailbox?.exists || 0);
  pollerStatus.mailboxExists = currentExists;

  const needEnvelopeScan =
    forceScan ||
    lastKnownInboxExists === -1 ||
    currentExists !== lastKnownInboxExists ||
    Date.now() - lastFullScanAtMs > 180 * 1000;

  if (!needEnvelopeScan) {
    pollerStatus.lastPollAt = new Date().toISOString();
    pollerStatus.lastPollDurationMs = Date.now() - t0;
    pollerStatus.lastPollError = null;
    if (pollerStatus.lastThrottleAt && Date.now() - Date.parse(pollerStatus.lastThrottleAt) > 120_000) {
      pollerStatus.throttled = false;
    }
    return { matchedCount: 0, noopOnly: true, mailboxExists: currentExists };
  }

  const cutoffMs = Date.now() - 24 * 60 * 60 * 1000;
  const r = await scanSelectedFolder({
    client,
    folder: 'INBOX',
    db,
    seenSet,
    cutoffMs,
    maxCheck: lastKnownInboxExists === -1 || forceScan ? 12 : 6,
  });

  lastKnownInboxExists = currentExists;
  lastFullScanAtMs = Date.now();
  if (r.dbChanged) writeDb(db);

  for (const mo of r.matchedOrders) {
    await notifySupabaseWebhook(mo);
  }

  pollerStatus.lastScannedCount = r.scannedCount;
  pollerStatus.lastPollAt = new Date().toISOString();
  pollerStatus.lastPollDurationMs = Date.now() - t0;
  pollerStatus.lastPollError = null;
  if (pollerStatus.lastThrottleAt && Date.now() - Date.parse(pollerStatus.lastThrottleAt) > 120_000) {
    pollerStatus.throttled = false;
  }
  return { matchedCount: r.matchedCount, scannedCount: r.scannedCount, mailboxExists: currentExists };
}

export function startEmailPoller({ expiryMinutes = 5 } = {}) {
  const user = process.env.GMAIL_USER;
  const pass = process.env.GMAIL_APP_PASSWORD;
  const envSec = Number(process.env.EMAIL_POLL_SECONDS) || 20;
  const intervalSec = Math.max(15, envSec);

  pollerStatus.intervalSec = intervalSec;
  if (!user || !pass) {
    pollerStatus.enabled = false;
    console.log('Email poller disabled (GMAIL_USER / GMAIL_APP_PASSWORD not set)');
    return;
  }

  pollerStatus.enabled = true;
  console.log(`Email poller v3.3.0 enabled for ${user} (no-deadlock persistent IMAP, interval=${intervalSec}s)`);

  let running = false;
  const run = async () => {
    if (running) return;
    if (Date.now() < backoffUntilMs) return;
    running = true;
    try {
      await Promise.race([
        pollGmailOnce({ user, pass, expiryMinutes }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('IMAP poll timeout (120s)')), 120000)),
      ]);
    } catch (err) {
      pollerStatus.lastPollError = err.message || String(err);
      pushEvent(`poll err: ${err.message}`);
      console.error('Email poller error:', err.message);
      await destroySharedClient();
      // Only short 30s pause on actual socket error/disconnect (never on Gmail warning tags)
      backoffUntilMs = Date.now() + 30 * 1000;
      pollerStatus.backoffUntil = new Date(backoffUntilMs).toISOString();
    } finally {
      running = false;
    }
  };

  setTimeout(run, 3000);
  setInterval(run, intervalSec * 1000);
}
