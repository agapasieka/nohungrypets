import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createPublicKey, verify } from 'node:crypto';

import { signJwt } from '../src/google-auth.js';
import { decodeFields, createFirestore } from '../src/firestore.js';
import {
  groupByRecipient,
  computeCheckpoint,
  cleanText,
  runNotifier,
  MAX_RETRY_AGE_MS,
  QUERY_LIMIT,
  MAX_EMAILS_PER_RUN,
  FIRST_RUN_LOOKBACK_MS
} from '../src/notify.js';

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

  const ok = verify('sha256', Buffer.from(`${h}.${c}`), createPublicKey(privateKey),
    Buffer.from(s, 'base64url'));
  assert.ok(ok, 'signature must verify');
});

// ---------- Firestore decoding ----------

test('decodeFields handles the shapes conversations use (integers arrive as strings)', () => {
  const out = decodeFields({
    participants: { arrayValue: { values: [{ stringValue: 'a' }, { stringValue: 'b' }] } },
    unreadCount: { mapValue: { fields: { a: { integerValue: '2' }, b: { integerValue: '0' } } } },
    lastUpdated: { timestampValue: '2026-12-28T10:00:00Z' },
    relatedListingName: { stringValue: 'Dog food' },
    gone: { nullValue: null }
  });
  assert.deepEqual(out.participants, ['a', 'b']);
  assert.strictEqual(out.unreadCount.a, 2);
  assert.ok(out.lastUpdated instanceof Date);
  assert.equal(out.gone, null);
});

test('empty arrays and maps decode without crashing', () => {
  const out = decodeFields({ p: { arrayValue: {} }, m: { mapValue: {} } });
  assert.deepEqual(out, { p: [], m: {} });
});

// ---------- grouping & checkpoint ----------

const t = (s) => new Date(`2026-12-28T10:${s}:00Z`);

test('groupByRecipient only includes participants with unread > 0', () => {
  const { byRecipient: g } = groupByRecipient([
    { id: 'c1', data: { participants: ['a', 'b'], unreadCount: { a: 1, b: 0 },
      relatedListingName: 'Cat food', lastMessage: '  hi  ', lastUpdated: t('01') } },
    { id: 'c2', data: { participants: ['a', 'c'], unreadCount: { a: 3 }, lastUpdated: t('02') } }
  ], t('30'));
  assert.deepEqual([...g.keys()], ['a']);
  assert.deepEqual(g.get('a').items, [
    { about: '"Cat food"', preview: 'hi' },
    { about: 'a listing', preview: '' }
  ]);
  assert.equal(g.get('a').times.length, 2);
});

test('computeCheckpoint holds just before the earliest failure', () => {
  const now = t('30');
  assert.equal(computeCheckpoint(now, []), now);
  assert.equal(computeCheckpoint(now, [t('05'), t('02')]).getTime(), t('02').getTime() - 1);
});

// ---------- full run with fakes ----------

function fakeDb({ meta = null, conversations = [], users = {}, batchFails = false }) {
  const calls = { setTimestamp: [], queryAfter: null };
  return {
    calls,
    async getDoc() { return meta; },
    async queryUpdatedBetween(_c, _f, after) { calls.queryAfter = after; return conversations; },
    async batchGet(_c, ids) {
      if (batchFails) throw new Error('boom');
      return new Map(ids.map((id) => [id, users[id] ?? null]));
    },
    async setTimestamp(path, field, date) { calls.setTimestamp.push({ path, field, date }); }
  };
}
const quiet = { log() {}, error() {} };
const conv = (uid, when) => ({ id: uid, data: { participants: [uid, 'sender'],
  unreadCount: { [uid]: 1, sender: 0 }, lastUpdated: when } });

test('first run looks back 15 minutes and advances checkpoint to now', async () => {
  const now = t('30');
  const db = fakeDb({});
  await runNotifier({ spacingMs: 0, db, sendEmail: async () => {}, now, log: quiet });
  assert.equal(db.calls.queryAfter.getTime(), now.getTime() - FIRST_RUN_LOOKBACK_MS);
  assert.deepEqual(db.calls.setTimestamp, [{ path: '_meta/messageNotifier', field: 'lastCheck', date: now }]);
});

test('emails members with unread messages; skips members with no email', async () => {
  const now = t('30');
  const sent = [];
  const db = fakeDb({
    meta: { lastCheck: t('00') },
    conversations: [conv('a', t('05')), conv('nomail', t('06'))],
    users: { a: { email: 'a@example.com' }, nomail: { email: '' } }
  });
  const r = await runNotifier({ spacingMs: 0, db, sendEmail: async (to, s) => sent.push([to, s]), now, log: quiet });
  assert.equal(db.calls.queryAfter.getTime(), t('00').getTime());
  assert.deepEqual(sent, [['a@example.com', '🐾 1 new message on NoHungryPets']]);
  assert.equal(r.checkpoint, now, 'no-email skip must not hold the checkpoint');
});

test('a failed send holds the checkpoint so the message is retried', async () => {
  const now = t('30');
  const db = fakeDb({
    meta: { lastCheck: t('00') },
    conversations: [conv('a', t('05')), conv('b', t('09'))],
    users: { a: { email: 'a@x.com' }, b: { email: 'b@x.com' } }
  });
  const r = await runNotifier({ spacingMs: 0, db, now, log: quiet,
    sendEmail: async (to) => { if (to === 'b@x.com') throw new Error('Resend 500'); } });
  assert.equal(r.sent, 1);
  assert.equal(r.checkpoint.getTime(), t('09').getTime() - 1);
});

test('user read failure retries everyone and sends nothing', async () => {
  const now = t('30');
  let sends = 0;
  const db = fakeDb({ meta: { lastCheck: t('00') }, conversations: [conv('a', t('05'))], batchFails: true });
  const r = await runNotifier({ spacingMs: 0, db, sendEmail: async () => sends++, now, log: quiet });
  assert.equal(sends, 0);
  assert.equal(r.checkpoint.getTime(), t('05').getTime() - 1);
});

test('recipients over the per-run cap are deferred, not lost', async () => {
  const now = t('59');
  const conversations = [];
  const users = {};
  for (let i = 0; i < MAX_EMAILS_PER_RUN + 5; i++) {
    const when = new Date(t('00').getTime() + i * 1000);
    conversations.push(conv(`u${i}`, when));
    users[`u${i}`] = { email: `u${i}@x.com` };
  }
  const sent = [];
  const db = fakeDb({ meta: { lastCheck: t('00') }, conversations, users });
  const r = await runNotifier({ spacingMs: 0, db, sendEmail: async (to) => sent.push(to), now, log: quiet });
  assert.equal(sent.length, MAX_EMAILS_PER_RUN);
  // Checkpoint holds before the first deferred conversation (index = cap).
  const firstDeferred = t('00').getTime() + MAX_EMAILS_PER_RUN * 1000;
  assert.equal(r.checkpoint.getTime(), firstDeferred - 1);
});

// ---------- REST client request shapes ----------

test('Firestore client sends the right REST requests', async () => {
  const reqs = [];
  const fetchImpl = async (url, init) => {
    reqs.push({ url, init });
    if (url.endsWith(':runQuery')) {
      return Response.json([
        { document: { name: 'projects/p/databases/(default)/documents/conversations/c1',
          fields: { participants: { arrayValue: { values: [{ stringValue: 'a' }] } } } } },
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
  const rows = await db.queryUpdatedBetween('conversations', 'lastUpdated',
    new Date('2026-12-28T10:00:00Z'), new Date('2026-12-28T11:00:00Z'), { limit: 5, fields: ['participants'] });
  assert.deepEqual(rows, [{ id: 'c1', data: { participants: ['a'] } }]);
  const users = await db.batchGet('users', ['a', 'z']);
  assert.deepEqual(users.get('a'), { email: 'a@x.com' });
  assert.equal(users.get('z'), null);
  await db.setTimestamp('_meta/messageNotifier', 'lastCheck', new Date('2026-12-28T10:00:00Z'));

  const q = JSON.parse(reqs[1].init.body).structuredQuery;
  const [lo, hi] = q.where.compositeFilter.filters.map((f) => f.fieldFilter);
  assert.deepEqual([lo.op, lo.value.timestampValue], ['GREATER_THAN', '2026-12-28T10:00:00.000Z']);
  assert.deepEqual([hi.op, hi.value.timestampValue], ['LESS_THAN_OR_EQUAL', '2026-12-28T11:00:00.000Z']);
  assert.equal(q.limit, 5);
  assert.deepEqual(q.select.fields, [{ fieldPath: 'participants' }]);
  assert.deepEqual(q.orderBy, [{ field: { fieldPath: 'lastUpdated' }, direction: 'ASCENDING' }]);
  assert.deepEqual(JSON.parse(reqs[2].init.body).documents,
    ['projects/p/databases/(default)/documents/users/a', 'projects/p/databases/(default)/documents/users/z']);
  assert.match(reqs[3].url, /_meta\/messageNotifier\?updateMask\.fieldPaths=lastCheck$/);
  assert.equal(reqs[3].init.method, 'PATCH');
  assert.equal(reqs[0].init.headers.Authorization, 'Bearer tok');
});

// ---------- hardening (member-written conversation data) ----------

const silent = { log() {}, error() {} };

test('cleanText strips newlines, control chars and links, and caps length', () => {
  assert.equal(cleanText('Hi\n\nClick https://evil.example/login now\u0007', 100), 'Hi Click [link] now');
  assert.equal(cleanText('see www.evil.example', 100), 'see [link]');
  assert.equal(cleanText('go to evil.com/login', 100), 'go to [link]');
  assert.equal(cleanText('ftp://x and hxxp://y', 100), '[link] and [link]');
  assert.equal(cleanText('evil\u200b.com', 100), '[link]', 'zero-width chars removed first');
  assert.equal(cleanText('ｅｖｉｌ．ｃｏｍ', 100), '[link]', 'full-width folded by NFKC');
  assert.equal(cleanText('Is the 2.5kg bag still free? e.g. today', 100),
    'Is the 2.5kg bag still free? e.g. today', 'normal text untouched');
  assert.equal(cleanText({ not: 'a string' }, 100), '');
  assert.equal(cleanText('x'.repeat(500), 60).length, 60);
});

test('future-dated conversations are ignored (no every-run email flood)', () => {
  const { byRecipient: g } = groupByRecipient([
    { id: 'future', data: { participants: ['a'], unreadCount: { a: 1 },
      lastUpdated: new Date('2100-01-01T00:00:00Z') } },
    { id: 'nodate', data: { participants: ['a'], unreadCount: { a: 1 } } }
  ], t('30'), silent);
  assert.equal(g.size, 0);
});

test('only real two-person conversations with uid-shaped participants count', () => {
  const { byRecipient: g } = groupByRecipient([
    { id: 'ok', data: { participants: ['ok_uid-1', 'other'], unreadCount: { 'ok_uid-1': 1 },
      lastMessage: { evil: true }, relatedListingName: ['x'], lastUpdated: t('01') } },
    { id: 'slash', data: { participants: ['a/b', 'c'], unreadCount: { 'a/b': 1, c: 1 }, lastUpdated: t('02') } },
    { id: 'reserved', data: { participants: ['__name__', 'c'], unreadCount: { c: 1 }, lastUpdated: t('02') } },
    { id: 'number', data: { participants: [42, 'c'], unreadCount: { c: 1 }, lastUpdated: t('02') } },
    { id: 'mass', data: { participants: ['v1', 'v2', 'v3'], unreadCount: { v1: 1, v2: 1, v3: 1 },
      lastUpdated: t('03') } },
    { id: 'solo', data: { participants: ['c', 'c'], unreadCount: { c: 1 }, lastUpdated: t('03') } },
    { id: 'shape', data: { participants: 'not-an-array', unreadCount: 'nope', lastUpdated: t('04') } }
  ], t('30'), silent);
  assert.deepEqual([...g.keys()], ['ok_uid-1']);
  assert.deepEqual(g.get('ok_uid-1').items, [{ about: 'a listing', preview: '' }]);
});

test('checkpoint never moves past now and drops failures older than the retry age', () => {
  const now = t('30');
  assert.equal(computeCheckpoint(now, [new Date('2100-01-01')]).getTime(), now.getTime());
  const stale = new Date(now.getTime() - MAX_RETRY_AGE_MS - 1);
  assert.equal(computeCheckpoint(now, [stale]), now, 'stale failure is given up on');
});

test('permanent Resend 4xx does not hold the checkpoint; 429 and 5xx do', async () => {
  const now = t('30');
  const mk = (status) => async () => { const e = new Error(`Resend ${status}`); e.status = status; throw e; };
  for (const [status, holds] of [[422, false], [403, false], [429, true], [500, true]]) {
    const db = fakeDb({ meta: { lastCheck: t('00') }, conversations: [conv('a', t('05'))],
      users: { a: { email: 'a@x.com' } } });
    const r = await runNotifier({ spacingMs: 0, db, sendEmail: mk(status), now, log: silent });
    assert.equal(r.checkpoint.getTime() !== now.getTime(), holds, `status ${status}`);
  }
});

test('over-cap: the next run emails only the deferred members, no repeats', async () => {
  const conversations = [];
  const users = {};
  for (let i = 0; i < MAX_EMAILS_PER_RUN + 5; i++) {
    conversations.push(conv(`u${i}`, new Date(t('00').getTime() + (i + 1) * 1000)));
    users[`u${i}`] = { email: `u${i}@x.com` };
  }
  let meta = { lastCheck: t('00') };
  const db = {
    async getDoc() { return meta; },
    async queryUpdatedBetween(_c, _f, after, before, { limit }) {
      return conversations.filter((c) => c.data.lastUpdated > after && c.data.lastUpdated <= before)
        .sort((a, b) => a.data.lastUpdated - b.data.lastUpdated).slice(0, limit);
    },
    async batchGet(_c, ids) { return new Map(ids.map((id) => [id, users[id]])); },
    async setTimestamp(_p, _f, date) { meta = { lastCheck: date }; }
  };
  const first = [], second = [];
  await runNotifier({ spacingMs: 0, db, now: t('30'), log: silent, sendEmail: async (to) => first.push(to) });
  await runNotifier({ spacingMs: 0, db, now: t('40'), log: silent, sendEmail: async (to) => second.push(to) });
  assert.equal(first.length, MAX_EMAILS_PER_RUN);
  assert.equal(second.length, 5);
  assert.equal(new Set([...first, ...second]).size, MAX_EMAILS_PER_RUN + 5, 'nobody emailed twice');
});

test('sends are spaced out to respect Resend rate limits', async () => {
  const db = fakeDb({ meta: { lastCheck: t('00') },
    conversations: [conv('a', t('01')), conv('b', t('02')), conv('c', t('03'))],
    users: { a: { email: 'a@x.com' }, b: { email: 'b@x.com' }, c: { email: 'c@x.com' } } });
  const stamps = [];
  await runNotifier({ spacingMs: 50, db, now: t('30'), log: silent,
    sendEmail: async () => stamps.push(performance.now()) });
  assert.equal(stamps.length, 3);
  assert.ok(stamps[1] - stamps[0] >= 45 && stamps[2] - stamps[1] >= 45, 'gaps between sends');
});

test('a full read page holds back its last conversation; nothing is skipped or repeated', async () => {
  // QUERY_LIMIT + 10 conversations, each with its own recipient pair.
  const conversations = [];
  const users = {};
  for (let i = 0; i < QUERY_LIMIT + 10; i++) {
    conversations.push(conv(`r${i}`, new Date(t('00').getTime() + (i + 1) * 1000)));
    users[`r${i}`] = { email: `r${i}@x.com` };
  }
  let meta = { lastCheck: t('00') };
  const db = {
    async getDoc() { return meta; },
    async queryUpdatedBetween(_c, _f, after, before, { limit }) {
      return conversations.filter((c) => c.data.lastUpdated > after && c.data.lastUpdated <= before)
        .sort((a, b) => a.data.lastUpdated - b.data.lastUpdated).slice(0, limit);
    },
    async batchGet(_c, ids) { return new Map(ids.map((id) => [id, users[id]])); },
    async setTimestamp(_p, _f, date) { meta = { lastCheck: date }; }
  };
  const all = [];
  for (let run = 0; run < 10 && all.length < QUERY_LIMIT + 10; run++) {
    await runNotifier({ spacingMs: 0, db, now: new Date(t('59').getTime() + run * 600000), log: silent,
      sendEmail: async (to) => all.push(to) });
  }
  assert.equal(all.length, QUERY_LIMIT + 10, 'everyone emailed eventually');
  assert.equal(new Set(all).size, all.length, 'nobody emailed twice');
});
