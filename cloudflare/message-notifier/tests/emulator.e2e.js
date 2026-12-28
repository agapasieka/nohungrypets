// End-to-end check of the real Firestore REST calls against the emulator.
// Not part of `npm test` (needs Java). Run from the repo root:
//   firebase emulators:exec --only firestore --project demo-nhp \
//     "node cloudflare/message-notifier/tests/emulator.e2e.js"
// "Bearer owner" is the emulator's admin token: it bypasses rules like a
// service account does.
import assert from 'node:assert/strict';
import { createFirestore } from '../src/firestore.js';
import { runNotifier } from '../src/notify.js';

const host = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
const origin = `http://${host}`;
const projectId = 'demo-nhp';
const db = createFirestore({ projectId, token: 'owner', origin });
const docs = `${origin}/v1/projects/${projectId}/databases/(default)/documents`;

async function seed(path, fields) {
  const res = await fetch(`${docs}/${path}`, {
    method: 'PATCH',
    headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields })
  });
  assert.ok(res.ok, `seed ${path}: ${res.status} ${await res.text()}`);
}
const ts = (d) => ({ timestampValue: d.toISOString() });
const str = (s) => ({ stringValue: s });

const now = new Date();
const mins = (m) => new Date(now.getTime() - m * 60000);

await seed('_meta/messageNotifier', { lastCheck: ts(mins(20)) });
await seed('users/alice', { email: str('alice@example.com') });
await seed('users/bob', { email: str('bob@example.com') });
await seed('users/nomail', { displayName: str('No Mail') });
// New, unread for alice (bob has read it).
await seed('conversations/c1', {
  participants: { arrayValue: { values: [str('alice'), str('bob')] } },
  unreadCount: { mapValue: { fields: { alice: { integerValue: '2' }, bob: { integerValue: '0' } } } },
  relatedListingName: str('Cat biscuits'),
  lastMessage: str('Still available?'),
  lastUpdated: ts(mins(5))
});
// New, unread for a member with no email: skipped, doesn't hold checkpoint.
await seed('conversations/c2', {
  participants: { arrayValue: { values: [str('nomail'), str('bob')] } },
  unreadCount: { mapValue: { fields: { nomail: { integerValue: '1' } } } },
  lastUpdated: ts(mins(4))
});
// Group conversation (3 people): not a real conversation, skipped.
await seed('conversations/c4', {
  participants: { arrayValue: { values: [str('alice'), str('bob'), str('nomail')] } },
  unreadCount: { mapValue: { fields: { bob: { integerValue: '1' } } } },
  lastUpdated: ts(mins(3))
});
// Future-dated: excluded by the query's upper bound.
await seed('conversations/c5', {
  participants: { arrayValue: { values: [str('alice'), str('bob')] } },
  unreadCount: { mapValue: { fields: { bob: { integerValue: '1' } } } },
  lastUpdated: { timestampValue: '2100-01-01T00:00:00Z' }
});
// Old (before lastCheck): must not be emailed again.
await seed('conversations/c3', {
  participants: { arrayValue: { values: [str('bob'), str('alice')] } },
  unreadCount: { mapValue: { fields: { bob: { integerValue: '1' } } } },
  lastUpdated: ts(mins(60))
});

const sent = [];
const r = await runNotifier({ db, now, spacingMs: 0, sendEmail: async (to, subject, text) => sent.push({ to, subject, text }) });

assert.equal(r.checked, 3, 'query should return c1, c2, c4 (not old c3 or future c5)');
assert.deepEqual(sent.map((s) => s.to), ['alice@example.com']);
assert.equal(sent[0].subject, '🐾 1 new message on NoHungryPets');
assert.match(sent[0].text, /"Cat biscuits" — Still available\?/);

const meta = await db.getDoc('_meta/messageNotifier');
assert.equal(meta.lastCheck.getTime(), now.getTime(), 'checkpoint advanced to now');

// Second run: nothing new since the checkpoint, so no repeat email.
const sent2 = [];
const r2 = await runNotifier({ db, now: new Date(), spacingMs: 0, sendEmail: async (to) => sent2.push(to), log: { log() {}, error() {} } });
assert.equal(r2.checked, 0);
assert.equal(sent2.length, 0);

// First-ever run: missing meta doc is handled (getDoc 404 -> null).
const fresh = createFirestore({ projectId: 'demo-nhp-empty', token: 'owner', origin });
const r3 = await runNotifier({ db: fresh, spacingMs: 0, sendEmail: async () => {}, log: { log() {}, error() {} } });
assert.equal(r3.checked, 0);

console.log('EMULATOR E2E: all checks passed');
