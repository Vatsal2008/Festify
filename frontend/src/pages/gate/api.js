// api.js — the gate device API. Deliberately NOT the axios client: that one
// attaches the signed-in user's JWT and redirects to /login on a 401, and a
// scanner has no user. This talks to /gate-api with a gate token and nothing
// else, and reports failures as data the engine can act on.
const BASE = import.meta.env.VITE_API_BASE_URL || 'http://localhost:8000';

export class GateApiError extends Error {
  constructor(status, body, message) {
    super(message || `HTTP ${status}`);
    this.status = status;
    this.body = body;
    // 0 = no connection at all; 401 = link revoked/expired; 429 = slow down.
    this.offline = status === 0;
  }
}

async function call(eventId, path, { method = 'GET', token, body, signal } = {}) {
  let res;
  try {
    res = await fetch(`${BASE}/gate-api/${eventId}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Gate-Token': token } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal,
    });
  } catch (e) {
    if (e?.name === 'AbortError') throw e;
    throw new GateApiError(0, null, 'No connection');
  }
  let data = null;
  try { data = await res.json(); } catch { /* empty body */ }
  if (!res.ok) {
    const detail = data?.detail ?? data;
    const message = typeof detail === 'string' ? detail : detail?.message || `HTTP ${res.status}`;
    throw new GateApiError(res.status, detail, message);
  }
  return data;
}

export const gateApi = {
  auth: (eventId, credentials) => call(eventId, '/auth', { method: 'POST', body: credentials }),
  status: (eventId, token, signal) => call(eventId, '/status', { token, signal }),
  manifest: (eventId, token, cursor) => call(eventId, `/manifest?limit=500${cursor ? `&cursor=${cursor}` : ''}`, { token }),
  sync: (eventId, token, body) => call(eventId, '/scans/sync', { method: 'POST', token, body }),
  liveScan: (eventId, token, body) => call(eventId, '/scan', { method: 'POST', token, body }),
};
