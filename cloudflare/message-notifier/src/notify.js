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

// Conversations read per run (oldest first). A full page means there may be
// more: the last one is held back so the next run continues from there.
export const QUERY_LIMIT = 200;
const CONVERSATION_FIELDS = ['participants', 'unreadCount', 'relatedListingName',
  'lastMessage', 'lastUpdated'];

// Firebase Auth uids. Anything else (e.g. containing '/', or a reserved
// `__name__` id) would make the batched user lookup fail for everyone.
const UID_RE = /^(?!__.*__$)[A-Za-z0-9_-]{1,128}$/;

// js/messaging.js always creates [sender, recipient]. Anything else is not a
// real conversation (and could be used to mass-mail people).
const PARTICIPANTS_PER_CONVERSATION = 2;

// Resend's free tier rate-limits sends; space them out. Waiting costs no CPU
// time on Workers (40 sends ~ 24 s wall time, well inside the cron limit).
export const SEND_SPACING_MS = 600;

// Conversation text is member-written. The email is plain text, but strip
// control characters/newlines (no fake extra lines) and links (no phishing
// from our trusted sender), and cap the length.
export function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  return value
    .normalize('NFKC')
    // zero-width and bidi-override characters (used to disguise links)
    .replace(/[\u00ad\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g, '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    // anything with a scheme, then bare domains (mail apps auto-link those)
    .replace(/\S*[a-z][a-z0-9+.-]*:\/\/\S*/gi, '[link]')
    .replace(/\S*\b[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}\b\S*/gu, '[link]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

const META_PATH = '_meta/messageNotifier';

// Turn conversations into one email per member.
// Returns { byRecipient: Map uid -> {items, times}, deferredTimes: [Date] }.
// - Malformed or future-dated conversations are skipped (never retried).
// - Conversations are taken oldest first until `cap` members are reached;
//   the rest are deferred. Because the cut is by time, the held checkpoint
//   lands after everything already emailed, so nobody gets a repeat.
export function groupByRecipient(conversations, now = new Date(), log = console,
  cap = MAX_EMAILS_PER_RUN) {
  const latest = now.getTime() + FUTURE_SKEW_MS;
  const valid = [];
  for (const { id, data } of conversations) {
    const c = data || {};
    const updated = c.lastUpdated instanceof Date ? c.lastUpdated : null;
    if (!updated || updated.getTime() > latest) {
      log.log(`Skipping conversation ${id}: missing or future lastUpdated.`);
      continue;
    }
    const participants = Array.isArray(c.participants) ? [...new Set(c.participants)] : [];
    if (participants.length !== PARTICIPANTS_PER_CONVERSATION ||
        !participants.every((p) => typeof p === 'string' && UID_RE.test(p))) {
      log.log(`Skipping conversation ${id}: unexpected participants.`);
      continue;
    }
    const unreadCount = c.unreadCount && typeof c.unreadCount === 'object' ? c.unreadCount : {};
    const name = cleanText(c.relatedListingName, 60);
    valid.push({
      updated,
      recipients: participants.filter((uid) => (Number(unreadCount[uid]) || 0) > 0),
      item: { about: name ? `"${name}"` : 'a listing', preview: cleanText(c.lastMessage, 100) }
    });
  }
  valid.sort((a, b) => a.updated - b.updated);

  const byRecipient = new Map();
  const deferredTimes = [];
  for (const conv of valid) {
    if (deferredTimes.length > 0) { deferredTimes.push(conv.updated); continue; }
    const newcomers = conv.recipients.filter((uid) => !byRecipient.has(uid)).length;
    if (byRecipient.size + newcomers > cap) { deferredTimes.push(conv.updated); continue; }
    for (const uid of conv.recipients) {
      if (!byRecipient.has(uid)) byRecipient.set(uid, { items: [], times: [] });
      const g = byRecipient.get(uid);
      g.items.push(conv.item);
      g.times.push(conv.updated);
    }
  }
  return { byRecipient, deferredTimes };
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function runNotifier({ db, sendEmail, now = new Date(), log = console,
  spacingMs = SEND_SPACING_MS }) {
  const meta = await db.getDoc(META_PATH);
  const lastCheck =
    (meta && meta.lastCheck instanceof Date && meta.lastCheck) ||
    new Date(now.getTime() - FIRST_RUN_LOOKBACK_MS);

  const conversations = await db.queryUpdatedBetween('conversations', 'lastUpdated', lastCheck,
    new Date(now.getTime() + FUTURE_SKEW_MS), { limit: QUERY_LIMIT, fields: CONVERSATION_FIELDS });
  const pageFull = conversations.length >= QUERY_LIMIT;
  const held = pageFull ? conversations.pop() : null;
  if (held) log.log(`Read limit reached; continuing from ${held.id} next run.`);

  const { byRecipient, deferredTimes } = groupByRecipient(conversations, now, log);

  // Deferred conversations hold the checkpoint so the next run picks them up.
  const failedTimes = [...deferredTimes];
  if (held && held.data && held.data.lastUpdated instanceof Date) failedTimes.push(held.data.lastUpdated);
  let sent = 0;
  if (deferredTimes.length > 0) {
    log.log(`${deferredTimes.length} conversation(s) deferred to next run (cap).`);
  }

  const thisRun = [...byRecipient.keys()];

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
        if (sent > 0 && spacingMs > 0) await sleep(spacingMs);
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
