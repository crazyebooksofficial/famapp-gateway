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
  intervalSec: 5,
  connected: false,
  isRunning: false,
  step: 'init',
  mailboxExists: 0,
  lastPollAt: null,
  lastPollDurationMs: 0,
  lastPollError: null,
  lastLockError: null,
  lastInboxError: null,
  lastSpamError: null,
  lastScannedCount: 0,
  lastMatchedAt: null,
  totalMatched: 0,
  trace: [],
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

function pushTrace(lvl, o) {
  const s = `${new Date().toISOString().slice(11,19)} ${lvl} ${o?.src || ''} ${o?.msg || ''}`.slice(0, 140);
  pollerStatus.trace.push(s);
  if (pollerStatus.trace.length > 20) pollerStatus.trace = pollerStatus.trace.slice(-20);
}
let sharedClient = null;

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
  pollerStatus.step = 'connect';
  const client = new ImapFlow({
    host: 'imap.gmail.com',
    port: 993,
    secure: true,
    auth: { user, pass },
    logger: { debug: (o) => pushTrace('D', o), info: (o) => pushTrace('I', o), warn: (o) => pushTrace('W', o), error: (o) => pushTrace('E', o) },
    disableAutoIdle: true,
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

  pollerStatus.step = `lock:${folder}`;
  let lock;
  try {
    // readOnly: true uses IMAP EXAMINE — fast and avoids Gmail SELECT lock contention
    lock = await client.getMailboxLock(folder, { readOnly: true });
  } catch (err) {
    const msg = `${folder}: ${err.message || err}`;
    pollerStatus.lastLockError = msg;
    if (folder === 'INBOX') pollerStatus.lastInboxError = msg;
    else pollerStatus.lastSpamError = msg;
    return { matchedCount, scannedCount, dbChanged };
  }

  try {
    const exists = Number(client.mailbox?.exists || 0);
    if (folder === 'INBOX') pollerStatus.mailboxExists = exists;
    if (exists <= 0) return { matchedCount, scannedCount, dbChanged };
    const startSeq = Math.max(1, exists - 9);
    const seqRange = `${startSeq}:${exists}`;

    pollerStatus.step = `fetchAllEnv:${folder}:${seqRange}`;
    // fetchAll avoids async generator deadlocks on single TCP socket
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

    pollerStatus.step = `fetchAllBody:${folder}:${candidates.length}`;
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

export async function pollGmailOnce({ user, pass, expiryMinutes = 5, includeSpam = true }) {
  const t0 = Date.now();
  const client = await getImapClient(user, pass);
  const db = readDb();
  if (!Array.isArray(db.processedEmailIds)) db.processedEmailIds = [];
  const seenSet = new Set(db.processedEmailIds);
  let dbChanged = expireOldOrders(db, expiryMinutes);
  const cutoffMs = Date.now() - 24 * 60 * 60 * 1000;

  let matchedCount = 0;
  let scannedCount = 0;
  const folders = includeSpam ? ['INBOX', '[Gmail]/Spam'] : ['INBOX'];
  for (const folder of folders) {
    const r = await scanFolder({ client, folder, db, seenSet, cutoffMs });
    matchedCount += r.matchedCount;
    scannedCount += r.scannedCount;
    if (r.dbChanged) dbChanged = true;
  }

  if (dbChanged) writeDb(db);
  pollerStatus.lastScannedCount = scannedCount;
  pollerStatus.lastPollAt = new Date().toISOString();
  pollerStatus.lastPollDurationMs = Date.now() - t0;
  pollerStatus.lastPollError = null;
  pollerStatus.step = 'idle';
  return { matchedCount };
}

export function startEmailPoller({ expiryMinutes = 5 } = {}) {
  const user = process.env.GMAIL_USER;
  const pass = process.env.GMAIL_APP_PASSWORD;
  const intervalSec = Math.max(5, Number(process.env.EMAIL_POLL_SECONDS) || 6);

  pollerStatus.intervalSec = intervalSec;
  if (!user || !pass) {
    pollerStatus.enabled = false;
    console.log('Email poller disabled (GMAIL_USER / GMAIL_APP_PASSWORD not set)');
    return;
  }

  pollerStatus.enabled = true;
  console.log(`Email poller enabled (persistent IMAP fetchAll) for ${user} every ${intervalSec}s`);

  let running = false;
  let tick = 0;
  let nextAllowedMs = 0;
  const run = async () => {
    if (running || Date.now() < nextAllowedMs) return;
    running = true;
    pollerStatus.isRunning = true;
    tick++;
    const includeSpam = tick === 1 || tick % 6 === 0;
    try {
      await Promise.race([
        pollGmailOnce({ user, pass, expiryMinutes, includeSpam }),
        new Promise((_, reject) => setTimeout(() => reject(new Error(`timeout at step=${pollerStatus.step}`)), 50000)),
      ]);
      if (pollerStatus.lastScannedCount === 0 && pollerStatus.lastLockError) {
        nextAllowedMs = Date.now() + 25000;
        await destroySharedClient();
      }
    } catch (err) {
      pollerStatus.lastPollError = err.message || String(err);
      console.error('Email poller error:', err.message);
      await destroySharedClient();
      nextAllowedMs = Date.now() + 25000;
    } finally {
      running = false;
      pollerStatus.isRunning = false;
    }
  };

  run();
  setInterval(run, intervalSec * 1000);
}
