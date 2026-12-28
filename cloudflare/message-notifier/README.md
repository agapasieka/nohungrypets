# Message notifier (Cloudflare Worker)

Emails members who have new unread messages, every 10 minutes. Replaces the
GitHub Actions schedule in `.github/workflows/message-notifier.yml`, which ran
hours late (median gap 6.5 h, worst 26 h, Oct–Dec 2026).

Runs on NHP's own Cloudflare account, **free plan**: one cron trigger (of 5),
a few ms CPU per run (estimated; limit 10 ms, network waits don't count;
check the real figure under the Worker's Metrics after deploy), at most
5 + 40 subrequests per run (limit 50).

## How it works
Same emails as the old Node job, but without `firebase-admin` (it doesn't run
on Workers):

- `src/google-auth.js` signs a service-account JWT with WebCrypto and swaps it
  for a Google access token.
- `src/firestore.js` is a tiny Firestore REST client (get, a cursor-paged
  query, batchGet, patch). Timestamps keep Firestore's microseconds so the
  cursor round-trips exactly.
- `src/notify.js` holds the logic. Progress is a cursor
  `(lastUpdated, conversation id)` in `_meta/messageNotifier`
  (`lastCheck`, `lastDocId`). Each run reads up to 50 conversations after it,
  oldest first, emails at most 40 members, and moves the cursor to the last
  conversation handled. Ties on time still make progress (ordered by id too).
  A retryable failure holds the cursor before that conversation (a retry may
  re-send to others after it, never loses one); retries stop after 24 h.

Conversation data is member-written and the rules don't validate it yet, so
the Worker only trusts two-person conversations with uid-shaped participants,
ignores anything dated in the future, strips links and invisible characters
from previews, and paces sends for Resend's rate limit.

**Self-healing:** each run records an attempt, tied to the cursor it was made
at, before the heavy read. Runs that die (e.g. a huge member-written doc blows
the 10 ms CPU limit) narrow the read: 2 tries at 50 docs, 2 at 10, 2 at 1.
Healthy conversations ahead of the culprit still go out; a successful narrowed
run drops back to the start of its stage, so a doc is skipped only after
killing two 1-doc reads in a row (logged as `skipping conversation <id>`).
Narrowing only covers the 50 docs the failed read held, then full reads
resume. If anything else moves the cursor, the counter resets.

No fetch handler and `workers_dev = false`: there is no public URL.

## Test
```sh
npm ci && npm test                         # unit tests (node --test)
# Real REST calls against the Firestore emulator, from the repo root:
firebase emulators:exec --only firestore --project demo-nhp \
  "node cloudflare/message-notifier/tests/emulator.e2e.js"
```

## Deploy
Automatic on push to `master` (`.github/workflows/deploy-notifier-worker.yml`).
It forwards the repo's `FIREBASE_SA_KEY` and `RESEND_API_KEY` secrets to the
Worker. One-time setup:

- GitHub environment **`cloudflare`** (deployment branches: `master` only)
  with secret `CLOUDFLARE_API_TOKEN` ("Edit Cloudflare Workers" template,
  scoped to the NHP account).
- Repo variable `CLOUDFLARE_ACCOUNT_ID`.

Logs: Cloudflare dashboard → Workers → nhp-message-notifier → Logs (each run
prints "Checked N updated conversation(s); emailed M member(s)").
