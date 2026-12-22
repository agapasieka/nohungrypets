// Copyright (c) 2026 NoHungryPets
// NoHungryPets - Shared JS

// Highlight active nav link
document.addEventListener('DOMContentLoaded', () => {
  const path = window.location.pathname.replace(/\.html$/, '').replace(/\/$/, '') || '/';
  document.querySelectorAll('.nav-links a').forEach(a => {
    if (a.getAttribute('href') === path) a.classList.add('active');
  });
});

// ── POSTCODE HELPERS ─────────────────────────────────────
// Extract the outward code (district) from a UK postcode.
// e.g. "DE14 1AA" -> "DE14", "SW1A 1AA" -> "SW1A", "M1 1AE" -> "M1".
// Also accepts a district on its own and returns it unchanged ("DE14" ->
// "DE14") — listings store only the district, and every page runs it back
// through here, so it must not be shortened a second time.
// An inward code is always digit + 2 letters, which no district ends in,
// so a full postcode and a bare district can't be confused.
// Fails closed: anything else returns '' — the result is stored on public
// listings, so it must never pass through a full postcode or other text.
function getOutwardCode(postcode) {
  if (!postcode || typeof postcode !== 'string') return '';
  const cleaned = postcode.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const full = cleaned.match(/^([A-Z]{1,2}\d[A-Z\d]?)(\d[A-Z]{2})$/);
  if (full) return full[1];
  return /^[A-Z]{1,2}\d[A-Z\d]?$/.test(cleaned) ? cleaned : '';
}

// Geocode a postcode DISTRICT (outward code, e.g. "SN5") to its centroid via
// postcodes.io's /outcodes endpoint — the proper district centre, not an
// arbitrary matching postcode. Cached per outcode so each district is looked
// up once per page load even when many listings share it.
const _outcodeCache = new Map();
async function geocodeOutcode(outward) {
  if (!outward) return null;
  const key = String(outward).trim().toUpperCase();
  if (!key) return null;
  if (_outcodeCache.has(key)) return _outcodeCache.get(key);
  let coords = null;
  try {
    const res = await fetch(`https://api.postcodes.io/outcodes/${encodeURIComponent(key)}`);
    const data = await res.json();
    if (data.status === 200 && data.result &&
        typeof data.result.latitude === 'number') {
      coords = { lat: data.result.latitude, lng: data.result.longitude };
    }
  } catch (e) {}
  if (!coords) {
    // Fallback: fuzzy postcode query (covers odd or not-found outcodes).
    try {
      const res = await fetch(`https://api.postcodes.io/postcodes?q=${encodeURIComponent(key)}&limit=1`);
      const data = await res.json();
      if (data.status === 200 && data.result && data.result.length) {
        coords = { lat: data.result[0].latitude, lng: data.result[0].longitude };
      }
    } catch (e) {}
  }
  _outcodeCache.set(key, coords);
  return coords;
}

// Give a point a small, stable pseudo-random offset (up to ~1km) from a seed
// (the listing id). Every listing in a district geocodes to the same centroid,
// so plotting them raw stacks them on one point; jittering spreads them into
// distinct spots WITHOUT revealing or implying an exact address. Deterministic,
// so a listing stays put across reloads.
function jitterCoords(lat, lng, seed) {
  let h = 2166136261;
  const s = String(seed || '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const a = ((h >>> 0) % 10000) / 10000;
  const b = ((Math.imul(h, 48271) >>> 0) % 10000) / 10000;
  const dLat = (a - 0.5) * 0.016;   // ±0.008° ≈ ±0.9 km
  const dLng = (b - 0.5) * 0.024;   // ±0.012° ≈ ±0.8 km at UK latitudes
  return { lat: lat + dLat, lng: lng + dLng };
}

// Count listings that are new to this user and near them.
// "New" = created after `sinceMillis` (their last visit / account creation).
// "Near" = same postcode outward code. Own listings are excluded.
// Returns 0 on any error or when the user has no postcode.
async function countNearbyNewListings({ db, uid, postcode, sinceMillis }) {
  const outward = getOutwardCode(postcode);
  if (!db || !outward) return 0;
  try {
    // Single-field filter keeps this index-free (matches existing patterns).
    const snap = await db.collection('listings')
      .where('status', '==', 'available')
      .get();
    let count = 0;
    snap.forEach(doc => {
      const l = doc.data();
      if (!l) return;
      if (l.userId === uid) return; // exclude the user's own listings
      const createdMillis = (l.createdAt && l.createdAt.toMillis) ? l.createdAt.toMillis() : 0;
      if (createdMillis <= sinceMillis) return; // only listings newer than last visit
      if (getOutwardCode(l.postcode) !== outward) return; // only nearby (same outward code)
      count++;
    });
    return count;
  } catch (err) {
    console.error('Error counting nearby new listings:', err);
    return 0;
  }
}

// ── MILESTONES ───────────────────────────────────────────
// Shared source of truth for listings-posted milestone thresholds.
// Used by profile.html (badge + progress-to-next) and post.html
// (one-off celebration toast when a post crosses a threshold exactly).
const MILESTONES = [1, 5, 10, 25, 50, 100];

// Given a listings-posted count, return milestone framing:
//   reached          - highest threshold the count has met or passed (0 if none)
//   next             - next threshold above the count (null once all passed)
//   toNext           - how many more listings until `next` (null once all passed)
//   isExactMilestone - true when the count lands exactly on a threshold
function getMilestoneInfo(count) {
  const n = Number(count) || 0;
  let reached = 0;
  let next = null;
  for (const m of MILESTONES) {
    if (n >= m) {
      reached = m;
    } else {
      next = m;
      break;
    }
  }
  return {
    reached,
    next,
    toNext: next === null ? null : next - n,
    isExactMilestone: MILESTONES.indexOf(n) !== -1
  };
}

// ── COOKIE CONSENT ─────────────────────────────────────────
// Strictly-necessary cookies/local storage (session, preferences) always
// run - no consent needed. Google Analytics is not strictly necessary, so
// it stays off (see enableAnalytics() in js/auth.js, which checks the same
// localStorage flag on load) until the user actively accepts here.
document.addEventListener('DOMContentLoaded', () => {
  if (localStorage.getItem('nhp-cookie-consent')) return; // already decided

  // Fixed, always-stacked layout (text row, then button row) rather than a
  // flex-wrap that can reflow unpredictably on narrow screens - a previous
  // version of this pushed the buttons below the visible viewport on a
  // narrow phone. max-height + overflow-y stays as a hard safety net.
  const banner = document.createElement('div');
  banner.id = 'cookie-consent-banner';
  banner.style.cssText = `
    position:fixed; left:0; right:0; bottom:0; z-index:10000;
    background:#3D2B1F; color:white;
    padding:0.75rem max(var(--gut, 1rem), calc((100vw - 1280px) / 2)); box-shadow:0 -4px 24px rgba(0,0,0,0.2); font-size:0.875rem;
    max-height:50vh; overflow-y:auto;
    -webkit-transform:translateZ(0); transform:translateZ(0);
  `;
  banner.innerHTML = `
    <div style="line-height:1.35;margin-bottom:0.6rem">🍪 Necessary cookies always run; Analytics only with your consent. <a href="/privacy" style="color:#F4B08C;text-decoration:underline">Read more</a></div>
    <div style="display:flex;gap:0.5rem;justify-content:flex-end">
      <button type="button" id="cookie-decline" style="background:none;border:1px solid rgba(255,255,255,0.55);color:white;min-height:44px;padding:0.5rem 1.1rem;border-radius:50px;font-weight:600;font-size:0.875rem;cursor:pointer;font-family:inherit;white-space:nowrap">Necessary only</button>
      <button type="button" id="cookie-accept" style="background:#C4542A;border:none;color:white;min-height:44px;padding:0.5rem 1.1rem;border-radius:50px;font-weight:600;font-size:0.875rem;cursor:pointer;font-family:inherit;white-space:nowrap">Accept all</button>
    </div>
  `;
  document.body.appendChild(banner);

  banner.querySelector('#cookie-accept').addEventListener('click', () => {
    localStorage.setItem('nhp-cookie-consent', 'accepted');
    if (typeof enableAnalytics === 'function') enableAnalytics();
    banner.remove();
  });
  banner.querySelector('#cookie-decline').addEventListener('click', () => {
    localStorage.setItem('nhp-cookie-consent', 'declined');
    banner.remove();
  });
});

// ── PWA: SERVICE WORKER + IOS INSTALL HINT ────────────────
// Registers the shell-caching service worker (see sw.js) and, on iOS only
// (Android/Chrome shows its own native install prompt automatically),
// shows a small dismissible banner pointing at Share -> Add to Home Screen,
// since Safari has no install-prompt UI of its own.
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(err => {
      console.warn('Service worker registration failed:', err);
    });
  });
}

document.addEventListener('DOMContentLoaded', () => {
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent);
  const isStandalone = window.navigator.standalone === true
    || window.matchMedia('(display-mode: standalone)').matches;
  // Don't compete with the cookie-consent banner for the same bottom-of-
  // screen real estate - wait until that's been resolved first.
  if (!isIOS || isStandalone || !localStorage.getItem('nhp-cookie-consent')) return;

  // -webkit-transform forces its own compositing layer - the standard fix
  // for iOS Safari's well-documented bug where position:fixed elements
  // glitch/vanish when the address bar auto-collapses a few seconds after
  // load, independent of any scrolling or tapping.
  const banner = document.createElement('div');
  banner.style.cssText = `
    position:fixed; left:1rem; right:1rem; bottom:max(1rem, env(safe-area-inset-bottom)); z-index:9999;
    background:#3D2B1F; color:white; border-radius:16px;
    padding:0.9rem 1.1rem; display:flex; align-items:center; gap:0.75rem;
    box-shadow:0 8px 32px rgba(0,0,0,0.25); font-size:0.85rem;
    -webkit-transform:translateZ(0); transform:translateZ(0);
  `;
  banner.innerHTML = `
    <span style="flex:1;line-height:1.4">📲 Install NoHungryPets: tap <strong>Share</strong> then <strong>Add to Home Screen</strong></span>
    <button type="button" aria-label="Dismiss" style="background:none;border:none;color:rgba(255,255,255,0.6);font-size:1.1rem;cursor:pointer;padding:0.25rem;line-height:1">✕</button>
  `;
  banner.querySelector('button').addEventListener('click', () => {
    banner.remove(); // dismiss for this page view only - reappears on refresh/next page
  });
  document.body.appendChild(banner);
});

// Simple toast notification
function showToast(msg, type = 'success') {
  const t = document.createElement('div');
  t.style.cssText = `
    position:fixed; bottom:2rem; left:50%; transform:translateX(-50%);
    background:${type === 'success' ? '#3A7D5A' : '#E8733A'}; color:white;
    padding:0.9rem 2rem; border-radius:50px; font-weight:600; font-size:0.9rem;
    box-shadow:0 8px 32px rgba(0,0,0,0.2); z-index:9999;
    animation: fadeUp 0.3s ease both;
  `;
  t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 3000);
}

// ── EMAIL VERIFICATION NUDGE (soft) ──────────────────────
// Shows a gentle, dismissible banner to signed-in members who haven't
// verified their email yet. Email/password signups only — Google accounts
// are already verified, so they never see it. Soft flow: nothing is blocked;
// this just nudges. The verification email itself is sent at signup
// (js/auth.js) and again via the "Resend" button here.
(function emailVerificationBanner() {
  if (typeof auth === 'undefined' || !auth || !auth.onAuthStateChanged) return;

  auth.onAuthStateChanged(user => {
    const existing = document.getElementById('verify-email-banner');
    const isPasswordUser = !!(user && Array.isArray(user.providerData)
      && user.providerData.some(p => p && p.providerId === 'password'));

    // Remove the banner if it no longer applies (signed out, verified, or
    // a Google account).
    if (!user || user.emailVerified || !isPasswordUser) {
      if (existing) existing.remove();
      return;
    }
    // Respect a per-session dismissal and don't duplicate.
    try { if (sessionStorage.getItem('nhp-verify-dismissed') === '1') return; } catch (_) {}
    if (existing) return;

    const banner = document.createElement('div');
    banner.id = 'verify-email-banner';
    banner.style.cssText = `
      background:#FFF3E6; border-bottom:1px solid #F0D9BE; color:#7A5C4A;
      font-family:'DM Sans',system-ui,sans-serif; font-size:0.92rem; font-weight:500;
      padding:0.7rem 1.25rem; display:flex; align-items:center; justify-content:center;
      gap:0.75rem; flex-wrap:wrap; text-align:center;`;
    banner.innerHTML = `
      <span>📧 Please verify your email to secure your account — check your inbox.</span>
      <button id="verify-resend" type="button" style="background:#E8733A;color:#fff;border:none;border-radius:999px;padding:0.35rem 0.9rem;font-weight:600;cursor:pointer;font-family:inherit;">Resend email</button>
      <button id="verify-dismiss" type="button" style="background:none;border:none;color:#9A8578;cursor:pointer;font-weight:600;font-family:inherit;">Dismiss</button>`;

    const nav = document.querySelector('nav');
    if (nav && nav.parentNode) nav.insertAdjacentElement('afterend', banner);
    else document.body.insertBefore(banner, document.body.firstChild);

    banner.querySelector('#verify-resend').addEventListener('click', async (e) => {
      const btn = e.target;
      btn.disabled = true; btn.textContent = 'Sending…';
      try {
        await auth.currentUser.sendEmailVerification({ url: 'https://nohungrypets.co.uk/login' });
        showToast('Verification email sent — check your inbox. 📧', 'success');
        btn.textContent = 'Sent ✓';
      } catch (err) {
        console.error('Resend verification failed:', err);
        showToast('Could not send right now — please try again shortly.', 'error');
        btn.disabled = false; btn.textContent = 'Resend email';
      }
    });
    banner.querySelector('#verify-dismiss').addEventListener('click', () => {
      try { sessionStorage.setItem('nhp-verify-dismissed', '1'); } catch (_) {}
      banner.remove();
    });
  });
})();
