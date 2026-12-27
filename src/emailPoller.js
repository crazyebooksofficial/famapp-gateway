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
  'inr',
];

export const pollerStatus = {
  enabled: false,
  intervalSec: 20,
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
};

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

let sharedClient = null;
let backoffUntilMs = 0;

function triggerThrottleBackoff(reason = 'Gmail [THROTTLED]') {
  pollerStatus.throttled = true;
  pollerStatus.lastPollError = reason;
  backoffUntilMs = Math.max(backoffUntilMs, Date.now() + 120 * 1000);
  pollerStatus.backoffUntil = new Date(backoffUntilMs).toISOString();
  console.warn(`[EMAIL-POLLER] ${reason} — cooling down until ${pollerStatus.backoffUntil}`);
}

async function destroySharedClient() {
  pollerStatus.connected = false;
  if (!sharedClient) return;
  const c = sharedClient;
  sharedClient = null;
  try { c.close(); } catch { /* ignore */ }
}

async function getImapClient(user, pass) {
  if (sharedClient && sharedClient.usable) {
    pollerStatus.connected = true;
    return sharedClient;
  }
  await destroySharedClient();
  const watchLog = (o) => {
    const msg = String(o?.msg || '');
    if (msg.includes('[THROTTLED]') || msg.includes('OVERQUOTA')) {
      triggerThrottleBackoff('Gmail IMAP [THROTTLED] — cooling down 2m');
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
    socketTimeout: 45000,
  });
  client.on('error', (err) => {
    pollerStatus.lastPollError = `socket: ${err.message}`;
    pollerStatus.connected = false;
    sharedClient = null;
  });
  client.on('close', () => {
    pollerStatus.connected = false;
    if (sharedClient === client) sharedClient = null;
  });
  await client.connect();
  sharedClient = client;
  pollerStatus.connected = true;
  return client;
}

async function scanFolder({ client, folder, db, seenSet, cutoffMs }) {
  let matchedCount = 0;
  let scannedCount = 0;
  let dbChanged = false;

  let lock;
  try {
    // readOnly: true uses IMAP EXAMINE (lightweight, never blocks Gmail clients)
    lock = await client.getMailboxLock(folder, { readOnly: true });
  } catch (err) {
    pollerStatus.lastPollError = `${folder}: ${err.message || err}`;
    return { matchedCount, scannedCount, dbChanged };
  }

  try {
    const exists = Number(client.mailbox?.exists || 0);
    if (folder === 'INBOX') pollerStatus.mailboxExists = exists;
    if (exists <= 0) return { matchedCount, scannedCount, dbChanged };

    // Only inspect the 8 newest emails to keep bandwidth minimal
    const startSeq = Math.max(1, exists - 7);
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

    if (!candidates.length) {
      return { matchedCount, scannedCount, dbChanged };
    }

    const bodyUids = candidates.map((c) => c.uid);
    const bodies = await client.fetchAll(bodyUids, { source: true, uid: true }, { uid: true });
    const bodyByUid = new Map(bodies.map((b) => [b.uid, b.source]));

    for (const c of candidates) {
      db.processedEmailIds.push(c.msgId);
      seenSet.add(c.msgId);
      if (db.processedEmailIds.length > 500) {
        db.processedEmailIds = db.processedEmailIds.slice(-300);
      }
      dbChanged = true;

      const rawBuf = bodyByUid.get(c.uid);
      const rawSource = rawBuf ? rawBuf.toString('utf8') : '';
      const cleanBody = extractEmailBody(rawSource).slice(0, 4000);

      let parsed = parseFamNotification({ title: c.subject, text: cleanBody });
      if (!parsed) {
        parsed = await parseWithAI({ title: c.subject, text: cleanBody });
      }
      if (!parsed) continue;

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
        pollerStatus.lastMatchedAt = new Date().toISOString();
        pollerStatus.totalMatched++;
        console.log(`[AUTO-MATCH] ${matchedOrder.orderId} <- ₹${transaction.amount} (${c.subject})`);
      }

      db.transactions.unshift(transaction);
      if (db.transactions.length > 200) db.transactions = db.transactions.slice(0, 200);
    }
  } finally {
    lock.release();
  }

  return { matchedCount, scannedCount, dbChanged };
}

export async function pollGmailOnce({ user, pass, expiryMinutes = 5, includeSpam = false }) {
  const t0 = Date.now();
  const db = readDb();
  if (!Array.isArray(db.processedEmailIds)) db.processedEmailIds = [];
  const seenSet = new Set(db.processedEmailIds);
  let dbChanged = expireOldOrders(db, expiryMinutes);
  if (dbChanged) writeDb(db);

  // Adaptive guard: if no PENDING or recent EXPIRED order exists, skip IMAP call to stay off Gmail's throttle!
  if (!hasActiveOrRecentOrder(db)) {
    pollerStatus.lastPollAt = new Date().toISOString();
    pollerStatus.lastPollDurationMs = 0;
    return { matchedCount: 0, skipped: true };
  }

  const client = await getImapClient(user, pass);
  const cutoffMs = Date.now() - 24 * 60 * 60 * 1000;
  let matchedCount = 0;
  let scannedCount = 0;
  dbChanged = false;

  const folders = includeSpam ? ['INBOX', '[Gmail]/Spam'] : ['INBOX'];
  for (const folder of folders) {
    const r = await scanFolder({ client, folder, db, seenSet, cutoffMs });
    matchedCount += r.matchedCount;
    scannedCount += r.scannedCount;
    if (r.dbChanged) dbChanged = true;
    if (pollerStatus.throttled && Date.now() < backoffUntilMs) break;
  }

  if (dbChanged) writeDb(db);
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
  // Enforce safe floor of 15s (even if EMAIL_POLL_SECONDS=5 is set in env) so Gmail never throttles
  const envSec = Number(process.env.EMAIL_POLL_SECONDS) || 15;
  const intervalSec = Math.max(15, envSec);

  pollerStatus.intervalSec = intervalSec;
  if (!user || !pass) {
    pollerStatus.enabled = false;
    console.log('Email poller disabled (GMAIL_USER / GMAIL_APP_PASSWORD not set)');
    return;
  }

  pollerStatus.enabled = true;
  console.log(`Email poller v3.0 enabled for ${user} (adaptive persistent IMAP, safe interval=${intervalSec}s)`);

  let running = false;
  let tick = 0;
  const run = async () => {
    if (running) return;
    if (Date.now() < backoffUntilMs) return;
    running = true;
    tick++;
    const includeSpam = tick === 1 || tick % 3 === 0;
    try {
      await Promise.race([
        pollGmailOnce({ user, pass, expiryMinutes, includeSpam }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('IMAP poll timeout (45s)')), 45000)),
      ]);
    } catch (err) {
      pollerStatus.lastPollError = err.message || String(err);
      console.error('Email poller error:', err.message);
      await destroySharedClient();
      backoffUntilMs = Math.max(backoffUntilMs, Date.now() + 60 * 1000);
      pollerStatus.backoffUntil = new Date(backoffUntilMs).toISOString();
    } finally {
      running = false;
    }
  };

  // Delay initial poll 2s on boot so healthcheck passes instantly
  setTimeout(run, 2000);
  setInterval(run, intervalSec * 1000);
}
