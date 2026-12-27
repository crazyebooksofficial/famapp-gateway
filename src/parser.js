/**
 * Parses incoming Android notification or cleaned email body text from FamApp (FamPay) / UPI apps.
 * Returns { isCredit, amount, sender, utr, orderHint, raw } or null if not a valid credit notification.
 */
export function parseFamNotification({ title = '', text = '' }) {
  const titleStr = String(title || '').replace(/\s+/g, ' ').trim();
  const bodyStr = String(text || '').replace(/\s+/g, ' ').trim();
  const combined = `${titleStr} ${bodyStr}`.trim();
  if (!combined) return null;

  const titleLower = titleStr.toLowerCase();
  const lower = combined.toLowerCase();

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

  const creditKeywords = ['you received', 'money received', 'payment received', 'credited', 'sent you', 'paid you', 'received ₹', 'received rs', 'got ₹', 'got rs'];
  const titleIsStrongCredit = creditKeywords.some((kw) => titleLower.includes(kw));

  if (rejectKeywords.some((kw) => titleLower.includes(kw))) {
    return null;
  }
  // Only scan body for reject keywords when the subject does NOT explicitly state money received
  if (!titleIsStrongCredit && rejectKeywords.some((kw) => lower.includes(kw))) {
    return null;
  }

  const isCredit = titleIsStrongCredit || creditKeywords.some((kw) => lower.includes(kw)) || lower.includes('received');
  if (!isCredit) {
    return null;
  }

  const amtRegex = /(?:₹|(?:\b(?:rs\.?|inr)\b))\s*([\d,]+(?:\.\d{1,2})?)/i;
  const amountMatch = titleStr.match(amtRegex) || combined.match(amtRegex);
  if (!amountMatch) {
    return null;
  }

  const amount = parseFloat(amountMatch[1].replace(/,/g, ''));
  if (!Number.isFinite(amount) || amount <= 0) {
    return null;
  }

  const senderMatch = combined.match(/\bfrom\s+([A-Za-z][A-Za-z0-9 ._-]{1,40}?)(?:\s+(?:on|via|for|utr|ref|with|to|in|at)\b|[.!,(]|$)/i);
  const sender = senderMatch ? senderMatch[1].trim() : null;

  const utrMatch = combined.match(/(?:utr|ref(?:\s*no\.?)?|transaction\s*id|txn\s*id)[:\s#-]*([A-Za-z0-9]{8,24})/i);
  const utr = utrMatch ? utrMatch[1].trim() : null;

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
