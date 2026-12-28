import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createPublicKey, verify } from 'node:crypto';

import { signJwt } from '../src/google-auth.js';
import { decodeFields, createFirestore, FsTimestamp, cursorKey } from '../src/firestore.js';
import {
  cleanText,
  recipientsOf,
  runNotifier,
  MAX_EMAILS_PER_RUN,
  MAX_RETRY_AGE_MS,
  QUERY_LIMIT,
  FIRST_RUN_LOOKBACK_MS,
  SETTLE_MS,
  MAX_ATTEMPTS
} from '../src/notify.js';

const silent = { log() {}, error() {} };
const t = (s) => new Date(`2026-12-28T10:${s}:00Z`);
const NOW = t('30');

// ---------- auth ----------

test('signJwt produces an RS256 JWT that verifies with the service account key', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const sa = { client_email: 'bot@nohungrypets.iam.gserviceaccount.com', private_key: pem };

  const jwt = await signJwt(sa, 1_000_000);
  const [h, c, s] = jwt.split('.');
  const header = JSON.parse(Buffer.from(h, 'base64url').toString());
  const claims = JSON.parse(Buffer.from(c, 'base64url').toString());

  assert.deepEqual(header, { alg: 'RS256', typ: 'JWT' });
  assert.equal(claims.iss, sa.client_email);
  assert.equal(claims.aud, 'https://oauth2.googleapis.com/token');
  assert.equal(claims.scope, 'https://www.googleapis.com/auth/datastore');
  assert.equal(claims.exp - claims.iat, 3600);
  assert.ok(verify('sha256', Buffer.from(`${h}.${c}`), createPublicKey(privateKey),
    Buffer.from(s, 'base64url')), 'signature must verify');
});

// ---------- Firestore decoding ----------

test('decodeFields handles conversation shapes; integers arrive as strings', () => {
  const out = decodeFields({
    participants: { arrayValue: { values: [{ stringValue: 'a' }, { stringValue: 'b' }] } },
    unreadCount: { mapValue: { fields: { a: { integerValue: '2' }, b: { integerValue: '0' } } } },
    lastUpdated: { timestampValue: '2026-12-28T10:00:00.123456Z' },
    gone: { nullValue: null },
    p: { arrayValue: {} },
    m: { mapValue: {} }
  });
  assert.deepEqual(out.participants, ['a', 'b']);
  assert.strictEqual(out.unreadCount.a, 2);
  assert.ok(out.lastUpdated instanceof Date);
  assert.equal(out.lastUpdated.raw, '2026-12-28T10:00:00.123456Z', 'microseconds kept');
  assert.equal(out.gone, null);
  assert.deepEqual([out.p, out.m], [[], {}]);
});

// ---------- text cleaning ----------

test('cleanText strips newlines, invisible chars and every kind of link', () => {
  assert.equal(cleanText('Hi\n\nClick https://evil.example/login now\u0007', 100), 'Hi Click [link] now');
  for (const link of ['www.evil.example', 'evil.com/login', 'ftp://x', 'hxxp://y', 'evil\u200b.com',
    'ｅｖｉｌ．ｃｏｍ', 'évil.cöm', 'evil。com', 'mailto:x@y.co', 'javascript:/x']) {
    assert.equal(cleanText(`go ${link} now`, 100), 'go [link] now', link);
  }
  assert.equal(cleanText({ not: 'a string' }, 100), '');
  assert.equal(cleanText('x'.repeat(500), 60).length, 60);
  assert.equal(cleanText('Is the 2.5kg bag still free? e.g. today', 100),
    'Is the 2.5kg bag still free? e.g. today', 'normal text untouched');
});

test('cleanText is fast on huge hostile input (no regex blow-up)', () => {
  const start = performance.now();
  for (const s of ['a'.repeat(1e6), 'a.'.repeat(5e5), 'a:'.repeat(5e5), ' '.repeat(1e6)]) cleanText(s, 100);
  assert.ok(performance.now() - start < 100, `took ${performance.now() - start} ms`);
});

// ---------- conversation validation ----------

test('only two-person conversations with uid-shaped participants count', () => {
  const ok = { participants: ['ok_uid-1', 'other'], unreadCount: { 'ok_uid-1': 1 } };
  assert.deepEqual(recipientsOf(ok), ['ok_uid-1']);
  for (const participants of [['a/b', 'c'], ['__name__', 'c'], [42, 'c'], ['v1', 'v2', 'v3'],
    ['c', 'c'], ['c'], 'not-an-array', undefined]) {
    assert.equal(recipientsOf({ participants, unreadCount: { c: 1 } }), null, JSON.stringify(participants));
  }
  assert.deepEqual(recipientsOf({ participants: ['a', 'b'], unreadCount: 'nope' }), []);
  // Member-written maps that would throw or mislead if coerced.
  assert.deepEqual(recipientsOf({ participants: ['a', 'b'],
    unreadCount: { a: { toString: 'x', valueOf: 'y' }, b: '3' } }), []);
  assert.deepEqual(recipientsOf({ participants: ['constructor', 'b'], unreadCount: {} }), []);
});

test('decodeFields ignores __proto__ keys', () => {
  const out = decodeFields({ __proto__: { mapValue: { fields: { polluted: { booleanValue: true } } } },
    ok: { stringValue: 'x' } });
  assert.equal(out.polluted, undefined);
  assert.equal(Object.getPrototypeOf(out), Object.prototype);
  assert.equal(out.ok, 'x');
});

// ---------- full runs against an in-memory Firestore ----------

// Behaves like the real queryPage: ordered by (lastUpdated, id), resumes
// strictly after the cursor, capped at `upto` and `limit`.
function memoryDb({ conversations = [], users = {}, meta = null, batchFails = false }) {
  const state = { meta, writes: 0 };
  const heavyCalls = { n: 0 };
  return {
    state,
    heavyCalls,
    async getDoc() { return state.meta; },
    async queryPage(_c, _f, cursor, upto, { limit }) {
      const after = (c) => c.data.lastUpdated > cursor.time ||
        (cursor.id !== null && +c.data.lastUpdated === +cursor.time && c.id > cursor.id);
      return conversations
        .filter((c) => after(c) && c.data.lastUpdated <= upto)
        .sort((a, b) => a.data.lastUpdated - b.data.lastUpdated || (a.id < b.id ? -1 : 1))
        .slice(0, limit);
    },
    async batchGet(_c, ids) {
      if (batchFails) throw new Error('boom');
      return new Map(ids.map((id) => [id, users[id] ?? null]));
    },
    async setCursor(_p, cursor, { attempts = 0, narrowEnd = null } = {}) {
      state.writes++;
      state.meta = { lastCheck: cursor.time, lastDocId: cursor.id, attempts, attemptsAt: cursorKey(cursor),
        narrowEndTime: narrowEnd ? narrowEnd.time : null, narrowEndId: narrowEnd ? narrowEnd.id : null };
    }
  };
}
// The cursor + counter part of the stored meta, for assertions.
const cur = (db) => ({ lastCheck: db.state.meta.lastCheck, lastDocId: db.state.meta.lastDocId,
  attempts: db.state.meta.attempts });
const conv = (id, uid, when, extra = {}) => ({ id, data: { participants: [uid, 'sender'],
  unreadCount: { [uid]: 1, sender: 0 }, lastUpdated: when, ...extra } });
const run = (db, opts = {}) => {
  const sent = [];
  return runNotifier({ db, now: NOW, log: silent, spacingMs: 0,
    sendEmail: async (to, subject, text) => { sent.push({ to, subject, text }); }, ...opts })
    .then((r) => ({ ...r, sent }));
};

test('first run looks back 15 minutes and ignores the last few seconds', async () => {
  let seen;
  const db = memoryDb({});
  db.queryPage = async (_c, _f, cursor, upto) => { seen = { cursor, upto }; return []; };
  await run(db);
  assert.equal(seen.cursor.time.getTime(), NOW.getTime() - FIRST_RUN_LOOKBACK_MS);
  assert.equal(seen.upto.getTime(), NOW.getTime() - SETTLE_MS, 'future-dated docs excluded');
  assert.equal(+db.state.meta.lastCheck, NOW.getTime() - FIRST_RUN_LOOKBACK_MS, 'cursor unchanged');
  assert.equal(db.state.meta.attempts, 0, 'finished run clears the attempt counter');
});

test('emails unread members once, skips no-email and bad conversations, then advances', async () => {
  const db = memoryDb({
    meta: { lastCheck: t('00'), lastDocId: null },
    conversations: [
      conv('c1', 'alice', t('05'), { relatedListingName: 'Cat food', lastMessage: ' still free? ' }),
      conv('c2', 'nomail', t('06')),
      { id: 'c3', data: { participants: ['x', 'y', 'z'], unreadCount: { x: 1 }, lastUpdated: t('07') } }
    ],
    users: { alice: { email: 'alice@x.com' }, nomail: {} }
  });
  const r = await run(db);
  assert.deepEqual(r.sent.map((s) => s.to), ['alice@x.com']);
  assert.equal(r.sent[0].subject, '🐾 1 new message on NoHungryPets');
  assert.match(r.sent[0].text, /"Cat food" — still free\?/);
  assert.deepEqual(cur(db), { lastCheck: t('07'), lastDocId: 'c3', attempts: 0 });
  assert.equal((await run(db)).sent.length, 0, 'second run: nothing new, nothing re-sent');
});

test('a retryable send failure holds the cursor before that conversation', async () => {
  const db = memoryDb({
    meta: { lastCheck: t('00'), lastDocId: null },
    conversations: [conv('c1', 'a', t('05')), conv('c2', 'b', t('09')), conv('c3', 'c', t('10'))],
    users: { a: { email: 'a@x.com' }, b: { email: 'b@x.com' }, c: { email: 'c@x.com' } }
  });
  await run(db, { sendEmail: async (to) => {
    if (to === 'b@x.com') { const e = new Error('Resend 500'); e.status = 500; throw e; }
  } });
  assert.deepEqual(cur(db), { lastCheck: t('05'), lastDocId: 'c1', attempts: 0 }, 'retry from c2');
});

test('permanent Resend 4xx does not hold the cursor; 429 and 5xx do', async () => {
  for (const [status, holds] of [[422, false], [403, false], [429, true], [500, true]]) {
    const db = memoryDb({ meta: { lastCheck: t('00'), lastDocId: null },
      conversations: [conv('c1', 'a', t('05'))], users: { a: { email: 'a@x.com' } } });
    await run(db, { sendEmail: async () => { const e = new Error('x'); e.status = status; throw e; } });
    assert.equal(db.state.meta.lastDocId === null, holds, `status ${status}`);
  }
});

test('user lookup failure sends nothing and retries everything', async () => {
  const db = memoryDb({ meta: { lastCheck: t('00'), lastDocId: null },
    conversations: [conv('c1', 'a', t('05'))], batchFails: true });
  const r = await run(db);
  assert.equal(r.sent.length, 0);
  assert.equal(db.state.meta.lastDocId, null, 'cursor held');
});

test('failures older than the retry age are given up on', async () => {
  const old = new Date(NOW.getTime() - MAX_RETRY_AGE_MS - 1000);
  const db = memoryDb({ meta: { lastCheck: new Date(old - 1000), lastDocId: null },
    conversations: [conv('c1', 'a', old)], users: { a: { email: 'a@x.com' } } });
  await run(db, { sendEmail: async () => { throw new Error('Resend 500'); } });
  assert.deepEqual(cur(db), { lastCheck: old, lastDocId: 'c1', attempts: 0 });
});

// Run repeatedly until done; returns every address emailed, in order.
async function drain(db, runs = 20) {
  const all = [];
  for (let i = 0; i < runs; i++) {
    const r = await run(db, { now: new Date(NOW.getTime() + i * 600000) });
    all.push(...r.sent.map((s) => s.to));
    if (r.checked === 0) break;
  }
  return all;
}

test('over the email cap: later runs finish the rest, nobody gets a repeat', async () => {
  const n = MAX_EMAILS_PER_RUN + 5;
  const conversations = [];
  const users = {};
  for (let i = 0; i < n; i++) {
    conversations.push(conv(`c${String(i).padStart(3, '0')}`, `u${i}`, new Date(t('00').getTime() + (i + 1) * 1000)));
    users[`u${i}`] = { email: `u${i}@x.com` };
  }
  const db = memoryDb({ meta: { lastCheck: t('00'), lastDocId: null }, conversations, users });
  const first = await run(db);
  assert.equal(first.sent.length, MAX_EMAILS_PER_RUN);
  const all = [...first.sent.map((s) => s.to), ...(await drain(db))];
  assert.equal(all.length, n);
  assert.equal(new Set(all).size, n, 'nobody emailed twice');
});

test('identical timestamps (hostile or not) still make progress without repeats', async () => {
  // More than a page and more than the email cap, all at the same instant.
  const n = QUERY_LIMIT + MAX_EMAILS_PER_RUN + 7;
  const same = t('05');
  const conversations = [];
  const users = {};
  for (let i = 0; i < n; i++) {
    conversations.push(conv(`c${String(i).padStart(3, '0')}`, `u${i}`, same));
    users[`u${i}`] = { email: `u${i}@x.com` };
  }
  const db = memoryDb({ meta: { lastCheck: t('00'), lastDocId: null }, conversations, users });
  const all = await drain(db);
  assert.equal(all.length, n, 'everyone emailed');
  assert.equal(new Set(all).size, n, 'nobody emailed twice');
});

test('sends are spaced out to respect Resend rate limits', async () => {
  const db = memoryDb({ meta: { lastCheck: t('00'), lastDocId: null },
    conversations: [conv('c1', 'a', t('01')), conv('c2', 'b', t('02')), conv('c3', 'c', t('03'))],
    users: { a: { email: 'a@x.com' }, b: { email: 'b@x.com' }, c: { email: 'c@x.com' } } });
  const stamps = [];
  await run(db, { spacingMs: 50, sendEmail: async () => stamps.push(performance.now()) });
  assert.equal(stamps.length, 3);
  assert.ok(stamps[1] - stamps[0] >= 45 && stamps[2] - stamps[1] >= 45, 'gaps between sends');
});

// ---------- REST client request shapes ----------

test('Firestore client sends the right REST requests and keeps microseconds', async () => {
  const reqs = [];
  const fetchImpl = async (url, init) => {
    reqs.push({ url, init });
    if (url.endsWith(':runQuery')) {
      return Response.json([
        { document: { name: 'projects/p/databases/(default)/documents/conversations/c1',
          fields: { lastUpdated: { timestampValue: '2026-12-28T10:00:00.123456Z' } } } },
        { readTime: 'x' }
      ]);
    }
    if (url.endsWith(':batchGet')) {
      return Response.json([
        { found: { name: 'projects/p/databases/(default)/documents/users/a',
          fields: { email: { stringValue: 'a@x.com' } } } },
        { missing: 'projects/p/databases/(default)/documents/users/z' }
      ]);
    }
    if (init.method === 'GET') return new Response('not found', { status: 404 });
    return Response.json({});
  };
  const db = createFirestore({ projectId: 'p', token: 'tok', fetchImpl });

  assert.equal(await db.getDoc('_meta/messageNotifier'), null, '404 means missing doc');
  const rows = await db.queryPage('conversations', 'lastUpdated',
    { time: new FsTimestamp('2026-12-28T09:00:00.000001Z'), id: 'c0' },
    new Date('2026-12-28T11:00:00Z'), { limit: 5, fields: ['participants'] });
  assert.equal(rows[0].id, 'c1');
  const users = await db.batchGet('users', ['a', 'z']);
  assert.deepEqual(users.get('a'), { email: 'a@x.com' });
  assert.equal(users.get('z'), null);
  await db.setCursor('_meta/messageNotifier', { time: rows[0].data.lastUpdated, id: 'c1' },
    { attempts: 3, narrowEnd: { time: new FsTimestamp('2026-12-28T10:05:00.5Z'), id: 'c9' } });
  await db.setCursor('_meta/messageNotifier', { time: new Date('2026-12-28T10:00:00Z'), id: null });

  assert.equal(reqs[0].init.headers.Authorization, 'Bearer tok');
  const q = JSON.parse(reqs[1].init.body).structuredQuery;
  assert.deepEqual(q.where.fieldFilter.op, 'LESS_THAN_OR_EQUAL');
  assert.deepEqual(q.orderBy.map((o) => o.field.fieldPath), ['lastUpdated', '__name__']);
  assert.deepEqual(q.startAt, { before: false, values: [
    { timestampValue: '2026-12-28T09:00:00.000001Z' },
    { referenceValue: 'projects/p/databases/(default)/documents/conversations/c0' }] });
  assert.equal(q.limit, 5);
  assert.deepEqual(q.select.fields, [{ fieldPath: 'participants' }]);
  assert.deepEqual(JSON.parse(reqs[2].init.body).documents,
    ['projects/p/databases/(default)/documents/users/a', 'projects/p/databases/(default)/documents/users/z']);

  const w1 = reqs[3];
  assert.equal(w1.init.method, 'PATCH');
  assert.match(w1.url, /\?updateMask\.fieldPaths=lastCheck&.*updateMask\.fieldPaths=narrowEndId$/);
  assert.deepEqual(JSON.parse(w1.init.body).fields, {
    lastCheck: { timestampValue: '2026-12-28T10:00:00.123456Z' }, lastDocId: { stringValue: 'c1' },
    attempts: { integerValue: '3' }, attemptsAt: { stringValue: '2026-12-28T10:00:00.123456000Z|c1' },
    narrowEndTime: { timestampValue: '2026-12-28T10:05:00.5Z' }, narrowEndId: { stringValue: 'c9' } });
  assert.deepEqual(JSON.parse(reqs[4].init.body).fields, {
    lastCheck: { timestampValue: '2026-12-28T10:00:00.000Z' }, attempts: { integerValue: '0' },
    attemptsAt: { stringValue: '2026-12-28T10:00:00.000000000Z|' } }, 'optional fields cleared');
});

test('self-healing narrows down to the poison doc; healthy docs ahead of it are delivered', async () => {
  // 15 healthy conversations, then one that kills any full read, then 3 more.
  const conversations = [];
  const users = {};
  const at = (i) => new Date(t('00').getTime() + (i + 1) * 1000);
  for (let i = 0; i < 15; i++) {
    conversations.push(conv(`h${String(i).padStart(2, '0')}`, `u${i}`, at(i)));
    users[`u${i}`] = { email: `u${i}@x.com` };
  }
  conversations.push(conv('poison', 'victim', at(15)));
  users.victim = { email: 'victim@x.com' };
  for (let i = 16; i < 19; i++) {
    conversations.push(conv(`z${i}`, `u${i}`, at(i)));
    users[`u${i}`] = { email: `u${i}@x.com` };
  }
  const db = memoryDb({ meta: { lastCheck: t('00'), lastDocId: null }, conversations, users });
  const realQuery = db.queryPage;
  db.queryPage = async (...args) => {
    const rows = await realQuery(...args);
    const heavy = args[4].fields.length > 1;
    if (heavy && rows.some((r) => r.id === 'poison')) throw new Error('exceeded CPU');
    return rows;
  };
  const all = [];
  let deaths = 0;
  for (let i = 0; i < 60 && all.length < 18; i++) {
    try {
      all.push(...(await run(db)).sent.map((s) => s.to));
    } catch { deaths++; }
  }
  assert.equal(all.length, 18, 'all 18 healthy conversations delivered');
  assert.equal(new Set(all).size, 18, 'no repeats');
  assert.ok(!all.includes('victim@x.com'), 'only the poison doc was skipped');
  assert.equal(db.state.meta.attempts, 0, 'back to normal afterwards');
  assert.ok(deaths <= 8, `bounded number of dead runs (${deaths})`);
});

test('readLimitFor narrows 50 -> 10 -> 1', async () => {
  const { readLimitFor } = await import('../src/notify.js');
  assert.deepEqual([0, 1, 2, 3, 4, 5].map(readLimitFor), [QUERY_LIMIT, QUERY_LIMIT, 10, 10, 1, 1]);
});

test('a document that throws while being read is skipped, not fatal', async () => {
  const hostile = { participants: ['a', 'b'], lastUpdated: t('01') };
  Object.defineProperty(hostile, 'unreadCount', { get() { throw new Error('boom'); }, enumerable: true });
  const db = memoryDb({ meta: { lastCheck: t('00'), lastDocId: null },
    conversations: [{ id: 'h', data: hostile }, conv('c2', 'a', t('02'))],
    users: { a: { email: 'a@x.com' } } });
  const r = await run(db);
  assert.deepEqual(r.sent.map((s) => s.to), ['a@x.com']);
  assert.equal(db.state.meta.lastDocId, 'c2');
});

test('cursorKey orders by time (any fraction length) then id', () => {
  const k = (raw, id) => cursorKey({ time: new FsTimestamp(raw), id });
  assert.ok(k('2026-12-28T10:00:00.5Z', 'a') > k('2026-12-28T10:00:00.123456Z', 'z'));
  assert.ok(k('2026-12-28T10:00:00Z', 'b') > k('2026-12-28T10:00:00Z', 'a'));
  assert.equal(k('2026-12-28T10:00:00.1Z', 'a'), k('2026-12-28T10:00:00.100000Z', 'a'));
});

test('a counter left by a different cursor (e.g. the old GitHub job) is ignored', async () => {
  const limits = [];
  const db = memoryDb({ meta: { lastCheck: t('00'), lastDocId: null, attempts: 5, attemptsAt: 'stale' },
    conversations: [conv('c1', 'a', t('01'))], users: { a: { email: 'a@x.com' } } });
  const realQuery = db.queryPage;
  db.queryPage = async (...args) => { limits.push(args[4].limit); return realQuery(...args); };
  await run(db);
  assert.deepEqual(limits, [QUERY_LIMIT], 'full read, no skip');
  assert.equal(cur(db).lastDocId, 'c1');
});

test('a successful 1-doc run resets to the start of its stage (one death never skips)', async () => {
  const c0 = { time: t('00'), id: null };
  const db = memoryDb({
    meta: { lastCheck: t('00'), lastDocId: null, attempts: 5, attemptsAt: cursorKey(c0),
      narrowEndTime: t('09'), narrowEndId: 'c9' },
    conversations: [conv('c1', 'a', t('01')), conv('c2', 'b', t('02'))],
    users: { a: { email: 'a@x.com' }, b: { email: 'b@x.com' } } });
  const r = await run(db);
  assert.equal(r.checked, 1, '1-doc read');
  assert.equal(cur(db).attempts, 4, 'back to the start of the 1-doc stage, not 5');
});

test('narrowing ends after the failed window; heavy traffic gets full reads again', async () => {
  // A poison doc at position 3, then plenty of healthy traffic behind it.
  const conversations = [];
  const users = {};
  const at = (i) => new Date(t('00').getTime() + (i + 1) * 1000);
  for (let i = 0; i < 200; i++) {
    const id = i === 3 ? 'poison' : `h${String(i).padStart(3, '0')}`;
    conversations.push(conv(id, `u${i}`, at(i)));
    users[`u${i}`] = { email: `u${i}@x.com` };
  }
  const db = memoryDb({ meta: { lastCheck: t('00'), lastDocId: null }, conversations, users });
  const realQuery = db.queryPage;
  const heavyLimits = [];
  db.queryPage = async (...args) => {
    const rows = await realQuery(...args);
    const heavy = args[4].fields.length > 1;
    if (heavy) heavyLimits.push(args[4].limit);
    if (heavy && rows.some((r) => r.id === 'poison')) throw new Error('exceeded CPU');
    return rows;
  };
  const all = [];
  for (let i = 0; i < 60 && all.length < 199; i++) {
    try { all.push(...(await run(db)).sent.map((s) => s.to)); } catch { /* dead run */ }
  }
  assert.equal(all.length, 199, 'every healthy conversation delivered');
  assert.equal(new Set(all).size, 199, 'no repeats');
  assert.ok(heavyLimits.slice(-3).every((l) => l === QUERY_LIMIT), `back to full reads: ${heavyLimits}`);
  assert.ok(heavyLimits.length < 30, `bounded runs (${heavyLimits.length})`);
});
