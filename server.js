'use strict';

const express = require('express');
const http = require('http');
const os = require('os');
const path = require('path');
const QRCode = require('qrcode');
const AeroSignal = require('./shared/signal');
const {
  scanWifi,
  getNetworkConfig,
  probeGatewayLatency,
  probeDnsLatency,
  probeExternalLatency
} = require('./lib/wifiScanner');
const { AeroStore } = require('./lib/store');
const { createAuthManager } = require('./lib/auth');
const { createTunnelManager } = require('./lib/tunnelManager');
const { VERSION } = require('./lib/version');

const DEFAULT_PORT = Number(process.env.PORT) || 8080;
const SPEEDTEST_CHUNK = Buffer.alloc(512 * 1024, 0x61); // 512 KB synthetic payload for local hub throughput test

function getLanAddresses() {
  const ifaces = os.networkInterfaces();
  const list = [];
  for (const [name, addrs] of Object.entries(ifaces)) {
    for (const info of addrs || []) {
      if (info.family === 'IPv4' && !info.internal) {
        const isWifi = /wi-?fi|wlan|wireless/i.test(name);
        list.push({ interface: name, address: info.address, isWifi });
      }
    }
  }
  list.sort((a, b) => Number(b.isWifi) - Number(a.isWifi));
  return list;
}

function createServerApp(options = {}) {
  const app = express();
  app.disable('x-powered-by');

  const store = new AeroStore(options.dataDir);
  const auth = createAuthManager(store, {
    hostToken: options.hostToken,
    bootNonce: options.bootNonce,
    requireExplicitHostToken: options.requireExplicitHostToken
  });
  const tunnel = createTunnelManager({ idleTimeoutMs: options.tunnelIdleTimeoutMs });
  const baseTracker = AeroSignal.createSignalTracker(AeroSignal.EMA_ALPHA);

  const jsonSmall = express.json({ limit: '256kb' });
  const jsonLarge = express.json({ limit: '3mb' });

  app.use(auth.securityHeadersMiddleware);
  app.use(auth.csrfProtectionMiddleware);

  // Serve shared signal engine + static app shell
  app.use('/js/signal.js', (req, res) => {
    res.sendFile(path.join(__dirname, 'shared', 'signal.js'));
  });
  app.use(express.static(path.join(__dirname, 'public'), {
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('sw.js') || filePath.endsWith('index.html')) {
        res.setHeader('Cache-Control', 'no-cache');
      }
    }
  }));

  // Protected snapshots serving (auth required, strict nosniff + sandbox CSP)
  app.use('/snapshots', auth.requireAuth, (req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Cache-Control', 'private, no-store');
    next();
  }, express.static(store.snapshotsDir));

  // Auxiliary LAN listeners (opened ONLY when Host explicitly enables LAN Mode)
  const lanServers = new Map(); // ip -> http.Server
  let lanModeEnabled = options.host === '0.0.0.0' || process.env.AERO_HOST === '0.0.0.0';
  let activePort = options.port || DEFAULT_PORT;

  function enableLanListeners() {
    if (options.host === '0.0.0.0' || process.env.AERO_HOST === '0.0.0.0') {
      lanModeEnabled = true;
      return Promise.resolve({ enabled: true, addresses: getLanAddresses() });
    }
    const addrs = getLanAddresses();
    const promises = addrs.map((item) => new Promise((resolve) => {
      if (lanServers.has(item.address)) return resolve();
      const srv = http.createServer(app);
      srv.on('error', () => resolve());
      srv.listen(activePort, item.address, () => {
        lanServers.set(item.address, srv);
        resolve();
      });
    }));
    return Promise.all(promises).then(() => {
      lanModeEnabled = lanServers.size > 0;
      return { enabled: lanModeEnabled, addresses: addrs };
    });
  }

  function disableLanListeners() {
    const closing = [];
    for (const srv of lanServers.values()) {
      closing.push(new Promise((resolve) => srv.close(() => resolve())));
    }
    lanServers.clear();
    lanModeEnabled = false;
    return Promise.all(closing);
  }

  let pollIntervalMs = 2500;
  let monitoringPaused = false;
  let baseDeadZoneStart = null;
  let pollTimer = null;
  let pollTick = 0;
  let stopped = false;
  let pollingInFlight = false;

  let lastBaseMetrics = {
    supported: true,
    connected: false,
    state: 'INITIALIZING',
    source: 'pending',
    platform: os.platform(),
    adapterName: null,
    localIp: null,
    gatewayIp: null,
    dnsServers: [],
    ssid: null,
    bssid: null,
    band: null,
    channel: null,
    radioType: null,
    wifiStandard: null,
    rxRateMbps: null,
    txRateMbps: null,
    linkSpeedMbps: null,
    signalPct: null,
    rssiDbm: null,
    rssiEstimated: false,
    emaDbm: null,
    gatewayPingMs: null,
    dnsMs: null,
    dnsOk: true,
    externalPingMs: null,
    externalOk: false,
    emaPing: null,
    pingStats: { latest: null, median: null, min: null, max: null, jitterMs: 0, count: 0 },
    jitterMs: 0,
    probeDropPct: 0,
    packetLossPct: 0,
    stabilityScore: 0,
    sampleCount: 0,
    tier: AeroSignal.getSignalTier({ connected: false }),
    workloads: AeroSignal.evaluateWorkloads({ connected: false }),
    diagnosis: null,
    monitoringPaused: false,
    pollIntervalMs,
    timestamp: Date.now()
  };

  async function runBasePoll(forceLayers = false) {
    if (stopped || pollingInFlight) return lastBaseMetrics;
    pollingInFlight = true;
    pollTick++;
    let nextDelay = pollIntervalMs;

    try {
      const scan = await scanWifi();
      const netCfg = await getNetworkConfig(forceLayers || pollTick === 1);

      let gwPing = lastBaseMetrics.gatewayPingMs;
      let dnsRes = { ok: lastBaseMetrics.dnsOk, latencyMs: lastBaseMetrics.dnsMs };
      let extPing = lastBaseMetrics.externalPingMs;
      let extOk = lastBaseMetrics.externalOk;

      const shouldProbeLayers = forceLayers || pollTick === 1 || pollTick % 2 === 0;
      if (scan.connected && shouldProbeLayers) {
        const [gw, dnsProbe, ext] = await Promise.all([
          probeGatewayLatency(netCfg.gatewayIp),
          probeDnsLatency(),
          probeExternalLatency()
        ]);
        gwPing = gw.ok ? gw.latencyMs : null;
        dnsRes = dnsProbe;
        extPing = ext.ok ? ext.latencyMs : null;
        extOk = ext.ok;
      } else if (!scan.connected) {
        gwPing = null;
        dnsRes = { ok: false, latencyMs: null };
        extPing = null;
        extOk = false;
      }

      const processed = baseTracker.push({
        connected: scan.connected,
        dbm: scan.rssiDbm,
        pingMs: scan.connected ? extPing : null
      });

      const now = Date.now();
      const deadZonesToIngest = [];

      if (!scan.connected) {
        nextDelay = Math.max(5000, pollIntervalMs);
        if (!baseDeadZoneStart) {
          baseDeadZoneStart = now;
        }
      } else if (baseDeadZoneStart) {
        deadZonesToIngest.push({
          id: `dz:base-laptop:${baseDeadZoneStart}`,
          deviceId: 'base-laptop',
          deviceName: 'Laptop Utama',
          startedAt: baseDeadZoneStart,
          endedAt: now,
          durationMs: Math.max(0, now - baseDeadZoneStart),
          spotLabel: 'Laptop Utama',
          reason: 'Laptop utama sempat kehilangan sinyal Wi-Fi'
        });
        baseDeadZoneStart = null;
      }

      const workloads = AeroSignal.evaluateWorkloads({
        connected: scan.connected,
        sampleCount: processed.sampleCount,
        dbm: processed.emaDbm,
        gatewayPingMs: gwPing,
        externalPingMs: extPing,
        jitterMs: processed.jitterMs,
        probeDropPct: processed.probeDropPct,
        isTunnel: false
      });

      const diagnosis = AeroSignal.diagnoseConnection({
        connected: scan.connected,
        sampleCount: processed.sampleCount,
        dbm: processed.emaDbm,
        pingMs: processed.emaPing,
        gatewayPingMs: gwPing,
        dnsOk: dnsRes.ok,
        dnsMs: dnsRes.latencyMs,
        externalPingMs: extPing,
        externalOk: extOk,
        jitterMs: processed.jitterMs,
        probeDropPct: processed.probeDropPct,
        stabilityScore: processed.stabilityScore,
        band: scan.band,
        isTunnel: false
      });

      lastBaseMetrics = {
        ...scan,
        adapterName: scan.adapterName || netCfg.adapterName,
        localIp: netCfg.localIp,
        gatewayIp: netCfg.gatewayIp,
        dnsServers: netCfg.dnsServers,
        emaDbm: processed.emaDbm,
        gatewayPingMs: gwPing,
        dnsMs: dnsRes.latencyMs,
        dnsOk: dnsRes.ok,
        externalPingMs: extPing,
        externalOk: extOk,
        emaPing: processed.emaPing,
        pingStats: processed.pingStats,
        jitterMs: processed.jitterMs,
        probeDropPct: processed.probeDropPct,
        packetLossPct: processed.probeDropPct,
        stabilityScore: processed.stabilityScore,
        sampleCount: processed.sampleCount,
        tier: processed.tier,
        alert: processed.alert,
        workloads,
        diagnosis,
        monitoringPaused,
        pollIntervalMs,
        timestamp: now
      };

      store.ingestTelemetry({
        samples: [
          {
            sampleId: `base-laptop:${now}`,
            deviceId: 'base-laptop',
            deviceName: 'Laptop Utama',
            role: 'BASE',
            timestamp: now,
            connected: scan.connected,
            dbm: scan.rssiDbm,
            emaDbm: processed.emaDbm,
            pingMs: extPing,
            emaPing: processed.emaPing,
            externalPingMs: extPing,
            gatewayPingMs: gwPing,
            dnsMs: dnsRes.latencyMs,
            jitterMs: processed.jitterMs,
            probeDropPct: processed.probeDropPct,
            stabilityScore: processed.stabilityScore,
            spotLabel: '',
            ssid: scan.ssid,
            bssid: scan.bssid,
            band: scan.band,
            channel: scan.channel,
            linkSpeedMbps: scan.linkSpeedMbps,
            source: scan.source
          }
        ],
        deadZones: deadZonesToIngest
      });
    } catch (err) {
      nextDelay = 5000;
      lastBaseMetrics = {
        ...lastBaseMetrics,
        connected: false,
        state: 'DISCONNECTED',
        reason: err.message,
        timestamp: Date.now()
      };
    } finally {
      pollingInFlight = false;
    }

    if (!stopped && !monitoringPaused && options.disablePoller !== true) {
      if (pollTimer) clearTimeout(pollTimer);
      pollTimer = setTimeout(() => runBasePoll(false), nextDelay);
      if (pollTimer.unref) pollTimer.unref();
    }
    return lastBaseMetrics;
  }

  // ==================== PUBLIC / BOOTSTRAP ROUTES ====================
  app.get('/api/health', (req, res) => {
    const counts = store.getCounts();
    const isLocal = auth.isTrueLocalRequest(req);
    res.set('Cache-Control', 'no-store');
    res.json({
      status: 'ok',
      name: 'Aero Network',
      version: VERSION,
      bootNonce: isLocal ? auth.bootNonce : undefined,
      uptimeSec: Math.round(process.uptime()),
      baseState: lastBaseMetrics.state,
      monitoringPaused,
      lanModeEnabled,
      tunnelActive: tunnel.getStatus().active,
      recoveryWarning: isLocal ? store.recoveryWarning : null,
      ...counts,
      timestamp: Date.now()
    });
  });

  app.get('/api/ping', (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.json({
      ok: true,
      ts: Date.now(),
      viaTunnel: auth.isTunnelRequest(req)
    });
  });

  app.get('/api/auth/session', (req, res) => {
    res.set('Cache-Control', 'no-store');
    const existing = auth.resolveSession(req);
    if (existing) {
      return res.json({
        ok: true,
        authenticated: true,
        isHost: existing.isHost,
        role: existing.role,
        deviceId: existing.deviceId,
        deviceName: existing.deviceName,
        viaTunnel: auth.isTunnelRequest(req),
        version: VERSION
      });
    }

    // Automatic Host bootstrap for true loopback same-origin requests when explicit launcher token is not enforced
    if (
      !auth.requireExplicitHostToken &&
      auth.isTrueLocalRequest(req) &&
      req.headers['x-requested-with'] === 'AeroNetwork'
    ) {
      auth.setTokenCookie(res, auth.hostToken, 86400, false);
      return res.json({
        ok: true,
        authenticated: true,
        isHost: true,
        role: 'HOST',
        deviceId: 'base-laptop',
        deviceName: 'Laptop Utama',
        token: auth.hostToken,
        viaTunnel: false,
        version: VERSION
      });
    }

    res.json({
      ok: true,
      authenticated: false,
      isHost: false,
      isLocalhost: auth.isTrueLocalRequest(req),
      viaTunnel: auth.isTunnelRequest(req),
      version: VERSION
    });
  });

  app.post('/api/auth/exchange-host', jsonSmall, (req, res) => {
    if (!auth.isTrueLocalRequest(req)) {
      return res.status(403).json({ ok: false, error: 'Hanya boleh diakses langsung dari laptop utama.' });
    }
    const candidate = String((req.body && req.body.token) || '').trim();
    if (!candidate || candidate !== auth.hostToken) {
      return res.status(401).json({ ok: false, error: 'Token host tidak valid.' });
    }
    auth.setTokenCookie(res, auth.hostToken, 86400, false);
    res.json({
      ok: true,
      authenticated: true,
      isHost: true,
      role: 'HOST',
      deviceId: 'base-laptop',
      deviceName: 'Laptop Utama',
      token: auth.hostToken
    });
  });

  app.post('/api/pair', jsonSmall, (req, res) => {
    const body = req.body || {};
    const redeemed = auth.redeemPairCode(body.code, {
      deviceName: body.deviceName,
      role: body.role
    });
    if (!redeemed) {
      return res.status(401).json({
        ok: false,
        error: 'Kode pairing tidak valid atau sudah kedaluwarsa. Pindai ulang QR di laptop utama.'
      });
    }
    const isSecure = req.secure || auth.isTunnelRequest(req);
    auth.setTokenCookie(res, redeemed.token, 12 * 3600, isSecure);
    res.status(201).json({
      ok: true,
      authenticated: true,
      isHost: false,
      ...redeemed
    });
  });

  app.post('/api/auth/logout', jsonSmall, (req, res) => {
    const session = auth.resolveSession(req);
    if (session && !session.isHost && session.deviceId) {
      store.revokePairedDevice(session.deviceId);
    }
    auth.clearTokenCookie(res);
    res.json({ ok: true });
  });

  // ==================== HOST-ONLY CONTROL ROUTES ====================
  app.post('/api/network/lan-mode', jsonSmall, auth.requireHost, async (req, res) => {
    const enabled = Boolean(req.body && req.body.enabled);
    if (enabled) {
      const result = await enableLanListeners();
      return res.json({ ok: true, lanModeEnabled: result.enabled, addresses: result.addresses });
    }
    await disableLanListeners();
    res.json({ ok: true, lanModeEnabled: false });
  });

  app.post('/api/monitoring/control', jsonSmall, auth.requireHost, (req, res) => {
    const body = req.body || {};
    if (typeof body.paused === 'boolean') {
      monitoringPaused = body.paused;
      lastBaseMetrics.monitoringPaused = monitoringPaused;
      if (monitoringPaused && pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
      } else if (!monitoringPaused && options.disablePoller !== true) {
        runBasePoll(false);
      }
    }
    if (body.intervalMs !== undefined) {
      const ms = Number(body.intervalMs);
      if ([1000, 2000, 2500, 5000, 10000, 15000].includes(ms)) {
        pollIntervalMs = ms;
        lastBaseMetrics.pollIntervalMs = ms;
      }
    }
    res.json({ ok: true, monitoringPaused, pollIntervalMs });
  });

  app.post('/api/check-now', jsonSmall, auth.requireHost, async (req, res) => {
    const metrics = await runBasePoll(true);
    res.json({ ok: true, metrics });
  });

  app.get('/api/pairing/devices', auth.requireHost, (req, res) => {
    const pair = auth.getOrCreateActivePairCode();
    res.json({
      ok: true,
      lanModeEnabled,
      pairCode: pair.code,
      pairExpiresAt: pair.expiresAt,
      pairedDevices: store.listPairedDevices()
    });
  });

  app.post('/api/pairing/rotate', jsonSmall, auth.requireHost, (req, res) => {
    const pair = auth.rotatePairCode();
    res.json({ ok: true, pairCode: pair.code, pairExpiresAt: pair.expiresAt });
  });

  app.delete('/api/pairing/devices/:deviceId', auth.requireHost, (req, res) => {
    const revoked = store.revokePairedDevice(req.params.deviceId);
    res.json({ ok: true, revoked, deviceId: req.params.deviceId });
  });

  app.post('/api/public-url', jsonSmall, auth.requireHost, (req, res) => {
    try {
      const rawUrl = req.body && req.body.url;
      const updated = tunnel.setManualUrl(rawUrl || null);
      res.json({ ok: true, tunnelUrl: updated });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/tunnel/start', jsonSmall, auth.requireHost, async (req, res) => {
    if (!req.body || req.body.consent !== true) {
      return res.status(400).json({
        ok: false,
        error: 'Persetujuan eksplisit diperlukan sebelum mengaktifkan koneksi lewat internet.'
      });
    }
    try {
      const result = await tunnel.start(activePort);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/tunnel/stop', jsonSmall, auth.requireHost, (req, res) => {
    tunnel.stop();
    res.json({ ok: true, active: false, tunnelUrl: null });
  });

  app.post('/api/shutdown', jsonSmall, auth.requireHost, (req, res) => {
    res.json({ ok: true, message: 'Menutup Aero Network...' });
    setTimeout(() => {
      if (typeof options.onShutdown === 'function') {
        options.onShutdown();
      } else {
        stop();
        process.exit(0);
      }
    }, 120);
  });

  // ==================== AUTHENTICATED ROUTES (HOST + COMPANION) ====================
  app.get('/api/info', auth.requireAuth, async (req, res, next) => {
    try {
      const addresses = getLanAddresses();
      const primaryIp = addresses.length ? addresses[0].address : 'localhost';
      const lanUrl = `http://${primaryIp}:${activePort}`;
      const tStatus = tunnel.getStatus();
      const baseShareUrl = tStatus.tunnelUrl || (lanModeEnabled ? lanUrl : `http://127.0.0.1:${activePort}`);

      let pairCode = null;
      let pairExpiresAt = null;
      let pairUrl = baseShareUrl;
      let qrDataUrl = null;

      if (req.aeroAuth.isHost) {
        const pair = auth.getOrCreateActivePairCode();
        pairCode = pair.code;
        pairExpiresAt = pair.expiresAt;
        pairUrl = `${baseShareUrl}/?pair=${encodeURIComponent(pair.code)}`;
        qrDataUrl = await QRCode.toDataURL(pairUrl, {
          margin: 1,
          width: 220,
          color: { dark: '#0B0F17', light: '#FFFFFF' }
        });
      }

      res.json({
        name: 'Aero Network',
        brand: 'Project I Soldev',
        version: VERSION,
        hostname: req.aeroAuth.isHost ? os.hostname() : undefined,
        platform: os.platform(),
        port: activePort,
        addresses: req.aeroAuth.isHost ? addresses : [],
        lanModeEnabled,
        lanUrl: req.aeroAuth.isHost ? lanUrl : null,
        tunnelUrl: tStatus.tunnelUrl,
        tunnelAvailable: tStatus.available,
        tunnelActive: tStatus.active,
        tunnelStartedAt: tStatus.startedAt,
        primaryUrl: pairUrl,
        localhostUrl: `http://127.0.0.1:${activePort}`,
        pairCode,
        pairExpiresAt,
        qrDataUrl
      });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/base-metrics', auth.requireAuth, (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!req.aeroAuth.isHost) {
      // Privacy redaction: companion devices do not receive raw BSSID/local IP/DNS of host
      const { bssid, localIp, gatewayIp, dnsServers, ...safeMetrics } = lastBaseMetrics;
      return res.json(safeMetrics);
    }
    res.json(lastBaseMetrics);
  });

  app.get('/api/telemetry', auth.requireAuth, (req, res) => {
    const since = req.query.since ? Number(req.query.since) : 0;
    const deviceId = req.query.deviceId ? String(req.query.deviceId) : null;
    const limit = req.query.limit ? Math.min(2000, Math.max(10, Number(req.query.limit))) : 300;
    res.set('Cache-Control', 'no-store');
    res.json(store.getTelemetry({ since, deviceId, limit }));
  });

  app.post('/api/telemetry', jsonSmall, auth.requireAuth, (req, res) => {
    const result = store.ingestTelemetry(req.body, req.aeroAuth);
    res.status(200).json({
      ok: true,
      ...result,
      serverTime: Date.now()
    });
  });

  // Local Hub Throughput Test (actual Wi-Fi speed between device and Laptop, zero internet waste)
  app.get('/api/speedtest/download', auth.requireAuth, (req, res) => {
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Length', String(SPEEDTEST_CHUNK.length));
    res.send(SPEEDTEST_CHUNK);
  });

  app.post('/api/speedtest/upload', auth.requireAuth, express.raw({ type: '*/*', limit: '1mb' }), (req, res) => {
    const bytes = Buffer.isBuffer(req.body) ? req.body.length : 0;
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, receivedBytes: bytes, ts: Date.now() });
  });

  // Spots
  app.get('/api/spots', auth.requireAuth, (req, res) => {
    res.json({ spots: store.listSpots() });
  });

  app.post('/api/spots', jsonSmall, auth.requireAuth, (req, res) => {
    const payload = { ...(req.body || {}) };
    if (!req.aeroAuth.isHost) {
      payload.deviceName = req.aeroAuth.deviceName;
      payload.role = req.aeroAuth.role;
    }
    const spot = store.addSpot(payload);
    res.status(201).json({ ok: true, spot });
  });

  app.patch('/api/spots/:id', jsonSmall, auth.requireHost, (req, res) => {
    const spot = store.updateSpot(req.params.id, req.body || {});
    if (!spot) return res.status(404).json({ ok: false, error: 'Lokasi tidak ditemukan.' });
    res.json({ ok: true, spot });
  });

  app.delete('/api/spots/:id', auth.requireHost, (req, res) => {
    const deleted = store.deleteSpot(req.params.id);
    if (!deleted) return res.status(404).json({ ok: false, error: 'Lokasi tidak ditemukan.' });
    res.json({ ok: true, id: req.params.id });
  });

  // Sessions
  app.get('/api/sessions', auth.requireAuth, (req, res) => {
    const summaryOnly = req.query.summaryOnly === '1';
    res.json({ sessions: store.listSessions({ summaryOnly }) });
  });

  app.get('/api/sessions/compare', auth.requireAuth, (req, res) => {
    const a = store.getSession(req.query.a);
    const b = store.getSession(req.query.b);
    if (!a || !b) {
      return res.status(404).json({ ok: false, error: 'Pilih dua sesi yang valid untuk dibandingkan.' });
    }
    res.json({ ok: true, comparison: AeroSignal.compareSessions(a, b) });
  });

  app.get('/api/sessions/combine-live', auth.requireAuth, (req, res) => {
    const since = req.query.since ? Number(req.query.since) : 0;
    const until = req.query.until ? Number(req.query.until) : Date.now();
    const combined = store.buildCombinedFromLive({ since, until });
    combined.snapshots = store.listSnapshots({ since, until });
    res.json({ ok: true, combined });
  });

  app.post('/api/sessions/combine-live', jsonSmall, auth.requireHost, (req, res) => {
    const body = req.body || {};
    const combined = store.buildCombinedFromLive({ since: body.since || 0, until: body.until || Date.now() });
    let session = null;
    if (body.save !== false) {
      session = store.saveSession({
        title: body.title || `Hasil Gabungan ${new Date().toLocaleString('id-ID', { dateStyle: 'short', timeStyle: 'short' })}`,
        isFleet: true,
        startedAt: combined.samples.length ? combined.samples[0].timestamp : Date.now(),
        endedAt: combined.samples.length ? combined.samples[combined.samples.length - 1].timestamp : Date.now(),
        devices: combined.devices,
        samples: combined.samples,
        deadZones: combined.deadZones,
        summary: combined.summary
      });
    }
    res.json({ ok: true, combined, session });
  });

  app.post('/api/sessions', jsonLarge, auth.requireAuth, (req, res) => {
    const session = store.saveSession(req.body || {});
    res.status(201).json({ ok: true, session });
  });

  app.patch('/api/sessions/:id', jsonSmall, auth.requireHost, (req, res) => {
    const updated = store.renameSession(req.params.id, req.body && req.body.title);
    if (!updated) return res.status(404).json({ ok: false, error: 'Sesi tidak ditemukan atau judul kosong.' });
    res.json({ ok: true, session: updated });
  });

  app.patch('/api/sessions/:id/segment', jsonSmall, auth.requireHost, (req, res) => {
    const updated = store.renameSessionSegment(req.params.id, req.body || {});
    if (!updated) return res.status(404).json({ ok: false, error: 'Sesi atau segmen tidak ditemukan.' });
    res.json({ ok: true, session: updated });
  });

  app.delete('/api/sessions/:id', auth.requireHost, (req, res) => {
    const deleted = store.deleteSession(req.params.id);
    if (!deleted) return res.status(404).json({ ok: false, error: 'Sesi tidak ditemukan.' });
    res.json({ ok: true, id: req.params.id });
  });

  app.post('/api/sessions/merge', jsonLarge, auth.requireHost, (req, res) => {
    const body = req.body || {};
    const list = Array.isArray(body.sessions) ? body.sessions : Array.isArray(body) ? body : [];
    if (list.length < 2) {
      return res.status(400).json({ ok: false, error: 'Kirim minimal 2 sesi JSON untuk digabungkan.' });
    }
    const merged = AeroSignal.mergeSessions(list);
    if (body.save) {
      const saved = store.saveSession({
        title: body.title || 'Gabungan Multi-Perangkat',
        isFleet: true,
        startedAt: merged.samples.length ? merged.samples[0].timestamp : Date.now(),
        endedAt: merged.samples.length ? merged.samples[merged.samples.length - 1].timestamp : Date.now(),
        devices: merged.devices,
        samples: merged.samples,
        deadZones: merged.deadZones,
        summary: merged.summary
      });
      merged.savedId = saved.id;
    }
    res.json({ ok: true, merged });
  });

  // Fleet Survey (Host starts/stops for all paired devices)
  app.get('/api/fleet-survey', auth.requireAuth, (req, res) => {
    res.json({ ok: true, fleetSurvey: store.getFleetSurvey() });
  });

  app.post('/api/fleet-survey/start', jsonSmall, auth.requireHost, (req, res) => {
    const fleetSurvey = store.startFleetSurvey(req.body || {});
    res.json({ ok: true, fleetSurvey });
  });

  app.post('/api/fleet-survey/stop', jsonSmall, auth.requireHost, (req, res) => {
    const result = store.stopFleetSurvey();
    res.json({ ok: true, ...result });
  });

  // Snapshots
  app.get('/api/snapshots', auth.requireAuth, (req, res) => {
    const since = req.query.since ? Number(req.query.since) : 0;
    const until = req.query.until ? Number(req.query.until) : Infinity;
    res.json({ ok: true, snapshots: store.listSnapshots({ since, until }) });
  });

  app.post('/api/snapshots', jsonLarge, auth.requireAuth, (req, res) => {
    try {
      const snapshot = store.addSnapshot(req.body || {}, req.aeroAuth);
      res.status(201).json({ ok: true, snapshot });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.delete('/api/snapshots/:id', auth.requireHost, (req, res) => {
    const deleted = store.deleteSnapshot(req.params.id);
    if (!deleted) return res.status(404).json({ ok: false, error: 'Foto tidak ditemukan.' });
    res.json({ ok: true, id: req.params.id });
  });

  // Host-only Reset (clears DB + deletes all snapshot files on disk)
  app.post('/api/reset', jsonSmall, auth.requireHost, (req, res) => {
    store.reset();
    baseTracker.reset();
    res.json({ ok: true, message: 'Semua data lokal berhasil dihapus.' });
  });

  app.use((req, res) => {
    if (req.path.startsWith('/api/')) {
      return res.status(404).json({ ok: false, error: 'Endpoint tidak ditemukan.' });
    }
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
  });

  app.use((err, req, res, next) => {
    if (err && err.type === 'entity.too.large') {
      return res.status(413).json({ ok: false, error: 'Ukuran data terlalu besar.' });
    }
    console.error('[Server Error]', err);
    res.status(500).json({ ok: false, error: 'Terjadi kesalahan internal pada server.' });
  });

  const startPoller = () => {
    if (options.disablePoller !== true) {
      runBasePoll(true);
    }
  };

  const stop = () => {
    stopped = true;
    if (pollTimer) clearTimeout(pollTimer);
    tunnel.stop();
    disableLanListeners();
    store.close();
  };

  return {
    app,
    store,
    auth,
    tunnel,
    setActivePort: (p) => { activePort = p; },
    startPoller,
    stop
  };
}

function startServer(port = DEFAULT_PORT, options = {}) {
  let closeFn = null;
  const ctx = createServerApp({
    ...options,
    port,
    onShutdown: () => {
      if (closeFn) closeFn().then(() => process.exit(0));
      else {
        ctx.stop();
        process.exit(0);
      }
    }
  });

  // Default-safe: bind 127.0.0.1 unless explicitly overridden
  const host = options.host || process.env.AERO_HOST || '127.0.0.1';

  return new Promise((resolve, reject) => {
    const server = ctx.app.listen(port, host, () => {
      const actualPort = server.address().port;
      ctx.setActivePort(actualPort);
      console.log(`Aero Network v${VERSION} aktif di http://${host}:${actualPort}`);
      ctx.startPoller();
      closeFn = () =>
        new Promise((res) => {
          ctx.stop();
          server.close(() => res());
        });
      resolve({
        server,
        port: actualPort,
        host,
        ...ctx,
        close: closeFn
      });
    });
    server.on('error', reject);
  });
}

if (require.main === module) {
  const directOptions = {};
  if (process.env.AERO_DATA_DIR) directOptions.dataDir = process.env.AERO_DATA_DIR;
  if (process.env.AERO_HOST) directOptions.host = process.env.AERO_HOST;
  if (process.env.AERO_DISABLE_POLLER === '1') directOptions.disablePoller = true;
  if (process.env.AERO_HOST_TOKEN) directOptions.hostToken = process.env.AERO_HOST_TOKEN;
  if (process.env.AERO_BOOT_NONCE) directOptions.bootNonce = process.env.AERO_BOOT_NONCE;
  if (process.env.AERO_REQUIRE_HOST_TOKEN === '1') directOptions.requireExplicitHostToken = true;

  startServer(DEFAULT_PORT, directOptions)
    .then((handle) => {
      const shutdown = () => {
        handle.close().then(() => process.exit(0));
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('Gagal menjalankan server Aero Network:', err.message);
      process.exit(1);
    });
}

module.exports = { createServerApp, startServer, getLanAddresses };
