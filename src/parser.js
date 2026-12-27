/**
 * Parses incoming Android notification or cleaned email body text from FamApp (FamPay) / UPI apps.
 * Returns { isCredit, amount, sender, utr, orderHint, raw } or null if not a valid credit notification.
 */
export function parseFamNotification({ title = '', text = '' }) {
  const combined = `${title} ${text}`.replace(/\s+/g, ' ').trim();
  if (!combined) return null;

  const lower = combined.toLowerCase();

  // Ignore outgoing / failed / request / monitor alert notifications
  const rejectKeywords = [
    'you sent',
    'paid to',
    'debited',
    'failed',
    'declined',
    'requested',
    'requesting',
    'monitor is down',
    'monitor is up',
    'otp',
    'one time password',
    'verification code',
  ];
  if (rejectKeywords.some((kw) => lower.includes(kw))) {
    return null;
  }

  // Must look like an incoming payment
  const creditKeywords = ['you received', 'received', 'credited', 'sent you', 'paid you', 'added to your', 'got ₹', 'got rs'];
  const isCredit = creditKeywords.some((kw) => lower.includes(kw));
  if (!isCredit) {
    return null;
  }

  // Extract amount safely: ₹7.2, ₹7.20, ₹ 1,250.50, Rs. 500, INR 100
  // Word boundaries prevent matching inside words like "headers 90" or "offers 90"
  const amountMatch = combined.match(/(?:₹|(?:\b(?:rs\.?|inr)\b))\s*([\d,]+(?:\.\d{1,2})?)/i);
  if (!amountMatch) {
    return null;
  }

  const amount = parseFloat(amountMatch[1].replace(/,/g, ''));
  if (!Number.isFinite(amount) || amount <= 0) {
    return null;
  }

  // Extract sender if "from <Name>" is present (ignoring SMTP host fragments)
  const senderMatch = combined.match(/\bfrom\s+([A-Za-z][A-Za-z0-9 ._-]{1,40}?)(?:\s+(?:on|via|for|utr|ref|with|to|in|at)\b|[.!,(]|$)/i);
  const sender = senderMatch ? senderMatch[1].trim() : null;

  // Extract UTR / Ref / Txn ID if present
  const utrMatch = combined.match(/(?:utr|ref(?:\s*no\.?)?|transaction\s*id|txn\s*id)[:\s#-]*([A-Za-z0-9]{8,24})/i);
  const utr = utrMatch ? utrMatch[1].trim() : null;

  // Extract direct FAM_XXXXXXXX order hint if present in UPI note
  const orderMatch = combined.toUpperCase().match(/\b(FAM_[A-F0-9]{8})\b/);
  const orderHint = orderMatch ? orderMatch[1] : null;

  return {
    isCredit: true,
    amount: Math.round(amount * 100) / 100,
    sender,
    utr,
    orderHint,
    raw: combined,
  };
}