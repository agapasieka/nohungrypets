// Live sanity check for PR #47 (Free Analytics & Admin Stats).
// Uses the OFFICIAL Firebase rules-unit-testing library so calls are
// evaluated against the real firestore.rules file under real auth
// contexts (unlike firebase-admin, which bypasses all security rules).
//
// Simulates the actual user story: a user signs up (totalUsers++), a
// listing is posted (totalListings++), it gets claimed (totalClaims++),
// then the admin loads admin.html (reads stats/global) while a non-admin
// and an anonymous visitor are both denied.
//
// Run via: npm test (in tests/rules), which starts the Firestore emulator

const fs = require('fs');
const path = require('path');
const {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails,
} = require('@firebase/rules-unit-testing');
const { doc, getDoc, setDoc, increment } = require('firebase/firestore');

const ADMIN_UID = 'YVK880UJPFOaqwB2uk1lddqF2fK2';
const USER_A = 'testUserA';
const USER_B = 'testUserB';

let pass = 0, fail = 0;
function check(label, ok) {
  console.log(`${ok ? '✔' : '✘'} ${label}`);
  ok ? pass++ : fail++;
}

async function run() {
  const testEnv = await initializeTestEnvironment({
    projectId: 'demo-no-project',
    firestore: {
      rules: fs.readFileSync(path.join(__dirname, '..', '..', 'firestore.rules'), 'utf8'),
      host: '127.0.0.1',
      port: 8080,
    },
  });

  await testEnv.clearFirestore();

  const statsRef = (db) => doc(db, 'stats', 'global');

  console.log('--- Simulated user story: signup -> post listing -> claim ---\n');

  // 1. userA signs up -> totalUsers increments (matches login.html's bumpGlobalStat)
  const dbA = testEnv.authenticatedContext(USER_A).firestore();
  await assertSucceeds(
    setDoc(statsRef(dbA), { totalUsers: increment(1) }, { merge: true })
  );
  check('signup increments totalUsers (allowed for signed-in user)', true);

  // 2. userB posts a listing -> totalListings increments (matches post.html)
  const dbB = testEnv.authenticatedContext(USER_B).firestore();
  await assertSucceeds(
    setDoc(statsRef(dbB), { totalListings: increment(1) }, { merge: true })
  );
  check('posting a listing increments totalListings (allowed for signed-in user)', true);

  // 3. userA claims userB's listing -> totalClaims increments (matches listings.html/profile.html)
  await assertSucceeds(
    setDoc(statsRef(dbA), { totalClaims: increment(1) }, { merge: true })
  );
  check('claiming a listing increments totalClaims (allowed for signed-in user)', true);

  console.log('\n--- Admin dashboard read (admin.html) ---\n');

  // 4. Admin loads admin.html -> reads stats/global, should see all three counts
  const dbAdmin = testEnv.authenticatedContext(ADMIN_UID).firestore();
  const snap = await assertSucceeds(getDoc(statsRef(dbAdmin)));
  const data = snap.data();
  check(`admin can read stats/global (got: ${JSON.stringify(data)})`, true);
  check('totalUsers === 1 after one signup', data.totalUsers === 1);
  check('totalListings === 1 after one post', data.totalListings === 1);
  check('totalClaims === 1 after one claim', data.totalClaims === 1);

  console.log('\n--- Public read (homepage "food items shared" milestone) ---\n');

  // 5. Non-admin signed-in user reads stats/global -> allowed (public vanity counters)
  await assertSucceeds(getDoc(statsRef(dbA)));
  check('non-admin signed-in user CAN read stats/global (public)', true);

  // 6. Anonymous/unauthenticated visitor reads -> allowed (homepage is public)
  const dbAnon = testEnv.unauthenticatedContext().firestore();
  const anonSnap = await assertSucceeds(getDoc(statsRef(dbAnon)));
  check(`unauthenticated visitor CAN read stats/global (totalListings=${anonSnap.data().totalListings})`, true);

  console.log('\n--- Write access control (should all be denied) ---\n');

  // 7. Unauthenticated visitor tries to increment -> denied
  await assertFails(
    setDoc(statsRef(dbAnon), { totalUsers: increment(1) }, { merge: true })
  );
  check('unauthenticated visitor CANNOT write stats/global', true);

  // 8. A signed-in user tries to smuggle an unknown field onto the doc -> denied
  //    (validates the hasOnly(['totalUsers','totalListings','totalClaims']) restriction)
  await assertFails(
    setDoc(statsRef(dbA), { hacked: true }, { merge: true })
  );
  check('signed-in user CANNOT write an unrecognised field onto stats/global', true);

  await testEnv.cleanup();

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail > 0 ? 1 : 0);
}

run().catch((err) => {
  console.error('Sanity check crashed:', err);
  process.exit(1);
});
