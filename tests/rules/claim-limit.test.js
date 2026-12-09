// Claim limit (2 per person in any 7 days) and claim privacy rules, tested on the
// Firestore emulator with the official rules-unit-testing library. Run: npm test

const fs = require('fs');
const { initializeTestEnvironment, assertSucceeds, assertFails } = require('@firebase/rules-unit-testing');
const { doc, getDoc, setDoc, updateDoc, deleteDoc, writeBatch, serverTimestamp, Timestamp } = require('firebase/firestore');

const RULES = require('path').join(__dirname, '..', '..', 'firestore.rules');
const OWNER = 'ownerUid', A = 'claimerA', B = 'claimerB';
let pass = 0, fail = 0;
const check = async (label, p, expectOk) => {
  try { await (expectOk ? assertSucceeds(p) : assertFails(p)); console.log('✔', label); pass++; }
  catch (e) { console.log('✘', label, '-', e.message.slice(0, 160)); fail++; }
};

(async () => {
  const env = await initializeTestEnvironment({ projectId: 'demo-claim-limit', firestore: { rules: fs.readFileSync(RULES, 'utf8'), host: '127.0.0.1', port: 8080 } });
  await env.clearFirestore();
  // seed 5 available listings owned by OWNER
  await env.withSecurityRulesDisabled(async (ctx) => {
    for (const id of ['L1aaaaaaaaaaaaaaaaaa','L2aaaaaaaaaaaaaaaaaa','L3aaaaaaaaaaaaaaaaaa','L4aaaaaaaaaaaaaaaaaa','L5aaaaaaaaaaaaaaaaaa'])
      await setDoc(doc(ctx.firestore(), 'listings', id), { userId: OWNER, status: 'available', itemName: id });
  });
  const dbA = env.authenticatedContext(A).firestore();
  const dbB = env.authenticatedContext(B).firestore();
  const dbO = env.authenticatedContext(OWNER).firestore();

  // the claim exactly as the new listings.html writes it
  async function claim(db, uid, listingId, { limitUid = uid, skipLimit = false, limitOverride } = {}) {
    const limitRef = doc(db, 'claimLimits', limitUid);
    const snap = await getDoc(limitRef).catch(() => null);
    const cur = snap && snap.exists() ? snap.data() : null;
    const b = writeBatch(db);
    b.update(doc(db, 'listings', listingId), { status: 'claimed', claimedAt: serverTimestamp() });
    if (!skipLimit) {
      const expired = !cur || (Date.now() - cur.windowStart.toMillis()) >= 7 * 864e5;
      const next = expired
        ? { windowStart: serverTimestamp(), count: 1, lastClaimAt: serverTimestamp(), lastListingId: listingId }
        : { windowStart: cur.windowStart, count: cur.count + 1, lastClaimAt: serverTimestamp(), lastListingId: listingId };
      b.set(limitRef, limitOverride || next);
    }
    return b.commit();
  }

  console.log('--- the limit ---');
  await check('A claims listing 1', claim(dbA, A, 'L1aaaaaaaaaaaaaaaaaa'), true);
  await check('A claims listing 2', claim(dbA, A, 'L2aaaaaaaaaaaaaaaaaa'), true);
  await check('A is blocked on a 3rd claim in the same week', claim(dbA, A, 'L3aaaaaaaaaaaaaaaaaa'), false);
  await check('B (a different person) can still claim listing 3', claim(dbB, B, 'L3aaaaaaaaaaaaaaaaaa'), true);

  console.log('--- ways round it ---');
  await check('claim without updating the limit record', claim(dbB, B, 'L4aaaaaaaaaaaaaaaaaa', { skipLimit: true }), false);
  await check('a claimedBy field on the public listing is refused', updateDoc(doc(dbB, 'listings', 'L4aaaaaaaaaaaaaaaaaa'), { status: 'claimed', claimedAt: serverTimestamp(), claimedBy: B }), false);
  await check('the old claim (no limit record)', updateDoc(doc(dbB, 'listings', 'L4aaaaaaaaaaaaaaaaaa'), { status: 'claimed', claimedAt: serverTimestamp() }), false);
  await check('claim while writing someone else\'s limit record', claim(dbB, B, 'L4aaaaaaaaaaaaaaaaaa', { limitUid: A }), false);
  await check('A deletes own limit record to reset it', deleteDoc(doc(dbA, 'claimLimits', A)), false);
  await check('A sets own count back to 0', updateDoc(doc(dbA, 'claimLimits', A), { count: 0 }), false);
  await check('A claims with a forged new window', claim(dbA, A, 'L4aaaaaaaaaaaaaaaaaa', { limitOverride: { windowStart: serverTimestamp(), count: 1, lastClaimAt: serverTimestamp(), lastListingId: 'L4aaaaaaaaaaaaaaaaaa' } }), false);
  await check('B writes A\'s limit record', setDoc(doc(dbB, 'claimLimits', A), { windowStart: serverTimestamp(), count: 1, lastClaimAt: serverTimestamp(), lastListingId: 'L4aaaaaaaaaaaaaaaaaa' }), false);
  await check('B pre-creates a limit record with no claim', setDoc(doc(env.authenticatedContext('newUser').firestore(), 'claimLimits', 'newUser'), { windowStart: serverTimestamp(), count: 1, lastClaimAt: serverTimestamp(), lastListingId: 'L5aaaaaaaaaaaaaaaaaa' }), false);
  await check('re-claim an already claimed listing', claim(env.authenticatedContext('c2').firestore(), 'c2', 'L1aaaaaaaaaaaaaaaaaa'), false);

  console.log('--- reading ---');
  await check('A reads own limit record', getDoc(doc(dbA, 'claimLimits', A)), true);
  await check('B reads A\'s limit record', getDoc(doc(dbB, 'claimLimits', A)), false);

  console.log('--- after 7 days ---');
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), 'claimLimits', A), { windowStart: Timestamp.fromMillis(Date.now() - 8 * 864e5), count: 2, lastClaimAt: Timestamp.fromMillis(Date.now() - 8 * 864e5), lastListingId: 'L2aaaaaaaaaaaaaaaaaa' });
  });
  await check('A can claim again once 7 days have passed', claim(dbA, A, 'L4aaaaaaaaaaaaaaaaaa'), true);
  let after; await env.withSecurityRulesDisabled(async (ctx) => { after = (await getDoc(doc(ctx.firestore(), 'claimLimits', A))).data(); });
  console.log(after.count === 1 ? '✔' : '✘', 'new window starts at count 1 (got ' + after.count + ')'); after.count === 1 ? pass++ : fail++;

  let pub; await env.withSecurityRulesDisabled(async (ctx) => { pub = (await getDoc(doc(ctx.firestore(), 'listings', 'L1aaaaaaaaaaaaaaaaaa'))).data(); });
  const noId = !('claimedBy' in pub) && !JSON.stringify(pub).includes(A);
  console.log(noId ? '✔' : '✘', 'a claimed listing holds no claimer id'); noId ? pass++ : fail++;

  console.log('--- owners unchanged ---');
  await check('owner edits own listing', updateDoc(doc(dbO, 'listings', 'L5aaaaaaaaaaaaaaaaaa'), { itemName: 'Edited' }), true);
  await check('owner marks own listing claimed (old owner flow)', updateDoc(doc(dbO, 'listings', 'L5aaaaaaaaaaaaaaaaaa'), { status: 'claimed', claimedAt: serverTimestamp() }), true);

  console.log(`\n${pass} passed, ${fail} failed`);
  await env.cleanup();
  process.exit(fail ? 1 : 0);
})();
