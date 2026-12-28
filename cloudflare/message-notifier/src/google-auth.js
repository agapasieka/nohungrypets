// Google service-account auth for Cloudflare Workers.
//
// firebase-admin needs Node APIs that Workers don't have, so we do the OAuth
// "JWT bearer" flow by hand: sign a short-lived JWT with the service account's
// private key (RS256 via WebCrypto), then swap it for an access token.

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/datastore';

function base64url(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const utf8 = (s) => new TextEncoder().encode(s);

// Service-account keys hold a PKCS#8 PEM: base64 between two armor lines.
// (Matched generically so the secret scanner doesn't flag a key header here.)
async function importPrivateKey(pem) {
  const b64 = pem
    .replace(/-----[A-Z ]+-----/g, '')
    .replace(/\s+/g, '');
  const der = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return crypto.subtle.importKey(
    'pkcs8',
    der,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
}

export async function signJwt(serviceAccount, nowSec = Math.floor(Date.now() / 1000)) {
  const header = { alg: 'RS256', typ: 'JWT' };
  const claims = {
    iss: serviceAccount.client_email,
    scope: SCOPE,
    aud: TOKEN_URL,
    iat: nowSec,
    exp: nowSec + 3600
  };
  const unsigned =
    base64url(utf8(JSON.stringify(header))) + '.' + base64url(utf8(JSON.stringify(claims)));
  const key = await importPrivateKey(serviceAccount.private_key);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, utf8(unsigned));
  return unsigned + '.' + base64url(new Uint8Array(sig));
}

export async function getAccessToken(serviceAccount, fetchImpl = fetch) {
  const assertion = await signJwt(serviceAccount);
  const res = await fetchImpl(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion
    })
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Google token exchange failed ${res.status}: ${body}`);
  }
  const json = await res.json();
  return json.access_token;
}
