/**
 * POST /api/order-status  { findoc, status: 0|1 }
 *   → Foxline.planning/SetProdOrdStatus  (access 'full' only — gated in worker/index.js)
 *   MTRDOC.MTRSTS through the PRDODOC object: 0 = Released (open), 1 = Complete (closed).
 *   -1 = Created is set by Soft1 when the order is first posted; it is never written back.
 */
import { callJS }     from '../soft1-client.js';
import { getSession } from '../session.js';

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' };
function json(body, init = {}) {
  return new Response(JSON.stringify(body), { ...init, headers: { ...JSON_HEADERS, ...(init.headers || {}) } });
}

export async function handleOrderStatus(request, env) {
  if (request.method !== 'POST') return json({ error: 'POST required' }, { status: 405 });
  const session = await getSession(request, env);
  if (!session) return json({ error: 'Not authenticated' }, { status: 401 });

  let b;
  try { b = await request.json(); }
  catch { return json({ error: 'Invalid JSON' }, { status: 400 }); }

  if (!/^\d+$/.test(String(b.findoc))) return json({ error: 'Invalid findoc' }, { status: 400 });
  const status = String(b.status);
  if (status !== '0' && status !== '1') return json({ error: 'status must be 0 (Released) or 1 (Complete)' }, { status: 400 });

  try {
    const data = await callJS(env, session.clientID, 'SetProdOrdStatus', { findoc: String(b.findoc), status });
    const errs = Array.isArray(data.errors) ? data.errors : [];
    if (data.success === false || errs.length) {
      return json({ error: (errs[0] && errs[0].error) || data.error || 'SetProdOrdStatus failed' }, { status: 400 });
    }
    console.log(`order-status ${b.findoc} → ${status} by ${session.user}`);
    return json({ ok: true, ...data });
  } catch (err) {
    return json({ error: err.message || String(err) }, { status: 502 });
  }
}
