'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const AeroSignal = require('../shared/signal');
const { VERSION } = require('./version');

const DEVICE_COLORS = ['#0A84FF', '#22C55E', '#F59E0B', '#A855F7', '#EC4899', '#14B8A6', '#F97316'];
const MAX_LIVE_SAMPLES = 50000;
const MAX_SESSIONS = 100;
const MAX_SNAPSHOTS = 150;
const MAX_SNAPSHOT_BYTES = 1500000;
const SAFE_KEY_BLOCKLIST = new Set(['__proto__', 'constructor', 'prototype']);

function sanitizeId(raw, fallbackPrefix = 'id') {
  const s = String(raw || '').trim().slice(0, 64);
  if (!s || SAFE_KEY_BLOCKLIST.has(s)) {
    return `${fallbackPrefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  }
  return s;
}

function validateImageMagicBytes(buf, declaredExt) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return false;
  if (declaredExt === 'jpg') {
    return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (declaredExt === 'png') {
    return (
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    );
  }
  if (declaredExt === 'webp') {
    return (
      buf.slice(0, 4).toString('ascii') === 'RIFF' &&
      buf.slice(8, 12).toString('ascii') === 'WEBP'
    );
  }
  return false;
}

function safeJsonParse(str, fallback) {
  if (!str) return fallback;
  try {
    return JSON.parse(str);
  } catch (_) {
    return fallback;
  }
}

class AeroStore {
  constructor(dataDir) {
    this.dataDir = dataDir || path.join(__dirname, '..', 'data');
    this.snapshotsDir = path.join(this.dataDir, 'snapshots');
    this.dbPath = path.join(this.dataDir, 'aero.db');
    this.legacyJsonPath = path.join(this.dataDir, 'sessions.json');
    this.recoveryWarning = null;
    this.colorIndex = 0;
    this._winnerSpotCache = null;
    this._winnerSpotDirty = true;
    this._ingestCounter = 0;

    this._ensureDir();
    this.db = new DatabaseSync(this.dbPath);
    this._initSchema();
    this._migrateFromLegacyJsonIfNeeded();
    this._syncColorIndex();
  }

  _ensureDir() {
    if (!fs.existsSync(this.dataDir)) {
      fs.mkdirSync(this.dataDir, { recursive: true });
    }
    if (!fs.existsSync(this.snapshotsDir)) {
      fs.mkdirSync(this.snapshotsDir, { recursive: true });
    }
  }

  _initSchema() {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS kv_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS paired_devices (
        token_hash TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        device_name TEXT NOT NULL,
        role TEXT NOT NULL,
        paired_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        last_seen INTEGER NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS devices (
        device_id TEXT PRIMARY KEY,
        device_name TEXT NOT NULL,
        role TEXT NOT NULL,
        color TEXT NOT NULL,
        last_seen INTEGER NOT NULL DEFAULT 0,
        last_sample_json TEXT
      );

      CREATE TABLE IF NOT EXISTS samples (
        sample_id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        device_name TEXT NOT NULL,
        role TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        connected INTEGER NOT NULL,
        dbm REAL,
        ema_dbm REAL,
        manual_dbm REAL,
        ping_ms REAL,
        ema_ping REAL,
        external_ping_ms REAL,
        gateway_ping_ms REAL,
        dns_ms REAL,
        jitter_ms REAL NOT NULL DEFAULT 0,
        packet_loss_pct REAL NOT NULL DEFAULT 0,
        stability_score INTEGER NOT NULL DEFAULT 0,
        spot_label TEXT NOT NULL DEFAULT '',
        ssid TEXT,
        bssid TEXT,
        band TEXT,
        channel INTEGER,
        link_speed_mbps REAL,
        survey_id TEXT,
        steps INTEGER,
        distance_m REAL,
        heading_deg INTEGER,
        pos_x REAL,
        pos_y REAL,
        lat REAL,
        lng REAL,
        gps_accuracy_m INTEGER,
        motion_state TEXT,
        source TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_samples_ts ON samples(timestamp);
      CREATE INDEX IF NOT EXISTS idx_samples_device_ts ON samples(device_id, timestamp);
      CREATE INDEX IF NOT EXISTS idx_samples_survey_ts ON samples(survey_id, timestamp);
      CREATE INDEX IF NOT EXISTS idx_samples_spot ON samples(spot_label);

      CREATE TABLE IF NOT EXISTS dead_zones (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        device_name TEXT NOT NULL,
        survey_id TEXT,
        started_at INTEGER NOT NULL,
        ended_at INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        spot_label TEXT NOT NULL DEFAULT '',
        reason TEXT NOT NULL DEFAULT ''
      );

      CREATE INDEX IF NOT EXISTS idx_dz_started ON dead_zones(started_at);
      CREATE INDEX IF NOT EXISTS idx_dz_survey ON dead_zones(survey_id);

      CREATE TABLE IF NOT EXISTS spots (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        device_name TEXT NOT NULL,
        role TEXT NOT NULL,
        dbm REAL,
        ping_ms REAL,
        jitter_ms REAL NOT NULL DEFAULT 0,
        stability_score INTEGER NOT NULL DEFAULT 0,
        band TEXT,
        notes TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        is_fleet INTEGER NOT NULL DEFAULT 0,
        started_at INTEGER NOT NULL,
        ended_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        devices_json TEXT NOT NULL,
        samples_json TEXT NOT NULL,
        dead_zones_json TEXT NOT NULL,
        summary_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_ended ON sessions(ended_at DESC);

      CREATE TABLE IF NOT EXISTS snapshots (
        id TEXT PRIMARY KEY,
        filename TEXT NOT NULL,
        url TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        device_id TEXT NOT NULL,
        device_name TEXT NOT NULL,
        role TEXT NOT NULL,
        reason TEXT NOT NULL,
        spot_label TEXT NOT NULL DEFAULT '',
        stability_score INTEGER,
        ema_dbm REAL,
        ema_ping REAL,
        source TEXT NOT NULL DEFAULT 'camera'
      );

      CREATE INDEX IF NOT EXISTS idx_snapshots_ts ON snapshots(timestamp DESC);
    `);

    if (!this.getMeta('schema_version')) {
      this.setMeta('schema_version', '2');
    }
    if (!this.getMeta('fleet_survey')) {
      this.setMeta('fleet_survey', {
        active: false,
        surveyId: null,
        startedAt: null,
        endedAt: null,
        startedBy: null,
        title: null
      });
    }
  }

  getMeta(key, fallback = null) {
    const row = this.db.prepare('SELECT value FROM kv_meta WHERE key = ?').get(String(key));
    if (!row) return fallback;
    return safeJsonParse(row.value, row.value);
  }

  setMeta(key, value) {
    const serialized = typeof value === 'string' ? value : JSON.stringify(value);
    this.db.prepare('INSERT OR REPLACE INTO kv_meta (key, value) VALUES (?, ?)').run(String(key), serialized);
  }

  getFleetSurvey() {
    const val = this.getMeta('fleet_survey', null);
    if (val && typeof val === 'object') return val;
    return {
      active: false,
      surveyId: null,
      startedAt: null,
      endedAt: null,
      startedBy: null,
      title: null
    };
  }

  setFleetSurvey(obj) {
    this.setMeta('fleet_survey', obj);
  }

  _syncColorIndex() {
    const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM devices').get();
    this.colorIndex = row ? Number(row.cnt) : 0;
  }

  _migrateFromLegacyJsonIfNeeded() {
    if (this.getMeta('migrated_v1') === '1') return;
    if (!fs.existsSync(this.legacyJsonPath)) {
      this.setMeta('migrated_v1', '1');
      return;
    }

    let parsed = null;
    try {
      const raw = fs.readFileSync(this.legacyJsonPath, 'utf8');
      if (!raw.trim()) {
        this.setMeta('migrated_v1', '1');
        return;
      }
      parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') {
        throw new Error('Struktur sessions.json tidak valid.');
      }
    } catch (err) {
      const quarantinePath = `${this.legacyJsonPath}.corrupt.${Date.now()}.bak`;
      try {
        fs.copyFileSync(this.legacyJsonPath, quarantinePath);
      } catch (_) {}
      this.recoveryWarning = `File data lama (sessions.json) rusak dan diamankan ke ${path.basename(quarantinePath)}.`;
      console.error('[Store]', this.recoveryWarning, err.message);
      this.setMeta('migrated_v1', '1');
      return;
    }

    const backupPath = `${this.legacyJsonPath}.v1.migrated.bak`;
    try {
      if (!fs.existsSync(backupPath)) {
        fs.copyFileSync(this.legacyJsonPath, backupPath);
      }
    } catch (_) {}

    try {
      this.db.exec('BEGIN');

      if (parsed.fleetSurvey && typeof parsed.fleetSurvey === 'object') {
        this.setFleetSurvey(parsed.fleetSurvey);
      }

      if (parsed.devices && typeof parsed.devices === 'object') {
        const stmtDev = this.db.prepare(
          'INSERT OR REPLACE INTO devices (device_id, device_name, role, color, last_seen, last_sample_json) VALUES (?, ?, ?, ?, ?, ?)'
        );
        for (const [rawId, dev] of Object.entries(parsed.devices)) {
          if (!dev || typeof dev !== 'object' || SAFE_KEY_BLOCKLIST.has(rawId)) continue;
          const id = sanitizeId(dev.deviceId || rawId, 'dev');
          const role = String(dev.role || 'PROBE').toUpperCase();
          const color = /^#[0-9a-fA-F]{6}$/.test(String(dev.color || ''))
            ? String(dev.color)
            : role === 'BASE' ? '#22C55E' : DEVICE_COLORS[this.colorIndex++ % DEVICE_COLORS.length];
          stmtDev.run(
            id,
            String(dev.deviceName || id).slice(0, 48),
            role,
            color,
            Number(dev.lastSeen) || 0,
            dev.lastSample ? JSON.stringify(dev.lastSample) : null
          );
        }
      }

      if (Array.isArray(parsed.samples) && parsed.samples.length) {
        this._insertNormalizedSamples(parsed.samples.map((s) => this._normalizeSample(s, {})));
      }

      if (Array.isArray(parsed.deadZones) && parsed.deadZones.length) {
        const stmtDz = this.db.prepare(
          'INSERT OR IGNORE INTO dead_zones (id, device_id, device_name, survey_id, started_at, ended_at, duration_ms, spot_label, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
        );
        for (const dz of parsed.deadZones) {
          if (!dz || typeof dz !== 'object') continue;
          const startedAt = Number(dz.startedAt) || Date.now();
          const endedAt = Number(dz.endedAt) || startedAt;
          const deviceId = sanitizeId(dz.deviceId, 'dev');
          const id = sanitizeId(dz.id || `dz:${deviceId}:${startedAt}`, 'dz');
          stmtDz.run(
            id,
            deviceId,
            String(dz.deviceName || deviceId).slice(0, 48),
            dz.surveyId ? String(dz.surveyId) : null,
            startedAt,
            endedAt,
            Number.isFinite(Number(dz.durationMs)) ? Math.max(0, Number(dz.durationMs)) : Math.max(0, endedAt - startedAt),
            String(dz.spotLabel || '').trim().slice(0, 64),
            String(dz.reason || '').slice(0, 160)
          );
        }
      }

      if (Array.isArray(parsed.spots)) {
        const stmtSpot = this.db.prepare(
          'INSERT OR REPLACE INTO spots (id, name, device_name, role, dbm, ping_ms, jitter_ms, stability_score, band, notes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        );
        for (const sp of parsed.spots) {
          if (!sp || typeof sp !== 'object') continue;
          stmtSpot.run(
            sanitizeId(sp.id, 'spot'),
            String(sp.name || 'Titik').slice(0, 64),
            String(sp.deviceName || 'Perangkat').slice(0, 48),
            String(sp.role || 'PROBE').toUpperCase(),
            Number.isFinite(Number(sp.dbm)) ? Number(sp.dbm) : null,
            Number.isFinite(Number(sp.pingMs)) ? Number(sp.pingMs) : null,
            Number.isFinite(Number(sp.jitterMs)) ? Number(sp.jitterMs) : 0,
            Number.isFinite(Number(sp.stabilityScore)) ? Math.round(Number(sp.stabilityScore)) : 0,
            sp.band ? String(sp.band) : null,
            String(sp.notes || '').slice(0, 160),
            Number(sp.createdAt) || Date.now(),
            Number(sp.updatedAt) || Date.now()
          );
        }
      }

      if (Array.isArray(parsed.sessions)) {
        const stmtSess = this.db.prepare(
          'INSERT OR REPLACE INTO sessions (id, title, is_fleet, started_at, ended_at, created_at, devices_json, samples_json, dead_zones_json, summary_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        );
        for (const se of parsed.sessions.slice(-MAX_SESSIONS)) {
          if (!se || typeof se !== 'object') continue;
          const samples = Array.isArray(se.samples) ? se.samples : [];
          const deadZones = Array.isArray(se.deadZones) ? se.deadZones : [];
          const summary = se.summary || AeroSignal.summarizeSurvey({ samples, deadZones });
          stmtSess.run(
            sanitizeId(se.id, 'sess'),
            String(se.title || 'Survei Wi-Fi').slice(0, 80),
            se.isFleet ? 1 : 0,
            Number(se.startedAt) || Date.now(),
            Number(se.endedAt) || Date.now(),
            Number(se.createdAt) || Date.now(),
            JSON.stringify(Array.isArray(se.devices) ? se.devices : []),
            JSON.stringify(samples),
            JSON.stringify(deadZones),
            JSON.stringify(summary)
          );
        }
      }

      if (Array.isArray(parsed.snapshots)) {
        const stmtSnap = this.db.prepare(
          'INSERT OR REPLACE INTO snapshots (id, filename, url, timestamp, device_id, device_name, role, reason, spot_label, stability_score, ema_dbm, ema_ping, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        );
        for (const sn of parsed.snapshots) {
          if (!sn || typeof sn !== 'object' || !sn.filename) continue;
          stmtSnap.run(
            sanitizeId(sn.id, 'snap'),
            path.basename(String(sn.filename)),
            `/snapshots/${path.basename(String(sn.filename))}`,
            Number(sn.timestamp) || Date.now(),
            sanitizeId(sn.deviceId, 'dev'),
            String(sn.deviceName || 'Perangkat').slice(0, 48),
            String(sn.role || 'PROBE').toUpperCase(),
            String(sn.reason || 'Foto').slice(0, 64),
            String(sn.spotLabel || '').slice(0, 64),
            Number.isFinite(Number(sn.stabilityScore)) ? Math.round(Number(sn.stabilityScore)) : null,
            Number.isFinite(Number(sn.emaDbm)) ? Number(sn.emaDbm) : null,
            Number.isFinite(Number(sn.emaPing)) ? Math.round(Number(sn.emaPing)) : null,
            sn.source === 'video-crop' ? 'video-crop' : 'camera'
          );
        }
      }

      this.setMeta('migrated_v1', '1');
      this.db.exec('COMMIT');
      console.log('[Store] Migrasi data v1 (sessions.json) ke SQLite WAL berhasil.');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch (_) {}
      this.recoveryWarning = `Migrasi data lama gagal sebagian: ${err.message}`;
      console.error('[Store]', this.recoveryWarning);
    }
  }

  flushToDiskSync() {
    try {
      this.db.exec('PRAGMA wal_checkpoint(PASSIVE)');
      return true;
    } catch (err) {
      console.error('[Store] WAL checkpoint gagal:', err.message);
      return false;
    }
  }

  close() {
    try {
      this.flushToDiskSync();
      this.db.close();
    } catch (_) {}
  }

  // --- Paired devices management ---
  savePairedDevice(rec) {
    this.db.prepare(
      'INSERT OR REPLACE INTO paired_devices (token_hash, device_id, device_name, role, paired_at, expires_at, last_seen, revoked) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      rec.tokenHash,
      rec.deviceId,
      rec.deviceName,
      rec.role,
      rec.pairedAt,
      rec.expiresAt,
      rec.lastSeen,
      rec.revoked ? 1 : 0
    );
  }

  getPairedDeviceByHash(tokenHash) {
    const row = this.db.prepare('SELECT * FROM paired_devices WHERE token_hash = ?').get(tokenHash);
    if (!row) return null;
    return {
      tokenHash: row.token_hash,
      deviceId: row.device_id,
      deviceName: row.device_name,
      role: row.role,
      pairedAt: row.paired_at,
      expiresAt: row.expires_at,
      lastSeen: row.last_seen,
      revoked: Boolean(row.revoked)
    };
  }

  touchPairedDevice(tokenHash) {
    this.db.prepare('UPDATE paired_devices SET last_seen = ? WHERE token_hash = ?').run(Date.now(), tokenHash);
  }

  listPairedDevices() {
    const rows = this.db.prepare('SELECT * FROM paired_devices WHERE revoked = 0 ORDER BY last_seen DESC').all();
    const now = Date.now();
    return rows.map((r) => ({
      deviceId: r.device_id,
      deviceName: r.device_name,
      role: r.role,
      pairedAt: r.paired_at,
      expiresAt: r.expires_at,
      lastSeen: r.last_seen,
      expired: r.expires_at <= now
    }));
  }

  revokePairedDevice(deviceId) {
    const res = this.db.prepare('UPDATE paired_devices SET revoked = 1 WHERE device_id = ?').run(String(deviceId));
    return Number(res.changes || 0) > 0;
  }

  revokeAllPairedDevices() {
    this.db.prepare('UPDATE paired_devices SET revoked = 1').run();
  }

  // --- Counts for /api/health ---
  getCounts() {
    const devRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM devices').get();
    const sampRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM samples').get();
    const sessRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM sessions').get();
    return {
      devicesCount: devRow ? Number(devRow.cnt) : 0,
      samplesCount: sampRow ? Number(sampRow.cnt) : 0,
      sessionsCount: sessRow ? Number(sessRow.cnt) : 0
    };
  }

  _normalizeSample(raw, body, authContext = null) {
    const timestamp = Number(raw.timestamp) || Date.now();
    const enforcedDeviceId = authContext && !authContext.isHost
      ? authContext.deviceId
      : sanitizeId(raw.deviceId || body.deviceId || 'probe-unknown', 'dev');
    const enforcedRole = authContext && !authContext.isHost
      ? authContext.role
      : String(raw.role || body.role || 'PROBE').toUpperCase();
    const enforcedName = authContext && !authContext.isHost
      ? String(raw.deviceName || authContext.deviceName || enforcedDeviceId).slice(0, 48)
      : String(raw.deviceName || body.deviceName || enforcedDeviceId).slice(0, 48);

    const sampleId = raw.sampleId
      ? String(raw.sampleId).slice(0, 128)
      : `${enforcedDeviceId}:${timestamp}:${String(raw.spotLabel || raw.manualLabel || '').slice(0, 32)}`;

    const dbmVal = raw.manualDbm !== undefined && raw.manualDbm !== null && raw.manualDbm !== ''
      ? Number(raw.manualDbm)
      : raw.emaDbm !== undefined && raw.emaDbm !== null
        ? Number(raw.emaDbm)
        : raw.dbm !== undefined && raw.dbm !== null
          ? Number(raw.dbm)
          : null;
    const pingVal = raw.emaPing !== undefined && raw.emaPing !== null
      ? Number(raw.emaPing)
      : raw.pingMs !== undefined && raw.pingMs !== null
        ? Number(raw.pingMs)
        : null;
    const connected = raw.connected !== false;
    const jitterMs = Number.isFinite(Number(raw.jitterMs)) ? Number(raw.jitterMs) : 0;
    const rawDrop = raw.probeDropPct !== undefined ? raw.probeDropPct : raw.packetLossPct;
    const probeDropPct = Number.isFinite(Number(rawDrop)) ? Number(rawDrop) : (connected ? 0 : 100);
    const stabilityScore = Number.isFinite(Number(raw.stabilityScore))
      ? Math.round(Number(raw.stabilityScore))
      : AeroSignal.calcStabilityScore({
          dbm: Number.isFinite(dbmVal) ? dbmVal : null,
          pingMs: Number.isFinite(pingVal) ? pingVal : null,
          jitterMs,
          packetLossPct: probeDropPct,
          connected
        });

    const fleet = this.getFleetSurvey();
    const surveyId = raw.surveyId
      ? String(raw.surveyId).slice(0, 64)
      : (fleet && fleet.active ? fleet.surveyId : null);

    return {
      sampleId,
      deviceId: enforcedDeviceId,
      deviceName: enforcedName,
      role: enforcedRole,
      timestamp,
      connected,
      dbm: raw.dbm !== null && raw.dbm !== undefined && Number.isFinite(Number(raw.dbm)) ? Number(raw.dbm) : null,
      emaDbm: raw.emaDbm !== null && raw.emaDbm !== undefined && Number.isFinite(Number(raw.emaDbm)) ? Number(raw.emaDbm) : (Number.isFinite(dbmVal) ? dbmVal : null),
      manualDbm: raw.manualDbm !== undefined && raw.manualDbm !== null && raw.manualDbm !== '' && Number.isFinite(Number(raw.manualDbm)) ? Number(raw.manualDbm) : null,
      pingMs: raw.pingMs !== null && raw.pingMs !== undefined && Number.isFinite(Number(raw.pingMs)) ? Number(raw.pingMs) : null,
      emaPing: raw.emaPing !== null && raw.emaPing !== undefined && Number.isFinite(Number(raw.emaPing)) ? Number(raw.emaPing) : (Number.isFinite(pingVal) ? pingVal : null),
      externalPingMs: raw.externalPingMs !== null && raw.externalPingMs !== undefined && Number.isFinite(Number(raw.externalPingMs)) ? Number(raw.externalPingMs) : null,
      gatewayPingMs: raw.gatewayPingMs !== null && raw.gatewayPingMs !== undefined && Number.isFinite(Number(raw.gatewayPingMs)) ? Number(raw.gatewayPingMs) : null,
      dnsMs: raw.dnsMs !== null && raw.dnsMs !== undefined && Number.isFinite(Number(raw.dnsMs)) ? Number(raw.dnsMs) : null,
      jitterMs,
      probeDropPct,
      packetLossPct: probeDropPct,
      stabilityScore,
      spotLabel: String(raw.spotLabel || raw.manualLabel || '').trim().slice(0, 64),
      ssid: raw.ssid ? String(raw.ssid).slice(0, 64) : null,
      bssid: raw.bssid ? String(raw.bssid).slice(0, 32) : null,
      band: raw.band ? String(raw.band).slice(0, 32) : null,
      channel: raw.channel !== null && raw.channel !== undefined && Number.isFinite(Number(raw.channel)) ? Number(raw.channel) : null,
      linkSpeedMbps: raw.linkSpeedMbps !== null && raw.linkSpeedMbps !== undefined && Number.isFinite(Number(raw.linkSpeedMbps)) ? Number(raw.linkSpeedMbps) : null,
      surveyId,
      steps: raw.steps !== undefined && raw.steps !== null && Number.isFinite(Number(raw.steps)) ? Math.max(0, Math.round(Number(raw.steps))) : null,
      distanceM: raw.distanceM !== undefined && raw.distanceM !== null && Number.isFinite(Number(raw.distanceM)) ? Number(Number(raw.distanceM).toFixed(1)) : null,
      headingDeg: raw.headingDeg !== undefined && raw.headingDeg !== null && Number.isFinite(Number(raw.headingDeg)) ? Math.round(((Number(raw.headingDeg) % 360) + 360) % 360) : null,
      posX: raw.posX !== undefined && raw.posX !== null && Number.isFinite(Number(raw.posX)) ? Number(Number(raw.posX).toFixed(2)) : null,
      posY: raw.posY !== undefined && raw.posY !== null && Number.isFinite(Number(raw.posY)) ? Number(Number(raw.posY).toFixed(2)) : null,
      lat: raw.lat !== undefined && raw.lat !== null && Number.isFinite(Number(raw.lat)) ? Number(raw.lat) : null,
      lng: raw.lng !== undefined && raw.lng !== null && Number.isFinite(Number(raw.lng)) ? Number(raw.lng) : null,
      gpsAccuracyM: raw.gpsAccuracyM !== undefined && raw.gpsAccuracyM !== null && Number.isFinite(Number(raw.gpsAccuracyM)) ? Math.round(Number(raw.gpsAccuracyM)) : null,
      motionState: raw.motionState === 'jalan' || raw.motionState === 'diam' ? raw.motionState : null,
      source: raw.source ? String(raw.source).slice(0, 32) : null
    };
  }

  _rowToSample(r) {
    return {
      sampleId: r.sample_id,
      deviceId: r.device_id,
      deviceName: r.device_name,
      role: r.role,
      timestamp: r.timestamp,
      connected: Boolean(r.connected),
      dbm: r.dbm,
      emaDbm: r.ema_dbm,
      manualDbm: r.manual_dbm,
      pingMs: r.ping_ms,
      emaPing: r.ema_ping,
      externalPingMs: r.external_ping_ms,
      gatewayPingMs: r.gateway_ping_ms,
      dnsMs: r.dns_ms,
      jitterMs: r.jitter_ms,
      probeDropPct: r.packet_loss_pct,
      packetLossPct: r.packet_loss_pct,
      stabilityScore: r.stability_score,
      spotLabel: r.spot_label || '',
      ssid: r.ssid,
      bssid: r.bssid,
      band: r.band,
      channel: r.channel,
      linkSpeedMbps: r.link_speed_mbps,
      surveyId: r.survey_id,
      steps: r.steps,
      distanceM: r.distance_m,
      headingDeg: r.heading_deg,
      posX: r.pos_x,
      posY: r.pos_y,
      lat: r.lat,
      lng: r.lng,
      gpsAccuracyM: r.gps_accuracy_m,
      motionState: r.motion_state,
      source: r.source
    };
  }

  _rowToDeadZone(r) {
    return {
      id: r.id,
      deviceId: r.device_id,
      deviceName: r.device_name,
      surveyId: r.survey_id || null,
      startedAt: r.started_at,
      endedAt: r.ended_at,
      durationMs: r.duration_ms,
      spotLabel: r.spot_label || '',
      reason: r.reason || ''
    };
  }

  _insertNormalizedSamples(list) {
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO samples (
        sample_id, device_id, device_name, role, timestamp, connected,
        dbm, ema_dbm, manual_dbm, ping_ms, ema_ping, external_ping_ms, gateway_ping_ms, dns_ms,
        jitter_ms, packet_loss_pct, stability_score, spot_label, ssid, bssid, band, channel, link_speed_mbps,
        survey_id, steps, distance_m, heading_deg, pos_x, pos_y, lat, lng, gps_accuracy_m, motion_state, source
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    let accepted = 0;
    let duplicatesSkipped = 0;
    for (const s of list) {
      const res = stmt.run(
        s.sampleId, s.deviceId, s.deviceName, s.role, s.timestamp, s.connected ? 1 : 0,
        s.dbm, s.emaDbm, s.manualDbm, s.pingMs, s.emaPing, s.externalPingMs, s.gatewayPingMs, s.dnsMs,
        s.jitterMs, s.probeDropPct, s.stabilityScore, s.spotLabel, s.ssid, s.bssid, s.band, s.channel, s.linkSpeedMbps,
        s.surveyId, s.steps, s.distanceM, s.headingDeg, s.posX, s.posY, s.lat, s.lng, s.gpsAccuracyM, s.motionState, s.source
      );
      if (Number(res.changes || 0) > 0) accepted++;
      else duplicatesSkipped++;
    }
    return { accepted, duplicatesSkipped };
  }

  _upsertDevice(sample) {
    const existing = this.db.prepare('SELECT color, last_seen FROM devices WHERE device_id = ?').get(sample.deviceId);
    const color = existing
      ? existing.color
      : sample.role === 'BASE' ? '#22C55E' : DEVICE_COLORS[this.colorIndex++ % DEVICE_COLORS.length];
    const lastSeen = existing ? Math.max(Number(existing.last_seen) || 0, sample.timestamp) : sample.timestamp;
    this.db.prepare(
      'INSERT OR REPLACE INTO devices (device_id, device_name, role, color, last_seen, last_sample_json) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(sample.deviceId, sample.deviceName, sample.role, color, lastSeen, JSON.stringify(sample));
  }

  ingestTelemetry(payload, authContext = null) {
    const body = payload || {};
    let incomingSamples = [];
    let incomingDeadZones = [];

    if (Array.isArray(body)) {
      incomingSamples = body;
    } else if (Array.isArray(body.samples)) {
      incomingSamples = body.samples;
      if (Array.isArray(body.deadZones)) incomingDeadZones = body.deadZones;
    } else if (body.deviceId || body.timestamp) {
      incomingSamples = [body];
      if (Array.isArray(body.deadZones)) incomingDeadZones = body.deadZones;
    }

    if (Array.isArray(body.deadZones) && !incomingDeadZones.length) {
      incomingDeadZones = body.deadZones;
    }

    // Cap single ingest batch size defensively
    if (incomingSamples.length > 2000) incomingSamples = incomingSamples.slice(0, 2000);
    if (incomingDeadZones.length > 500) incomingDeadZones = incomingDeadZones.slice(0, 500);

    const normalizedList = [];
    for (const raw of incomingSamples) {
      if (!raw || typeof raw !== 'object') continue;
      normalizedList.push(this._normalizeSample(raw, body, authContext));
    }

    const latestByDevice = new Map();
    const affectedSurveySamples = new Map();
    let touchedSpotLabel = false;

    let accepted = 0;
    let duplicatesSkipped = 0;
    let deadZonesAccepted = 0;
    const affectedSurveyDeadZones = new Map();

    this.db.exec('BEGIN');
    try {
      const stmtSample = this.db.prepare(`
        INSERT OR IGNORE INTO samples (
          sample_id, device_id, device_name, role, timestamp, connected,
          dbm, ema_dbm, manual_dbm, ping_ms, ema_ping, external_ping_ms, gateway_ping_ms, dns_ms,
          jitter_ms, packet_loss_pct, stability_score, spot_label, ssid, bssid, band, channel, link_speed_mbps,
          survey_id, steps, distance_m, heading_deg, pos_x, pos_y, lat, lng, gps_accuracy_m, motion_state, source
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const s of normalizedList) {
        const res = stmtSample.run(
          s.sampleId, s.deviceId, s.deviceName, s.role, s.timestamp, s.connected ? 1 : 0,
          s.dbm, s.emaDbm, s.manualDbm, s.pingMs, s.emaPing, s.externalPingMs, s.gatewayPingMs, s.dnsMs,
          s.jitterMs, s.probeDropPct, s.stabilityScore, s.spotLabel, s.ssid, s.bssid, s.band, s.channel, s.linkSpeedMbps,
          s.surveyId, s.steps, s.distanceM, s.headingDeg, s.posX, s.posY, s.lat, s.lng, s.gpsAccuracyM, s.motionState, s.source
        );
        if (Number(res.changes || 0) > 0) {
          accepted++;
          if (s.spotLabel) touchedSpotLabel = true;
          const prev = latestByDevice.get(s.deviceId);
          if (!prev || s.timestamp >= prev.timestamp) latestByDevice.set(s.deviceId, s);
          if (s.surveyId) {
            if (!affectedSurveySamples.has(s.surveyId)) affectedSurveySamples.set(s.surveyId, []);
            affectedSurveySamples.get(s.surveyId).push(s);
          }
        } else {
          duplicatesSkipped++;
        }
      }

      for (const sample of latestByDevice.values()) {
        this._upsertDevice(sample);
      }

      const fleet = this.getFleetSurvey();
      const stmtDz = this.db.prepare(
        'INSERT OR IGNORE INTO dead_zones (id, device_id, device_name, survey_id, started_at, ended_at, duration_ms, spot_label, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
      );
      for (const dz of incomingDeadZones) {
        if (!dz || typeof dz !== 'object') continue;
        const startedAt = Number(dz.startedAt) || Date.now();
        const endedAt = Number(dz.endedAt) || startedAt;
        const deviceId = authContext && !authContext.isHost
          ? authContext.deviceId
          : sanitizeId(dz.deviceId || body.deviceId || 'probe-unknown', 'dev');
        const deviceName = authContext && !authContext.isHost
          ? String(dz.deviceName || authContext.deviceName || deviceId).slice(0, 48)
          : String(dz.deviceName || body.deviceName || deviceId).slice(0, 48);
        const id = dz.id ? String(dz.id).slice(0, 128) : `dz:${deviceId}:${startedAt}`;
        const surveyId = dz.surveyId
          ? String(dz.surveyId).slice(0, 64)
          : (fleet && fleet.active ? fleet.surveyId : null);
        const durationMs = Number.isFinite(Number(dz.durationMs)) ? Math.max(0, Number(dz.durationMs)) : Math.max(0, endedAt - startedAt);
        const spotLabel = String(dz.spotLabel || '').trim().slice(0, 64);
        const reason = String(dz.reason || 'Koneksi terputus / timeout').slice(0, 160);

        const res = stmtDz.run(id, deviceId, deviceName, surveyId, startedAt, endedAt, durationMs, spotLabel, reason);
        if (Number(res.changes || 0) > 0) {
          deadZonesAccepted++;
          if (surveyId) {
            if (!affectedSurveyDeadZones.has(surveyId)) affectedSurveyDeadZones.set(surveyId, []);
            affectedSurveyDeadZones.get(surveyId).push({
              id, deviceId, deviceName, surveyId, startedAt, endedAt, durationMs, spotLabel, reason
            });
          }
        }
      }

      // Batched late-flush attachment to already-saved sessions (O(N log N) ONCE per affected session!)
      const allAffectedSurveys = new Set([
        ...affectedSurveySamples.keys(),
        ...affectedSurveyDeadZones.keys()
      ]);
      for (const sid of allAffectedSurveys) {
        const sessRow = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(sid);
        if (!sessRow) continue;
        const existingSamples = safeJsonParse(sessRow.samples_json, []);
        const existingDeadZones = safeJsonParse(sessRow.dead_zones_json, []);
        const existingDevices = safeJsonParse(sessRow.devices_json, []);

        const sampleIdSet = new Set(existingSamples.map((x) => x.sampleId));
        const dzIdSet = new Set(existingDeadZones.map((x) => x.id));
        const devIdSet = new Set(existingDevices.map((d) => d.deviceId));
        let changed = false;

        for (const s of affectedSurveySamples.get(sid) || []) {
          if (!sampleIdSet.has(s.sampleId)) {
            sampleIdSet.add(s.sampleId);
            existingSamples.push(s);
            changed = true;
            if (!devIdSet.has(s.deviceId)) {
              devIdSet.add(s.deviceId);
              existingDevices.push({ deviceId: s.deviceId, deviceName: s.deviceName, role: s.role });
            }
          }
        }
        for (const dz of affectedSurveyDeadZones.get(sid) || []) {
          if (!dzIdSet.has(dz.id)) {
            dzIdSet.add(dz.id);
            existingDeadZones.push(dz);
            changed = true;
          }
        }

        if (changed) {
          existingSamples.sort((a, b) => (Number(a.timestamp) || 0) - (Number(b.timestamp) || 0));
          existingDeadZones.sort((a, b) => (Number(a.startedAt) || 0) - (Number(b.startedAt) || 0));
          const updatedSummary = AeroSignal.summarizeSurvey({
            samples: existingSamples,
            deadZones: existingDeadZones
          });
          this.db.prepare(
            'UPDATE sessions SET devices_json = ?, samples_json = ?, dead_zones_json = ?, summary_json = ? WHERE id = ?'
          ).run(
            JSON.stringify(existingDevices),
            JSON.stringify(existingSamples),
            JSON.stringify(existingDeadZones),
            JSON.stringify(updatedSummary),
            sid
          );
        }
      }

      this._ingestCounter += accepted;
      if (this._ingestCounter >= 500) {
        this._ingestCounter = 0;
        this._pruneOldLiveSamples();
      }

      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch (_) {}
      throw err;
    }

    if (touchedSpotLabel || deadZonesAccepted > 0) {
      this._winnerSpotDirty = true;
    }

    return { accepted, duplicatesSkipped, deadZonesAccepted };
  }

  _pruneOldLiveSamples() {
    const cntRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM samples').get();
    const count = cntRow ? Number(cntRow.cnt) : 0;
    if (count > MAX_LIVE_SAMPLES) {
      const toDelete = count - MAX_LIVE_SAMPLES;
      this.db.prepare(
        'DELETE FROM samples WHERE sample_id IN (SELECT sample_id FROM samples ORDER BY timestamp ASC LIMIT ?)'
      ).run(toDelete);
    }
  }

  _computeWinnerSpot() {
    if (!this._winnerSpotDirty) return this._winnerSpotCache;
    const rows = this.db.prepare(`
      SELECT
        spot_label,
        COUNT(*) AS sample_count,
        SUM(CASE WHEN connected = 0 THEN 1 ELSE 0 END) AS offline_count,
        AVG(stability_score) AS avg_score,
        AVG(COALESCE(manual_dbm, ema_dbm, dbm)) AS avg_dbm,
        AVG(COALESCE(ema_ping, ping_ms)) AS avg_ping
      FROM samples
      WHERE spot_label IS NOT NULL AND spot_label != ''
      GROUP BY spot_label
      ORDER BY avg_score DESC, avg_dbm DESC, avg_ping ASC, sample_count DESC
      LIMIT 1
    `).all();

    if (!rows.length) {
      this._winnerSpotCache = null;
    } else {
      const r = rows[0];
      const avgScore = Math.round(Number(r.avg_score) || 0);
      const avgDbm = r.avg_dbm !== null && r.avg_dbm !== undefined ? Number(Number(r.avg_dbm).toFixed(1)) : null;
      const avgPing = r.avg_ping !== null && r.avg_ping !== undefined ? Number(Number(r.avg_ping).toFixed(1)) : null;
      this._winnerSpotCache = {
        spotLabel: r.spot_label,
        avgScore,
        avgDbm,
        avgPing,
        sampleCount: Number(r.sample_count) || 0,
        offlineCount: Number(r.offline_count) || 0,
        tier: AeroSignal.getSignalTier({
          dbm: avgDbm,
          stabilityScore: avgScore,
          connected: Number(r.offline_count) < Number(r.sample_count)
        })
      };
    }
    this._winnerSpotDirty = false;
    return this._winnerSpotCache;
  }

  getTelemetry({ since = 0, deviceId = null, limit = 300 } = {}) {
    const sinceNum = Number(since) || 0;
    const safeLimit = Math.min(2000, Math.max(10, Number(limit) || 300));

    let sampleRows;
    if (sinceNum > 0 && deviceId) {
      sampleRows = this.db.prepare(
        'SELECT * FROM (SELECT * FROM samples WHERE timestamp > ? AND device_id = ? ORDER BY timestamp DESC LIMIT ?) ORDER BY timestamp ASC'
      ).all(sinceNum, String(deviceId), safeLimit);
    } else if (sinceNum > 0) {
      sampleRows = this.db.prepare(
        'SELECT * FROM (SELECT * FROM samples WHERE timestamp > ? ORDER BY timestamp DESC LIMIT ?) ORDER BY timestamp ASC'
      ).all(sinceNum, safeLimit);
    } else if (deviceId) {
      sampleRows = this.db.prepare(
        'SELECT * FROM (SELECT * FROM samples WHERE device_id = ? ORDER BY timestamp DESC LIMIT ?) ORDER BY timestamp ASC'
      ).all(String(deviceId), safeLimit);
    } else {
      sampleRows = this.db.prepare(
        'SELECT * FROM (SELECT * FROM samples ORDER BY timestamp DESC LIMIT ?) ORDER BY timestamp ASC'
      ).all(safeLimit);
    }

    // Lightweight device DTOs: NO 300-sample history blob!
    const devRows = this.db.prepare('SELECT device_id, device_name, role, color, last_seen, last_sample_json FROM devices ORDER BY last_seen DESC').all();
    const countRows = this.db.prepare('SELECT device_id, COUNT(*) AS cnt FROM samples GROUP BY device_id').all();
    const countMap = new Map(countRows.map((r) => [r.device_id, Number(r.cnt)]));

    const devices = devRows.map((d) => ({
      deviceId: d.device_id,
      deviceName: d.device_name,
      role: d.role,
      color: d.color,
      lastSeen: d.last_seen,
      sampleCount: countMap.get(d.device_id) || 0,
      lastSample: safeJsonParse(d.last_sample_json, null)
    }));

    const dzRows = this.db.prepare('SELECT * FROM dead_zones ORDER BY started_at DESC LIMIT 100').all().reverse();

    return {
      devices,
      samples: sampleRows.map((r) => this._rowToSample(r)),
      deadZones: dzRows.map((r) => this._rowToDeadZone(r)),
      winnerSpot: this._computeWinnerSpot(),
      fleetSurvey: this.getFleetSurvey(),
      serverTime: Date.now()
    };
  }

  startFleetSurvey({ startedBy = 'Laptop Utama', title = '' } = {}) {
    const startedAt = Date.now();
    const surveyId = `fleet_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const label = String(title || '').trim() || `Survei Lokasi ${new Date(startedAt).toLocaleString('id-ID', { dateStyle: 'short', timeStyle: 'short' })}`;
    const fleet = {
      active: true,
      surveyId,
      startedAt,
      endedAt: null,
      startedBy: String(startedBy || 'Laptop Utama').slice(0, 48),
      title: label.slice(0, 80)
    };
    this.setFleetSurvey(fleet);
    return fleet;
  }

  stopFleetSurvey() {
    const fsState = this.getFleetSurvey();
    const endedAt = Date.now();
    if (!fsState || !fsState.active) {
      return { fleetSurvey: fsState, session: null };
    }
    const surveyId = fsState.surveyId;
    const startedAt = fsState.startedAt || endedAt;
    const title = fsState.title || 'Survei Lokasi';

    const updatedFleet = { ...fsState, active: false, endedAt };
    this.setFleetSurvey(updatedFleet);

    const sampleRows = this.db.prepare(
      'SELECT * FROM samples WHERE survey_id = ? OR (timestamp >= ? AND timestamp <= ?) ORDER BY timestamp ASC'
    ).all(surveyId, startedAt - 2000, endedAt + 2000);
    const samples = sampleRows.map((r) => this._rowToSample(r));

    const dzRows = this.db.prepare(
      'SELECT * FROM dead_zones WHERE survey_id = ? OR (started_at >= ? AND started_at <= ?) OR (ended_at >= ? AND ended_at <= ?) ORDER BY started_at ASC'
    ).all(surveyId, startedAt - 2000, endedAt + 2000, startedAt, endedAt + 2000);
    const deadZones = dzRows.map((r) => this._rowToDeadZone(r));

    const devMap = new Map();
    for (const s of samples) {
      if (!devMap.has(s.deviceId)) {
        devMap.set(s.deviceId, { deviceId: s.deviceId, deviceName: s.deviceName, role: s.role });
      }
    }

    const session = this.saveSession({
      id: surveyId,
      title,
      isFleet: true,
      startedAt,
      endedAt,
      devices: Array.from(devMap.values()),
      samples,
      deadZones,
      summary: AeroSignal.summarizeSurvey({ samples, deadZones })
    });

    return { fleetSurvey: updatedFleet, session };
  }

  buildCombinedFromLive({ since = 0, until = Date.now() } = {}) {
    const sinceNum = Number(since) || 0;
    const untilNum = Number(until) || Date.now();
    const sampleRows = this.db.prepare(
      'SELECT * FROM samples WHERE timestamp >= ? AND timestamp <= ? ORDER BY timestamp ASC'
    ).all(sinceNum, untilNum);
    const samples = sampleRows.map((r) => this._rowToSample(r));

    const dzRows = this.db.prepare(
      'SELECT * FROM dead_zones WHERE started_at >= ? AND started_at <= ? ORDER BY started_at ASC'
    ).all(sinceNum, untilNum);
    const deadZones = dzRows.map((r) => this._rowToDeadZone(r));

    const devMap = new Map();
    for (const s of samples) {
      if (!devMap.has(s.deviceId)) {
        devMap.set(s.deviceId, { deviceId: s.deviceId, deviceName: s.deviceName, role: s.role });
      }
    }

    return {
      version: VERSION,
      combinedAt: Date.now(),
      devices: Array.from(devMap.values()),
      samples,
      deadZones,
      summary: AeroSignal.summarizeSurvey({ samples, deadZones })
    };
  }

  renameSessionSegment(sessionId, { segmentId, startedAt, endedAt, name, deviceId = null }) {
    const cleanName = String(name || '').trim().slice(0, 64);
    if (!cleanName) return null;

    if (sessionId === 'live') {
      const t0 = Number(startedAt);
      const t1 = Number(endedAt);
      if (!Number.isFinite(t0) || !Number.isFinite(t1) || t0 <= 0 || t1 < t0) return null;
      if (deviceId) {
        this.db.prepare('UPDATE samples SET spot_label = ? WHERE timestamp >= ? AND timestamp <= ? AND device_id = ?').run(cleanName, t0, t1, String(deviceId));
      } else {
        this.db.prepare("UPDATE samples SET spot_label = ? WHERE timestamp >= ? AND timestamp <= ? AND role != 'BASE'").run(cleanName, t0, t1);
      }
      this._winnerSpotDirty = true;
      return this.buildCombinedFromLive({});
    }

    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(String(sessionId));
    if (!row) return null;
    const samples = safeJsonParse(row.samples_json, []);
    const deadZones = safeJsonParse(row.dead_zones_json, []);
    const summary = safeJsonParse(row.summary_json, null);
    const segs = summary && Array.isArray(summary.segments)
      ? summary.segments
      : AeroSignal.extractWalkSegments(samples);
    const targetSeg = segs.find((sg) => sg.id === segmentId);
    const t0 = targetSeg ? Number(targetSeg.startedAt) : Number(startedAt);
    const t1 = targetSeg ? Number(targetSeg.endedAt) : Number(endedAt);
    if (!Number.isFinite(t0) || !Number.isFinite(t1) || t0 <= 0 || t1 < t0) return null;

    const targetDevId = deviceId || (targetSeg && targetSeg.deviceId) || null;
    for (const s of samples) {
      if (s.timestamp >= t0 && s.timestamp <= t1) {
        if (targetDevId) {
          if (s.deviceId === targetDevId) s.spotLabel = cleanName;
        } else if (String(s.role || '').toUpperCase() !== 'BASE') {
          s.spotLabel = cleanName;
        }
      }
    }

    const newSummary = AeroSignal.summarizeSurvey({ samples, deadZones });
    this.db.prepare('UPDATE sessions SET samples_json = ?, summary_json = ? WHERE id = ?').run(
      JSON.stringify(samples),
      JSON.stringify(newSummary),
      row.id
    );
    return this.getSession(row.id);
  }

  // --- Spots CRUD ---
  listSpots() {
    const rows = this.db.prepare('SELECT * FROM spots ORDER BY stability_score DESC, updated_at DESC').all();
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      deviceName: r.device_name,
      role: r.role,
      dbm: r.dbm,
      pingMs: r.ping_ms,
      jitterMs: r.jitter_ms,
      stabilityScore: r.stability_score,
      band: r.band,
      notes: r.notes,
      createdAt: r.created_at,
      updatedAt: r.updated_at
    }));
  }

  addSpot(data) {
    const now = Date.now();
    const spot = {
      id: sanitizeId(data.id || `spot_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`, 'spot'),
      name: String(data.name || 'Titik Baru').trim().slice(0, 64),
      deviceName: String(data.deviceName || 'Perangkat').slice(0, 48),
      role: String(data.role || 'PROBE').toUpperCase(),
      dbm: data.dbm !== undefined && data.dbm !== null && data.dbm !== '' && Number.isFinite(Number(data.dbm)) ? Number(data.dbm) : null,
      pingMs: data.pingMs !== undefined && data.pingMs !== null && data.pingMs !== '' && Number.isFinite(Number(data.pingMs)) ? Number(data.pingMs) : null,
      jitterMs: Number.isFinite(Number(data.jitterMs)) ? Number(data.jitterMs) : 0,
      stabilityScore: Number.isFinite(Number(data.stabilityScore)) ? Math.round(Number(data.stabilityScore)) : 0,
      band: data.band ? String(data.band).slice(0, 32) : null,
      notes: String(data.notes || '').slice(0, 160),
      createdAt: Number(data.createdAt) || now,
      updatedAt: now
    };
    this.db.prepare(
      'INSERT OR REPLACE INTO spots (id, name, device_name, role, dbm, ping_ms, jitter_ms, stability_score, band, notes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      spot.id, spot.name, spot.deviceName, spot.role, spot.dbm, spot.pingMs,
      spot.jitterMs, spot.stabilityScore, spot.band, spot.notes, spot.createdAt, spot.updatedAt
    );
    return spot;
  }

  updateSpot(id, patch) {
    const row = this.db.prepare('SELECT * FROM spots WHERE id = ?').get(String(id));
    if (!row) return null;
    const name = patch.name !== undefined ? (String(patch.name).trim().slice(0, 64) || row.name) : row.name;
    const notes = patch.notes !== undefined ? String(patch.notes).slice(0, 160) : row.notes;
    const dbm = patch.dbm !== undefined
      ? (patch.dbm === null || patch.dbm === '' ? null : Number(patch.dbm))
      : row.dbm;
    const updatedAt = Date.now();
    this.db.prepare('UPDATE spots SET name = ?, notes = ?, dbm = ?, updated_at = ? WHERE id = ?').run(
      name, notes, Number.isFinite(dbm) ? dbm : null, updatedAt, row.id
    );
    return {
      id: row.id,
      name,
      deviceName: row.device_name,
      role: row.role,
      dbm: Number.isFinite(dbm) ? dbm : null,
      pingMs: row.ping_ms,
      jitterMs: row.jitter_ms,
      stabilityScore: row.stability_score,
      band: row.band,
      notes,
      createdAt: row.created_at,
      updatedAt
    };
  }

  deleteSpot(id) {
    const res = this.db.prepare('DELETE FROM spots WHERE id = ?').run(String(id));
    return Number(res.changes || 0) > 0;
  }

  // --- Sessions CRUD ---
  _rowToSession(r, includeSamples = true) {
    return {
      id: r.id,
      title: r.title,
      isFleet: Boolean(r.is_fleet),
      startedAt: r.started_at,
      endedAt: r.ended_at,
      createdAt: r.created_at,
      devices: safeJsonParse(r.devices_json, []),
      samples: includeSamples ? safeJsonParse(r.samples_json, []) : undefined,
      deadZones: includeSamples ? safeJsonParse(r.dead_zones_json, []) : undefined,
      summary: safeJsonParse(r.summary_json, {})
    };
  }

  getSession(id) {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(String(id));
    return row ? this._rowToSession(row, true) : null;
  }

  listSessions({ summaryOnly = false } = {}) {
    const rows = this.db.prepare('SELECT * FROM sessions ORDER BY ended_at DESC, created_at DESC LIMIT ?').all(MAX_SESSIONS);
    return rows.map((r) => this._rowToSession(r, !summaryOnly));
  }

  saveSession(data) {
    const samples = Array.isArray(data.samples) ? data.samples.slice(0, 25000) : [];
    const deadZones = Array.isArray(data.deadZones) ? data.deadZones.slice(0, 2000) : [];
    const summary = data.summary || AeroSignal.summarizeSurvey({ samples, deadZones });
    const now = Date.now();
    const session = {
      id: sanitizeId(data.id || `sess_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`, 'sess'),
      title: String(data.title || 'Survei Wi-Fi').trim().slice(0, 80),
      isFleet: Boolean(data.isFleet),
      startedAt: Number(data.startedAt) || now,
      endedAt: Number(data.endedAt) || now,
      createdAt: Number(data.createdAt) || now,
      devices: Array.isArray(data.devices) ? data.devices : [],
      samples,
      deadZones,
      summary
    };

    this.db.prepare(
      'INSERT OR REPLACE INTO sessions (id, title, is_fleet, started_at, ended_at, created_at, devices_json, samples_json, dead_zones_json, summary_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      session.id,
      session.title,
      session.isFleet ? 1 : 0,
      session.startedAt,
      session.endedAt,
      session.createdAt,
      JSON.stringify(session.devices),
      JSON.stringify(session.samples),
      JSON.stringify(session.deadZones),
      JSON.stringify(session.summary)
    );

    // Keep latest MAX_SESSIONS
    this.db.prepare(
      'DELETE FROM sessions WHERE id NOT IN (SELECT id FROM sessions ORDER BY ended_at DESC, created_at DESC LIMIT ?)'
    ).run(MAX_SESSIONS);

    return session;
  }

  renameSession(id, title) {
    const clean = String(title || '').trim().slice(0, 80);
    if (!clean) return null;
    const res = this.db.prepare('UPDATE sessions SET title = ? WHERE id = ?').run(clean, String(id));
    if (Number(res.changes || 0) === 0) return null;
    return this.getSession(id);
  }

  deleteSession(id) {
    const res = this.db.prepare('DELETE FROM sessions WHERE id = ?').run(String(id));
    return Number(res.changes || 0) > 0;
  }

  // --- Snapshots CRUD (magic-byte validated!) ---
  addSnapshot(data = {}, authContext = null) {
    const dataUrl = String(data.imageDataUrl || '');
    const match = dataUrl.match(/^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=\r\n]+)$/i);
    if (!match) {
      throw new Error('Format gambar tidak valid (gunakan JPEG/PNG/WebP base64).');
    }
    const ext = match[1].toLowerCase() === 'jpeg' ? 'jpg' : match[1].toLowerCase();
    const buf = Buffer.from(match[2], 'base64');
    if (buf.length < 12 || buf.length > MAX_SNAPSHOT_BYTES) {
      throw new Error('Ukuran gambar harus antara 12 byte sampai 1.5 MB.');
    }
    if (!validateImageMagicBytes(buf, ext)) {
      throw new Error('Isi file gambar tidak sesuai dengan format JPEG/PNG/WebP yang sah.');
    }

    this._ensureDir();
    const id = `snap_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const filename = `${id}.${ext}`;
    fs.writeFileSync(path.join(this.snapshotsDir, filename), buf);

    const deviceId = authContext && !authContext.isHost
      ? authContext.deviceId
      : sanitizeId(data.deviceId || 'unknown', 'dev');
    const deviceName = authContext && !authContext.isHost
      ? String(data.deviceName || authContext.deviceName || deviceId).slice(0, 48)
      : String(data.deviceName || data.deviceId || 'Perangkat').slice(0, 48);
    const role = authContext && !authContext.isHost
      ? authContext.role
      : String(data.role || 'PROBE').toUpperCase();

    const snap = {
      id,
      filename,
      url: `/snapshots/${filename}`,
      timestamp: Number(data.timestamp) || Date.now(),
      deviceId,
      deviceName,
      role,
      reason: String(data.reason || 'Foto Manual').slice(0, 64),
      spotLabel: String(data.spotLabel || '').trim().slice(0, 64),
      stabilityScore: Number.isFinite(Number(data.stabilityScore)) ? Math.round(Number(data.stabilityScore)) : null,
      emaDbm: data.emaDbm !== undefined && data.emaDbm !== null && Number.isFinite(Number(data.emaDbm)) ? Number(Number(data.emaDbm).toFixed(1)) : null,
      emaPing: data.emaPing !== undefined && data.emaPing !== null && Number.isFinite(Number(data.emaPing)) ? Math.round(Number(data.emaPing)) : null,
      source: data.source === 'video-crop' ? 'video-crop' : 'camera'
    };

    this.db.prepare(
      'INSERT INTO snapshots (id, filename, url, timestamp, device_id, device_name, role, reason, spot_label, stability_score, ema_dbm, ema_ping, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      snap.id, snap.filename, snap.url, snap.timestamp, snap.deviceId, snap.deviceName, snap.role,
      snap.reason, snap.spotLabel, snap.stabilityScore, snap.emaDbm, snap.emaPing, snap.source
    );

    const overflow = this.db.prepare(
      'SELECT id, filename FROM snapshots ORDER BY timestamp DESC LIMIT -1 OFFSET ?'
    ).all(MAX_SNAPSHOTS);
    for (const old of overflow) {
      this.db.prepare('DELETE FROM snapshots WHERE id = ?').run(old.id);
      try { fs.rmSync(path.join(this.snapshotsDir, path.basename(old.filename)), { force: true }); } catch (_) {}
    }

    return snap;
  }

  listSnapshots({ since = 0, until = Infinity } = {}) {
    const s = Number(since) || 0;
    const u = Number.isFinite(Number(until)) ? Number(until) : Number.MAX_SAFE_INTEGER;
    const rows = this.db.prepare(
      'SELECT * FROM snapshots WHERE timestamp >= ? AND timestamp <= ? ORDER BY timestamp DESC'
    ).all(s, u);
    return rows.map((r) => ({
      id: r.id,
      filename: r.filename,
      url: r.url,
      timestamp: r.timestamp,
      deviceId: r.device_id,
      deviceName: r.device_name,
      role: r.role,
      reason: r.reason,
      spotLabel: r.spot_label,
      stabilityScore: r.stability_score,
      emaDbm: r.ema_dbm,
      emaPing: r.ema_ping,
      source: r.source
    }));
  }

  deleteSnapshot(id) {
    const row = this.db.prepare('SELECT filename FROM snapshots WHERE id = ?').get(String(id));
    if (!row) return false;
    this.db.prepare('DELETE FROM snapshots WHERE id = ?').run(String(id));
    try {
      fs.rmSync(path.join(this.snapshotsDir, path.basename(row.filename)), { force: true });
    } catch (_) {}
    return true;
  }

  reset() {
    this.db.exec(`
      BEGIN;
      DELETE FROM devices;
      DELETE FROM samples;
      DELETE FROM dead_zones;
      DELETE FROM spots;
      DELETE FROM sessions;
      DELETE FROM snapshots;
      COMMIT;
    `);
    this.colorIndex = 0;
    this._winnerSpotCache = null;
    this._winnerSpotDirty = true;
    this.setFleetSurvey({
      active: false,
      surveyId: null,
      startedAt: null,
      endedAt: null,
      startedBy: null,
      title: null
    });

    // Clean ALL snapshot files on disk (fixes F-P1-03 orphan photo leak!)
    try {
      if (fs.existsSync(this.snapshotsDir)) {
        for (const f of fs.readdirSync(this.snapshotsDir)) {
          fs.rmSync(path.join(this.snapshotsDir, f), { force: true, recursive: true });
        }
      }
    } catch (_) {}
  }
}

module.exports = { AeroStore, validateImageMagicBytes };
