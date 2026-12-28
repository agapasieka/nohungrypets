// The notifier's logic, ported from .github/message-notifier/notify-messages.js.
// Kept free of I/O details (Firestore/Resend are passed in) so it can be tested.

// How far back to look on the very first run (no stored checkpoint yet).
export const FIRST_RUN_LOOKBACK_MS = 15 * 60 * 1000;

// Workers Free allows 50 subrequests per run. Fixed cost is 5 (token, meta
// read, query, user batchGet, meta write), so cap emails well under 45.
// Anyone over the cap is treated like a failed send: the checkpoint holds
// and they're emailed on the next run, 10 minutes later.
export const MAX_EMAILS_PER_RUN = 40;

// Stop retrying a failed conversation after this long, so one stuck send
// can't hold the checkpoint (and re-send everyone after it) forever.
export const MAX_RETRY_AGE_MS = 24 * 60 * 60 * 1000;

// Clients can write any lastUpdated (rules don't pin it to request.time yet).
// Allow a little clock skew; anything later is treated as bogus and ignored.
export const FUTURE_SKEW_MS = 5 * 60 * 1000;

// Firebase Auth uids. Anything else (e.g. containing '/') would break the
// batched user lookup for everyone, so it's skipped.
const UID_RE = /^[A-Za-z0-9_-]{1,128}$/;

// Conversation text is member-written. The email is plain text, but strip
// control characters/newlines (no fake extra lines) and links (no phishing
// from our trusted sender), and cap the length.
export function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .replace(/\b(?:https?:\/\/|www\.)\S+/gi, '[link]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

const META_PATH = '_meta/messageNotifier';

// conversations: [{id, data}] -> Map uid -> {items: [{about, preview}], times: [Date]}
// Malformed or future-dated conversations are skipped (and never retried).
export function groupByRecipient(conversations, now = new Date(), log = console) {
  const byRecipient = new Map();
  const latest = now.getTime() + FUTURE_SKEW_MS;
  for (const { id, data } of conversations) {
    const c = data || {};
    const updated = c.lastUpdated instanceof Date ? c.lastUpdated : null;
    if (!updated || updated.getTime() > latest) {
      log.log(`Skipping conversation ${id}: missing or future lastUpdated.`);
      continue;
    }
    const participants = Array.isArray(c.participants)
      ? c.participants.filter((p) => typeof p === 'string' && UID_RE.test(p))
      : [];
    const unreadCount = c.unreadCount && typeof c.unreadCount === 'object' ? c.unreadCount : {};
    const name = cleanText(c.relatedListingName, 60);
    const about = name ? `"${name}"` : 'a listing';
    const preview = cleanText(c.lastMessage, 100);
    for (const uid of new Set(participants)) {
      if ((Number(unreadCount[uid]) || 0) > 0) {
        if (!byRecipient.has(uid)) byRecipient.set(uid, { items: [], times: [] });
        const g = byRecipient.get(uid);
        g.items.push({ about, preview });
        g.times.push(updated);
      }
    }
  }
  return byRecipient;
}

export function buildEmail(items) {
  const n = items.length;
  const lines = items.map((it) => `• ${it.about}${it.preview ? ` — ${it.preview}` : ''}`);
  return {
    subject: `🐾 ${n} new message${n > 1 ? 's' : ''} on NoHungryPets`,
    text:
      `Hi! You have ${n} new message${n > 1 ? 's' : ''} waiting on NoHungryPets:\n\n` +
      `${lines.join('\n')}\n\n` +
      `Read and reply: https://nohungrypets.co.uk/profile\n\n` +
      `— NoHungryPets\n` +
      `You're receiving this because someone messaged you about a listing.`
  };
}

// Never advance past a conversation we failed (or deferred) to deliver:
// roll back to just before the earliest one so the next run retries it.
// Never moves past `now`, and drops failures older than MAX_RETRY_AGE_MS.
export function computeCheckpoint(now, failedTimes) {
  const oldest = now.getTime() - MAX_RETRY_AGE_MS;
  const retryable = failedTimes.map((d) => d.getTime()).filter((t) => t >= oldest);
  if (retryable.length === 0) return now;
  return new Date(Math.min(now.getTime(), Math.min(...retryable) - 1));
}

// Resend 4xx (except 429 rate limit) means the request itself is bad (e.g.
// invalid address): retrying can't help, so don't hold the checkpoint.
export function isPermanentSendError(err) {
  return typeof err.status === 'number' && err.status >= 400 && err.status < 500 && err.status !== 429;
}

export function usableEmail(user) {
  return user && typeof user.email === 'string' && user.email.includes('@') ? user.email : null;
}

// One notifier run. `db` is a createFirestore() client; `sendEmail(to, subject, text)`.
export async function runNotifier({ db, sendEmail, now = new Date(), log = console }) {
  const meta = await db.getDoc(META_PATH);
  const lastCheck =
    (meta && meta.lastCheck instanceof Date && meta.lastCheck) ||
    new Date(now.getTime() - FIRST_RUN_LOOKBACK_MS);

  const conversations = await db.queryUpdatedSince('conversations', 'lastUpdated', lastCheck);
  const byRecipient = groupByRecipient(conversations, now, log);

  const failedTimes = [];
  let sent = 0;

  const recipients = [...byRecipient.keys()];
  const thisRun = recipients.slice(0, MAX_EMAILS_PER_RUN);
  for (const uid of recipients.slice(MAX_EMAILS_PER_RUN)) {
    failedTimes.push(...byRecipient.get(uid).times);
  }
  if (recipients.length > thisRun.length) {
    log.log(`${recipients.length - thisRun.length} recipient(s) deferred to next run (cap).`);
  }

  let users;
  try {
    users = await db.batchGet('users', thisRun);
  } catch (err) {
    // Transient read failure: retry everyone next run.
    log.error('User batch read failed:', err.message);
    for (const uid of thisRun) failedTimes.push(...byRecipient.get(uid).times);
    users = null;
  }

  if (users) {
    for (const uid of thisRun) {
      const group = byRecipient.get(uid);
      const email = usableEmail(users.get(uid));
      if (!email) {
        // No usable email: retrying won't help, so don't hold the checkpoint.
        log.log(`Skipping ${uid}: no email on record.`);
        continue;
      }
      const { subject, text } = buildEmail(group.items);
      try {
        await sendEmail(email, subject, text);
        sent++;
      } catch (err) {
        if (isPermanentSendError(err)) {
          log.error(`Not retrying ${uid} (permanent error):`, err.message);
        } else {
          log.error(`Failed to email ${uid}:`, err.message);
          failedTimes.push(...group.times);
        }
      }
    }
  }

  const checkpoint = computeCheckpoint(now, failedTimes);
  if (failedTimes.length > 0) {
    log.log(`${failedTimes.length} undelivered conversation(s); holding checkpoint for retry.`);
  }
  log.log(`Checked ${conversations.length} updated conversation(s); emailed ${sent} member(s).`);

  await db.setTimestamp(META_PATH, 'lastCheck', checkpoint);
  return { checked: conversations.length, sent, checkpoint };
}
