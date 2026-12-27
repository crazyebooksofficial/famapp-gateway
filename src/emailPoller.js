import crypto from 'node:crypto';
import { ImapFlow } from 'imapflow';
import { parseFamNotification } from './parser.js';
import { parseWithAI } from './aiParser.js';
import { expireOldOrders, matchOrderForTransaction, readDb, writeDb } from './store.js';

const FOLDERS_TO_CHECK = ['INBOX', '[Gmail]/Spam'];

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
  intervalSec: 8,
  isRunning: false,
  lastPollAt: null,
  lastPollError: null,
  lastScannedCount: 0,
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

export async function pollGmailOnce({ user, pass, expiryMinutes = 5 }) {
  const client = new ImapFlow({
    host: 'imap.gmail.com',
    port: 993,
    secure: true,
    auth: { user, pass },
    logger: false,
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
  });

  let matchedCount = 0;
  let scannedCount = 0;
  try {
    await client.connect();
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const db = readDb();
    if (!Array.isArray(db.processedEmailIds)) db.processedEmailIds = [];
    const seenSet = new Set(db.processedEmailIds);
    let dbChanged = expireOldOrders(db, expiryMinutes);

    for (const folder of FOLDERS_TO_CHECK) {
      let lock;
      try {
        lock = await client.getMailboxLock(folder);
      } catch {
        continue;
      }

      try {
        const uids = await client.search({ since }, { uid: true });
        const recentUids = uids.slice(-25);
        scannedCount += recentUids.length;
        if (!recentUids.length) continue;

        const unseenUids = [];
        const envelopeByUid = new Map();
        for await (const msg of client.fetch(recentUids, { envelope: true }, { uid: true })) {
          const msgId = msg.envelope?.messageId || `${folder}:${msg.uid}`;
          if (seenSet.has(msgId)) continue;
          const fromList = msg.envelope?.from || [];
          const fromText = fromList.map((f) => `${f.name || ''} <${f.address || ''}>`).join(' ');
          const subject = msg.envelope?.subject || '';

          if (!isLikelyPaymentEmail({ fromText, subject })) {
            db.processedEmailIds.push(msgId);
            seenSet.add(msgId);
            dbChanged = true;
            continue;
          }
          unseenUids.push(msg.uid);
          envelopeByUid.set(msg.uid, { msgId, fromText, subject, date: msg.envelope?.date });
        }

        if (!unseenUids.length) continue;

        for await (const msg of client.fetch(unseenUids, { source: true }, { uid: true })) {
          const meta = envelopeByUid.get(msg.uid);
          if (!meta) continue;
          const { msgId, fromText, subject, date } = meta;

          const rawSource = msg.source ? msg.source.toString('utf8') : '';
          const cleanBody = extractEmailBody(rawSource).slice(0, 4000);

          db.processedEmailIds.push(msgId);
          seenSet.add(msgId);
          if (db.processedEmailIds.length > 500) {
            db.processedEmailIds = db.processedEmailIds.slice(-300);
          }
          dbChanged = true;

          let parsed = parseFamNotification({ title: subject, text: cleanBody });
          if (!parsed) {
            parsed = await parseWithAI({ title: subject, text: cleanBody });
          }
          if (!parsed) continue;

          const emailTimeMs = date instanceof Date && Number.isFinite(date.getTime()) ? date.getTime() : Date.now();
          const txId = `TX_${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
          const transaction = {
            txId,
            amount: parsed.amount,
            sender: parsed.sender || fromText.trim().slice(0, 60) || null,
            utr: parsed.utr || null,
            orderHint: parsed.orderHint || null,
            source: `email:${folder}`,
            raw: `${subject} | ${cleanBody.slice(0, 240)}`,
            emailAt: new Date(emailTimeMs).toISOString(),
            receivedAt: new Date().toISOString(),
            matchedOrderId: null,
          };

          const matchedOrder = matchOrderForTransaction(db, transaction);
          if (matchedOrder) {
            matchedCount++;
            pollerStatus.lastMatchedAt = new Date().toISOString();
            pollerStatus.totalMatched++;
            console.log(`[AUTO-MATCH] ${matchedOrder.orderId} <- ₹${transaction.amount} (${subject})`);
          }

          db.transactions.unshift(transaction);
          if (db.transactions.length > 200) db.transactions = db.transactions.slice(0, 200);
        }
      } finally {
        lock.release();
      }
    }

    if (dbChanged) writeDb(db);
    pollerStatus.lastScannedCount = scannedCount;
    pollerStatus.lastPollAt = new Date().toISOString();
    pollerStatus.lastPollError = null;
  } catch (err) {
    pollerStatus.lastPollAt = new Date().toISOString();
    pollerStatus.lastPollError = err.message || String(err);
    throw err;
  } finally {
    try {
      await Promise.race([
        client.logout().catch(() => {}),
        new Promise((r) => setTimeout(r, 2000)),
      ]);
    } catch {
      // ignore
    }
    try { client.close(); } catch { /* ignore */ }
  }

  return { matchedCount };
}

export function startEmailPoller({ expiryMinutes = 5 } = {}) {
  const user = process.env.GMAIL_USER;
  const pass = process.env.GMAIL_APP_PASSWORD;
  const intervalSec = Math.max(5, Number(process.env.EMAIL_POLL_SECONDS) || 8);

  pollerStatus.intervalSec = intervalSec;
  if (!user || !pass) {
    pollerStatus.enabled = false;
    console.log('Email poller disabled (GMAIL_USER / GMAIL_APP_PASSWORD not set)');
    return;
  }

  pollerStatus.enabled = true;
  console.log(`Email poller enabled for ${user} (checking INBOX & Spam every ${intervalSec}s)`);

  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    pollerStatus.isRunning = true;
    try {
      await Promise.race([
        pollGmailOnce({ user, pass, expiryMinutes }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('IMAP poll timeout (25s)')), 25000)),
      ]);
    } catch (err) {
      pollerStatus.lastPollError = err.message || String(err);
      console.error('Email poller error:', err.message);
    } finally {
      running = false;
      pollerStatus.isRunning = false;
    }
  };

  run();
  setInterval(run, intervalSec * 1000);
}
