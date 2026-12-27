const STORAGE_KEYS = {
  token: 'aero2_token',
  queue: 'aero2_offline_queue',
  theme: 'aero2_theme',
  interval: 'aero2_interval_ms',
  deviceName: 'aero2_device_name'
};

const MAX_OFFLINE_QUEUE = 500;

export const authState = {
  authenticated: false,
  isHost: false,
  role: null,
  deviceId: null,
  deviceName: 'Perangkat',
  token: null,
  viaTunnel: false,
  clockOffsetMs: 0
};

export function loadStorage(key, fallback = null) {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    return JSON.parse(raw);
  } catch (_) {
    return fallback;
  }
}

export function saveStorage(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch (err) {
    console.warn('[Storage] Gagal menyimpan ke localStorage:', err && err.message);
    return false;
  }
}

export function getSavedToken() {
  try {
    return sessionStorage.getItem(STORAGE_KEYS.token) || localStorage.getItem(STORAGE_KEYS.token) || null;
  } catch (_) {
    return null;
  }
}

export function setSavedToken(token, persist = true) {
  authState.token = token || null;
  try {
    if (!token) {
      sessionStorage.removeItem(STORAGE_KEYS.token);
      localStorage.removeItem(STORAGE_KEYS.token);
    } else if (persist) {
      localStorage.setItem(STORAGE_KEYS.token, token);
      sessionStorage.setItem(STORAGE_KEYS.token, token);
    } else {
      sessionStorage.setItem(STORAGE_KEYS.token, token);
    }
  } catch (_) {}
}

export async function fetchWithTimeout(url, opts = {}, timeoutMs = 4500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const headers = Object.assign(
    { 'X-Requested-With': 'AeroNetwork' },
    opts.headers || {}
  );
  if (authState.token && !headers['X-Aero-Token']) {
    headers['X-Aero-Token'] = authState.token;
  }
  try {
    const res = await fetch(url, {
      ...opts,
      headers,
      credentials: 'same-origin',
      signal: controller.signal
    });
    return res;
  } finally {
    clearTimeout(timer);
  }
}

export async function apiJson(url, opts = {}, timeoutMs = 6000) {
  const method = (opts.method || 'GET').toUpperCase();
  const headers = { ...(opts.headers || {}) };
  let body = opts.body;
  if (body !== undefined && typeof body !== 'string' && !(body instanceof ArrayBuffer) && !(body instanceof Uint8Array)) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }
  const res = await fetchWithTimeout(url, { ...opts, method, headers, body }, timeoutMs);
  let data = null;
  try {
    data = await res.json();
  } catch (_) {
    data = { ok: false, error: `Respon server tidak valid (${res.status}).` };
  }
  if (!res.ok) {
    const err = new Error((data && data.error) || `Permintaan gagal (${res.status}).`);
    err.status = res.status;
    err.code = data && data.code;
    err.data = data;
    throw err;
  }
  return data;
}

export function updateClockOffset(serverTime, rttMs = 0) {
  if (!Number.isFinite(Number(serverTime))) return;
  const estServerNow = Number(serverTime) + Math.round((Number(rttMs) || 0) / 2);
  authState.clockOffsetMs = estServerNow - Date.now();
}

export function syncedNow() {
  return Date.now() + (Number.isFinite(authState.clockOffsetMs) ? authState.clockOffsetMs : 0);
}

export async function bootstrapAuth() {
  // Check URL hash/query for launcher hostToken or QR pairCode
  const url = new URL(window.location.href);
  const hashParams = new URLSearchParams(url.hash.replace(/^#/, ''));
  const hostTokenFromUrl = hashParams.get('hostToken') || url.searchParams.get('hostToken');
  const pairCodeFromUrl = url.searchParams.get('pair') || hashParams.get('pair');

  if (hostTokenFromUrl) {
    // Strip token from browser URL immediately
    url.searchParams.delete('hostToken');
    url.hash = '';
    try { history.replaceState(null, '', url.pathname + url.search); } catch (_) {}
    try {
      const res = await apiJson('/api/auth/exchange-host', {
        method: 'POST',
        body: { token: hostTokenFromUrl }
      });
      setSavedToken(res.token || hostTokenFromUrl, false);
    } catch (_) {}
  } else {
    const existing = getSavedToken();
    if (existing) authState.token = existing;
  }

  const sess = await apiJson('/api/auth/session');
  authState.authenticated = Boolean(sess.authenticated);
  authState.isHost = Boolean(sess.isHost);
  authState.role = sess.role || null;
  authState.deviceId = sess.deviceId || null;
  authState.deviceName = sess.deviceName || loadStorage(STORAGE_KEYS.deviceName, 'Perangkat');
  authState.viaTunnel = Boolean(sess.viaTunnel);
  if (sess.token) {
    setSavedToken(sess.token, !sess.isHost);
  }

  return {
    ...authState,
    isLocalhost: Boolean(sess.isLocalhost),
    pairCodeFromUrl: pairCodeFromUrl || null,
    version: sess.version || '2.0.0'
  };
}

export async function pairWithCode({ code, deviceName, role }) {
  const res = await apiJson('/api/pair', {
    method: 'POST',
    body: { code, deviceName, role }
  });
  setSavedToken(res.token, true);
  saveStorage(STORAGE_KEYS.deviceName, res.deviceName);
  authState.authenticated = true;
  authState.isHost = false;
  authState.role = res.role;
  authState.deviceId = res.deviceId;
  authState.deviceName = res.deviceName;
  // Clean pair code from URL
  try {
    const u = new URL(window.location.href);
    u.searchParams.delete('pair');
    history.replaceState(null, '', u.pathname + u.search);
  } catch (_) {}
  return res;
}

export class OfflineQueue {
  constructor() {
    const saved = loadStorage(STORAGE_KEYS.queue, null);
    this.samples = saved && Array.isArray(saved.samples) ? saved.samples.slice(-MAX_OFFLINE_QUEUE) : [];
    this.deadZones = saved && Array.isArray(saved.deadZones) ? saved.deadZones.slice(-100) : [];
    this.flushing = false;
  }

  get length() {
    return this.samples.length + this.deadZones.length;
  }

  enqueueSample(sample) {
    this.samples.push(sample);
    if (this.samples.length > MAX_OFFLINE_QUEUE) {
      this.samples.splice(0, this.samples.length - MAX_OFFLINE_QUEUE);
    }
    this._persist();
  }

  enqueueDeadZone(dz) {
    this.deadZones.push(dz);
    if (this.deadZones.length > 100) {
      this.deadZones.splice(0, this.deadZones.length - 100);
    }
    this._persist();
  }

  _persist() {
    saveStorage(STORAGE_KEYS.queue, {
      samples: this.samples,
      deadZones: this.deadZones
    });
  }

  clear() {
    this.samples = [];
    this.deadZones = [];
    this._persist();
  }

  /**
   * Race-safe flush: snapshots current batch and removes ONLY acknowledged IDs on 2xx.
   * Samples pushed mid-flight are preserved (fixes QA-02!).
   */
  async flush() {
    if (this.flushing || this.length === 0) return { flushed: 0 };
    this.flushing = true;
    const sampleBatch = this.samples.slice();
    const dzBatch = this.deadZones.slice();
    const sentSampleIds = new Set(sampleBatch.map((s) => s.sampleId));
    const sentDzIds = new Set(dzBatch.map((d) => d.id));
    try {
      await apiJson('/api/telemetry', {
        method: 'POST',
        body: { samples: sampleBatch, deadZones: dzBatch }
      }, 6000);
      this.samples = this.samples.filter((s) => !sentSampleIds.has(s.sampleId));
      this.deadZones = this.deadZones.filter((d) => !sentDzIds.has(d.id));
      this._persist();
      return { flushed: sampleBatch.length + dzBatch.length };
    } catch (err) {
      return { flushed: 0, error: err };
    } finally {
      this.flushing = false;
    }
  }
}

/**
 * Neutralizes spreadsheet formula prefixes (=, +, -, @, tab, CR) to prevent CSV injection (SEC-13).
 */
export function csvCell(value) {
  let str = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(str)) {
    str = "'" + str;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

export function sanitizeHexColor(color, fallback = '#0A84FF') {
  return /^#[0-9a-fA-F]{6}$/.test(String(color || '')) ? String(color) : fallback;
}

export function isValidSnapshotUrl(url) {
  return /^\/snapshots\/snap_[a-f0-9]+\.(jpg|png|webp)$/i.test(String(url || ''));
}

export function roleToLabel(role) {
  const r = String(role || '').toUpperCase();
  if (r === 'BASE' || r === 'HOST') return 'Laptop utama';
  if (r === 'ROAM') return 'HP untuk survei';
  return 'Perangkat pembanding';
}

export function createUuid() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export { STORAGE_KEYS };
