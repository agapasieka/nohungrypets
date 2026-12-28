// End-to-end check of the real Firestore REST calls against the emulator.
// Not part of `npm test` (needs Java). Run from the repo root:
//   firebase emulators:exec --only firestore --project demo-nhp \
//     "node cloudflare/message-notifier/tests/emulator.e2e.js"
// "Bearer owner" is the emulator's admin token: it bypasses rules like a
// service account does.
import assert from 'node:assert/strict';
import { createFirestore, cursorKey } from '../src/firestore.js';
import { runNotifier, QUERY_LIMIT, MAX_EMAILS_PER_RUN } from '../src/notify.js';

const host = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
const origin = `http://${host}`;
const quiet = { log() {}, error() {} };

function project(projectId) {
  const docs = `${origin}/v1/projects/${projectId}/databases/(default)/documents`;
  return {
    db: createFirestore({ projectId, token: 'owner', origin }),
    async seed(path, fields) {
      const res = await fetch(`${docs}/${path}`, {
        method: 'PATCH',
        headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields })
      });
      assert.ok(res.ok, `seed ${path}: ${res.status} ${await res.text()}`);
    }
  };
}
const ts = (iso) => ({ timestampValue: iso });
const str = (s) => ({ stringValue: s });
const pair = (a, b) => ({ arrayValue: { values: [str(a), str(b)] } });
const unread = (counts) => ({ mapValue: { fields: Object.fromEntries(
  Object.entries(counts).map(([k, v]) => [k, { integerValue: String(v) }])) } });
const runOnce = async (db, now) => {
  const sent = [];
  const r = await runNotifier({ db, now, spacingMs: 0, log: quiet,
    sendEmail: async (to, subject, text) => sent.push({ to, subject, text }) });
  return { ...r, sent };
};

const now = new Date();
const minsAgo = (m) => new Date(now.getTime() - m * 60000).toISOString();

// ---- 1. Normal flow, microsecond timestamps, hostile docs ----
{
  const { db, seed } = project('demo-nhp');
  await seed('_meta/messageNotifier', { lastCheck: ts(minsAgo(20)) });
  await seed('users/alice', { email: str('alice@example.com') });
  await seed('users/bob', { email: str('bob@example.com') });
  await seed('users/nomail', { displayName: str('No Mail') });
  // Microsecond timestamp, like serverTimestamp() writes.
  const micro = minsAgo(5).replace(/\.(\d{3})Z$/, '.$1456Z');
  await seed('conversations/c1', { participants: pair('alice', 'bob'), unreadCount: unread({ alice: 2, bob: 0 }),
    relatedListingName: str('Cat biscuits'), lastMessage: str('Still available? see evil.com/x'),
    lastUpdated: ts(micro) });
  await seed('conversations/c2', { participants: pair('nomail', 'bob'), unreadCount: unread({ nomail: 1 }),
    lastUpdated: ts(minsAgo(4)) });
  await seed('conversations/c4', { participants: { arrayValue: { values: [str('alice'), str('bob'), str('nomail')] } },
    unreadCount: unread({ bob: 1 }), lastUpdated: ts(minsAgo(3)) });
  await seed('conversations/c5', { participants: pair('alice', 'bob'), unreadCount: unread({ bob: 1 }),
    lastUpdated: ts('2100-01-01T00:00:00Z') });
  await seed('conversations/c3', { participants: pair('bob', 'alice'), unreadCount: unread({ bob: 1 }),
    lastUpdated: ts(minsAgo(60)) });

  const r = await runOnce(db, now);
  assert.equal(r.checked, 3, 'c1, c2, c4 only (not old c3, not future c5)');
  assert.deepEqual(r.sent.map((s) => s.to), ['alice@example.com']);
  assert.match(r.sent[0].text, /"Cat biscuits" — Still available\? see \[link\]/);

  const meta = await db.getDoc('_meta/messageNotifier');
  assert.equal(meta.lastDocId, 'c4');
  assert.strictEqual(meta.attempts, 0, 'attempt counter cleared after a finished run');
  const again = await runOnce(db, new Date());
  assert.equal(again.checked, 0, 'cursor resumes after c4');
  assert.equal(again.sent.length, 0);
}

// ---- 2. Microsecond cursor round-trip: the cursor doc itself is not re-read ----
{
  const { db, seed } = project('demo-nhp-micro');
  const t1 = minsAgo(5).replace(/\.(\d{3})Z$/, '.$1999Z'); // .xyz999 > .xyz in ms terms
  await seed('_meta/messageNotifier', { lastCheck: ts(minsAgo(10)) });
  await seed('users/alice', { email: str('alice@example.com') });
  await seed('conversations/m1', { participants: pair('alice', 'bob'), unreadCount: unread({ alice: 1 }),
    lastUpdated: ts(t1) });
  assert.equal((await runOnce(db, now)).sent.length, 1);
  const meta = await db.getDoc('_meta/messageNotifier');
  assert.equal(meta.lastCheck.raw.replace(/0+Z$/, 'Z'), t1, 'cursor stored with microseconds');
  // The self-healing counter must recognise its own cursor after a real
  // Firestore round-trip, or it would reset every run and never kick in.
  assert.equal(meta.attemptsAt, cursorKey({ time: meta.lastCheck, id: meta.lastDocId }));
  const whole = minsAgo(9).replace(/\.\d{3}Z$/, 'Z'); // no fraction at all
  await db.setCursor('_meta/messageNotifier', { time: new Date(whole), id: null }, { attempts: 3 });
  const m2 = await db.getDoc('_meta/messageNotifier');
  assert.equal(m2.attemptsAt, cursorKey({ time: m2.lastCheck, id: null }), 'whole-second cursor matches too');
  assert.strictEqual(m2.attempts, 3);
  await db.setCursor('_meta/messageNotifier', { time: meta.lastCheck, id: meta.lastDocId });
  assert.equal((await runOnce(db, new Date())).sent.length, 0, 'no repeat from precision loss');
}

// ---- 3. Many identical timestamps: progress across pages and the cap, no repeats ----
{
  const { db, seed } = project('demo-nhp-ties');
  const same = minsAgo(5);
  const n = QUERY_LIMIT + MAX_EMAILS_PER_RUN + 3;
  await seed('_meta/messageNotifier', { lastCheck: ts(minsAgo(10)) });
  for (let i = 0; i < n; i++) {
    const id = `c${String(i).padStart(3, '0')}`;
    await seed(`users/u${i}`, { email: str(`u${i}@example.com`) });
    await seed(`conversations/${id}`, { participants: pair(`u${i}`, 'sender'), unreadCount: unread({ [`u${i}`]: 1 }),
      lastUpdated: ts(same) });
  }
  const all = [];
  for (let run = 0; run < 10; run++) {
    const r = await runOnce(db, new Date());
    all.push(...r.sent.map((s) => s.to));
    if (r.checked === 0) break;
  }
  assert.equal(all.length, n, 'everyone emailed');
  assert.equal(new Set(all).size, n, 'nobody emailed twice');
}

// ---- 4. First-ever run: missing meta doc handled (getDoc 404 -> null) ----
{
  const { db } = project('demo-nhp-empty');
  assert.equal((await runOnce(db, now)).checked, 0);
}

console.log('EMULATOR E2E: all checks passed');
