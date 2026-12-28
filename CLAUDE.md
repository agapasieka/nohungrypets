# CLAUDE.md — NoHungryPets

Free community site for sharing surplus pet food (https://nohungrypets.co.uk).
Plain static HTML/CSS/JS + Firebase. Read this before suggesting architecture changes.

## Hard constraints (budget)
- **Firebase Spark (free) plan, no billing account.** Never propose Cloud Functions,
  Cloud Scheduler, Pub/Sub, Secret Manager, Firebase Storage or anything needing Blaze.
  - Scheduled/server jobs → GitHub Actions (public repo = free minutes), using
    `firebase-admin` + Resend for email. Existing jobs: `marketing-agent/script/`, and
    `.github/{message-notifier,owner-digest,service-status}/` (each its own `package.json`,
    wired up in `.github/workflows/<name>.yml`). Follow that pattern for new jobs.
  - Exception: jobs that must run **on time** (GitHub's cron runs hours late) →
    Cloudflare Worker cron on NHP's own free Cloudflare account. The message notifier
    lives in `cloudflare/message-notifier/` (Firestore REST + WebCrypto JWT, since
    `firebase-admin` doesn't run on Workers; free plan: 10 ms CPU, 50 subrequests/run).
    Auto-deploys from `master` via `.github/workflows/deploy-notifier-worker.yml`.
  - Images → Cloudinary unsigned upload preset (client-side Canvas compression first).
  - Maps → Leaflet + OpenStreetMap; geocoding → postcodes.io. No API keys.
- Always prefer free / no-cost options; flag any paid suggestion explicitly.

## Stack
- **No build step, no bundler, no framework.** Each page is a standalone `.html` at the repo
  root; shared code in `js/auth.js`, `js/main.js`, `js/messaging.js`.
- **Two styling systems:**
  - `index.html` (the homepage) is built on the tasteskill design kit, vendored in `assets/`
    (`system.css`, `system.js`, `ui/`, `motion/`, `moments/`, `layout/`). Two local edits:
    `assets/system.js` and `assets/ui/ui.js` read `<html data-ui-phone-play>` so the step
    animations run on phones. Photos are Wikimedia stand-ins, credited in `credits.html`.
  - Every other page: `css/style.css` + its own inline `<style>`, then `css/theme-2026.css`
    loaded **last**, which re-maps the shared colour variables and fonts to the homepage look
    (Instrument Sans, `--orange` #C4542A, `--muted` #6C625A). Change colours there, not per page.
- Firebase **compat SDK v12.19.0 loaded from the gstatic CDN** (`firebase.auth()`,
  `firebase.firestore()` style) on every page. Don't mix in modular (`import { getFirestore }`)
  APIs; a modular migration would be page by page with signed-in testing.
- App Check (reCAPTCHA v3) is activated in `js/auth.js` and inline in `login.html`; the
  Firebase web config and reCAPTCHA site key are public by design — not secrets.
- `sw.js` is a network-first PWA shell cache. **Bump `CACHE_VERSION`** whenever you change
  `sw.js` or add/remove a file in `SHELL_URLS` (new pages and shared CSS must be added there).

## Security model
- `firestore.rules` is the only server-side protection — all data access is client-side.
- Pushing a change to `firestore.rules` on `master` **auto-deploys it to production**
  (`.github/workflows/firestore-rules-deploy.yml`). Treat rules edits as production deploys:
  run the rules tests before opening the PR.
- Admin = a doc exists at `admins/{uid}` (managed only in the Firebase Console; clients can
  read their own but never write it). Gates `admin.html`, `platform-health.html`, `stats/global`.
- **Claim limit: 2 claims per person in any 7 days.** A claim must be written in the same commit
  as the claimer's private `claimLimits/{uid}` record, which the rules only let go up by 1 to a
  max of 2 per window. `CLAIM_LIMIT` / `CLAIM_WINDOW_MS` in `listings.html` must match the rules.
  Never store the claimer's uid on a listing: listings are publicly readable.
- Claimed listings are archived after 14 days, both by `profile.html` (owner's own) and daily by
  `.github/owner-digest/archive-claimed.js` (all listings).

## Testing
- **Rules tests: `tests/rules/`** (committed): stats/admin access, the claim limit, and the
  listing postcode (district only, e.g. "DE14" — never a full postcode on a public listing),
  and messaging (`messaging.test.js`: conversations hold exactly what `js/messaging.js`
  writes — 2 participants, server time, unread only "mine → 0" / "theirs → +1", text ≤ 2000;
  `users.email` must be the signed-in account's own email, since the notifier emails it).
  If you change what `js/messaging.js` writes, change the rules and that test with it.
  `cd tests/rules && npm ci && npm test` (starts the emulator; needs Java 21). CI runs them on
  every PR touching the rules (`firestore-rules-test.yml`) and again before the rules deploy,
  which stops on a failure. Add a test with every rules change.
- `test/` (gitignored, local only) still holds `milestones.test.js` and
  `nearby-notifications.test.js`; run with
  `firebase emulators:exec --only firestore,auth "node test/<file>"`.
- Local emulators: `npm run start:emulators` (auth 9099, firestore 8080, hosting 5000).
- Marketing agent: `cd marketing-agent/script && npm test` (node --test).
- UI changes: verify in a browser against the emulators before claiming they work. On
  localhost App Check's reCAPTCHA fails ("Uncaught (in promise) cancelled"); that is expected
  and not a bug. Signed-in flows can only be fully checked on the live site.

## Deploy & workflow
- `master` → GitHub Pages (whole repo root is published, `CNAME` sets the domain).
- **Never push to `master`** — branch + PR, always (a global hook enforces this).
  Every PR gets an automated Claude review (`claude-review.yml`) plus CodeQL and gitleaks.
- Renovate (`renovate.json`) opens dependency PRs; don't hand-edit `package-lock.json` files.
- `to-do-list.md` is the local backlog (gitignored).
- Longer plans/docs go in the owner's local `~/Documents/github/claude-docs/nohungrypets-solution.md`
  (append, don't create new files).
