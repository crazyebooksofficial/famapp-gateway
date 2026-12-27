import crypto from 'node:crypto';
import { ImapFlow } from 'imapflow';
import { parseFamNotification } from './parser.js';
import { parseWithAI } from './aiParser.js';
import { expireOldOrders, matchOrderForTransaction, readDb, writeDb } from './store.js';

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
  version: '3.2.0',
  intervalSec: 10,
  connected: false,
  throttled: false,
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
  if (pollerStatus.recentEvents.length > 10) pollerStatus.recentEvents.length = 10;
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
  const lateCutoff = Date.now() - 35 * 60 * 1000;
  return db.orders.some(
    (o) => o.status === 'PENDING' || (o.status === 'EXPIRED' && Date.parse(o.createdAt || '') >= lateCutoff)
  );
}

// Push matched payment straight to Supabase famapp-payment Edge Function so the purchase
// unlocks immediately even if the customer closed the browser or generated another QR.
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
    amount: order.amount,
    base_amount: order.baseAmount ?? order.amount,
    transaction_id: order.transactionId || null,
    late_payment: Boolean(order.latePayment),
  });

  const delays = [0, 3000, 8000];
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
let lastScanCountLimit = 10;
let backoffUntilMs = 0;
let lastFullScanAtMs = 0;

function triggerThrottleBackoff(reason = 'Gmail [THROTTLED]') {
  pollerStatus.throttled = true;
  pollerStatus.lastPollError = reason;
  backoffUntilMs = Math.max(backoffUntilMs, Date.now() + 90 * 1000);
  pollerStatus.backoffUntil = new Date(backoffUntilMs).toISOString();
  pushEvent(reason);
  console.warn(`[EMAIL-POLLER] ${reason} — cooling down until ${pollerStatus.backoffUntil}`);
}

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
  const watchLog = (o) => {
    const msg = String(o?.msg || '');
    if (msg.includes('[THROTTLED]') || msg.includes('OVERQUOTA')) {
      triggerThrottleBackoff('Gmail IMAP [THROTTLED] — cooling down 90s');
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
    connectionTimeout: 20000,
    greetingTimeout: 20000,
    socketTimeout: 60000,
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
  lastKnownInboxExists = -1; // Force one clean envelope check after fresh connect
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
  // Step 1: Lightweight envelope-only fetch (tiny bandwidth — avoids Gmail [THROTTLED]!)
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

    // Step 2: Try parsing straight from subject first (0 extra IMAP bytes!)
    let cleanBody = '';
    let parsed = parseFamNotification({ title: c.subject, text: '' });

    // Step 3: Only fetch the raw email source if subject alone didn't give us a valid credit + amount!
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

    const matchedOrder = matchOrderForTransaction(db, transaction);
    if (matchedOrder) {
      matchedCount++;
      matchedOrders.push(matchedOrder);
      pollerStatus.lastMatchedAt = new Date().toISOString();
      pollerStatus.totalMatched++;
      pushEvent(`MATCHED ${matchedOrder.orderId} <- ₹${transaction.amount}`);
      console.log(`[AUTO-MATCH] ${matchedOrder.orderId} <- ₹${transaction.amount} (${c.subject})`);
    } else {
      pushEvent(`unmatched tx ₹${transaction.amount}: ${c.subject}`);
    }

    db.transactions.unshift(transaction);
    if (db.transactions.length > 200) db.transactions = db.transactions.slice(0, 200);
  }

  return { matchedCount, scannedCount, dbChanged, matchedOrders };
}

export async function pollGmailOnce({ user, pass, expiryMinutes = 5, forceScan = false, includeSpam = false }) {
  const t0 = Date.now();
  const db = readDb();
  if (!Array.isArray(db.processedEmailIds)) db.processedEmailIds = [];
  const seenSet = new Set(db.processedEmailIds);
  let dbChanged = expireOldOrders(db, expiryMinutes);
  if (dbChanged) writeDb(db);

  // Adaptive guard: if no PENDING or recent EXPIRED order exists, skip IMAP calls completely!
  if (!hasActiveOrRecentOrder(db) && !forceScan) {
    pollerStatus.lastPollAt = new Date().toISOString();
    pollerStatus.lastPollDurationMs = 0;
    return { matchedCount: 0, skipped: true };
  }

  const client = await getInboxClientAndLock(user, pass);
  // Single tiny NOOP updates client.mailbox.exists with ~10 bytes of bandwidth!
  await client.noop();
  const currentExists = Number(client.mailbox?.exists || 0);
  pollerStatus.mailboxExists = currentExists;

  const needEnvelopeScan =
    forceScan ||
    lastKnownInboxExists === -1 ||
    currentExists !== lastKnownInboxExists ||
    Date.now() - lastFullScanAtMs > 90 * 1000;

  if (!needEnvelopeScan && !includeSpam) {
    pollerStatus.lastPollAt = new Date().toISOString();
    pollerStatus.lastPollDurationMs = Date.now() - t0;
    if (Date.now() >= backoffUntilMs) {
      pollerStatus.throttled = false;
      pollerStatus.backoffUntil = null;
      pollerStatus.lastPollError = null;
    }
    return { matchedCount: 0, noopOnly: true };
  }

  const cutoffMs = Date.now() - 24 * 60 * 60 * 1000;
  let matchedCount = 0;
  let scannedCount = 0;
  const allMatchedOrders = [];
  dbChanged = false;

  if (needEnvelopeScan) {
    const r = await scanSelectedFolder({
      client,
      folder: 'INBOX',
      db,
      seenSet,
      cutoffMs,
      maxCheck: lastKnownInboxExists === -1 ? lastScanCountLimit : 5,
    });
    matchedCount += r.matchedCount;
    scannedCount += r.scannedCount;
    allMatchedOrders.push(...r.matchedOrders);
    if (r.dbChanged) dbChanged = true;
    lastKnownInboxExists = currentExists;
    lastFullScanAtMs = Date.now();
  }

  // Only inspect Spam rarely (never while throttled) using a separate temporary lock
  if (includeSpam && !(pollerStatus.throttled && Date.now() < backoffUntilMs)) {
    if (inboxLock) {
      try { inboxLock.release(); } catch { /* ignore */ }
      inboxLock = null;
    }
    let spamLock;
    try {
      spamLock = await client.getMailboxLock('[Gmail]/Spam', { readOnly: true });
      const rs = await scanSelectedFolder({ client, folder: '[Gmail]/Spam', db, seenSet, cutoffMs, maxCheck: 4 });
      matchedCount += rs.matchedCount;
      scannedCount += rs.scannedCount;
      allMatchedOrders.push(...rs.matchedOrders);
      if (rs.dbChanged) dbChanged = true;
    } catch {
      // ignore missing Spam folder
    } finally {
      if (spamLock) { try { spamLock.release(); } catch { /* ignore */ } }
      try {
        inboxLock = await client.getMailboxLock('INBOX', { readOnly: true });
      } catch {
        await destroySharedClient();
      }
    }
  }

  if (dbChanged) writeDb(db);

  // Immediately push all matched orders to Supabase via secure server-to-server webhook!
  for (const mo of allMatchedOrders) {
    await notifySupabaseWebhook(mo);
  }

  pollerStatus.lastScannedCount = scannedCount;
  pollerStatus.lastPollAt = new Date().toISOString();
  pollerStatus.lastPollDurationMs = Date.now() - t0;
  if (Date.now() >= backoffUntilMs) {
    pollerStatus.throttled = false;
    pollerStatus.backoffUntil = null;
    pollerStatus.lastPollError = null;
  }
  return { matchedCount };
}

export function startEmailPoller({ expiryMinutes = 5 } = {}) {
  const user = process.env.GMAIL_USER;
  const pass = process.env.GMAIL_APP_PASSWORD;
  // Persistent EXAMINE + NOOP uses ~10 bytes/poll, so 10s is super safe & fast (<10s verification!)
  const envSec = Number(process.env.EMAIL_POLL_SECONDS) || 10;
  const intervalSec = Math.max(10, envSec);

  pollerStatus.intervalSec = intervalSec;
  if (!user || !pass) {
    pollerStatus.enabled = false;
    console.log('Email poller disabled (GMAIL_USER / GMAIL_APP_PASSWORD not set)');
    return;
  }

  pollerStatus.enabled = true;
  console.log(`Email poller v3.2.0 enabled for ${user} (persistent EXAMINE+NOOP, interval=${intervalSec}s, webhook push ON)`);

  let running = false;
  let lastSpamCheckMs = 0;
  const run = async () => {
    if (running) return;
    if (Date.now() < backoffUntilMs) return;
    running = true;
    const includeSpam = Date.now() - lastSpamCheckMs > 5 * 60 * 1000;
    try {
      await Promise.race([
        pollGmailOnce({ user, pass, expiryMinutes, includeSpam }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('IMAP poll timeout (60s)')), 60000)),
      ]);
      if (includeSpam) lastSpamCheckMs = Date.now();
    } catch (err) {
      pollerStatus.lastPollError = err.message || String(err);
      pushEvent(`poll err: ${err.message}`);
      console.error('Email poller error:', err.message);
      await destroySharedClient();
      backoffUntilMs = Math.max(backoffUntilMs, Date.now() + 45 * 1000);
      pollerStatus.backoffUntil = new Date(backoffUntilMs).toISOString();
    } finally {
      running = false;
    }
  };

  setTimeout(run, 2000);
  setInterval(run, intervalSec * 1000);
}
