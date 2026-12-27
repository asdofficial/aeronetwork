'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const AeroSignal = require('../shared/signal');
const { parseWindowsNetsh, parseWindowsDefaultGateway } = require('../lib/wifiScanner');
const { AeroStore } = require('../lib/store');
const { VERSION } = require('../lib/version');
const { startServer } = require('../server');

async function run() {
  const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aero-qa-v2-'));
  // Ephemeral port 0 + strict 127.0.0.1 loopback (never exposes LAN during tests!)
  const handle = await startServer(0, {
    host: '127.0.0.1',
    dataDir: tempDataDir,
    disablePoller: true,
    requireExplicitHostToken: true
  });

  const baseUrl = `http://127.0.0.1:${handle.port}`;
  const hostHeaders = {
    'Content-Type': 'application/json',
    'X-Aero-Token': handle.auth.hostToken,
    'X-Requested-With': 'AeroNetwork'
  };

  const results = [];
  const check = async (name, fn) => {
    await fn();
    results.push({ name, status: 'PASS' });
    console.log(`[PASS] ${name}`);
  };

  try {
    // 1. Signal Math, Ping Stats & Thresholds
    await check('1. EMA smoothing, ping stats (median/min/max/jitter), and hysteresis', async () => {
      const inputs = [-78, -61, -76, -79];
      let prev = null;
      const outputs = inputs.map((v) => {
        prev = AeroSignal.calcEMA(prev, v, 0.25);
        return prev;
      });
      assert.deepStrictEqual(outputs, [-78, -73.75, -74.31, -75.48]);
      assert.strictEqual(AeroSignal.shouldTriggerAlert(-70, -72.5, 3), false);
      assert.strictEqual(AeroSignal.shouldTriggerAlert(-70, -73.0, 3), true);

      const ps = AeroSignal.calcPingStats([20, 40, 22, 30, 28]);
      assert.strictEqual(ps.min, 20);
      assert.strictEqual(ps.max, 40);
      assert.strictEqual(ps.median, 28);
      assert.strictEqual(ps.latest, 28);
      assert.ok(ps.jitterMs > 0);
    });

    // 2. Locale-agnostic Windows netsh parser & 6 GHz + gateway parser
    await check('2. Windows netsh parser works on EN, ID locales, 6 GHz, and gateway routes', async () => {
      const idNetsh = [
        '    Nama                   : Wi-Fi',
        '    Status                 : terhubung',
        '    SSID                   : Rumah-6E',
        '    BSSID                  : aa:bb:cc:dd:ee:ff',
        '    Tipe radio             : 802.11ax',
        '    Pita                   : 6 GHz',
        '    Saluran                : 37',
        '    Kecepatan terima (Mbps): 1201',
        '    Kecepatan kirim (Mbps) : 1201',
        '    Sinyal                 : 92%'
      ].join('\r\n');
      const parsedId = parseWindowsNetsh(idNetsh);
      assert.strictEqual(parsedId.connected, true);
      assert.strictEqual(parsedId.ssid, 'Rumah-6E');
      assert.strictEqual(parsedId.band, '6 GHz');
      assert.strictEqual(parsedId.channel, 37);
      assert.strictEqual(parsedId.signalPct, 92);
      assert.strictEqual(parsedId.rssiEstimated, true);

      const unknownLocaleNetsh = [
        '    Adapter                : WLAN0',
        '    Zustand                : Verbunden',
        '    SSID                   : Office-5G',
        '    AP BSSID               : 11:22:33:44:55:66',
        '    Funktyp                : 802.11ac',
        '    Kanal                  : 36',
        '    Signal                 : 80%'
      ].join('\r\n');
      const parsedDe = parseWindowsNetsh(unknownLocaleNetsh);
      assert.strictEqual(parsedDe.connected, true);
      assert.strictEqual(parsedDe.band, '5 GHz');

      const gw = parseWindowsDefaultGateway('          0.0.0.0          0.0.0.0     192.168.1.1    192.168.1.25     25');
      assert.strictEqual(gw.gatewayIp, '192.168.1.1');
      assert.strictEqual(gw.localIp, '192.168.1.25');
    });

    // 3. Honest Layered Diagnosis & Workloads (never blames ISP on tunnel or <3 samples)
    await check('3. Layered diagnosis & workloads enforce sample minimum and tunnel honesty', async () => {
      const ins = AeroSignal.diagnoseConnection({ connected: true, sampleCount: 1, dbm: -60, externalPingMs: 250 });
      assert.strictEqual(ins.code, 'insufficient_data');

      const tun = AeroSignal.diagnoseConnection({ connected: true, sampleCount: 10, dbm: null, pingMs: 140, externalPingMs: null, isTunnel: true });
      assert.strictEqual(tun.code, 'tunnel_probe');

      const dnsFail = AeroSignal.diagnoseConnection({ connected: true, sampleCount: 5, dbm: -55, gatewayPingMs: 4, dnsOk: false, externalOk: false });
      assert.strictEqual(dnsFail.code, 'dns_failed');

      const wl = AeroSignal.evaluateWorkloads({ connected: true, sampleCount: 10, gatewayPingMs: 3, externalPingMs: 25, jitterMs: 3, probeDropPct: 0 });
      assert.strictEqual(wl.gaming.status, 'good');
      assert.strictEqual(wl.videoCall.status, 'good');
      assert.strictEqual(wl.localTransfer.status, 'good');
    });

    // 4. P0 Security: Auth gates, Cloudflare proxy bypass blocked, CSRF blocked, Companion RBAC
    await check('4. Security gates block unauth, tunnel-proxied host calls, CSRF, and role escalation', async () => {
      // Unauthenticated data access -> 401
      for (const ep of ['/api/telemetry', '/api/sessions', '/api/spots', '/api/snapshots', '/api/base-metrics', '/api/info']) {
        const res = await fetch(baseUrl + ep);
        assert.strictEqual(res.status, 401, `${ep} must require auth`);
      }

      // Proxied Cloudflare header on loopback MUST be blocked on Host routes (fixes SEC-01!)
      const proxiedShutdown = await fetch(baseUrl + '/api/shutdown', {
        method: 'POST',
        headers: { ...hostHeaders, 'CF-Connecting-IP': '203.0.113.10' },
        body: '{}'
      });
      assert.strictEqual(proxiedShutdown.status, 403, 'Proxied request must NEVER pass host guard');

      const proxiedTunnel = await fetch(baseUrl + '/api/tunnel/start', {
        method: 'POST',
        headers: { ...hostHeaders, 'X-Forwarded-For': '203.0.113.10' },
        body: JSON.stringify({ consent: true })
      });
      assert.strictEqual(proxiedTunnel.status, 403);

      // Tunnel start without explicit consent -> 400
      const noConsent = await fetch(baseUrl + '/api/tunnel/start', {
        method: 'POST',
        headers: hostHeaders,
        body: JSON.stringify({})
      });
      assert.strictEqual(noConsent.status, 400);

      // Cross-origin CSRF -> 403
      const csrfRes = await fetch(baseUrl + '/api/reset', {
        method: 'POST',
        headers: { ...hostHeaders, Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' },
        body: '{}'
      });
      assert.strictEqual(csrfRes.status, 403);

      // Security headers present
      const healthRes = await fetch(baseUrl + '/api/health');
      assert.strictEqual(healthRes.headers.get('x-content-type-options'), 'nosniff');
      assert.strictEqual(healthRes.headers.get('x-frame-options'), 'DENY');
      assert.ok(healthRes.headers.get('content-security-policy'));
      const healthJson = await healthRes.json();
      assert.strictEqual(healthJson.version, VERSION);
      assert.strictEqual(healthJson.bootNonce, handle.auth.bootNonce);
    });

    // 5. QR Pairing, Companion RBAC & Revocation
    await check('5. QR pairing issues scoped companion token, prevents BASE spoofing, and supports revocation', async () => {
      const pairInfo = await fetch(baseUrl + '/api/pairing/devices', { headers: hostHeaders }).then((r) => r.json());
      assert.strictEqual(pairInfo.ok, true);
      assert.ok(pairInfo.pairCode);

      // Pair Android phone
      const pairRes = await fetch(baseUrl + '/api/pair', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'AeroNetwork' },
        body: JSON.stringify({ code: pairInfo.pairCode, deviceName: 'Android-Test', role: 'BASE' }) // attempts BASE escalation!
      });
      assert.strictEqual(pairRes.status, 201);
      const paired = await pairRes.json();
      assert.strictEqual(paired.role, 'ROAM', 'Companion must NEVER obtain BASE role');

      const compHeaders = {
        'Content-Type': 'application/json',
        'X-Aero-Token': paired.token,
        'X-Requested-With': 'AeroNetwork'
      };

      // Companion cannot call host-only reset or fleet stop
      const compReset = await fetch(baseUrl + '/api/reset', { method: 'POST', headers: compHeaders, body: '{}' });
      assert.strictEqual(compReset.status, 403);

      // Companion telemetry forces its server-assigned deviceId & role (cannot spoof base-laptop!)
      const spoofIngest = await fetch(baseUrl + '/api/telemetry', {
        method: 'POST',
        headers: compHeaders,
        body: JSON.stringify({
          samples: [{ sampleId: 'sp-1', deviceId: 'base-laptop', role: 'BASE', timestamp: Date.now(), pingMs: 25, spotLabel: 'Ruang Tamu' }]
        })
      }).then((r) => r.json());
      assert.strictEqual(spoofIngest.accepted, 1);

      const tel = await fetch(baseUrl + '/api/telemetry', { headers: hostHeaders }).then((r) => r.json());
      const ingested = tel.samples.find((s) => s.sampleId === 'sp-1');
      assert.strictEqual(ingested.deviceId, paired.deviceId);
      assert.strictEqual(ingested.role, 'ROAM');
      // Verify devices[].history bloat is GONE!
      for (const dev of tel.devices) {
        assert.strictEqual(dev.history, undefined, 'devices[].history must not be serialized in /api/telemetry');
      }

      // Revoke companion -> immediately 401
      await fetch(`${baseUrl}/api/pairing/devices/${paired.deviceId}`, { method: 'DELETE', headers: hostHeaders });
      const afterRevoke = await fetch(baseUrl + '/api/telemetry', { headers: compHeaders });
      assert.strictEqual(afterRevoke.status, 401);
    });

    // 6. Fleet Survey, Late Sample + Late Dead Zone Attachment, isFleet preserved, Scoped Rename, Multi-Mobile Segments
    await check('6. Fleet survey preserves isFleet, attaches late samples + dead zones, and scopes segment rename', async () => {
      const startRes = await fetch(baseUrl + '/api/fleet-survey/start', {
        method: 'POST',
        headers: hostHeaders,
        body: JSON.stringify({ startedBy: 'Laptop Utama', title: 'Survei Rumah' })
      }).then((r) => r.json());
      const surveyId = startRes.fleetSurvey.surveyId;
      const t0 = startRes.fleetSurvey.startedAt;

      await fetch(baseUrl + '/api/telemetry', {
        method: 'POST',
        headers: hostHeaders,
        body: JSON.stringify({
          samples: [
            { sampleId: 'f-base-1', deviceId: 'base-laptop', deviceName: 'Laptop Utama', role: 'BASE', surveyId, timestamp: t0 + 1000, dbm: -55, pingMs: 12, stabilityScore: 92, spotLabel: 'Ruang Kerja' },
            { sampleId: 'f-and-1', deviceId: 'and-1', deviceName: 'Android-1', role: 'ROAM', surveyId, timestamp: t0 + 1000, pingMs: 20, stabilityScore: 85, motionState: 'jalan' },
            { sampleId: 'f-and-2', deviceId: 'and-1', deviceName: 'Android-1', role: 'ROAM', surveyId, timestamp: t0 + 3000, pingMs: 22, stabilityScore: 83, motionState: 'jalan' },
            { sampleId: 'f-ios-1', deviceId: 'ios-1', deviceName: 'iOS-1', role: 'PROBE', surveyId, timestamp: t0 + 2000, connected: false, stabilityScore: 0, spotLabel: 'Tangga' },
            { sampleId: 'f-ios-2', deviceId: 'ios-1', deviceName: 'iOS-1', role: 'PROBE', surveyId, timestamp: t0 + 4000, connected: false, stabilityScore: 0, spotLabel: 'Tangga' }
          ]
        })
      });

      const stopRes = await fetch(baseUrl + '/api/fleet-survey/stop', { method: 'POST', headers: hostHeaders, body: '{}' }).then((r) => r.json());
      assert.strictEqual(stopRes.session.isFleet, true, 'isFleet must be preserved');

      // Multi-mobile segments MUST include BOTH Android-1 AND iOS-1 (fixes F-P1-06!)
      const segDevices = new Set(stopRes.session.summary.segments.map((sg) => sg.deviceId));
      assert.ok(segDevices.has('and-1'), 'Segments must contain and-1');
      assert.ok(segDevices.has('ios-1'), 'Segments must contain ios-1');

      // Late offline flush with BOTH a late sample AND a late dead zone!
      const lateRes = await fetch(baseUrl + '/api/telemetry', {
        method: 'POST',
        headers: hostHeaders,
        body: JSON.stringify({
          samples: [{ sampleId: 'f-late-1', deviceId: 'and-1', deviceName: 'Android-1', role: 'ROAM', surveyId, timestamp: t0 + 2500, connected: false, stabilityScore: 0 }],
          deadZones: [{ id: 'dz-late-1', deviceId: 'and-1', deviceName: 'Android-1', surveyId, startedAt: t0 + 2000, endedAt: t0 + 8000, durationMs: 6000, spotLabel: 'Koridor' }]
        })
      }).then((r) => r.json());
      assert.strictEqual(lateRes.accepted, 1);
      assert.strictEqual(lateRes.deadZonesAccepted, 1);

      const sessList = await fetch(baseUrl + '/api/sessions', { headers: hostHeaders }).then((r) => r.json());
      const fleetSess = sessList.sessions.find((s) => s.id === surveyId);
      assert.strictEqual(fleetSess.isFleet, true);
      assert.ok(fleetSess.samples.some((s) => s.sampleId === 'f-late-1'), 'Late sample must attach');
      assert.ok(fleetSess.deadZones.some((d) => d.id === 'dz-late-1'), 'Late dead zone must attach');

      // Scoped segment rename must NOT clobber base-laptop's 'Ruang Kerja' label!
      const andSeg = fleetSess.summary.segments.find((sg) => sg.deviceId === 'and-1');
      const renRes = await fetch(`${baseUrl}/api/sessions/${surveyId}/segment`, {
        method: 'PATCH',
        headers: hostHeaders,
        body: JSON.stringify({ segmentId: andSeg.id, deviceId: 'and-1', name: 'Dapur' })
      }).then((r) => r.json());
      const baseSample = renRes.session.samples.find((s) => s.sampleId === 'f-base-1');
      const andSample = renRes.session.samples.find((s) => s.sampleId === 'f-and-1');
      assert.strictEqual(baseSample.spotLabel, 'Ruang Kerja', 'Base laptop label must remain untouched');
      assert.strictEqual(andSample.spotLabel, 'Dapur');
    });

    // 7. Timezone-independent Timeline & Session Comparison
    await check('7. Timezone-independent buildTimelineSummary & honest compareSessions', async () => {
      const base = new Date('2026-12-22T02:26:00Z').getTime(); // 09:26 UTC+7
      const samples = [
        { deviceId: 'and-1', role: 'ROAM', timestamp: base + 1000, connected: false, stabilityScore: 0 },
        { deviceId: 'and-1', role: 'ROAM', timestamp: base + 2000, connected: false, stabilityScore: 0 },
        { deviceId: 'and-1', role: 'ROAM', timestamp: base + 3000, connected: false, stabilityScore: 0 },
        { deviceId: 'and-1', role: 'ROAM', timestamp: base + 360000, connected: true, emaPing: 28, stabilityScore: 90, spotLabel: 'Ruang Tamu' },
        { deviceId: 'and-1', role: 'ROAM', timestamp: base + 361000, connected: true, emaPing: 26, stabilityScore: 92, spotLabel: 'Ruang Tamu' },
        { deviceId: 'and-1', role: 'ROAM', timestamp: base + 362000, connected: true, emaPing: 30, stabilityScore: 89, spotLabel: 'Ruang Tamu' }
      ];
      const tl = AeroSignal.buildTimelineSummary(samples, 120, { tzOffsetMin: 420 });
      assert.strictEqual(tl.bestBucket.timeLabel, '09:32');
      assert.strictEqual(tl.worstBucket.timeLabel, '09:26');

      const cmp = AeroSignal.compareSessions(
        { id: 'a', title: 'Sebelum', samples: [{ timestamp: 1, pingMs: 50, dbm: -70 }, { timestamp: 2, pingMs: 52, dbm: -70 }, { timestamp: 3, pingMs: 48, dbm: -70 }], deadZones: [{ id: 'd1', durationMs: 5000 }] },
        { id: 'b', title: 'Sesudah', samples: [{ timestamp: 1, pingMs: 20 }, { timestamp: 2, pingMs: 22 }, { timestamp: 3, pingMs: 18 }], deadZones: [] }
      );
      assert.strictEqual(cmp.pingDeltaMs, -30);
      assert.strictEqual(cmp.deadZoneDelta, -1);
      assert.ok(cmp.warnings.length >= 1, 'Method mismatch warning must appear');
    });

    // 8. Snapshot Magic-Byte Validation, Protected Serve, & Reset Disk Cleanup
    await check('8. Snapshot magic-byte validation rejects fake payloads and reset() deletes files on disk', async () => {
      // Fake JPEG (HTML payload disguised as data:image/jpeg) -> MUST be rejected (400)!
      const fakeJpeg = 'data:image/jpeg;base64,' + Buffer.from('<script>alert(1)</script>').toString('base64');
      const badRes = await fetch(baseUrl + '/api/snapshots', {
        method: 'POST',
        headers: hostHeaders,
        body: JSON.stringify({ imageDataUrl: fakeJpeg })
      });
      assert.strictEqual(badRes.status, 400);

      // Valid JPEG magic bytes
      const realJpeg = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';
      const okRes = await fetch(baseUrl + '/api/snapshots', {
        method: 'POST',
        headers: hostHeaders,
        body: JSON.stringify({ imageDataUrl: realJpeg, spotLabel: 'Ruang Tamu' })
      });
      assert.strictEqual(okRes.status, 201);
      const { snapshot } = await okRes.json();

      // Unauthenticated snapshot fetch -> 401
      const unauthImg = await fetch(baseUrl + snapshot.url);
      assert.strictEqual(unauthImg.status, 401);

      // Authenticated snapshot fetch -> 200 with nosniff
      const authImg = await fetch(baseUrl + snapshot.url, { headers: { 'X-Aero-Token': handle.auth.hostToken } });
      assert.strictEqual(authImg.status, 200);
      assert.strictEqual(authImg.headers.get('x-content-type-options'), 'nosniff');

      // Reset MUST delete physical snapshot files on disk (fixes F-P1-03!)
      const resetRes = await fetch(baseUrl + '/api/reset', { method: 'POST', headers: hostHeaders, body: '{}' });
      assert.strictEqual(resetRes.status, 200);
      const remainingFiles = fs.readdirSync(path.join(tempDataDir, 'snapshots'));
      assert.strictEqual(remainingFiles.length, 0, 'All snapshot files must be deleted on reset()');
    });

    // 9. Local Hub Speedtest Endpoints
    await check('9. Local Hub speedtest download & upload endpoints work', async () => {
      const dl = await fetch(baseUrl + '/api/speedtest/download', { headers: { 'X-Aero-Token': handle.auth.hostToken } });
      assert.strictEqual(dl.status, 200);
      const buf = await dl.arrayBuffer();
      assert.strictEqual(buf.byteLength, 512 * 1024);

      const ul = await fetch(baseUrl + '/api/speedtest/upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'X-Aero-Token': handle.auth.hostToken, 'X-Requested-With': 'AeroNetwork' },
        body: new Uint8Array(64 * 1024)
      }).then((r) => r.json());
      assert.strictEqual(ul.ok, true);
      assert.strictEqual(ul.receivedBytes, 65536);
    });

    // 10. Legacy v1 sessions.json Auto-Migration & Corrupt File Quarantine
    await check('10. v1 sessions.json migrates cleanly to SQLite WAL & corrupt JSON is quarantined', async () => {
      // Test valid v1 migration
      const migDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aero-mig-'));
      fs.writeFileSync(path.join(migDir, 'sessions.json'), JSON.stringify({
        version: '1.3.0',
        spots: [{ id: 'sp_old', name: 'Lobi Lama', deviceName: 'Laptop-Base', role: 'BASE', dbm: -58, stabilityScore: 88 }],
        sessions: [{ id: 'sess_old', title: 'Sesi Lama', startedAt: 1000, endedAt: 5000, samples: [{ sampleId: 'old1', deviceId: 'base-laptop', timestamp: 2000, dbm: -58, stabilityScore: 88 }], deadZones: [] }],
        samples: [{ sampleId: 'old1', deviceId: 'base-laptop', deviceName: 'Laptop-Base', role: 'BASE', timestamp: 2000, dbm: -58, stabilityScore: 88 }]
      }));
      const st1 = new AeroStore(migDir);
      assert.strictEqual(st1.listSpots().length, 1);
      assert.strictEqual(st1.listSpots()[0].name, 'Lobi Lama');
      assert.strictEqual(st1.listSessions().length, 1);
      assert.ok(fs.existsSync(path.join(migDir, 'sessions.json.v1.migrated.bak')), 'Backup must be created');
      st1.close();
      fs.rmSync(migDir, { recursive: true, force: true });

      // Test corrupt JSON quarantine (fixes F-P0-03!)
      const corDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aero-corrupt-'));
      fs.writeFileSync(path.join(corDir, 'sessions.json'), '{ broken json !!!');
      const st2 = new AeroStore(corDir);
      assert.ok(st2.recoveryWarning, 'Recovery warning must be set');
      const quarantined = fs.readdirSync(corDir).filter((f) => f.startsWith('sessions.json.corrupt.'));
      assert.strictEqual(quarantined.length, 1, 'Corrupt file must be quarantined, not overwritten');
      st2.close();
      fs.rmSync(corDir, { recursive: true, force: true });
    });

    console.log(`\nSemua ${results.length} pengujian QA Aero Network v${VERSION} LULUS.`);
  } finally {
    await handle.close();
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('[QA FAILED]', err);
  process.exit(1);
});
