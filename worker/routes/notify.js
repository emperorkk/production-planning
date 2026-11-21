/**
 * Idle-machine push notifications (Διαχείριση παραγωγής → Ειδοποιήσεις). Any logged-in user.
 *
 *   GET  /api/push/key                         → { publicKey }  VAPID key for PushManager.subscribe
 *   POST /api/push/subscribe   { subscription, threshold, phases[] }  → store this device (KV pushsub:<id>)
 *   POST /api/push/unsubscribe { endpoint }
 *   POST /api/push/settings    { endpoint }    → { subscribed, threshold, phases, lastRun }
 *   POST /api/push/test        { endpoint }    → send a test notification to this device
 *   POST /api/push/check                       → dry run of the idle check now (service account) — nothing is sent
 */
import { getSession } from '../session.js';
import { getVapidKeys, sendPush } from '../push.js';
import { runAlerts, lastRun, MIN_THRESHOLD, SUB_PREFIX } from '../alerts.js';

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
function json(body, init = {}) {
  return new Response(JSON.stringify(body), { ...init, headers: { ...JSON_HEADERS, ...(init.headers || {}) } });
}

// Only real push services — the cron POSTs to these URLs, so nothing else may be registered.
const PUSH_HOSTS = /^(fcm\.googleapis\.com|android\.googleapis\.com|updates\.push\.services\.mozilla\.com|push\.services\.mozilla\.com|web\.push\.apple\.com|[a-z0-9-]+\.push\.apple\.com|[a-z0-9-]+\.notify\.windows\.com)$/i;
const B64URL = /^[A-Za-z0-9_-]+$/;

export function validSubscription(s) {
  if (!s || typeof s.endpoint !== 'string' || s.endpoint.length > 1000) return false;
  let u; try { u = new URL(s.endpoint); } catch { return false; }
  if (u.protocol !== 'https:' || !PUSH_HOSTS.test(u.hostname)) return false;
  const k = s.keys || {};
  return typeof k.p256dh === 'string' && B64URL.test(k.p256dh) && k.p256dh.length >= 86 && k.p256dh.length <= 90 &&
         typeof k.auth === 'string' && B64URL.test(k.auth) && k.auth.length >= 20 && k.auth.length <= 24;
}

async function subId(endpoint) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint)));
  return Array.from(h.slice(0, 16)).map(b => b.toString(16).padStart(2, '0')).join('');
}
function cleanSettings(b) {
  const threshold = Math.max(MIN_THRESHOLD, Math.min(24 * 60, parseInt(b.threshold, 10) || 30));
  const phases = Array.isArray(b.phases) ? b.phases.map(String).filter(p => /^\d{1,6}$/.test(p)).slice(0, 50) : [];
  return { threshold, phases };
}

export async function handlePush(request, env, path) {
  const session = await getSession(request, env);
  if (!session) return json({ error: 'Not authenticated' }, { status: 401 });

  if (path === '/api/push/key') {
    const keys = await getVapidKeys(env);
    return json({ publicKey: keys.publicKey, minThreshold: MIN_THRESHOLD });
  }
  if (request.method !== 'POST') return json({ error: 'POST required' }, { status: 405 });
  let b = {};
  try { b = await request.json(); } catch { /* empty body is fine for /check */ }

  if (path === '/api/push/check') {
    const s = await runAlerts(env, { dryRun: true });
    return json({ ok: !s.error, ...s });
  }

  const endpoint = path === '/api/push/subscribe' ? b.subscription && b.subscription.endpoint : b.endpoint;
  if (typeof endpoint !== 'string' || !endpoint) return json({ error: 'endpoint required' }, { status: 400 });
  const id = await subId(endpoint);
  const key = SUB_PREFIX + id;

  if (path === '/api/push/subscribe') {
    if (!validSubscription(b.subscription)) return json({ error: 'Μη έγκυρη συνδρομή ειδοποιήσεων' }, { status: 400 });
    const prev = JSON.parse(await env.SESSIONS.get(key) || 'null');
    const settings = cleanSettings(b);
    const rec = { subscription: { endpoint, keys: { p256dh: b.subscription.keys.p256dh, auth: b.subscription.keys.auth } },
                  user: session.user, ...settings, createdAt: prev ? prev.createdAt : new Date().toISOString(), updatedAt: new Date().toISOString() };
    await env.SESSIONS.put(key, JSON.stringify(rec));
    console.log(`push subscribe ${id} by ${session.user}: ${settings.threshold}′ phases ${settings.phases.join(',') || 'all'}`);
    return json({ ok: true, id, ...settings });
  }
  if (path === '/api/push/unsubscribe') {
    await env.SESSIONS.delete(key);
    await env.SESSIONS.delete('pushlog:' + id);
    return json({ ok: true });
  }
  if (path === '/api/push/settings') {
    const rec = JSON.parse(await env.SESSIONS.get(key) || 'null');
    return json({ subscribed: !!rec, threshold: rec ? rec.threshold : 30, phases: rec ? rec.phases : [], lastRun: await lastRun(env) });
  }
  if (path === '/api/push/test') {
    const rec = JSON.parse(await env.SESSIONS.get(key) || 'null');
    if (!rec) return json({ error: 'Η συσκευή δεν είναι εγγεγραμμένη' }, { status: 404 });
    const r = await sendPush(env, rec.subscription, {
      title: 'Δοκιμή ειδοποίησης', body: `Οι ειδοποιήσεις λειτουργούν σε αυτή τη συσκευή · όριο ${rec.threshold}′`,
      tag: 'test', url: '/production.html#alerts', ts: Date.now()
    });
    if (r.gone) { await env.SESSIONS.delete(key); return json({ error: 'Η συνδρομή έληξε — ενεργοποιήστε ξανά' }, { status: 410 }); }
    return r.ok ? json({ ok: true }) : json({ error: 'Η υπηρεσία ειδοποιήσεων απάντησε ' + r.status }, { status: 502 });
  }
  return json({ error: 'Unknown endpoint' }, { status: 404 });
}
