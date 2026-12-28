import { cursorKey } from './firestore.js';

// The notifier's logic, ported from .github/message-notifier/notify-messages.js.
// Kept free of I/O details (Firestore/Resend are passed in) so it can be tested.
//
// Progress is a cursor (lastUpdated, conversation id) stored in
// _meta/messageNotifier. Each run reads the next page of conversations in that
// order, emails the members with unread messages, and moves the cursor to the
// last conversation it fully handled. Ordering by id as well as time means
// conversations with identical timestamps still make progress.
//
// Conversation data is member-written (firestore.rules don't validate it yet),
// so everything below assumes it may be hostile.

// How far back to look on the very first run (no stored cursor yet).
export const FIRST_RUN_LOOKBACK_MS = 15 * 60 * 1000;

// Only read conversations at least this old, so a write landing during the
// run is picked up next time rather than skipped. Also excludes future dates.
export const SETTLE_MS = 5 * 1000;

// Conversations read per run, oldest first. The next run continues after the
// last one handled.
export const QUERY_LIMIT = 50;
const CONVERSATION_FIELDS = ['participants', 'unreadCount', 'relatedListingName',
  'lastMessage', 'lastUpdated'];

// Workers Free allows 50 subrequests per run. Fixed cost is at most 7 (token,
// meta read, [skip or window query], attempt write, query, user batchGet,
// cursor write), so cap emails at 40.
export const MAX_EMAILS_PER_RUN = 40;

// Self-healing: each run records an attempt (tied to the cursor it was made
// at) before the heavy read. Runs that die (e.g. a huge member-written doc
// blows the CPU limit) narrow the read: 2 tries at 50 docs, 2 at 10, 2 at 1.
// - A successful narrowed run drops back to the start of its stage, so a doc
//   is only skipped after killing two 1-doc reads in a row at that cursor.
// - Narrowing only covers the 50 docs the failed wide read held (recorded
//   cheaply as `narrowEnd`); past them, reads go back to full size.
// - If anything else moves the cursor (e.g. the old GitHub job), the counter
//   no longer matches it and resets.
// (Outages rarely count: if Firestore is down, the attempt write fails first.)
export const MAX_ATTEMPTS = 6;
const stageStart = (limit) => (limit === 1 ? 4 : limit === 10 ? 2 : 0);
export function readLimitFor(attempts) {
  if (attempts < 2) return QUERY_LIMIT;
  if (attempts < 4) return 10;
  return 1;
}

// Stop retrying a failed send after this long, so one stuck send can't hold
// the cursor (and re-send everyone after it) forever.
export const MAX_RETRY_AGE_MS = 24 * 60 * 60 * 1000;

// Resend's free tier rate-limits sends; space them out. Waiting costs no CPU
// time on Workers (40 sends ~ 24 s wall time, well inside the cron limit).
export const SEND_SPACING_MS = 600;

// Firebase Auth uids. Anything else (e.g. containing '/', or a reserved
// `__name__` id) would make the batched user lookup fail for everyone.
const UID_RE = /^(?!__.*__$)[A-Za-z0-9_-]{1,128}$/;

// js/messaging.js always creates [sender, recipient]. Anything else is not a
// real conversation (and could be used to mass-mail people).
const PARTICIPANTS_PER_CONVERSATION = 2;

const META_PATH = '_meta/messageNotifier';

// ---------- text ----------

const INVISIBLE = /[\u00ad\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
// A dot (incl. ideographic/full-width dots) between a letter/digit and two
// letters: "evil.com", "a.bc/x". Leaves "2.5kg" and "e.g." alone.
const DOMAIN_LIKE = /[\p{L}\p{N}\p{M}][.\u3002\uff0e\uff61][\p{L}\p{M}]{2}/u;

function looksLikeLink(word) {
  return word.includes(':/') || DOMAIN_LIKE.test(word);
}

// Member-written text for a plain-text email: cut it short first (so huge
// input costs nothing), drop invisible and control characters, and replace
// anything link-like so our trusted sender can't carry phishing links.
// Word-by-word checks keep this linear in the (already capped) length.
export function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  return value
    .slice(0, max * 4)
    .normalize('NFKC')
    .replace(INVISIBLE, '')
    .replace(CONTROL, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => (looksLikeLink(w) ? '[link]' : w))
    .join(' ')
    .slice(0, max);
}

// ---------- pure helpers ----------

// A conversation's recipients (members with unread messages), or null if the
// conversation isn't one js/messaging.js could have written.
export function recipientsOf(c) {
  const participants = Array.isArray(c.participants) ? [...new Set(c.participants)] : [];
  if (participants.length !== PARTICIPANTS_PER_CONVERSATION ||
      !participants.every((p) => typeof p === 'string' && UID_RE.test(p))) {
    return null;
  }
  const unread = c.unreadCount && typeof c.unreadCount === 'object' ? c.unreadCount : {};
  // Only real numbers: coercing a member-written map can throw.
  return participants.filter((uid) => {
    const n = Object.prototype.hasOwnProperty.call(unread, uid) ? unread[uid] : 0;
    return typeof n === 'number' && n > 0;
  });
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

// Resend 4xx (except 429 rate limit) means the request itself is bad (e.g.
// invalid address): retrying can't help.
export function isPermanentSendError(err) {
  return typeof err.status === 'number' && err.status >= 400 && err.status < 500 && err.status !== 429;
}

export function usableEmail(user) {
  return user && typeof user.email === 'string' && user.email.includes('@') ? user.email : null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- one run ----------

// `db` is a createFirestore() client; `sendEmail(to, subject, text)`.
export async function runNotifier({ db, sendEmail, now = new Date(), log = console,
  spacingMs = SEND_SPACING_MS }) {
  const meta = await db.getDoc(META_PATH);
  let cursor = meta && meta.lastCheck instanceof Date
    ? { time: meta.lastCheck, id: typeof meta.lastDocId === 'string' ? meta.lastDocId : null }
    : { time: new Date(now.getTime() - FIRST_RUN_LOOKBACK_MS), id: null };
  const upto = new Date(now.getTime() - SETTLE_MS);
  const sameCursor = meta && meta.attemptsAt === cursorKey(cursor);
  let attempts = sameCursor && typeof meta.attempts === 'number' ? meta.attempts : 0;
  let narrowEnd = sameCursor && meta.narrowEndTime instanceof Date
    ? { time: meta.narrowEndTime, id: typeof meta.narrowEndId === 'string' ? meta.narrowEndId : null }
    : null;
  if (narrowEnd && cursorKey(cursor) >= cursorKey(narrowEnd)) {
    attempts = 0; // past the window the failed wide read covered
    narrowEnd = null;
  }

  if (attempts >= MAX_ATTEMPTS) {
    // A 1-doc read died twice on this doc: it's the culprit. Find it with a
    // timestamp-only query and step past it.
    const [poison] = await db.queryPage('conversations', 'lastUpdated', cursor, upto,
      { limit: 1, fields: ['lastUpdated'] });
    if (poison) {
      log.error(`${attempts} runs in a row did not finish; skipping conversation ${poison.id}.`);
      cursor = { time: poison.data.lastUpdated, id: poison.id };
    }
    attempts = 0;
    narrowEnd = null;
  }
  if (attempts >= 2 && !narrowEnd) {
    // Wide reads died here: note the last of the 50 docs they covered
    // (timestamps only, so this read stays tiny).
    const window = await db.queryPage('conversations', 'lastUpdated', cursor, upto,
      { limit: QUERY_LIMIT, fields: ['lastUpdated'] });
    const last = window[window.length - 1];
    if (last) narrowEnd = { time: last.data.lastUpdated, id: last.id };
  }
  await db.setCursor(META_PATH, cursor, { attempts: attempts + 1, narrowEnd });

  const limit = readLimitFor(attempts);
  const page = await db.queryPage('conversations', 'lastUpdated', cursor, upto,
    { limit, fields: CONVERSATION_FIELDS });

  // Walk the page in order, grouping by recipient, until the email cap.
  // `stop` = index of the first conversation left for the next run.
  const byRecipient = new Map(); // uid -> { items, indexes }
  let stop = page.length;
  for (let i = 0; i < page.length; i++) {
    const { id, data } = page[i];
    let recipients, item;
    try {
      const c = data || {};
      recipients = recipientsOf(c);
      if (recipients !== null) {
        const name = cleanText(c.relatedListingName, 60);
        item = { about: name ? `"${name}"` : 'a listing', preview: cleanText(c.lastMessage, 100) };
      }
    } catch (err) {
      recipients = null; // never let one odd document stop the run
      log.error(`Conversation ${id} could not be read:`, err.message);
    }
    if (recipients === null) {
      log.log(`Skipping conversation ${id}: unexpected participants or data.`);
      continue;
    }
    const newcomers = recipients.filter((uid) => !byRecipient.has(uid)).length;
    if (byRecipient.size + newcomers > MAX_EMAILS_PER_RUN) {
      stop = i;
      log.log(`Email cap reached; ${page.length - i} conversation(s) left for next run.`);
      break;
    }
    for (const uid of recipients) {
      if (!byRecipient.has(uid)) byRecipient.set(uid, { items: [], indexes: [] });
      const g = byRecipient.get(uid);
      g.items.push(item);
      g.indexes.push(i);
    }
  }

  // Retryable failures pull `stop` back to the earliest affected conversation,
  // unless it's too old to keep retrying.
  const oldest = now.getTime() - MAX_RETRY_AGE_MS;
  const hold = (indexes) => {
    for (const i of indexes) {
      const t = page[i].data && page[i].data.lastUpdated;
      if (t instanceof Date && t.getTime() < oldest) continue;
      stop = Math.min(stop, i);
    }
  };

  const uids = [...byRecipient.keys()];
  let users = null;
  try {
    users = await db.batchGet('users', uids);
  } catch (err) {
    log.error('User batch read failed:', err.message);
    for (const uid of uids) hold(byRecipient.get(uid).indexes);
  }

  let sent = 0;
  if (users) {
    for (const uid of uids) {
      const group = byRecipient.get(uid);
      const email = usableEmail(users.get(uid));
      if (!email) {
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
          hold(group.indexes);
        }
      }
    }
  }

  // Move the cursor to the last conversation handled before `stop`.
  const next = stop > 0
    ? { time: page[stop - 1].data.lastUpdated, id: page[stop - 1].id }
    : cursor;
  log.log(`Checked ${page.length} conversation(s); emailed ${sent} member(s)` +
    (stop < page.length ? `; ${page.length - stop} held for next run.` : '.'));

  // Always written: it also takes back this run's attempt. A narrowed run
  // that finished drops to the start of its stage (still inside the window).
  const done = narrowEnd && cursorKey(next) >= cursorKey(narrowEnd);
  await db.setCursor(META_PATH, next, done || limit === QUERY_LIMIT
    ? {}
    : { attempts: stageStart(limit), narrowEnd });
  return { checked: page.length, sent, cursor: next };
}
