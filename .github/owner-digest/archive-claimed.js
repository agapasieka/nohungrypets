// Auto-archive claimed listings once they have been claimed for CLAIMED_KEEP_DAYS.
//
// The profile page does the same for its owner's own listings, but only when the
// owner opens it, so a listing whose owner never comes back would stay up forever.
// The daily owner digest calls this so every listing is archived on time.
//
// Queries on status alone (an automatic single-field index) and checks claimedAt
// in code, so no composite index has to be created in the Firebase Console.
// Archiving only sets status to 'archived', exactly as profile.html does.

const CLAIMED_KEEP_DAYS = 14;
const BATCH_LIMIT = 400;   // Firestore allows 500 writes per batch

async function archiveOldClaimed(db, now = new Date()) {
  const cutoff = now.getTime() - CLAIMED_KEEP_DAYS * 24 * 60 * 60 * 1000;
  const snap = await db.collection('listings').where('status', '==', 'claimed').get();

  const due = [];
  snap.forEach(doc => {
    const l = doc.data() || {};
    const claimedAt = l.claimedAt && typeof l.claimedAt.toMillis === 'function' ? l.claimedAt.toMillis() : null;
    if (claimedAt !== null && claimedAt <= cutoff) {
      due.push({ ref: doc.ref, item: typeof l.itemName === 'string' ? l.itemName : 'Untitled item' });
    }
  });

  for (let i = 0; i < due.length; i += BATCH_LIMIT) {
    const batch = db.batch();
    due.slice(i, i + BATCH_LIMIT).forEach(d => batch.update(d.ref, { status: 'archived' }));
    await batch.commit();
  }
  return due.map(d => d.item);
}

module.exports = { archiveOldClaimed, CLAIMED_KEEP_DAYS };
