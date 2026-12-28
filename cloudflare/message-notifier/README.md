# Message notifier (Cloudflare Worker)

Emails members who have new unread messages, every 10 minutes. Replaces the
GitHub Actions schedule in `.github/workflows/message-notifier.yml`, which ran
hours late (median gap 6.5 h, worst 26 h, Oct–Dec 2026).

Runs on NHP's own Cloudflare account, **free plan**: one cron trigger (of 5),
a few ms CPU per run (estimated; limit 10 ms, network waits don't count;
check the real figure under the Worker's Metrics after deploy), at most
5 + 40 subrequests per run (limit 50).

## How it works
Same logic and checkpoint (`_meta/messageNotifier.lastCheck`) as the old
Node job, but without `firebase-admin` (it doesn't run on Workers):

- `src/google-auth.js` signs a service-account JWT with WebCrypto and swaps it
  for a Google access token.
- `src/firestore.js` is a tiny Firestore REST client (get, runQuery, batchGet,
  patch).
- `src/notify.js` holds the logic. A failed or over-cap send holds the
  checkpoint, so the next run retries it: a message is never lost, though a
  retry may send a duplicate.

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
