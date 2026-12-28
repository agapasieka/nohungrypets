// Cloudflare Worker (free plan): emails members who have new unread messages.
// Replaces the GitHub Actions schedule, which ran hours late.
//
// Secrets (set with `npx wrangler secret put <NAME>`):
//   FIREBASE_SA_KEY  - full JSON of the Firebase service account key
//   RESEND_API_KEY   - Resend API key
// Vars (wrangler.toml): FIREBASE_PROJECT_ID, FROM_EMAIL

import { getAccessToken } from './google-auth.js';
import { createFirestore } from './firestore.js';
import { runNotifier } from './notify.js';

const RESEND_API_URL = 'https://api.resend.com/emails';

export function makeSendEmail(env, fetchImpl = fetch) {
  const from = `NoHungryPets <${env.FROM_EMAIL || 'onboarding@resend.dev'}>`;
  return async function sendEmail(to, subject, text) {
    const res = await fetchImpl(RESEND_API_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ from, to, subject, text })
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const err = new Error(`Resend API error ${res.status}: ${body.slice(0, 300)}`);
      err.status = res.status;
      throw err;
    }
  };
}

export async function run(env) {
  for (const name of ['FIREBASE_SA_KEY', 'RESEND_API_KEY', 'FIREBASE_PROJECT_ID']) {
    if (!env[name]) throw new Error(`Missing required setting: ${name}`);
  }
  const serviceAccount = JSON.parse(env.FIREBASE_SA_KEY);
  const token = await getAccessToken(serviceAccount);
  const db = createFirestore({ projectId: env.FIREBASE_PROJECT_ID, token });
  return runNotifier({ db, sendEmail: makeSendEmail(env) });
}

export default {
  // Cron only: no fetch handler, and workers_dev is off, so there is no
  // public URL to call this from the internet.
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(run(env));
  }
};
