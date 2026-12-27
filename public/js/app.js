import {
  authState,
  STORAGE_KEYS,
  loadStorage,
  saveStorage,
  bootstrapAuth,
  pairWithCode,
  apiJson,
  fetchWithTimeout,
  updateClockOffset,
  syncedNow,
  OfflineQueue,
  csvCell,
  sanitizeHexColor,
  isValidSnapshotUrl,
  roleToLabel,
  createUuid
} from './api.js';
import { openModal, closeModal, bindModalDismiss, confirmDialog, promptDialog, showToast } from './modals.js';
import { LiveSignalChart, LocationMapCanvas } from './charts.js';
import { SensorController, CameraController, VideoSyncController, WakeLockController } from './sensors.js';

const AeroSignal = window.AeroSignal;
const $ = (id) => document.getElementById(id);

const VIEW_TITLES = {
  overview: 'Ringkasan',
  monitor: 'Monitor',
  survey: 'Survei',
  map: 'Peta',
  devices: 'Perangkat',
  history: 'Riwayat'
};

const state = {
  view: 'overview',
  metric: 'score',
  intervalMs: Number(loadStorage(STORAGE_KEYS.interval, 2000)) || 2000,
  paused: false,
  baseMetrics: null,
  info: null,
  devices: [],
  samples: [],
  deadZones: [],
  winnerSpot: null,
  fleetSurvey: null,
  spots: [],
  sessions: [],
  snapshots: [],
  pairedDevices: [],
  activeSpotLabel: '',
  surveyPaused: false,
  surveyStartedAt: null,
  surveyTimerHandle: null,
  localSurveyActive: false,
  localSurveySamples: [],
  bestSurveyScore: 0,
  bestSurveyPing: Infinity,
  lastAutoSnapAt: 0,
  activeDeadZoneStart: null,
  lastTelemetryTs: 0,
  loopTimer: null,
  loopInFlight: false,
  mapPins: loadStorage('aero2_map_pins', []) || []
};

const tracker = AeroSignal.createSignalTracker(AeroSignal.EMA_ALPHA);
const offlineQueue = new OfflineQueue();
const sensors = new SensorController();
const camera = new CameraController();
const videoSync = new VideoSyncController();
const wakeLock = new WakeLockController();

let liveChart = null;
let mapCanvas = null;

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtTime(ts) {
  if (!ts) return '-';
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

function fmtDate(ts) {
  if (!ts) return '-';
  return new Date(ts).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' });
}

function fmtDuration(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

// ==================== THEME & NAVIGATION ====================
function applyTheme(theme) {
  const t = theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = t;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', t === 'light' ? '#F3F6FA' : '#0B0F17');
  saveStorage(STORAGE_KEYS.theme, t);
  if (liveChart && liveChart.lastRenderArgs) liveChart.render(liveChart.lastRenderArgs);
  if (mapCanvas) mapCanvas.render({ samples: state.samples, deadZones: state.deadZones });
}

function switchView(viewName) {
  if (!VIEW_TITLES[viewName]) return;
  state.view = viewName;
  $('page-title').textContent = VIEW_TITLES[viewName];

  document.querySelectorAll('.view').forEach((el) => {
    const active = el.id === `view-${viewName}`;
    el.hidden = !active;
    el.classList.toggle('active', active);
  });

  document.querySelectorAll('[data-view]').forEach((btn) => {
    const active = btn.dataset.view === viewName;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });

  if (viewName === 'overview' && liveChart) {
    liveChart.render({ samples: state.samples, devices: state.devices, metric: state.metric });
  } else if (viewName === 'map') {
    refreshSpotsAndSnapshots();
    if (mapCanvas) mapCanvas.render({ samples: state.samples, deadZones: state.deadZones });
  } else if (viewName === 'devices') {
    refreshPairedDevices();
  } else if (viewName === 'history') {
    refreshSessions();
  }
}

function bindTabs() {
  const navButtons = Array.from(document.querySelectorAll('[data-view]'));
  navButtons.forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
    btn.addEventListener('keydown', (e) => {
      const group = Array.from(btn.parentElement.querySelectorAll('[role="tab"]'));
      const idx = group.indexOf(btn);
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
        e.preventDefault();
        const next = group[(idx + 1) % group.length];
        next.focus();
        switchView(next.dataset.view);
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
        e.preventDefault();
        const prev = group[(idx - 1 + group.length) % group.length];
        prev.focus();
        switchView(prev.dataset.view);
      }
    });
  });
}

// ==================== RENDERERS ====================
function applyRoleVisibility() {
  document.querySelectorAll('.host-only').forEach((el) => {
    el.hidden = !authState.isHost;
  });
  document.querySelectorAll('.companion-only').forEach((el) => {
    el.hidden = authState.isHost;
  });
  $('sidebar-role-label').textContent = `${authState.deviceName} · ${roleToLabel(authState.role)}`;

  // Warn mobile on non-secure HTTP LAN honestly (F-P2-06)
  const isNonLocalHttp = !window.isSecureContext && location.hostname !== '127.0.0.1' && location.hostname !== 'localhost';
  $('banner-insecure-lan').hidden = !isNonLocalHttp;
}

function renderOverview() {
  const m = state.baseMetrics;
  const myDev = state.devices.find((d) => d.deviceId === authState.deviceId);
  const myLast = myDev && myDev.lastSample;

  let tone = 'neutral';
  let statusText = 'Menunggu data';
  let title = 'Sedang memeriksa kondisi jaringan...';
  let detail = 'Tunggu beberapa detik hingga hasil pengukuran awal tersedia.';
  let tips = ['Tunggu minimal 3 siklus pengukuran agar hasil akurat.'];
  let workloads = null;

  if (authState.isHost && m) {
    tone = m.tier ? m.tier.key : 'neutral';
    statusText = m.tier ? m.tier.label : (m.connected ? 'Terhubung' : 'Terputus');
    if (m.diagnosis) {
      title = m.diagnosis.title;
      detail = m.diagnosis.detail;
      tips = m.diagnosis.tips || tips;
    }
    workloads = m.workloads;

    $('verdict-network').textContent = m.connected
      ? `${m.ssid || 'Wi-Fi Aktif'}${m.band ? ` · ${m.band}` : ''}`
      : 'Wi-Fi tidak tersambung';
    $('sidebar-ssid').textContent = m.connected ? (m.ssid || 'Wi-Fi Aktif') : 'Tidak tersambung';

    $('kpi-primary-label').textContent = 'Sinyal Wi-Fi';
    $('kpi-primary-val').textContent = m.emaDbm !== null && m.emaDbm !== undefined ? `${Math.round(m.emaDbm)} dBm` : 'Tidak tersedia';
    $('kpi-primary-sub').textContent = m.signalPct !== null ? `${m.signalPct}%${m.rssiEstimated ? ' (perkiraan)' : ''}` : 'Tidak tersedia di perangkat ini';

    $('kpi-ping-val').textContent = m.externalPingMs !== null ? `${Math.round(m.externalPingMs)} ms` : '-';
    $('kpi-ping-sub').textContent = `Jitter: ${m.jitterMs ?? 0} ms`;
    $('kpi-score-val').textContent = `${m.stabilityScore ?? 0}/100`;
    $('kpi-drop-sub').textContent = `Gagal: ${m.probeDropPct ?? 0}%`;

    // Pocket overlay mirror
    $('pocket-metric').textContent = m.emaDbm !== null ? `${Math.round(m.emaDbm)} dBm` : `${m.stabilityScore ?? 0}`;
    $('pocket-status').textContent = statusText;
  } else if (myLast) {
    const diag = AeroSignal.diagnoseConnection({
      connected: myLast.connected,
      sampleCount: state.samples.filter((s) => s.deviceId === authState.deviceId).length,
      pingMs: myLast.emaPing ?? myLast.pingMs,
      jitterMs: myLast.jitterMs,
      probeDropPct: myLast.probeDropPct,
      stabilityScore: myLast.stabilityScore,
      isTunnel: authState.viaTunnel
    });
    const tier = AeroSignal.getSignalTier({ connected: myLast.connected, stabilityScore: myLast.stabilityScore });
    tone = tier.key;
    statusText = tier.label;
    title = diag.title;
    detail = diag.detail;
    tips = diag.tips;
    workloads = AeroSignal.evaluateWorkloads({
      connected: myLast.connected,
      sampleCount: state.samples.filter((s) => s.deviceId === authState.deviceId).length,
      pingMs: myLast.emaPing ?? myLast.pingMs,
      jitterMs: myLast.jitterMs,
      probeDropPct: myLast.probeDropPct,
      isTunnel: authState.viaTunnel
    });

    $('verdict-network').textContent = authState.viaTunnel ? 'Terhubung lewat internet (Tunnel)' : 'Terhubung ke Laptop utama (Wi-Fi lokal)';
    $('sidebar-ssid').textContent = authState.viaTunnel ? 'Mode Tunnel' : 'Wi-Fi Lokal';

    $('kpi-primary-label').textContent = authState.viaTunnel ? 'Respon Tunnel' : 'Respon ke Laptop';
    $('kpi-primary-val').textContent = myLast.emaPing !== null ? `${Math.round(myLast.emaPing)} ms` : '-';
    $('kpi-primary-sub').textContent = 'RSSI tidak tersedia di browser HP';
    $('kpi-ping-val').textContent = myLast.pingMs !== null ? `${Math.round(myLast.pingMs)} ms` : '-';
    $('kpi-ping-sub').textContent = `Jitter: ${myLast.jitterMs ?? 0} ms`;
    $('kpi-score-val').textContent = `${myLast.stabilityScore ?? 0}/100`;
    $('kpi-drop-sub').textContent = `Gagal: ${myLast.probeDropPct ?? 0}%`;

    $('pocket-metric').textContent = myLast.emaPing !== null ? `${Math.round(myLast.emaPing)} ms` : '-';
    $('pocket-status').textContent = statusText;
  }

  for (const el of [$('verdict-badge'), $('sidebar-status-badge'), $('topbar-live-pill')]) {
    el.dataset.tone = tone;
    el.textContent = statusText;
  }
  $('verdict-title').textContent = title;
  $('verdict-detail').textContent = detail;
  $('kpi-devices-val').textContent = String(Math.max(1, state.devices.length));
  $('sidebar-dev-count').textContent = String(Math.max(1, state.devices.length));
  $('kpi-winner-sub').textContent = state.winnerSpot
    ? `Terbaik: ${state.winnerSpot.spotLabel}`
    : 'Terbaik: Belum ada';

  // Workload chips
  const wlWrap = $('workload-strip');
  wlWrap.textContent = '';
  if (workloads) {
    const items = [
      ['Gaming', workloads.gaming],
      ['Rapat Video', workloads.videoCall],
      ['Streaming', workloads.streaming],
      ['Browsing', workloads.browsing],
      ['Lokal', workloads.localTransfer]
    ];
    for (const [name, ev] of items) {
      if (!ev) continue;
      const span = document.createElement('span');
      span.className = 'wl-chip';
      span.dataset.status = ev.status;
      span.title = ev.reason;
      span.textContent = `${name}: ${ev.label}`;
      wlWrap.appendChild(span);
    }
  }

  // Tips list
  const tipsEl = $('overview-tips');
  tipsEl.textContent = '';
  for (const t of tips) {
    const li = document.createElement('li');
    li.textContent = t;
    tipsEl.appendChild(li);
  }

  // Technical details drawer
  renderTechSpecs($('tech-details-grid'), m);

  // Chart legend
  const legEl = $('chart-legend');
  legEl.textContent = '';
  for (const d of state.devices) {
    const item = document.createElement('span');
    item.className = 'legend-entry';
    const sw = document.createElement('i');
    sw.className = 'legend-swatch';
    sw.style.background = sanitizeHexColor(d.color);
    item.appendChild(sw);
    item.appendChild(document.createTextNode(`${d.deviceName} (${roleToLabel(d.role)})`));
    legEl.appendChild(item);
  }

  if (liveChart && state.view === 'overview') {
    liveChart.render({ samples: state.samples, devices: state.devices, metric: state.metric });
  }
}

function renderTechSpecs(container, m) {
  if (!container) return;
  container.textContent = '';
  const rows = m
    ? [
        ['SSID', m.ssid || 'Tidak tersedia di perangkat ini'],
        ['BSSID', m.bssid || 'Tidak tersedia di perangkat ini'],
        ['Frekuensi / Kanal', m.band ? `${m.band}${m.channel ? ` · Ch ${m.channel}` : ''}` : 'Tidak tersedia di perangkat ini'],
        ['Standar Wi-Fi', m.wifiStandard || m.radioType || 'Tidak tersedia di perangkat ini'],
        ['Kecepatan Tautan', m.linkSpeedMbps ? `${m.linkSpeedMbps} Mbps` : 'Tidak tersedia di perangkat ini'],
        ['Adapter Aktif', m.adapterName || 'Tidak tersedia di perangkat ini'],
        ['IP Lokal', m.localIp || 'Tidak tersedia di perangkat ini'],
        ['Router (Gateway)', m.gatewayIp ? `${m.gatewayIp}${m.gatewayPingMs !== null ? ` (${m.gatewayPingMs} ms)` : ''}` : 'Tidak tersedia di perangkat ini'],
        ['DNS', Array.isArray(m.dnsServers) && m.dnsServers.length ? m.dnsServers.join(', ') : 'Tidak tersedia di perangkat ini']
      ]
    : [['Status', 'Menunggu data dari laptop utama...']];

  for (const [k, v] of rows) {
    const div = document.createElement('div');
    div.className = 'tech-item';
    const s = document.createElement('span');
    s.textContent = k;
    const b = document.createElement('strong');
    b.className = 'mono';
    b.textContent = v;
    div.appendChild(s);
    div.appendChild(b);
    container.appendChild(div);
  }
}

function renderMonitor() {
  const m = state.baseMetrics;
  $('monitor-updated-at').textContent = `Pembaruan terakhir: ${fmtTime(m ? m.timestamp : Date.now())}`;
  const ps = m && m.pingStats ? m.pingStats : { latest: null, median: null, min: null, max: null };
  $('mon-ping-latest').textContent = ps.latest !== null ? `${Math.round(ps.latest)} ms` : '-';
  $('mon-ping-median').textContent = ps.median !== null ? `${Math.round(ps.median)} ms` : '-';
  $('mon-ping-minmax').textContent = ps.min !== null ? `${Math.round(ps.min)} / ${Math.round(ps.max)} ms` : '-';
  $('mon-jitter-drop').textContent = `${m ? m.jitterMs : 0} ms · ${m ? m.probeDropPct : 0}%`;

  const layersEl = $('layers-grid');
  layersEl.textContent = '';
  const layers = [
    {
      name: '1. Perangkat & Wi-Fi',
      tone: !m || !m.connected ? 'critical' : (m.emaDbm !== null && m.emaDbm < -70 ? 'weak' : 'excellent'),
      badge: !m || !m.connected ? 'Terputus' : (m.emaDbm !== null ? `${Math.round(m.emaDbm)} dBm` : 'Aktif'),
      desc: m && m.connected ? `${m.ssid || 'Wi-Fi'} · ${m.band || '-'} · ${m.linkSpeedMbps ? m.linkSpeedMbps + ' Mbps' : '-'}` : 'Adapter Wi-Fi tidak tersambung.'
    },
    {
      name: '2. Router Lokal (Gateway)',
      tone: !m || m.gatewayPingMs === null ? 'neutral' : (m.gatewayPingMs <= 15 ? 'excellent' : m.gatewayPingMs <= 40 ? 'good' : 'weak'),
      badge: m && m.gatewayPingMs !== null ? `${Math.round(m.gatewayPingMs)} ms` : 'Belum diukur',
      desc: m && m.gatewayIp ? `Gateway ${m.gatewayIp}` : 'Alamat gateway belum terbaca.'
    },
    {
      name: '3. Resolusi DNS',
      tone: !m ? 'neutral' : (!m.dnsOk ? 'critical' : (m.dnsMs !== null && m.dnsMs <= 60 ? 'excellent' : 'good')),
      badge: !m ? '-' : (!m.dnsOk ? 'Gagal' : (m.dnsMs !== null ? `${Math.round(m.dnsMs)} ms` : 'Normal')),
      desc: m && m.dnsServers && m.dnsServers.length ? `Server DNS: ${m.dnsServers[0]}` : 'Menggunakan DNS sistem.'
    },
    {
      name: '4. Jalur Internet',
      tone: !m || !m.externalOk ? 'critical' : (m.externalPingMs <= 60 ? 'excellent' : m.externalPingMs <= 120 ? 'good' : 'weak'),
      badge: m && m.externalPingMs !== null ? `${Math.round(m.externalPingMs)} ms` : 'Tidak terjangkau',
      desc: m && m.externalOk ? 'Koneksi TCP ke target pengujian (1.1.1.1 / 8.8.8.8) merespons.' : 'Target pengujian internet belum merespons.'
    }
  ];

  for (const l of layers) {
    const card = document.createElement('div');
    card.className = 'layer-card';
    card.innerHTML = `<div class="layer-head"><strong>${esc(l.name)}</strong><span class="status-pill" data-tone="${esc(l.tone)}">${esc(l.badge)}</span></div><p class="muted-xs">${esc(l.desc)}</p>`;
    layersEl.appendChild(card);
  }

  renderTechSpecs($('wifi-specs-grid'), m);
}

function renderDevices() {
  const wrap = $('devices-list');
  wrap.textContent = '';
  if (!state.devices.length) {
    wrap.innerHTML = '<p class="muted-sm">Belum ada perangkat yang mengirim data.</p>';
  } else {
    const now = Date.now();
    for (const d of state.devices) {
      const online = now - (d.lastSeen || 0) < 15000;
      const row = document.createElement('div');
      row.className = 'list-row';
      const last = d.lastSample || {};
      const metricText = last.emaDbm !== null && last.emaDbm !== undefined
        ? `${Math.round(last.emaDbm)} dBm`
        : (last.emaPing !== null && last.emaPing !== undefined ? `${Math.round(last.emaPing)} ms` : '-');
      row.innerHTML = `
        <div class="list-main">
          <strong>${esc(d.deviceName)}</strong>
          <span class="muted-xs">${esc(roleToLabel(d.role))} · Terakhir aktif ${esc(fmtTime(d.lastSeen))}</span>
        </div>
        <div class="list-metrics">
          <span class="mono">${esc(metricText)}</span>
          <span class="muted-xs">${esc(d.sampleCount || 0)} sampel</span>
          <span class="status-pill" data-tone="${online ? 'excellent' : 'weak'}">${online ? 'Aktif' : 'Diam'}</span>
        </div>`;
      wrap.appendChild(row);
    }
  }

  const pWrap = $('paired-devices-list');
  if (!pWrap) return;
  pWrap.textContent = '';
  if (!state.pairedDevices.length) {
    pWrap.innerHTML = '<p class="muted-sm">Belum ada HP yang dipasangkan. Klik Hubungkan HP untuk menampilkan QR.</p>';
    return;
  }
  for (const p of state.pairedDevices) {
    const row = document.createElement('div');
    row.className = 'list-row';
    row.innerHTML = `
      <div class="list-main">
        <strong>${esc(p.deviceName)}</strong>
        <span class="muted-xs">${esc(roleToLabel(p.role))} · Dipasangkan ${esc(fmtDate(p.pairedAt))}</span>
      </div>
      <div class="list-actions">
        <button type="button" class="btn btn-danger btn-sm" data-revoke-dev="${esc(p.deviceId)}">Cabut Akses</button>
      </div>`;
    pWrap.appendChild(row);
  }
}

function renderSpots() {
  const wrap = $('spots-container');
  wrap.textContent = '';
  if (!state.spots.length) {
    wrap.innerHTML = '<p class="muted-sm">Belum ada lokasi tersimpan. Tandai lokasi saat survei atau klik Simpan Lokasi Saat Ini.</p>';
    return;
  }
  for (const sp of state.spots) {
    const tier = AeroSignal.getSignalTier({ dbm: sp.dbm, stabilityScore: sp.stabilityScore, connected: true });
    const row = document.createElement('div');
    row.className = 'list-row';
    row.innerHTML = `
      <div class="list-main">
        <strong>${esc(sp.name)}</strong>
        <span class="muted-xs">${esc(sp.deviceName)} · ${esc(fmtDate(sp.updatedAt || sp.createdAt))}</span>
      </div>
      <div class="list-metrics">
        <span class="mono">${sp.dbm !== null && sp.dbm !== undefined ? `${Math.round(sp.dbm)} dBm` : '-'}</span>
        <span class="mono">${sp.pingMs !== null && sp.pingMs !== undefined ? `${Math.round(sp.pingMs)} ms` : '-'}</span>
        <span class="status-pill" data-tone="${esc(tier.key)}">${esc(tier.label)}</span>
      </div>
      <div class="list-actions host-only">
        <button type="button" class="btn btn-secondary btn-sm" data-rename-spot="${esc(sp.id)}" data-current-name="${esc(sp.name)}">Ubah</button>
        <button type="button" class="btn btn-danger btn-sm" data-delete-spot="${esc(sp.id)}">Hapus</button>
      </div>`;
    wrap.appendChild(row);
  }
  applyRoleVisibility();
}

function renderSnapshots() {
  $('snapshots-count-label').textContent = `${state.snapshots.length} foto`;
  const wrap = $('snapshots-gallery');
  wrap.textContent = '';
  if (!state.snapshots.length) {
    wrap.innerHTML = '<p class="muted-sm">Belum ada foto dokumentasi.</p>';
    return;
  }
  for (const sn of state.snapshots) {
    if (!isValidSnapshotUrl(sn.url)) continue;
    const card = document.createElement('div');
    card.className = 'snap-card';
    const img = document.createElement('img');
    img.src = sn.url;
    img.alt = sn.spotLabel || sn.reason || 'Foto survei';
    img.loading = 'lazy';
    const meta = document.createElement('div');
    meta.className = 'snap-meta';
    meta.innerHTML = `
      <strong>${esc(sn.spotLabel || sn.reason)}</strong>
      <span class="muted-xs">${esc(sn.deviceName)} · ${esc(fmtTime(sn.timestamp))}</span>
      <button type="button" class="btn btn-danger btn-sm host-only" data-delete-snap="${esc(sn.id)}">Hapus</button>`;
    card.appendChild(img);
    card.appendChild(meta);
    wrap.appendChild(card);
  }
  applyRoleVisibility();
}

function renderSessions() {
  const query = ($('history-search').value || '').trim().toLowerCase();
  const sortBy = $('history-sort').value;
  let list = state.sessions.slice();
  if (query) {
    list = list.filter((s) => String(s.title || '').toLowerCase().includes(query));
  }
  if (sortBy === 'oldest') list.sort((a, b) => (a.endedAt || 0) - (b.endedAt || 0));
  else if (sortBy === 'samples') list.sort((a, b) => ((b.summary && b.summary.totalSamples) || 0) - ((a.summary && a.summary.totalSamples) || 0));
  else list.sort((a, b) => (b.endedAt || 0) - (a.endedAt || 0));

  const wrap = $('sessions-list');
  wrap.textContent = '';
  if (!list.length) {
    wrap.innerHTML = '<p class="muted-sm">Belum ada riwayat survei tersimpan.</p>';
  } else {
    for (const s of list) {
      const sum = s.summary || {};
      const best = sum.top3Best && sum.top3Best[0] ? sum.top3Best[0].spotLabel : '-';
      const row = document.createElement('div');
      row.className = 'list-row';
      row.innerHTML = `
        <div class="list-main">
          <strong>${esc(s.title)}${s.isFleet ? ' · Multi-Perangkat' : ''}</strong>
          <span class="muted-xs">${esc(fmtDate(s.endedAt || s.createdAt))} · Durasi ${esc(fmtDuration(sum.durationSec || 0))} · ${esc(sum.totalSamples || 0)} sampel · Terbaik: ${esc(best)}</span>
        </div>
        <div class="list-actions">
          <button type="button" class="btn btn-secondary btn-sm" data-open-sess="${esc(s.id)}">Detail</button>
          <button type="button" class="btn btn-ghost btn-sm host-only" data-rename-sess="${esc(s.id)}" data-current-title="${esc(s.title)}">Ubah Nama</button>
          <button type="button" class="btn btn-danger btn-sm host-only" data-delete-sess="${esc(s.id)}">Hapus</button>
        </div>`;
      wrap.appendChild(row);
    }
  }

  // Populate compare dropdowns
  for (const selId of ['compare-a', 'compare-b']) {
    const sel = $(selId);
    const prev = sel.value;
    sel.textContent = '';
    for (const s of state.sessions) {
      const opt = document.createElement('option');
      opt.value = s.id;
      opt.textContent = `${s.title} (${fmtDate(s.endedAt || s.createdAt)})`;
      sel.appendChild(opt);
    }
    if (prev && state.sessions.some((s) => s.id === prev)) sel.value = prev;
  }
  if (state.sessions.length >= 2 && $('compare-a').value === $('compare-b').value) {
    $('compare-a').selectedIndex = 1;
    $('compare-b').selectedIndex = 0;
  }
  applyRoleVisibility();
}

function openSessionDetail(sessionId) {
  const s = state.sessions.find((x) => x.id === sessionId);
  if (!s) return;
  const sum = s.summary || {};
  $('session-detail-title').textContent = s.title;
  $('session-detail-meta').textContent = `${fmtDate(s.startedAt)} — ${fmtDuration(sum.durationSec || 0)} · ${sum.totalSamples || 0} sampel · ${sum.deadZoneCount || 0} kali area tanpa koneksi`;
  $('session-detail-rec').textContent = sum.recommendation || 'Belum cukup data.';

  const tlWrap = $('session-detail-timeline');
  tlWrap.textContent = '';
  const insights = (sum.timeline && sum.timeline.plainInsights) || [];
  for (const ins of insights) {
    const p = document.createElement('p');
    p.className = 'muted-sm';
    p.textContent = `• ${ins}`;
    tlWrap.appendChild(p);
  }

  const segWrap = $('session-detail-segments');
  segWrap.textContent = '';
  const segs = sum.segments || [];
  for (const seg of segs.slice(0, 20)) {
    const row = document.createElement('div');
    row.className = 'list-row';
    row.innerHTML = `
      <div class="list-main">
        <strong>${esc(seg.name)}</strong>
        <span class="muted-xs">${esc(seg.deviceName || '')} · ${esc(fmtTime(seg.startedAt))} (${esc(fmtDuration(seg.durationSec))}) · Skor ${esc(seg.avgScore)}</span>
      </div>
      <div class="list-actions host-only">
        <button type="button" class="btn btn-secondary btn-sm" data-rename-seg="${esc(seg.id)}" data-sess-id="${esc(s.id)}" data-dev-id="${esc(seg.deviceId || '')}" data-current-name="${esc(seg.name)}">Beri Nama Lokasi</button>
      </div>`;
    segWrap.appendChild(row);
  }
  $('session-detail-card').hidden = false;
  applyRoleVisibility();
}

function updateSurveyUi() {
  const active = Boolean((state.fleetSurvey && state.fleetSurvey.active) || state.localSurveyActive);
  $('btn-survey-start').hidden = active;
  $('btn-survey-pause').hidden = !active;
  $('btn-survey-stop').hidden = !active;
  $('btn-survey-stop').textContent = authState.isHost ? 'Selesai untuk semua' : 'Selesai survei';
  $('btn-survey-pause').textContent = state.surveyPaused ? 'Lanjutkan' : 'Jeda';
  $('survey-state-desc').textContent = active
    ? (state.surveyPaused ? 'Survei sedang dijeda.' : 'Survei aktif — berjalan ke lokasi lalu ketuk tombol ruangan.')
    : 'Berjalan ke beberapa ruangan untuk menemukan sinyal paling stabil.';
  $('active-spot-text').textContent = state.activeSpotLabel || 'Belum ditandai';
  $('pocket-spot').textContent = `Lokasi: ${state.activeSpotLabel || 'Belum ditandai'}`;

  if (active && !state.surveyTimerHandle) {
    state.surveyStartedAt = (state.fleetSurvey && state.fleetSurvey.startedAt) || state.surveyStartedAt || Date.now();
    state.surveyTimerHandle = setInterval(() => {
      if (!state.surveyPaused) {
        $('survey-timer').textContent = fmtDuration((Date.now() - state.surveyStartedAt) / 1000);
      }
    }, 1000);
  } else if (!active && state.surveyTimerHandle) {
    clearInterval(state.surveyTimerHandle);
    state.surveyTimerHandle = null;
    $('survey-timer').textContent = '00:00';
  }
}

function updateQueueIndicator() {
  const pill = $('offline-queue-pill');
  if (offlineQueue.length > 0) {
    pill.hidden = false;
    pill.textContent = `Mengirim data yang tertunda (${offlineQueue.length})`;
  } else {
    pill.hidden = true;
  }
}

// ==================== SERIALIZED SAMPLING LOOP (ZERO OVERLAP!) ====================
async function pollCycle() {
  if (state.paused || state.loopInFlight || !authState.authenticated) return;
  state.loopInFlight = true;

  try {
    // 1. Companion phones measure real HTTP RTT to Laptop Hub & ingest ONLY their own deviceId (fixes duplicate Laptop-Base!)
    if (!authState.isHost && !state.surveyPaused) {
      const t0 = performance.now();
      let pingMs = null;
      let connected = false;
      try {
        const res = await fetchWithTimeout('/api/ping', { cache: 'no-store' }, 3000);
        if (res.ok) {
          const j = await res.json();
          pingMs = Math.max(1, Math.round(performance.now() - t0));
          authState.viaTunnel = Boolean(j.viaTunnel);
          updateClockOffset(j.ts, pingMs);
          connected = true;
        }
      } catch (_) {
        connected = false;
      }

      const now = syncedNow();
      const processed = tracker.push({ connected, dbm: null, pingMs });
      const sen = sensors.getSnapshot();
      const activeSurveyId = state.fleetSurvey && state.fleetSurvey.active ? state.fleetSurvey.surveyId : null;

      if (!connected && !state.activeDeadZoneStart) {
        state.activeDeadZoneStart = now;
      } else if (connected && state.activeDeadZoneStart) {
        offlineQueue.enqueueDeadZone({
          id: `dz:${authState.deviceId}:${state.activeDeadZoneStart}`,
          deviceId: authState.deviceId,
          deviceName: authState.deviceName,
          surveyId: activeSurveyId,
          startedAt: state.activeDeadZoneStart,
          endedAt: now,
          durationMs: Math.max(0, now - state.activeDeadZoneStart),
          spotLabel: state.activeSpotLabel,
          reason: 'Koneksi ke laptop utama terputus'
        });
        state.activeDeadZoneStart = null;
      }

      const sample = {
        sampleId: `${authState.deviceId}:${createUuid().slice(0, 8)}`,
        deviceId: authState.deviceId,
        deviceName: authState.deviceName,
        role: authState.role,
        timestamp: now,
        connected,
        pingMs,
        emaPing: processed.emaPing,
        jitterMs: processed.jitterMs,
        probeDropPct: processed.probeDropPct,
        stabilityScore: processed.stabilityScore,
        spotLabel: state.activeSpotLabel,
        surveyId: activeSurveyId,
        steps: sen.steps,
        distanceM: sen.distanceM,
        headingDeg: sen.headingDeg,
        posX: sen.posX,
        posY: sen.posY,
        lat: sen.lat,
        lng: sen.lng,
        gpsAccuracyM: sen.gpsAccuracyM,
        motionState: sen.motionState,
        source: authState.viaTunnel ? 'tunnel-http' : 'lan-http'
      };

      if (state.localSurveyActive || activeSurveyId) {
        state.localSurveySamples.push(sample);
        $('survey-samples-count').textContent = String(state.localSurveySamples.length);
        maybeAutoSnapshot(sample);
      }

      offlineQueue.enqueueSample(sample);
      updateQueueIndicator();
      if (connected) {
        await offlineQueue.flush();
        updateQueueIndicator();
      }
    }

    // 2. Fetch latest base metrics & lightweight incremental telemetry
    const [baseRes, telRes] = await Promise.all([
      apiJson('/api/base-metrics').catch(() => null),
      apiJson(`/api/telemetry?limit=240${state.lastTelemetryTs ? `&since=${state.lastTelemetryTs}` : ''}`).catch(() => null)
    ]);

    if (baseRes) state.baseMetrics = baseRes;
    if (telRes) {
      updateClockOffset(telRes.serverTime, 0);
      state.devices = telRes.devices || [];
      if (Array.isArray(telRes.samples) && telRes.samples.length) {
        const seen = new Set(state.samples.map((x) => x.sampleId));
        for (const s of telRes.samples) {
          if (!seen.has(s.sampleId)) {
            state.samples.push(s);
            seen.add(s.sampleId);
          }
          if (s.timestamp > state.lastTelemetryTs) state.lastTelemetryTs = s.timestamp;
        }
        if (state.samples.length > 400) state.samples.splice(0, state.samples.length - 400);
      }
      state.deadZones = telRes.deadZones || [];
      state.winnerSpot = telRes.winnerSpot || null;
      state.fleetSurvey = telRes.fleetSurvey || null;

      if (authState.isHost && state.fleetSurvey && state.fleetSurvey.active) {
        const cnt = state.samples.filter((s) => s.surveyId === state.fleetSurvey.surveyId).length;
        $('survey-samples-count').textContent = String(cnt);
      }
    }

    renderOverview();
    if (state.view === 'monitor') renderMonitor();
    if (state.view === 'devices') renderDevices();
    if (state.view === 'map' && mapCanvas) mapCanvas.render({ samples: state.samples, deadZones: state.deadZones });
    updateSurveyUi();

    // Update motion stats text if active
    if (sensors.motionActive) {
      const sn = sensors.getSnapshot();
      $('motion-stats').textContent = `Langkah: ${sn.steps ?? 0} · Perkiraan jarak: ${sn.distanceM ?? 0} m · Arah: ${AeroSignal.headingToCardinal(sn.headingDeg)}`;
    }
  } finally {
    state.loopInFlight = false;
    scheduleNextPoll();
  }
}

function scheduleNextPoll() {
  if (state.loopTimer) clearTimeout(state.loopTimer);
  if (state.paused || !authState.authenticated) return;
  const delay = document.hidden ? Math.max(state.intervalMs, 10000) : state.intervalMs;
  state.loopTimer = setTimeout(pollCycle, delay);
}

async function maybeAutoSnapshot(sample) {
  if (!camera.active || !$('chk-auto-snap').checked) return;
  const now = Date.now();
  if (now - state.lastAutoSnapAt < 12000) return;

  let reason = null;
  if (sample.stabilityScore > state.bestSurveyScore + 8) {
    state.bestSurveyScore = sample.stabilityScore;
    reason = 'Koneksi Terbaik';
  } else if (sample.connected === false) {
    reason = 'Area Tanpa Koneksi';
  }
  if (!reason) return;
  const dataUrl = camera.captureJpeg();
  if (!dataUrl) return;
  state.lastAutoSnapAt = now;
  try {
    await apiJson('/api/snapshots', {
      method: 'POST',
      body: {
        imageDataUrl: dataUrl,
        timestamp: sample.timestamp,
        reason,
        spotLabel: sample.spotLabel,
        stabilityScore: sample.stabilityScore,
        emaPing: sample.emaPing,
        source: 'camera'
      }
    });
  } catch (_) {}
}

// ==================== API ACTIONS ====================
async function refreshInfo() {
  try {
    const info = await apiJson('/api/info');
    state.info = info;
    $('sidebar-version').textContent = `v${info.version}`;
    $('about-version').textContent = `v${info.version}`;
    $('banner-tunnel').hidden = !info.tunnelActive;

    if (authState.isHost) {
      if (info.qrDataUrl) $('qr-img').src = info.qrDataUrl;
      $('pair-code-display').textContent = info.pairCode || '-';
      $('pair-url-input').value = info.primaryUrl || '';
      $('btn-toggle-lan').textContent = info.lanModeEnabled ? 'Matikan LAN' : 'Aktifkan LAN';
      $('btn-toggle-tunnel').textContent = info.tunnelActive ? 'Matikan' : 'Aktifkan';
      $('btn-toggle-tunnel').disabled = !info.tunnelAvailable && !info.tunnelActive;
    }
  } catch (_) {}
}

async function refreshSpotsAndSnapshots() {
  try {
    const [spRes, snRes] = await Promise.all([
      apiJson('/api/spots'),
      apiJson('/api/snapshots')
    ]);
    state.spots = spRes.spots || [];
    state.snapshots = snRes.snapshots || [];
    renderSpots();
    renderSnapshots();
  } catch (_) {}
}

async function refreshSessions() {
  try {
    const res = await apiJson('/api/sessions');
    state.sessions = res.sessions || [];
    renderSessions();
  } catch (_) {}
}

async function refreshPairedDevices() {
  if (!authState.isHost) {
    renderDevices();
    return;
  }
  try {
    const res = await apiJson('/api/pairing/devices');
    state.pairedDevices = res.pairedDevices || [];
  } catch (_) {}
  renderDevices();
}

async function openPairModal() {
  await refreshInfo();
  openModal($('pair-modal'));
}

async function toggleTunnel() {
  if (!state.info) await refreshInfo();
  if (state.info && state.info.tunnelActive) {
    await apiJson('/api/tunnel/stop', { method: 'POST', body: {} });
    showToast('Koneksi lewat internet dimatikan.');
    await refreshInfo();
    return;
  }

  const ok = await confirmDialog({
    title: 'Aktifkan Hubungkan lewat Internet?',
    message: 'Koneksi HP akan melewati internet (Cloudflare Tunnel) selama maksimal 30 menit. Hanya perangkat dengan kode pairing yang dapat masuk. Lanjutkan?',
    confirmText: 'Ya, Aktifkan'
  });
  if (!ok) return;

  const btn = $('btn-toggle-tunnel');
  btn.disabled = true;
  btn.textContent = 'Menghubungkan...';
  try {
    await apiJson('/api/tunnel/start', { method: 'POST', body: { consent: true } }, 25000);
    showToast('Koneksi lewat internet aktif. Pindai QR baru di HP.');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
    await refreshInfo();
  }
}

async function runSpeedTest() {
  const btn = $('btn-run-speedtest');
  btn.disabled = true;
  btn.textContent = 'Menguji...';
  $('speed-down-val').textContent = 'Mengukur...';
  $('speed-up-val').textContent = 'Menunggu...';
  try {
    const t0 = performance.now();
    const downRes = await fetchWithTimeout('/api/speedtest/download', { cache: 'no-store' }, 10000);
    const buf = await downRes.arrayBuffer();
    const downSec = Math.max(0.005, (performance.now() - t0) / 1000);
    const downMbps = ((buf.byteLength * 8) / downSec / 1e6).toFixed(1);
    $('speed-down-val').textContent = `${downMbps} Mbps`;

    $('speed-up-val').textContent = 'Mengukur...';
    const payload = new Uint8Array(256 * 1024);
    const t1 = performance.now();
    await fetchWithTimeout('/api/speedtest/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: payload
    }, 10000);
    const upSec = Math.max(0.005, (performance.now() - t1) / 1000);
    const upMbps = ((payload.byteLength * 8) / upSec / 1e6).toFixed(1);
    $('speed-up-val').textContent = `${upMbps} Mbps`;
    showToast(`Kecepatan Wi-Fi lokal: Unduh ${downMbps} Mbps, Unggah ${upMbps} Mbps.`);
  } catch (err) {
    $('speed-down-val').textContent = 'Gagal';
    $('speed-up-val').textContent = 'Gagal';
    showToast(`Uji kecepatan gagal: ${err.message}`, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Uji Sekarang';
  }
}

function downloadFile(filename, content, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ==================== EVENT BINDING ====================
function bindEvents() {
  bindTabs();
  bindModalDismiss($('pair-modal'));
  bindModalDismiss($('settings-modal'));
  bindModalDismiss($('about-modal'));

  // Theme toggles
  const toggleTheme = () => applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
  $('btn-theme-toggle').addEventListener('click', toggleTheme);
  $('btn-settings-theme').addEventListener('click', toggleTheme);

  // Modals
  $('btn-open-settings').addEventListener('click', () => openModal($('settings-modal')));
  $('btn-mobile-settings').addEventListener('click', () => openModal($('settings-modal')));
  $('btn-open-about').addEventListener('click', () => openModal($('about-modal')));

  for (const id of ['btn-sidebar-pair', 'btn-topbar-pair', 'btn-quick-pair', 'btn-devices-add']) {
    $(id).addEventListener('click', openPairModal);
  }

  $('btn-quick-survey').addEventListener('click', () => switchView('survey'));
  $('btn-quick-history').addEventListener('click', () => switchView('history'));

  // Immediate check
  const checkNow = async () => {
    try {
      const res = await apiJson('/api/check-now', { method: 'POST', body: {} }, 8000);
      if (res.metrics) state.baseMetrics = res.metrics;
      renderOverview();
      if (state.view === 'monitor') renderMonitor();
      showToast('Pemeriksaan jaringan selesai.');
    } catch (err) {
      showToast(err.message, 'error');
    }
  };
  $('btn-topbar-check').addEventListener('click', checkNow);
  $('btn-quick-check').addEventListener('click', checkNow);
  $('btn-diag-recheck').addEventListener('click', checkNow);

  // Technical drawer toggle
  $('btn-toggle-tech').addEventListener('click', () => {
    const drawer = $('tech-drawer');
    const open = drawer.hidden;
    drawer.hidden = !open;
    $('btn-toggle-tech').setAttribute('aria-expanded', open ? 'true' : 'false');
  });

  // Metric switch & pause/resume
  document.querySelectorAll('[data-metric]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.metric = btn.dataset.metric;
      document.querySelectorAll('[data-metric]').forEach((b) => b.classList.toggle('active', b === btn));
      if (liveChart) liveChart.render({ samples: state.samples, devices: state.devices, metric: state.metric });
    });
  });

  const togglePause = async () => {
    state.paused = !state.paused;
    $('btn-pause-live').textContent = state.paused ? 'Lanjutkan' : 'Jeda';
    $('btn-monitor-pause').textContent = state.paused ? 'Lanjutkan' : 'Jeda';
    if (authState.isHost) {
      apiJson('/api/monitoring/control', { method: 'POST', body: { paused: state.paused } }).catch(() => {});
    }
    if (!state.paused) pollCycle();
  };
  $('btn-pause-live').addEventListener('click', togglePause);
  $('btn-monitor-pause').addEventListener('click', togglePause);

  $('select-interval').value = String(state.intervalMs);
  $('select-interval').addEventListener('change', (e) => {
    state.intervalMs = Number(e.target.value) || 2000;
    saveStorage(STORAGE_KEYS.interval, state.intervalMs);
    if (authState.isHost) {
      apiJson('/api/monitoring/control', { method: 'POST', body: { intervalMs: state.intervalMs } }).catch(() => {});
    }
    scheduleNextPoll();
  });

  $('btn-run-speedtest').addEventListener('click', runSpeedTest);

  // Pairing controls
  $('btn-toggle-lan').addEventListener('click', async () => {
    const next = !(state.info && state.info.lanModeEnabled);
    try {
      await apiJson('/api/network/lan-mode', { method: 'POST', body: { enabled: next } });
      showToast(next ? 'Mode Wi-Fi lokal aktif.' : 'Mode Wi-Fi lokal dimatikan.');
      await refreshInfo();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  $('btn-toggle-tunnel').addEventListener('click', toggleTunnel);
  $('btn-banner-stop-tunnel').addEventListener('click', toggleTunnel);

  $('btn-copy-pair-url').addEventListener('click', async () => {
    const val = $('pair-url-input').value;
    try {
      await navigator.clipboard.writeText(val);
      showToast('Alamat pairing disalin.');
    } catch (_) {
      $('pair-url-input').select();
      showToast('Salin alamat dari kotak teks.');
    }
  });

  $('btn-rotate-pair').addEventListener('click', async () => {
    try {
      await apiJson('/api/pairing/rotate', { method: 'POST', body: {} });
      await refreshInfo();
      showToast('Kode pairing baru dibuat.');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Survey controls (reset bestSurveyScore cleanly — fixes QA-17!)
  $('btn-survey-start').addEventListener('click', async () => {
    state.bestSurveyScore = 0;
    state.bestSurveyPing = Infinity;
    state.lastAutoSnapAt = 0;
    state.surveyPaused = false;
    state.localSurveySamples = [];
    sensors.resetWalk();
    await wakeLock.acquire();

    const title = ($('survey-title-input').value || '').trim();
    if (authState.isHost) {
      try {
        const res = await apiJson('/api/fleet-survey/start', { method: 'POST', body: { title } });
        state.fleetSurvey = res.fleetSurvey;
        state.surveyStartedAt = res.fleetSurvey.startedAt;
        showToast('Survei dimulai untuk semua perangkat terhubung.');
      } catch (err) {
        showToast(err.message, 'error');
      }
    } else {
      state.localSurveyActive = true;
      state.surveyStartedAt = Date.now();
      showToast('Survei lokal dimulai.');
    }
    updateSurveyUi();
  });

  $('btn-survey-pause').addEventListener('click', () => {
    state.surveyPaused = !state.surveyPaused;
    updateSurveyUi();
  });

  $('btn-survey-stop').addEventListener('click', async () => {
    await wakeLock.release();
    sensors.stopAll();
    camera.stop();
    $('camera-preview-wrap').hidden = true;
    $('btn-snap-now').hidden = true;
    $('btn-toggle-camera').textContent = 'Nyalakan Kamera';
    $('btn-toggle-motion').textContent = 'Aktifkan';
    $('btn-toggle-gps').textContent = 'Aktifkan GPS';

    if (authState.isHost) {
      try {
        const res = await apiJson('/api/fleet-survey/stop', { method: 'POST', body: {} });
        state.fleetSurvey = res.fleetSurvey;
        showToast('Survei selesai dan tersimpan di Riwayat.');
        await refreshSessions();
        switchView('history');
      } catch (err) {
        showToast(err.message, 'error');
      }
    } else {
      state.localSurveyActive = false;
      await offlineQueue.flush();
      updateQueueIndicator();
      showToast('Survei selesai. Data disinkronkan ke laptop utama.');
    }
    updateSurveyUi();
  });

  // Location chips (both Survey & Pocket Mode)
  const setSpotLabel = (label) => {
    state.activeSpotLabel = String(label || '').trim();
    document.querySelectorAll('#spot-chips .chip').forEach((c) => {
      c.classList.toggle('active', c.dataset.spot === state.activeSpotLabel);
    });
    updateSurveyUi();
    showToast(`Lokasi ditandai: ${state.activeSpotLabel}`);
  };
  document.querySelectorAll('#spot-chips .chip, #pocket-chips .pocket-chip').forEach((btn) => {
    btn.addEventListener('click', () => setSpotLabel(btn.dataset.spot));
  });

  $('custom-spot-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const val = ($('custom-spot-input').value || '').trim();
    if (!val) return;
    setSpotLabel(val);
    $('custom-spot-input').value = '';
  });

  const saveCurrentSpot = async () => {
    let name = state.activeSpotLabel;
    if (!name) {
      name = await promptDialog({
        title: 'Simpan Titik Lokasi',
        message: 'Beri nama lokasi pengukuran saat ini:',
        placeholder: 'Mis. Ruang Tamu'
      });
    }
    if (!name) return;
    const m = state.baseMetrics;
    const myLast = (state.devices.find((d) => d.deviceId === authState.deviceId) || {}).lastSample;
    try {
      await apiJson('/api/spots', {
        method: 'POST',
        body: {
          name,
          deviceName: authState.deviceName,
          role: authState.role,
          dbm: authState.isHost && m ? m.emaDbm : null,
          pingMs: authState.isHost && m ? m.externalPingMs : (myLast ? myLast.emaPing : null),
          jitterMs: authState.isHost && m ? m.jitterMs : (myLast ? myLast.jitterMs : 0),
          stabilityScore: authState.isHost && m ? m.stabilityScore : (myLast ? myLast.stabilityScore : 0),
          band: authState.isHost && m ? m.band : null
        }
      });
      showToast(`Titik "${name}" disimpan.`);
      if (state.view === 'map') refreshSpotsAndSnapshots();
    } catch (err) {
      showToast(err.message, 'error');
    }
  };
  $('btn-save-current-spot').addEventListener('click', saveCurrentSpot);
  $('btn-map-save-spot').addEventListener('click', saveCurrentSpot);

  // Pocket Mode
  $('btn-pocket-mode').addEventListener('click', () => openModal($('pocket-overlay')));
  $('btn-exit-pocket').addEventListener('click', () => closeModal($('pocket-overlay')));

  // Opt-in Sensors & Camera with clean stop/teardown
  $('btn-toggle-motion').addEventListener('click', async () => {
    if (sensors.motionActive) {
      sensors.stopMotion();
      $('btn-toggle-motion').textContent = 'Aktifkan';
      showToast('Sensor langkah dimatikan.');
      return;
    }
    const res = await sensors.startMotion();
    if (!res.ok) return showToast(res.error, 'error');
    $('btn-toggle-motion').textContent = 'Matikan';
    showToast('Sensor langkah & kompas aktif.');
  });

  $('btn-toggle-gps').addEventListener('click', () => {
    if (sensors.gpsActive) {
      sensors.stopGps();
      $('btn-toggle-gps').textContent = 'Aktifkan GPS';
      $('gps-stats').textContent = 'GPS tidak aktif';
      showToast('GPS dimatikan.');
      return;
    }
    const res = sensors.startGps((sn) => {
      $('gps-stats').textContent = sn.lat !== null ? `${sn.lat}, ${sn.lng} (±${sn.gpsAccuracyM} m)` : 'Mencari koordinat...';
    });
    if (!res.ok) return showToast(res.error, 'error');
    $('btn-toggle-gps').textContent = 'Matikan GPS';
    $('gps-stats').textContent = 'Mencari koordinat...';
  });

  $('btn-toggle-camera').addEventListener('click', async () => {
    if (camera.active) {
      camera.stop();
      $('camera-preview-wrap').hidden = true;
      $('btn-snap-now').hidden = true;
      $('btn-toggle-camera').textContent = 'Nyalakan Kamera';
      return;
    }
    const res = await camera.start($('camera-video'));
    if (!res.ok) return showToast(res.error, 'error');
    $('camera-preview-wrap').hidden = false;
    $('btn-snap-now').hidden = false;
    $('btn-toggle-camera').textContent = 'Matikan Kamera';
  });

  $('btn-snap-now').addEventListener('click', async () => {
    const dataUrl = camera.captureJpeg();
    if (!dataUrl) return;
    try {
      await apiJson('/api/snapshots', {
        method: 'POST',
        body: {
          imageDataUrl: dataUrl,
          timestamp: syncedNow(),
          reason: 'Foto Manual',
          spotLabel: state.activeSpotLabel,
          source: 'camera'
        }
      });
      showToast('Foto disimpan lokal.');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Floorplan & Video Sync
  $('floorplan-input').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      if (mapCanvas) {
        mapCanvas.setFloorplanImage(img);
        mapCanvas.render({ samples: state.samples, deadZones: state.deadZones });
      }
      showToast('Denah dimuat lokal. Klik area denah untuk menempatkan titik pengukuran.');
    };
    img.src = url;
  });

  $('btn-clear-pins').addEventListener('click', () => {
    state.mapPins = [];
    saveStorage('aero2_map_pins', []);
    if (mapCanvas) {
      mapCanvas.setPins([]);
      mapCanvas.render({ samples: state.samples, deadZones: state.deadZones });
    }
  });

  $('video-sync-input').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    await videoSync.loadFile(file, $('video-sync-player'));
    $('video-sync-wrap').hidden = false;
  });

  $('btn-crop-video-frame').addEventListener('click', async () => {
    const dataUrl = videoSync.captureFrame();
    if (!dataUrl) return showToast('Video belum siap.', 'error');
    const spotLabel = ($('video-frame-label').value || '').trim();
    try {
      await apiJson('/api/snapshots', {
        method: 'POST',
        body: {
          imageDataUrl: dataUrl,
          timestamp: syncedNow(),
          reason: 'Simpan dari Video',
          spotLabel,
          source: 'video-crop'
        }
      });
      $('video-frame-label').value = '';
      showToast('Gambar dari video disimpan.');
      refreshSpotsAndSnapshots();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // History actions
  $('history-search').addEventListener('input', renderSessions);
  $('history-sort').addEventListener('change', renderSessions);
  $('btn-close-session-detail').addEventListener('click', () => { $('session-detail-card').hidden = true; });

  $('btn-combine-live').addEventListener('click', async () => {
    try {
      await apiJson('/api/sessions/combine-live', { method: 'POST', body: { save: true } });
      showToast('Hasil semua perangkat berhasil digabungkan.');
      await refreshSessions();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  $('btn-export-csv').addEventListener('click', () => {
    const header = ['Waktu', 'Perangkat', 'Peran', 'Lokasi', 'Sinyal dBm', 'Ping ms', 'Jitter ms', 'Kegagalan %', 'Stabilitas'];
    const lines = [header.map(csvCell).join(',')];
    for (const s of state.samples) {
      lines.push([
        new Date(s.timestamp).toISOString(),
        s.deviceName,
        roleToLabel(s.role),
        s.spotLabel || '',
        s.emaDbm ?? s.dbm ?? '',
        s.emaPing ?? s.pingMs ?? '',
        s.jitterMs ?? 0,
        s.probeDropPct ?? 0,
        s.stabilityScore ?? 0
      ].map(csvCell).join(','));
    }
    downloadFile(`aero-network-${Date.now()}.csv`, lines.join('\r\n'), 'text/csv;charset=utf-8');
  });

  $('btn-export-json').addEventListener('click', () => {
    const payload = {
      version: state.info ? state.info.version : '2.0.0',
      exportedAt: Date.now(),
      devices: state.devices,
      samples: state.samples,
      deadZones: state.deadZones,
      spots: state.spots
    };
    downloadFile(`aero-network-${Date.now()}.json`, JSON.stringify(payload, null, 2), 'application/json');
  });

  $('btn-run-compare').addEventListener('click', async () => {
    const a = $('compare-a').value;
    const b = $('compare-b').value;
    if (!a || !b || a === b) return showToast('Pilih dua sesi yang berbeda.', 'error');
    try {
      const res = await apiJson(`/api/sessions/compare?a=${encodeURIComponent(a)}&b=${encodeURIComponent(b)}`);
      const c = res.comparison;
      const box = $('compare-result');
      box.textContent = '';
      for (const w of c.warnings || []) {
        const p = document.createElement('p');
        p.className = 'form-error';
        p.textContent = `Peringatan: ${w}`;
        box.appendChild(p);
      }
      for (const h of c.highlights || []) {
        const p = document.createElement('p');
        p.className = 'muted-sm';
        p.textContent = `• ${h}`;
        box.appendChild(p);
      }
      box.hidden = false;
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Delegated list click actions (zero native prompt/confirm!)
  document.addEventListener('click', async (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;

    if (btn.dataset.revokeDev) {
      const ok = await confirmDialog({
        title: 'Cabut Akses Perangkat?',
        message: 'Perangkat ini tidak akan bisa mengirim atau melihat data lagi sampai dipasangkan ulang.',
        confirmText: 'Cabut Akses',
        danger: true
      });
      if (!ok) return;
      await apiJson(`/api/pairing/devices/${encodeURIComponent(btn.dataset.revokeDev)}`, { method: 'DELETE' });
      showToast('Akses perangkat dicabut.');
      refreshPairedDevices();
    } else if (btn.dataset.renameSpot) {
      const name = await promptDialog({ title: 'Ubah Nama Lokasi', defaultValue: btn.dataset.currentName });
      if (!name) return;
      await apiJson(`/api/spots/${encodeURIComponent(btn.dataset.renameSpot)}`, { method: 'PATCH', body: { name } });
      refreshSpotsAndSnapshots();
    } else if (btn.dataset.deleteSpot) {
      const ok = await confirmDialog({ title: 'Hapus Lokasi?', message: 'Titik lokasi ini akan dihapus permanen.', confirmText: 'Hapus', danger: true });
      if (!ok) return;
      await apiJson(`/api/spots/${encodeURIComponent(btn.dataset.deleteSpot)}`, { method: 'DELETE' });
      refreshSpotsAndSnapshots();
    } else if (btn.dataset.deleteSnap) {
      const ok = await confirmDialog({ title: 'Hapus Foto?', message: 'File foto akan dihapus dari penyimpanan lokal.', confirmText: 'Hapus', danger: true });
      if (!ok) return;
      await apiJson(`/api/snapshots/${encodeURIComponent(btn.dataset.deleteSnap)}`, { method: 'DELETE' });
      refreshSpotsAndSnapshots();
    } else if (btn.dataset.openSess) {
      openSessionDetail(btn.dataset.openSess);
    } else if (btn.dataset.renameSess) {
      const title = await promptDialog({ title: 'Ubah Nama Sesi', defaultValue: btn.dataset.currentTitle });
      if (!title) return;
      await apiJson(`/api/sessions/${encodeURIComponent(btn.dataset.renameSess)}`, { method: 'PATCH', body: { title } });
      refreshSessions();
    } else if (btn.dataset.deleteSess) {
      const ok = await confirmDialog({ title: 'Hapus Sesi Survei?', message: 'Riwayat survei ini akan dihapus permanen.', confirmText: 'Hapus', danger: true });
      if (!ok) return;
      await apiJson(`/api/sessions/${encodeURIComponent(btn.dataset.deleteSess)}`, { method: 'DELETE' });
      $('session-detail-card').hidden = true;
      refreshSessions();
    } else if (btn.dataset.renameSeg) {
      const name = await promptDialog({ title: 'Beri Nama Lokasi Segmen', defaultValue: btn.dataset.currentName });
      if (!name) return;
      await apiJson(`/api/sessions/${encodeURIComponent(btn.dataset.sessId)}/segment`, {
        method: 'PATCH',
        body: { segmentId: btn.dataset.renameSeg, deviceId: btn.dataset.devId || null, name }
      });
      await refreshSessions();
      openSessionDetail(btn.dataset.sessId);
    }
  });

  // Reset & Logout
  $('btn-reset-all').addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: 'Hapus Semua Data Lokal?',
      message: 'Seluruh riwayat survei, titik lokasi, dan foto dokumentasi akan dihapus permanen dari laptop ini.',
      confirmText: 'Ya, Hapus Semua',
      danger: true
    });
    if (!ok) return;
    await apiJson('/api/reset', { method: 'POST', body: {} });
    state.samples = [];
    state.deadZones = [];
    state.spots = [];
    state.sessions = [];
    state.snapshots = [];
    state.lastTelemetryTs = 0;
    offlineQueue.clear();
    closeModal($('settings-modal'));
    showToast('Semua data lokal berhasil dihapus.');
    renderOverview();
  });

  $('btn-logout-companion').addEventListener('click', async () => {
    await apiJson('/api/auth/logout', { method: 'POST', body: {} }).catch(() => {});
    location.reload();
  });

  // Companion pairing form
  $('pair-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('pair-error');
    errEl.hidden = true;
    const btn = $('pair-submit-btn');
    btn.disabled = true;
    try {
      await pairWithCode({
        code: $('pair-code-input').value.trim(),
        deviceName: $('pair-name-input').value.trim(),
        role: $('pair-role-select').value
      });
      await enterAuthenticatedApp();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.hidden = false;
    } finally {
      btn.disabled = false;
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !state.paused && authState.authenticated) {
      scheduleNextPoll();
    }
  });

  window.addEventListener('beforeunload', () => {
    sensors.stopAll();
    camera.stop();
    videoSync.dispose();
  });
}

async function enterAuthenticatedApp() {
  $('pair-gate').hidden = true;
  $('app-shell').hidden = false;
  applyRoleVisibility();

  liveChart = new LiveSignalChart($('live-chart'));
  mapCanvas = new LocationMapCanvas($('location-map-canvas'), async ({ xNorm, yNorm }) => {
    const label = await promptDialog({
      title: 'Tandai Titik di Peta',
      message: 'Masukkan nama ruangan untuk titik pengukuran ini:',
      defaultValue: state.activeSpotLabel || '',
      placeholder: 'Mis. Ruang Tamu'
    });
    if (!label) return;
    const m = state.baseMetrics;
    const myLast = (state.devices.find((d) => d.deviceId === authState.deviceId) || {}).lastSample;
    const pin = {
      xNorm,
      yNorm,
      label,
      dbm: authState.isHost && m ? m.emaDbm : null,
      pingMs: authState.isHost && m ? m.externalPingMs : (myLast ? myLast.emaPing : null),
      score: authState.isHost && m ? m.stabilityScore : (myLast ? myLast.stabilityScore : 70),
      connected: authState.isHost && m ? m.connected : (myLast ? myLast.connected : true)
    };
    state.mapPins.push(pin);
    saveStorage('aero2_map_pins', state.mapPins);
    mapCanvas.setPins(state.mapPins);
    mapCanvas.render({ samples: state.samples, deadZones: state.deadZones });
  });
  mapCanvas.setPins(state.mapPins);

  // ResizeObserver for crisp charts without polling-driven reallocations
  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => {
      if (state.view === 'overview' && liveChart && liveChart.lastRenderArgs) {
        liveChart.render(liveChart.lastRenderArgs);
      } else if (state.view === 'map' && mapCanvas) {
        mapCanvas.render({ samples: state.samples, deadZones: state.deadZones });
      }
    });
    ro.observe($('live-chart'));
    ro.observe($('location-map-canvas'));
  }

  // Check health for recovery warnings
  try {
    const health = await apiJson('/api/health');
    if (health.recoveryWarning) {
      $('banner-recovery-text').textContent = health.recoveryWarning;
      $('banner-recovery').hidden = false;
    }
  } catch (_) {}

  await refreshInfo();
  updateQueueIndicator();
  pollCycle();
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
  navigator.serviceWorker.register('/sw.js').catch((err) => {
    console.warn('[SW] Registrasi gagal:', err && err.message);
  });
}

async function init() {
  applyTheme(loadStorage(STORAGE_KEYS.theme, 'dark'));
  bindEvents();
  registerServiceWorker();

  try {
    const boot = await bootstrapAuth();
    if (boot.authenticated) {
      await enterAuthenticatedApp();
    } else {
      $('app-shell').hidden = true;
      $('pair-gate').hidden = false;
      if (boot.pairCodeFromUrl) {
        $('pair-code-input').value = boot.pairCodeFromUrl;
      }
      const savedName = loadStorage(STORAGE_KEYS.deviceName, '');
      if (savedName) $('pair-name-input').value = savedName;
    }
  } catch (err) {
    showToast(`Tidak bisa terhubung ke laptop. Periksa koneksi Wi-Fi. (${err.message})`, 'error');
  }
}

init();
