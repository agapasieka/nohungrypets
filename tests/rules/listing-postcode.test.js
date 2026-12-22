// Listing postcode rules: a public listing may hold only a postcode DISTRICT
// ("DE14"), never a full postcode or free text. Tested on the Firestore
// emulator with the official rules-unit-testing library. Run: npm test

const fs = require('fs');
const { initializeTestEnvironment, assertSucceeds, assertFails } = require('@firebase/rules-unit-testing');
const { doc, setDoc, updateDoc } = require('firebase/firestore');

const RULES = require('path').join(__dirname, '..', '..', 'firestore.rules');
const OWNER = 'ownerUid', OTHER = 'otherUid';
let pass = 0, fail = 0;
const check = async (label, p, expectOk) => {
  try { await (expectOk ? assertSucceeds(p) : assertFails(p)); console.log('✔', label); pass++; }
  catch (e) { console.log('✘', label, '-', e.message.slice(0, 160)); fail++; }
};

// 20-char auto-ID shaped ids, one per create attempt
let n = 0;
const newId = () => ('P' + String(++n).padStart(19, 'a')).slice(0, 20);

(async () => {
  const env = await initializeTestEnvironment({ projectId: 'demo-listing-postcode', firestore: { rules: fs.readFileSync(RULES, 'utf8'), host: '127.0.0.1', port: 8080 } });
  await env.clearFirestore();
  const dbO = env.authenticatedContext(OWNER).firestore();

  // a listing exactly as post.html writes it
  const listing = postcode => ({ userId: OWNER, status: 'available', itemName: 'Kibble', postcode });
  const create = postcode => setDoc(doc(dbO, 'listings', newId()), listing(postcode));

  console.log('--- create ---');
  for (const pc of ['DE14', 'M1', 'DE1', 'SW1A', 'EC1A', 'B15', 'W1A'])
    await check(`district ${pc} is accepted`, create(pc), true);
  for (const pc of ['DE14 1AA', 'DE141AA', 'de14', 'D', '', 'DE14 1AA UK', '12 High St', '<img src=x>', 'DE14\n'])
    await check(`${JSON.stringify(pc)} is refused`, create(pc), false);
  await check('a number is refused', create(1234), false);
  await check('no postcode at all is refused', setDoc(doc(dbO, 'listings', newId()), { userId: OWNER, status: 'available', itemName: 'Kibble' }), false);

  console.log('--- owner update ---');
  // legacy listings: one with no postcode, one with a full postcode from before this rule
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), 'listings', 'LEGnopcaaaaaaaaaaaaa'), { userId: OWNER, status: 'available', itemName: 'Old' });
    await setDoc(doc(ctx.firestore(), 'listings', 'LEGfullaaaaaaaaaaaaa'), { userId: OWNER, status: 'available', itemName: 'Old', postcode: 'DE14 1AA' });
    await setDoc(doc(ctx.firestore(), 'listings', 'OKaaaaaaaaaaaaaaaaaa'), listing('DE14'));
  });
  await check('owner edits a legacy listing with no postcode', updateDoc(doc(dbO, 'listings', 'LEGnopcaaaaaaaaaaaaa'), { itemName: 'Edited' }), true);
  await check('owner edits a legacy listing with a full postcode (postcode untouched)', updateDoc(doc(dbO, 'listings', 'LEGfullaaaaaaaaaaaaa'), { itemName: 'Edited' }), true);
  await check('owner fixes a legacy full postcode to its district', updateDoc(doc(dbO, 'listings', 'LEGfullaaaaaaaaaaaaa'), { postcode: 'DE14' }), true);
  await check('owner archives own listing', updateDoc(doc(dbO, 'listings', 'OKaaaaaaaaaaaaaaaaaa'), { status: 'archived' }), true);
  await check('owner changes postcode to another district', updateDoc(doc(dbO, 'listings', 'OKaaaaaaaaaaaaaaaaaa'), { postcode: 'DE1' }), true);
  await check('owner changes postcode to a full postcode', updateDoc(doc(dbO, 'listings', 'OKaaaaaaaaaaaaaaaaaa'), { postcode: 'DE14 1AA' }), false);
  await check('owner changes postcode to free text', updateDoc(doc(dbO, 'listings', 'OKaaaaaaaaaaaaaaaaaa'), { postcode: 'near the church' }), false);
  await check('another user changes the postcode', updateDoc(doc(env.authenticatedContext(OTHER).firestore(), 'listings', 'OKaaaaaaaaaaaaaaaaaa'), { postcode: 'M1' }), false);

  console.log(`\n${pass} passed, ${fail} failed`);
  await env.cleanup();
  process.exit(fail ? 1 : 0);
})();
