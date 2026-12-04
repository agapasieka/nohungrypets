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
  - Images → Cloudinary unsigned upload preset (client-side Canvas compression first).
  - Maps → Leaflet + OpenStreetMap; geocoding → postcodes.io. No API keys.
- Always prefer free / no-cost options; flag any paid suggestion explicitly.

## Stack
- **No build step, no bundler, no framework.** Each page is a standalone `.html` at the repo
  root; shared code in `js/auth.js`, `js/main.js`, `js/messaging.js`, styles in `css/style.css`.
- Firebase **compat SDK v9.23.0 loaded from the gstatic CDN** (`firebase.auth()`,
  `firebase.firestore()` style). Don't mix in modular (`import { getFirestore }`) APIs.
- App Check (reCAPTCHA v3) is activated in `js/auth.js` and inline in `login.html`; the
  Firebase web config and reCAPTCHA site key are public by design — not secrets.
- `sw.js` is a network-first PWA shell cache. **Bump `CACHE_VERSION`** whenever you change
  `sw.js` or add/remove a file in `SHELL_URLS` (new pages must be added there).

## Security model
- `firestore.rules` is the only server-side protection — all data access is client-side.
- Pushing a change to `firestore.rules` on `master` **auto-deploys it to production**
  (`.github/workflows/firestore-rules-deploy.yml`). Treat rules edits as production deploys:
  run the rules tests before opening the PR.
- Admin = a doc exists at `admins/{uid}` (managed only in the Firebase Console; clients can
  read their own but never write it). Gates `admin.html`, `platform-health.html`, `stats/global`.

## Testing
- Rules tests live in `test/` (**gitignored — local only, not run in CI**). Run with the
  emulators (needs Java):
  `firebase emulators:exec --only firestore,auth "node test/rules-sanity-check.test.js"`
  (same pattern for `milestones.test.js`, `nearby-notifications.test.js`).
- Local emulators: `npm run start:emulators` (auth 9099, firestore 8080, hosting 5000).
- Marketing agent: `cd marketing-agent/script && npm test` (node --test).
- UI changes: verify in a browser against the emulators before claiming they work.

## Deploy & workflow
- `master` → GitHub Pages (whole repo root is published, `CNAME` sets the domain).
- **Never push to `master`** — branch + PR, always (a global hook enforces this).
  Every PR gets an automated Claude review (`claude-review.yml`) plus CodeQL and gitleaks.
- Renovate (`renovate.json`) opens dependency PRs; don't hand-edit `package-lock.json` files.
- `to-do-list.md` is the local backlog (gitignored).
- Longer plans/docs go in `/Users/agi/Documents/github/claude-docs/nohungrypets-solution.md`
  (append, don't create new files).
