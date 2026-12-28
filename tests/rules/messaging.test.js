// Conversations, messages and users.email rules, tested on the Firestore
// emulator. The "app" checks replay exactly what js/messaging.js and the
// signup pages write; the rest are ways round the rules that must fail.
// Run: npm test

const fs = require('fs');
const { initializeTestEnvironment, assertSucceeds, assertFails } = require('@firebase/rules-unit-testing');
const { doc, getDoc, setDoc, updateDoc, deleteDoc, collection, query, where, getDocs,
        writeBatch, serverTimestamp, increment, Timestamp } = require('firebase/firestore');

const RULES = require('path').join(__dirname, '..', '..', 'firestore.rules');
const A = 'alice', B = 'bob', C = 'carol';
const AB = [A, B].sort().join('_');
let pass = 0, fail = 0;
const check = async (label, p, expectOk) => {
  try { await (expectOk ? assertSucceeds(p) : assertFails(p)); console.log('✔', label); pass++; }
  catch (e) { console.log('✘', label, '-', e.message.slice(0, 160)); fail++; }
};

// what getOrCreateConversation writes for a new pair
const newConv = (u1, u2, extra = {}) => ({
  participants: [u1, u2], lastMessage: '', lastUpdated: serverTimestamp(),
  unreadCount: { [u1]: 0, [u2]: 0 }, createdAt: serverTimestamp(),
  relatedListingId: 'L1aaaaaaaaaaaaaaaaaa', relatedListingName: 'Dog food', ...extra,
});

// what sendMessage writes: one batch, message + summary + their unread +1
function send(db, convId, sender, other, text, { msg = {}, conv = {} } = {}) {
  const ref = doc(db, 'conversations', convId);
  const b = writeBatch(db);
  b.set(doc(collection(ref, 'messages')), { senderId: sender, text, timestamp: serverTimestamp(), read: false, ...msg });
  b.update(ref, { lastMessage: text, lastSenderId: sender, lastUpdated: serverTimestamp(),
                  [`unreadCount.${other}`]: increment(1), ...conv });
  return b.commit();
}

(async () => {
  const env = await initializeTestEnvironment({ projectId: 'demo-messaging', firestore: { rules: fs.readFileSync(RULES, 'utf8'), host: '127.0.0.1', port: 8080 } });
  await env.clearFirestore();
  const dbA = env.authenticatedContext(A, { email: 'alice@example.com' }).firestore();
  const dbB = env.authenticatedContext(B, { email: 'bob@example.com' }).firestore();
  const dbC = env.authenticatedContext(C, { email: 'carol@example.com' }).firestore();
  const anon = env.unauthenticatedContext().firestore();
  const convA = doc(dbA, 'conversations', AB);

  console.log('--- the app, as it writes today ---');
  await check('A checks for the conversation before it exists', getDoc(convA), true);
  await check('A creates the conversation', setDoc(convA, newConv(A, B)), true);
  await check('A re-points it at another listing', updateDoc(convA, { relatedListingId: 'L2aaaaaaaaaaaaaaaaaa', relatedListingName: 'Cat litter' }), true);
  await check('A sends a message', send(dbA, AB, A, B, 'Hi, is it still available?'), true);
  await check('A sends a second message', send(dbA, AB, A, B, 'I can collect today'), true);
  await check('B lists own conversations', getDocs(query(collection(dbB, 'conversations'), where('participants', 'array-contains', B))), true);
  await check('B reads the messages', getDocs(collection(dbB, 'conversations', AB, 'messages')), true);
  await check('B marks them read', updateDoc(doc(dbB, 'conversations', AB), { [`unreadCount.${B}`]: 0 }), true);
  await check('B replies', send(dbB, AB, B, A, 'Yes, come by at 5'), true);
  let after;
  await env.withSecurityRulesDisabled(async ctx => { after = (await getDoc(doc(ctx.firestore(), 'conversations', AB))).data(); });
  await check('unread counts ended as A=1, B=0', Promise.resolve().then(() => {
    if (after.unreadCount[A] !== 1 || after.unreadCount[B] !== 0) throw new Error(JSON.stringify(after.unreadCount));
  }), true);
  await check('a 2000-character message', send(dbA, AB, A, B, 'x'.repeat(2000)), true);

  console.log('--- creating conversations it should not ---');
  const AC = [A, C].sort().join('_');
  await check('C creates a conversation between A and B', setDoc(doc(dbC, 'conversations', 'x_y'), newConv(A, B)), false);
  await check('three participants', setDoc(doc(dbA, 'conversations', AC), newConv(A, C, { participants: [A, C, B], unreadCount: { [A]: 0, [C]: 0, [B]: 0 } })), false);
  await check('a conversation with yourself', setDoc(doc(dbA, 'conversations', `${A}_${A}`), newConv(A, A)), false);
  await check('id that does not match the participants', setDoc(doc(dbA, 'conversations', 'whatever'), newConv(A, C)), false);
  await check('future-dated lastUpdated', setDoc(doc(dbA, 'conversations', AC), newConv(A, C, { lastUpdated: Timestamp.fromMillis(Date.now() + 864e5) })), false);
  await check('starts with unread messages', setDoc(doc(dbA, 'conversations', AC), newConv(A, C, { unreadCount: { [A]: 0, [C]: 50 } })), false);
  await check('starts with a lastMessage', setDoc(doc(dbA, 'conversations', AC), newConv(A, C, { lastMessage: 'visit evil.example' })), false);
  await check('an extra field', setDoc(doc(dbA, 'conversations', AC), newConv(A, C, { junk: 'x'.repeat(1000) })), false);
  await check('a huge listing name', setDoc(doc(dbA, 'conversations', AC), newConv(A, C, { relatedListingName: 'x'.repeat(501) })), false);
  await check('signed out', setDoc(doc(anon, 'conversations', AC), newConv(A, C)), false);
  await check('A creates with C (valid)', setDoc(doc(dbA, 'conversations', AC), newConv(A, C)), true);

  console.log('--- changing a conversation it should not ---');
  await check('C (outsider) reads it', getDoc(doc(dbC, 'conversations', AB)), false);
  await check('C reads its messages', getDocs(collection(dbC, 'conversations', AB, 'messages')), false);
  await check('C writes to it', updateDoc(doc(dbC, 'conversations', AB), { lastMessage: 'hi' }), false);
  await check('A adds C to the participants', updateDoc(convA, { participants: [A, B, C] }), false);
  await check('A future-dates lastUpdated', updateDoc(convA, { lastUpdated: Timestamp.fromMillis(Date.now() + 864e5) }), false);
  await check('A sets B\'s unread to 99', updateDoc(convA, { [`unreadCount.${B}`]: 99 }), false);
  await check('A adds 2 to B\'s unread at once', updateDoc(convA, { [`unreadCount.${B}`]: increment(2) }), false);
  await check('A sets B\'s unread to text', updateDoc(convA, { [`unreadCount.${B}`]: 'lots' }), false);
  await check('A adds a third person to the unread map', updateDoc(convA, { [`unreadCount.${C}`]: 1 }), false);
  await check('A clears B\'s unread (only B may)', updateDoc(convA, { [`unreadCount.${B}`]: 0 }), false);
  await check('A sets own unread to 5', updateDoc(convA, { [`unreadCount.${A}`]: 5 }), false);
  await check('A replaces the whole unread map', updateDoc(convA, { unreadCount: { [A]: 0 } }), false);
  await check('A claims B sent the last message', updateDoc(convA, { lastSenderId: B }), false);
  await check('A writes a 2001-character lastMessage', updateDoc(convA, { lastMessage: 'x'.repeat(2001) }), false);
  await check('A adds an unknown field', updateDoc(convA, { junk: 1 }), false);
  await check('A changes createdAt', updateDoc(convA, { createdAt: Timestamp.fromMillis(0) }), false);
  await check('A deletes the conversation', deleteDoc(convA), false);

  console.log('--- messages ---');
  await check('A sends as B', send(dbA, AB, A, B, 'hi', { msg: { senderId: B } }), false);
  await check('empty message', send(dbA, AB, A, B, ''), false);
  await check('2001-character message', send(dbA, AB, A, B, 'x'.repeat(2001)), false);
  await check('backdated message', send(dbA, AB, A, B, 'hi', { msg: { timestamp: Timestamp.fromMillis(0) } }), false);
  await check('message with an extra field', send(dbA, AB, A, B, 'hi', { msg: { html: '<b>' } }), false);
  await check('C posts into A and B\'s conversation', setDoc(doc(collection(dbC, 'conversations', AB, 'messages')), { senderId: C, text: 'hi', timestamp: serverTimestamp(), read: false }), false);
  const someMsg = (await getDocs(collection(dbA, 'conversations', AB, 'messages'))).docs[0].ref;
  await check('A edits a message', updateDoc(someMsg, { text: 'edited' }), false);
  await check('A deletes a message', deleteDoc(someMsg), false);

  console.log('--- an older conversation with stray unread keys still works ---');
  const OLD = [A, 'dave'].sort().join('_');
  await env.withSecurityRulesDisabled(ctx => setDoc(doc(ctx.firestore(), 'conversations', OLD), {
    participants: [A, 'dave'], lastMessage: 'old', lastUpdated: Timestamp.now(),
    unreadCount: { [A]: 3, dave: 0, ghost: 7 }, createdAt: Timestamp.now(),
  }));
  await check('A marks the old one read', updateDoc(doc(dbA, 'conversations', OLD), { [`unreadCount.${A}`]: 0 }), true);
  await check('A replies in the old one', send(dbA, OLD, A, 'dave', 'still there?'), true);

  console.log('--- users.email ---');
  const signup = (db, uid, email) => setDoc(doc(db, 'users', uid), { name: 'N', email, postcode: '', ownedAnimals: [], createdAt: serverTimestamp(), listings: 0, claims: 0 });
  await check('signup with own email', signup(dbA, A, 'alice@example.com'), true);
  await check('signup with own email in other case', signup(dbB, B, 'Bob@Example.com'), true);
  await check('signup with someone else\'s email', signup(dbC, C, 'victim@example.com'), false);
  await check('C creates a profile doc via a claim (no email)', setDoc(doc(dbC, 'users', C), { claims: increment(1) }, { merge: true }), true);
  await check('C later sets someone else\'s email', updateDoc(doc(dbC, 'users', C), { email: 'victim@example.com' }), false);
  await check('A edits profile (email untouched)', updateDoc(doc(dbA, 'users', A), { name: 'Alice', postcode: 'DE14', ownedAnimals: ['dog'] }), true);
  await check('A bumps listings count', updateDoc(doc(dbA, 'users', A), { listings: increment(1) }), true);
  await check('A changes email to someone else\'s', updateDoc(doc(dbA, 'users', A), { email: 'victim@example.com' }), false);
  await check('B writes A\'s profile', updateDoc(doc(dbB, 'users', A), { name: 'x' }), false);
  await check('A deletes own profile (account deletion)', deleteDoc(doc(dbA, 'users', A)), true);
  const noEmail = env.authenticatedContext('phoneUser').firestore();
  await check('an account with no email can\'t set one', signup(noEmail, 'phoneUser', 'victim@example.com'), false);

  await env.cleanup();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
