// Supabase public-key swap for the London → Frankfurt project move.
//
// Problem: a new Supabase project accepts only its own public key strings.
// Its API gateway compares the `apikey` value byte for byte; a correctly
// signed anon JWT with another string answers 401 "Invalid API key"
// (measured on dev, 2026-12-02). Installed mobile builds ship the London
// project's public key (publishable on current builds, the legacy anon JWT
// on older Android and iOS builds), and they cannot be changed without a
// store release.
//
// This Worker sits on the Supabase hostname the clients call
// (supa.kortix.com) and replaces an OLD public key with the NEW project's
// public key in the three places a client sends it:
//   1. the `apikey` header;
//   2. `Authorization: Bearer <public key>` (supabase-js sends the anon key
//      there before sign-in; a user access token is never touched);
//   3. the `apikey` query parameter (the realtime websocket URL).
// Everything else passes through byte for byte: method, body stream,
// websocket upgrade, CORS headers and redirects (`redirect: 'manual'`, so a
// Location header reaches the client unchanged).
//
// Bindings:
//   KEY_MAP  secret, JSON object {"<old public key>": "<new public key>"}.
//            Only public keys are honoured: an entry whose old or new value is
//            a secret key (sb_secret_…) or a JWT whose role is not "anon" is
//            dropped, so this Worker can never turn a public request into a
//            privileged one.
//   ORIGIN   optional, e.g. https://<ref>.supabase.co. Unset = forward to the
//            same URL, which Cloudflare sends to the hostname's DNS target
//            (orange-to-orange onto the Supabase custom domain).
//
// No KEY_MAP, or a malformed one, means pass-through: the Worker then behaves
// like no Worker at all.

const PUBLIC_JWT_ROLE = 'anon';

function decodeJwtRole(token) {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const json = atob(parts[1].replace(/-/g, '+').replace(/_/g, '/'));
    const payload = JSON.parse(json);
    return typeof payload.role === 'string' ? payload.role : '';
  } catch {
    return null;
  }
}

/** True only for a key that is safe to hand to anyone: publishable or anon. */
export function isPublicKey(key) {
  if (typeof key !== 'string' || key.length < 20) return false;
  if (key.startsWith('sb_publishable_')) return true;
  if (key.startsWith('sb_')) return false; // sb_secret_, sb_temp_, anything new
  return decodeJwtRole(key) === PUBLIC_JWT_ROLE;
}

/** Parse KEY_MAP into a Map of public → public keys. Bad entries are dropped. */
export function parseKeyMap(raw) {
  const map = new Map();
  if (!raw) return map;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return map;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return map;
  for (const [from, to] of Object.entries(parsed)) {
    if (from !== to && isPublicKey(from) && isPublicKey(to)) map.set(from, to);
  }
  return map;
}

const BEARER = /^bearer\s+(.+)$/i;

/** The upstream request: keys swapped, host moved to ORIGIN when set. */
export function rewriteRequest(request, env) {
  const map = parseKeyMap(env.KEY_MAP);
  const url = new URL(request.url);
  const headers = new Headers(request.headers);

  if (map.size > 0) {
    const apikey = headers.get('apikey');
    if (apikey && map.has(apikey)) headers.set('apikey', map.get(apikey));

    const match = BEARER.exec(headers.get('authorization') ?? '');
    if (match && map.has(match[1].trim())) {
      headers.set('authorization', `Bearer ${map.get(match[1].trim())}`);
    }

    const queryKey = url.searchParams.get('apikey');
    if (queryKey && map.has(queryKey)) url.searchParams.set('apikey', map.get(queryKey));
  }

  if (env.ORIGIN) {
    const origin = new URL(env.ORIGIN);
    url.protocol = origin.protocol;
    url.host = origin.host;
  }

  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  return new Request(url.toString(), {
    method: request.method,
    headers,
    body: hasBody ? request.body : undefined,
    redirect: 'manual',
  });
}

export default {
  async fetch(request, env) {
    return fetch(rewriteRequest(request, env));
  },
};
