/**
 * Idle-machine notifications — runs every 10 minutes (Cloudflare cron, wrangler.jsonc "triggers").
 *
 * A machine is reported when ALL of these hold (Greek local time, Europe/Athens):
 *   1. it is inside an active shift of the production calendar now (CCCFXPCAL: 1 = 06–14, 2 = 14–22, 3 = 22–06)
 *   2. it has at least one open production order planned on it in the current production day (06:00 → 06:00)
 *   3. its current state (latest CCCFXPRDOSTAGE event) is a stop or «no job» — same rules as the app
 *      (SOSTATUS 1 setup / 2 run / 3 stop, «Αναμονή Οδηγιών» = stop, last stage line = completion = no job)
 *   4. it has been idle for ≥ the subscriber's threshold; idle time counts from the later of the state
 *      change and the start of the current shift block.
 * Repeats every threshold (30′ → 30′, 60′, 90′ …) while it stays idle; a new idle episode starts over.
 *
 * Soft1 access: a dedicated service web account — Worker secrets SOFT1_SVC_USERNAME / SOFT1_SVC_PASSWORD
 * (appId SOFT1_SVC_APP_ID, default the production appId 1200). Read-only use of the Pm* datasets.
 *
 * KV (SESSIONS):  pushsub:<id>  subscription + settings     pushlog:<id>  what was already sent (2 days)
 *                 svc:soft1     cached service clientID (3 h) alerts:lastRun summary of the last run (7 days)
 */
import { loginAndAuthenticate, getDataset } from './soft1-client.js';
import { appIdFor } from './access.js';
import { sendPush } from './push.js';

export const MIN_THRESHOLD = 10;            // minutes — the cron runs every 10 minutes
export const SUB_PREFIX = 'pushsub:';
const LOG_PREFIX = 'pushlog:';
const SVC_KEY = 'svc:soft1';
const LASTRUN_KEY = 'alerts:lastRun';
const TZ = 'Europe/Athens';
const SHIFT_HOURS = { 1: [6, 14], 2: [14, 22], 3: [22, 30] };
const STOP_NAMES = ['αναμονη οδηγιων'];

// ── Greek wall-clock time as "fake UTC" Dates (Soft1 datetimes are local wall time) ──
export function wallNow(now = new Date()) {
  const p = {};
  new Intl.DateTimeFormat('en-GB', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
    .formatToParts(now).forEach(x => { p[x.type] = x.value; });
  return new Date(Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second));
}
export function parseWall(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(String(v || ''));
  if (!m || +m[1] < 1990) return null;
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)));
}
const iso = d => d.toISOString().slice(0, 10);
const hm = d => d.toISOString().slice(11, 16);
const addDays = (d, n) => new Date(d.getTime() + n * 86400000);
function norm(t) { return String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim(); }
function flag(v) { const s = String(v ?? '').trim().toUpperCase(); return s === '1' || s === 'TRUE' || s === 'Y' || parseInt(s, 10) > 0; }

// Production day (midnight, fake UTC) + the shift number for a wall time
function productionSlot(now) {
  const h = now.getUTCHours();
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (h < 6) return { day: addDays(day, -1), shift: 3 };
  return { day, shift: h < 14 ? 1 : h < 22 ? 2 : 3 };
}
function mondayOf(day) { const dow = day.getUTCDay() || 7; return addDays(day, 1 - dow); }

// Start of the contiguous active shift block that contains `shift` on production day `day` (null = not in shift)
function shiftBlockStart(row, day, shift) {
  const dow = day.getUTCDay() || 7;
  const on = s => flag(row['S' + dow + s]) || flag(row['s' + dow + s]);
  if (!on(shift)) return null;
  let first = shift;
  while (first > 1 && on(first - 1)) first--;
  return new Date(day.getTime() + SHIFT_HOURS[first][0] * 3600000);
}

// ── Service account (clientID cached in KV) ────────────────────────────────
async function serviceClient(env, fresh = false) {
  if (!env.SOFT1_SVC_USERNAME || !env.SOFT1_SVC_PASSWORD) {
    throw new Error('Δεν έχει οριστεί λογαριασμός υπηρεσίας Soft1 (secrets SOFT1_SVC_USERNAME / SOFT1_SVC_PASSWORD)');
  }
  if (!fresh) {
    const cached = await env.SESSIONS.get(SVC_KEY);
    if (cached) return cached;
  }
  const auth = await loginAndAuthenticate(env, {
    username: env.SOFT1_SVC_USERNAME, password: env.SOFT1_SVC_PASSWORD,
    appId: env.SOFT1_SVC_APP_ID || appIdFor(env, 'production')
  });
  await env.SESSIONS.put(SVC_KEY, auth.clientID, { expirationTtl: 3 * 3600 });
  return auth.clientID;
}

async function withService(env, fn) {
  let clientID = await serviceClient(env);
  try { return await fn(clientID); }
  catch (e) {                                   // expired / invalid clientID → log in again once
    clientID = await serviceClient(env, true);
    return fn(clientID);
  }
}

// ── Which machines are idle right now (independent of any subscriber) ──────
export async function findIdleMachines(env, nowReal = new Date()) {
  const now = wallNow(nowReal);
  const slot = productionSlot(now);
  return withService(env, async (clientID) => {
    const [machines, lines, shifts, schedule] = await Promise.all([
      getDataset(env, clientID, 'PmGetMachineNow'),
      getDataset(env, clientID, 'PmGetStageLines'),
      getDataset(env, clientID, 'GetShifts', { monday: iso(mondayOf(slot.day)) }),
      getDataset(env, clientID, 'PmGetDaySchedule', { day: iso(slot.day) })
    ]);
    const lineMap = {};
    lines.forEach(l => { lineMap[l.stage + '|' + l.line] = { name: String(l.name || ''), sostatus: parseInt(l.sostatus, 10), isLast: flag(l.isLast) }; });
    const shiftRow = {};
    shifts.forEach(r => { shiftRow[String(r.machine)] = r; });
    const ordersToday = {};
    schedule.forEach(o => { if (parseInt(o.status, 10) !== 1) ordersToday[String(o.machine)] = (ordersToday[String(o.machine)] || 0) + 1; });

    const idle = [];
    for (const m of machines) {
      const id = String(m.id);
      const row = shiftRow[id];
      const blockStart = row ? shiftBlockStart(row, slot.day, slot.shift) : null;
      if (!blockStart) continue;                                  // 1. not in an active shift
      if (!ordersToday[id]) continue;                             // 2. no open order planned today
      let cat = 'none', stateName = 'Χωρίς εργασία';
      if (m.stage != null && m.stage !== '' && m.line != null && m.line !== '') {
        const l = lineMap[m.stage + '|' + m.line];
        if (!l) cat = 'run';                                      // unknown line → do not alarm
        else if (l.isLast) cat = 'none';
        else if (STOP_NAMES.includes(norm(l.name))) { cat = 'stop'; stateName = l.name; }
        else { cat = l.sostatus === 1 ? 'setup' : l.sostatus === 3 ? 'stop' : 'run'; stateName = l.name; }
      }
      if (cat !== 'stop' && cat !== 'none') continue;             // 3. working (production / setup)
      const since = parseWall(m.since);
      const idleFrom = since && since > blockStart ? since : blockStart;
      const minutes = Math.floor((now - idleFrom) / 60000);
      if (minutes < MIN_THRESHOLD) continue;
      idle.push({ machine: id, name: m.name || m.code, phase: String(m.phase ?? ''), state: stateName, cat,
                  minutes, idleFrom: idleFrom.toISOString(), idleFromHm: hm(idleFrom), shift: slot.shift,
                  orders: ordersToday[id], lastOrder: m.fincode || null });
    }
    idle.sort((a, b) => b.minutes - a.minutes);
    return { now: now.toISOString(), productionDay: iso(slot.day), shift: slot.shift, idle };
  });
}

export function durText(min) {
  const h = Math.floor(min / 60), m = min % 60;
  return h ? `${h}ω ${String(m).padStart(2, '0')}′` : `${m}′`;
}

// ── Cron entry: evaluate once, notify every subscriber by its own threshold / phases ──
export async function runAlerts(env, { nowReal = new Date(), dryRun = false } = {}) {
  const summary = { at: new Date().toISOString(), subs: 0, sent: 0, gone: 0, idle: [], error: null };
  try {
    const list = await env.SESSIONS.list({ prefix: SUB_PREFIX });
    summary.subs = list.keys.length;
    if (!summary.subs && !dryRun) { await env.SESSIONS.put(LASTRUN_KEY, JSON.stringify(summary), { expirationTtl: 7 * 86400 }); return summary; }

    const result = await findIdleMachines(env, nowReal);
    summary.idle = result.idle.map(x => ({ machine: x.machine, name: x.name, minutes: x.minutes, state: x.state, idleFromHm: x.idleFromHm, orders: x.orders }));
    summary.productionDay = result.productionDay; summary.shift = result.shift;

    if (!dryRun) {
      for (const k of list.keys) {
        const subId = k.name.slice(SUB_PREFIX.length);
        const rec = JSON.parse(await env.SESSIONS.get(k.name) || 'null');
        if (!rec || !rec.subscription) continue;
        const thr = Math.max(MIN_THRESHOLD, parseInt(rec.threshold, 10) || 30);
        const phases = Array.isArray(rec.phases) ? rec.phases.map(String) : [];
        const log = JSON.parse(await env.SESSIONS.get(LOG_PREFIX + subId) || '{}');
        let changed = false;
        for (const x of result.idle) {
          if (phases.length && !phases.includes(x.phase)) continue;
          const n = Math.floor(x.minutes / thr);
          if (n < 1) continue;
          const prev = log[x.machine];
          if (prev && prev.from === x.idleFrom && prev.n >= n) continue;       // already told for this step
          const r = await sendPush(env, rec.subscription, {
            title: `Αδρανής μηχανή: ${x.name}`,
            body: `${x.state} για ${durText(x.minutes)} (από ${x.idleFromHm}) · βάρδια ${x.shift} · ${x.orders} ${x.orders === 1 ? 'εντολή' : 'εντολές'} σήμερα`,
            tag: 'idle-' + x.machine, url: '/production.html#running', ts: Date.now()
          });
          if (r.gone) { await env.SESSIONS.delete(k.name); await env.SESSIONS.delete(LOG_PREFIX + subId); summary.gone++; break; }
          if (r.ok) { log[x.machine] = { from: x.idleFrom, n }; changed = true; summary.sent++; }
        }
        if (changed) await env.SESSIONS.put(LOG_PREFIX + subId, JSON.stringify(log), { expirationTtl: 2 * 86400 });
      }
    }
  } catch (e) {
    summary.error = e.message || String(e);
    console.error('alerts:', summary.error);
  }
  if (!dryRun) await env.SESSIONS.put(LASTRUN_KEY, JSON.stringify(summary), { expirationTtl: 7 * 86400 });
  console.log(`alerts: subs ${summary.subs}, idle ${summary.idle.length}, sent ${summary.sent}${summary.error ? ', error ' + summary.error : ''}`);
  return summary;
}

export async function lastRun(env) {
  return JSON.parse(await env.SESSIONS.get(LASTRUN_KEY) || 'null');
}
