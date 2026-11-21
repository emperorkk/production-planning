/**
 * Web Push (RFC 8030 / 8291 aes128gcm / 8292 VAPID) with WebCrypto only — no npm dependency.
 *
 *   getVapidKeys(env)              → { publicKey (b64url, 65-byte raw), privateJwk }  (generated once, kept in KV)
 *   sendPush(env, sub, payload)    → { status, ok, gone }   sub = PushSubscription JSON { endpoint, keys:{p256dh, auth} }
 *
 * The VAPID key pair lives in KV (SESSIONS, key "vapid:keys"): nothing to configure. Rotating it
 * (deleting the key) invalidates every existing subscription — devices simply subscribe again.
 */

const VAPID_KV_KEY = 'vapid:keys';
const VAPID_SUBJECT = 'https://vbpp.onecode.win';   // contact URI required by VAPID (no personal address)

const te = new TextEncoder();

export function b64url(bytes) {
  let s = '';
  const a = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < a.length; i++) s += String.fromCharCode(a[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function unb64url(str) {
  const s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '==='.slice((s.length + 3) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function concat(...parts) {
  const len = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(len);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
async function hmac(key, data) {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, data));
}

// ── VAPID keys (P-256), generated on first use and stored in KV ───────────────
export async function getVapidKeys(env) {
  const raw = await env.SESSIONS.get(VAPID_KV_KEY);
  if (raw) {
    try { return JSON.parse(raw); } catch { /* regenerate */ }
  }
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  const privateJwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  const keys = { publicKey: b64url(pub), privateJwk };
  await env.SESSIONS.put(VAPID_KV_KEY, JSON.stringify(keys));   // no TTL
  return keys;
}

async function vapidAuthHeader(keys, endpoint) {
  const aud = new URL(endpoint).origin;
  const header = b64url(te.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64url(te.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: VAPID_SUBJECT })));
  const key = await crypto.subtle.importKey('jwk', keys.privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  // WebCrypto returns the raw r||s (IEEE P1363) signature — exactly what JWS ES256 expects
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, te.encode(header + '.' + claims)));
  return `vapid t=${header}.${claims}.${b64url(sig)}, k=${keys.publicKey}`;
}

// ── RFC 8291 payload encryption (Content-Encoding: aes128gcm, one record) ─────
export async function encryptPayload(sub, plaintext) {
  const uaPublic = unb64url(sub.keys.p256dh);          // 65 bytes, uncompressed point
  const authSecret = unb64url(sub.keys.auth);          // 16 bytes
  const asKeys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', asKeys.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdhSecret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, asKeys.privateKey, 256));

  // IKM = HKDF(auth_secret, ecdh_secret, "WebPush: info" || 0x00 || ua_public || as_public, 32)
  const prkKey = await hmac(authSecret, ecdhSecret);
  const ikm = await hmac(prkKey, concat(te.encode('WebPush: info\0'), uaPublic, asPublic, new Uint8Array([1])));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, concat(te.encode('Content-Encoding: aes128gcm\0'), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac(prk, concat(te.encode('Content-Encoding: nonce\0'), new Uint8Array([1])))).slice(0, 12);

  const data = typeof plaintext === 'string' ? te.encode(plaintext) : plaintext;
  const padded = concat(data, new Uint8Array([2]));    // 0x02 = last (only) record, no padding
  const key = await crypto.subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['encrypt']);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, padded));

  const rs = new Uint8Array([0, 0, 0x10, 0]);          // record size 4096 (uint32 BE)
  return concat(salt, rs, new Uint8Array([asPublic.length]), asPublic, cipher);
}

/**
 * Send one notification. payload: object (JSON-encoded) — kept small (< 3 KB).
 * Returns { status, ok, gone } — gone = subscription expired/unsubscribed (404/410) → delete it.
 */
export async function sendPush(env, sub, payload, { ttl = 3600, urgency = 'high' } = {}) {
  const keys = await getVapidKeys(env);
  const body = await encryptPayload(sub, JSON.stringify(payload));
  const res = await fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/octet-stream',
      'content-encoding': 'aes128gcm',
      'ttl': String(ttl),
      'urgency': urgency,
      'authorization': await vapidAuthHeader(keys, sub.endpoint)
    },
    body
  });
  return { status: res.status, ok: res.status >= 200 && res.status < 300, gone: res.status === 404 || res.status === 410 };
}
