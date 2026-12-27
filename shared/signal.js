(function (root, factory) {
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = factory();
  } else {
    root.AeroSignal = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var VERSION = '2.0.0';
  var EMA_ALPHA = 0.25;
  var ALERT_DBM_DELTA = 3;
  var ALERT_PING_DELTA = 15;
  var MIN_DIAGNOSIS_SAMPLES = 3;

  // Documented, testable thresholds for workload suitability (PRD §4.4)
  var WORKLOAD_THRESHOLDS = {
    gaming: { goodPingMax: 45, fairPingMax: 85, goodJitterMax: 10, fairJitterMax: 22, goodDropMax: 0, fairDropMax: 2 },
    videoCall: { goodPingMax: 95, fairPingMax: 170, goodJitterMax: 22, fairJitterMax: 45, goodDropMax: 2, fairDropMax: 6 },
    streaming: { goodPingMax: 160, fairPingMax: 300, goodDropMax: 4, fairDropMax: 10 },
    browsing: { goodPingMax: 250, fairPingMax: 500, goodDropMax: 6, fairDropMax: 15 },
    localTransfer: { goodLocalMax: 25, fairLocalMax: 70, goodDropMax: 2, fairDropMax: 8 }
  };

  function toFiniteNumber(val) {
    if (val === null || val === undefined || val === '') return null;
    var n = Number(val);
    return Number.isFinite(n) ? n : null;
  }

  function clamp(num, min, max) {
    return Math.min(max, Math.max(min, num));
  }

  function calcEMA(prev, raw, alpha) {
    var a = typeof alpha === 'number' && Number.isFinite(alpha) ? alpha : EMA_ALPHA;
    var v = toFiniteNumber(raw);
    var p = toFiniteNumber(prev);
    if (v === null) return p;
    if (p === null) return Number(v.toFixed(2));
    return Number((a * v + (1 - a) * p).toFixed(2));
  }

  function shouldTriggerAlert(lastAlerted, currentSmoothed, threshold) {
    var last = toFiniteNumber(lastAlerted);
    var curr = toFiniteNumber(currentSmoothed);
    if (last === null || curr === null) return false;
    return Math.abs(curr - last) >= threshold;
  }

  function calcJitter(pings) {
    if (!Array.isArray(pings)) return 0;
    var valid = [];
    for (var i = 0; i < pings.length; i++) {
      var n = toFiniteNumber(pings[i]);
      if (n !== null && n >= 0) valid.push(n);
    }
    if (valid.length < 2) return 0;
    var sum = 0;
    for (var j = 1; j < valid.length; j++) {
      sum += Math.abs(valid[j] - valid[j - 1]);
    }
    return Number((sum / (valid.length - 1)).toFixed(1));
  }

  function calcPingStats(pings) {
    if (!Array.isArray(pings)) {
      return { latest: null, median: null, min: null, max: null, jitterMs: 0, count: 0 };
    }
    var valid = [];
    for (var i = 0; i < pings.length; i++) {
      var n = toFiniteNumber(pings[i]);
      if (n !== null && n >= 0) valid.push(n);
    }
    if (!valid.length) {
      return { latest: null, median: null, min: null, max: null, jitterMs: 0, count: 0 };
    }
    var sorted = valid.slice().sort(function (a, b) { return a - b; });
    var mid = Math.floor(sorted.length / 2);
    var median = sorted.length % 2 === 1
      ? sorted[mid]
      : Number(((sorted[mid - 1] + sorted[mid]) / 2).toFixed(1));

    return {
      latest: valid[valid.length - 1],
      median: median,
      min: sorted[0],
      max: sorted[sorted.length - 1],
      jitterMs: calcJitter(valid),
      count: valid.length
    };
  }

  /**
   * Transparent stability score formula (0-100):
   * - With RSSI: 40% RSSI (-50.. -90 dBm) + 30% Ping (20..300 ms) + 15% Jitter (5..80 ms) + 15% Probe Drop (0..40%)
   * - Without RSSI (browser mobile): 50% Ping + 25% Jitter + 25% Probe Drop
   */
  function calcStabilityScore(opts) {
    var o = opts || {};
    if (o.connected === false) return 0;

    var dbm = toFiniteNumber(o.dbm);
    var pingMs = toFiniteNumber(o.pingMs);
    var jitterMs = toFiniteNumber(o.jitterMs) || 0;
    var dropPct = toFiniteNumber(o.probeDropPct !== undefined ? o.probeDropPct : o.packetLossPct) || 0;

    var pingScore = 70;
    if (pingMs !== null) {
      if (pingMs <= 20) pingScore = 100;
      else if (pingMs >= 300) pingScore = 0;
      else pingScore = 100 - ((pingMs - 20) / 280) * 100;
    }

    var jitterScore = 100;
    if (jitterMs <= 5) jitterScore = 100;
    else if (jitterMs >= 80) jitterScore = 0;
    else jitterScore = 100 - ((jitterMs - 5) / 75) * 100;

    var dropScore = Math.max(0, 100 - dropPct * 2.5);

    var rawScore;
    if (dbm !== null) {
      var rssiScore;
      if (dbm >= -50) rssiScore = 100;
      else if (dbm <= -90) rssiScore = 0;
      else rssiScore = ((dbm + 90) / 40) * 100;
      rawScore = 0.4 * rssiScore + 0.3 * pingScore + 0.15 * jitterScore + 0.15 * dropScore;
    } else {
      rawScore = 0.5 * pingScore + 0.25 * jitterScore + 0.25 * dropScore;
    }

    return Math.round(clamp(rawScore, 0, 100));
  }

  function getSignalTier(opts) {
    var o = opts || {};
    if (o.connected === false) {
      return { key: 'offline', label: 'Terputus', color: '#F87171' };
    }
    var dbm = toFiniteNumber(o.dbm);
    var score = toFiniteNumber(o.stabilityScore);

    if (dbm !== null) {
      if (dbm >= -55) return { key: 'excellent', label: 'Sangat Kuat', color: '#4ADE80' };
      if (dbm >= -67) return { key: 'good', label: 'Baik', color: '#60A5FA' };
      if (dbm >= -75) return { key: 'weak', label: 'Mulai Lemah', color: '#FBBF24' };
      return { key: 'critical', label: 'Lemah / Kritis', color: '#F87171' };
    }

    var s = score !== null ? score : 0;
    if (s >= 80) return { key: 'excellent', label: 'Sangat Stabil', color: '#4ADE80' };
    if (s >= 60) return { key: 'good', label: 'Baik', color: '#60A5FA' };
    if (s >= 40) return { key: 'weak', label: 'Kurang Stabil', color: '#FBBF24' };
    return { key: 'critical', label: 'Terganggu', color: '#F87171' };
  }

  function createSignalTracker(alpha) {
    var a = typeof alpha === 'number' && Number.isFinite(alpha) ? alpha : EMA_ALPHA;
    var emaDbm = null;
    var emaPing = null;
    var lastAlertedDbm = null;
    var lastAlertedPing = null;
    var pingWindow = [];
    var statusWindow = [];
    var sampleCount = 0;

    return {
      push: function (sample) {
        var s = sample || {};
        var connected = s.connected !== false;
        var rawDbm = toFiniteNumber(s.dbm);
        var rawPing = toFiniteNumber(s.pingMs);
        sampleCount++;

        statusWindow.push(connected ? 1 : 0);
        if (statusWindow.length > 20) statusWindow.shift();

        var failCount = 0;
        for (var i = 0; i < statusWindow.length; i++) {
          if (statusWindow[i] === 0) failCount++;
        }
        var probeDropPct = statusWindow.length
          ? Math.round((failCount / statusWindow.length) * 100)
          : 0;

        if (connected && rawDbm !== null) {
          emaDbm = calcEMA(emaDbm, rawDbm, a);
        }
        if (connected && rawPing !== null && rawPing >= 0) {
          emaPing = calcEMA(emaPing, rawPing, a);
          pingWindow.push(rawPing);
          if (pingWindow.length > 20) pingWindow.shift();
        }

        var pingStats = calcPingStats(pingWindow);
        var jitterMs = pingStats.jitterMs;
        var stabilityScore = calcStabilityScore({
          dbm: rawDbm !== null ? emaDbm : null,
          pingMs: emaPing,
          jitterMs: jitterMs,
          probeDropPct: probeDropPct,
          connected: connected
        });
        var tier = getSignalTier({
          dbm: rawDbm !== null ? emaDbm : null,
          stabilityScore: stabilityScore,
          connected: connected
        });

        var alert = null;
        if (connected && emaDbm !== null) {
          if (lastAlertedDbm === null) {
            lastAlertedDbm = emaDbm;
          } else if (shouldTriggerAlert(lastAlertedDbm, emaDbm, ALERT_DBM_DELTA)) {
            var dbmDiff = Number((emaDbm - lastAlertedDbm).toFixed(1));
            alert = {
              type: 'dbm',
              delta: dbmDiff,
              direction: dbmDiff > 0 ? 'up' : 'down',
              message:
                dbmDiff > 0
                  ? 'Sinyal menguat ' + Math.abs(dbmDiff) + ' dBm (sekarang ' + Math.round(emaDbm) + ' dBm).'
                  : 'Sinyal melemah ' + Math.abs(dbmDiff) + ' dBm (sekarang ' + Math.round(emaDbm) + ' dBm).'
            };
            lastAlertedDbm = emaDbm;
          }
        }

        if (!alert && connected && emaPing !== null) {
          if (lastAlertedPing === null) {
            lastAlertedPing = emaPing;
          } else if (shouldTriggerAlert(lastAlertedPing, emaPing, ALERT_PING_DELTA)) {
            var pingDiff = Math.round(emaPing - lastAlertedPing);
            alert = {
              type: 'ping',
              delta: pingDiff,
              direction: pingDiff < 0 ? 'up' : 'down',
              message:
                pingDiff < 0
                  ? 'Respon lebih cepat ' + Math.abs(pingDiff) + ' ms (sekarang ' + Math.round(emaPing) + ' ms).'
                  : 'Respon melambat ' + Math.abs(pingDiff) + ' ms (sekarang ' + Math.round(emaPing) + ' ms).'
            };
            lastAlertedPing = emaPing;
          }
        }

        return {
          connected: connected,
          sampleCount: sampleCount,
          rawDbm: rawDbm,
          emaDbm: emaDbm,
          rawPing: rawPing,
          emaPing: emaPing,
          pingStats: pingStats,
          jitterMs: jitterMs,
          probeDropPct: probeDropPct,
          packetLossPct: probeDropPct, // backward-compatible alias
          stabilityScore: stabilityScore,
          tier: tier,
          alert: alert
        };
      },
      reset: function () {
        emaDbm = null;
        emaPing = null;
        lastAlertedDbm = null;
        lastAlertedPing = null;
        pingWindow = [];
        statusWindow = [];
        sampleCount = 0;
      }
    };
  }

  /**
   * Honest workload suitability evaluation based on documented thresholds (PRD §4.4).
   */
  function evaluateWorkloads(opts) {
    var o = opts || {};
    var connected = o.connected !== false;
    var sampleCount = toFiniteNumber(o.sampleCount);
    var externalPing = toFiniteNumber(o.externalPingMs);
    var localPing = toFiniteNumber(o.gatewayPingMs !== undefined ? o.gatewayPingMs : o.pingMs);
    var jitterMs = toFiniteNumber(o.jitterMs) || 0;
    var dropPct = toFiniteNumber(o.probeDropPct !== undefined ? o.probeDropPct : o.packetLossPct) || 0;
    var isTunnel = Boolean(o.isTunnel);

    if (!connected) {
      var off = { status: 'poor', label: 'Tidak siap', reason: 'Koneksi sedang terputus.' };
      return { gaming: off, videoCall: off, streaming: off, browsing: off, localTransfer: off };
    }

    if (sampleCount !== null && sampleCount < MIN_DIAGNOSIS_SAMPLES) {
      var ins = { status: 'insufficient', label: 'Menunggu data', reason: 'Belum cukup data untuk menilai koneksi.' };
      return { gaming: ins, videoCall: ins, streaming: ins, browsing: ins, localTransfer: ins };
    }

    var netPing = externalPing !== null ? externalPing : (!isTunnel ? localPing : null);

    var localEval;
    if (localPing === null) {
      localEval = { status: 'insufficient', label: 'Belum diukur', reason: 'Respon ke router/laptop belum tersedia.' };
    } else if (isTunnel) {
      localEval = { status: 'fair', label: 'Lewat internet', reason: 'Perangkat terhubung lewat internet (tunnel), bukan Wi-Fi lokal langsung.' };
    } else if (localPing <= WORKLOAD_THRESHOLDS.localTransfer.goodLocalMax && dropPct <= WORKLOAD_THRESHOLDS.localTransfer.goodDropMax) {
      localEval = { status: 'good', label: 'Lancar', reason: 'Respon jaringan lokal cepat (' + Math.round(localPing) + ' ms).' };
    } else if (localPing <= WORKLOAD_THRESHOLDS.localTransfer.fairLocalMax && dropPct <= WORKLOAD_THRESHOLDS.localTransfer.fairDropMax) {
      localEval = { status: 'fair', label: 'Cukup', reason: 'Respon jaringan lokal agak lambat (' + Math.round(localPing) + ' ms).' };
    } else {
      localEval = { status: 'poor', label: 'Tersendat', reason: 'Respon jaringan lokal tinggi (' + Math.round(localPing) + ' ms) atau sering gagal.' };
    }

    if (netPing === null) {
      var noNet = { status: 'insufficient', label: 'Belum dapat dinilai', reason: 'Akses internet belum diukur dari perangkat ini.' };
      return { gaming: noNet, videoCall: noNet, streaming: noNet, browsing: noNet, localTransfer: localEval };
    }

    var gT = WORKLOAD_THRESHOLDS.gaming;
    var gaming;
    if (netPing <= gT.goodPingMax && jitterMs <= gT.goodJitterMax && dropPct <= gT.goodDropMax) {
      gaming = { status: 'good', label: 'Cocok', reason: 'Ping stabil (' + Math.round(netPing) + ' ms) dan jitter rendah (' + jitterMs + ' ms).' };
    } else if (netPing <= gT.fairPingMax && jitterMs <= gT.fairJitterMax && dropPct <= gT.fairDropMax) {
      gaming = { status: 'fair', label: 'Cukup', reason: 'Bisa dimainkan, tetapi ping atau jitter sesekali naik.' };
    } else {
      gaming = { status: 'poor', label: 'Kurang cocok', reason: jitterMs > gT.fairJitterMax ? 'Ping sering berubah-ubah (jitter ' + jitterMs + ' ms).' : 'Latensi terlalu tinggi (' + Math.round(netPing) + ' ms) atau koneksi sempat gagal.' };
    }

    var vT = WORKLOAD_THRESHOLDS.videoCall;
    var videoCall;
    if (netPing <= vT.goodPingMax && jitterMs <= vT.goodJitterMax && dropPct <= vT.goodDropMax) {
      videoCall = { status: 'good', label: 'Stabil', reason: 'Cukup stabil untuk rapat video tanpa suara patah-patah.' };
    } else if (netPing <= vT.fairPingMax && jitterMs <= vT.fairJitterMax && dropPct <= vT.fairDropMax) {
      videoCall = { status: 'fair', label: 'Cukup', reason: 'Bisa untuk rapat video, sesekali kualitas gambar bisa turun.' };
    } else {
      videoCall = { status: 'poor', label: 'Rawan tersendat', reason: 'Latensi atau kegagalan pengukuran tinggi (' + Math.round(netPing) + ' ms, gagal ' + dropPct + '%).' };
    }

    var sT = WORKLOAD_THRESHOLDS.streaming;
    var streaming;
    if (netPing <= sT.goodPingMax && dropPct <= sT.goodDropMax) {
      streaming = { status: 'good', label: 'Lancar', reason: 'Respon internet cukup baik untuk streaming video.' };
    } else if (netPing <= sT.fairPingMax && dropPct <= sT.fairDropMax) {
      streaming = { status: 'fair', label: 'Cukup', reason: 'Streaming bisa berjalan dengan sedikit buffering awal.' };
    } else {
      streaming = { status: 'poor', label: 'Sering buffering', reason: 'Koneksi internet lambat atau sering terputus.' };
    }

    var bT = WORKLOAD_THRESHOLDS.browsing;
    var browsing;
    if (netPing <= bT.goodPingMax && dropPct <= bT.goodDropMax) {
      browsing = { status: 'good', label: 'Cepat', reason: 'Membuka halaman web dan chat berjalan lancar.' };
    } else if (netPing <= bT.fairPingMax && dropPct <= bT.fairDropMax) {
      browsing = { status: 'fair', label: 'Cukup', reason: 'Halaman web tetap terbuka namun sedikit lebih lambat.' };
    } else {
      browsing = { status: 'poor', label: 'Lambat', reason: 'Respon internet sangat lambat atau sering gagal.' };
    }

    return {
      gaming: gaming,
      videoCall: videoCall,
      streaming: streaming,
      browsing: browsing,
      localTransfer: localEval
    };
  }

  /**
   * Layered, evidence-based connection diagnosis (PRD §4.4 & §4.8).
   * Never blames ISP on a single sample or on Cloudflare tunnel RTT.
   */
  function diagnoseConnection(opts) {
    var o = opts || {};
    var connected = o.connected !== false;
    var sampleCount = toFiniteNumber(o.sampleCount);
    var dbm = toFiniteNumber(o.dbm);
    var pingMs = toFiniteNumber(o.pingMs);
    var gatewayPingMs = toFiniteNumber(o.gatewayPingMs);
    var dnsOk = o.dnsOk !== undefined ? Boolean(o.dnsOk) : true;
    var dnsMs = toFiniteNumber(o.dnsMs);
    var externalPingMs = toFiniteNumber(o.externalPingMs);
    var externalOk = o.externalOk !== undefined ? Boolean(o.externalOk) : (externalPingMs !== null);
    var jitterMs = toFiniteNumber(o.jitterMs) || 0;
    var dropPct = toFiniteNumber(o.probeDropPct !== undefined ? o.probeDropPct : o.packetLossPct) || 0;
    var stabilityScore = toFiniteNumber(o.stabilityScore);
    var band = o.band ? String(o.band) : '';
    var isTunnel = Boolean(o.isTunnel);

    if (!connected) {
      return {
        code: 'offline',
        severity: 'critical',
        title: 'Wi-Fi sedang terputus',
        detail: 'Perangkat tidak tersambung ke jaringan. Data yang belum terkirim akan disimpan sementara sampai koneksi kembali.',
        tips: [
          'Coba pindah lebih dekat ke router atau titik akses Wi-Fi.',
          'Matikan lalu nyalakan Wi-Fi agar perangkat tersambung ulang.',
          'Jika memakai Wi-Fi publik, cek apakah ada halaman login di browser.'
        ]
      };
    }

    if (sampleCount !== null && sampleCount < MIN_DIAGNOSIS_SAMPLES) {
      return {
        code: 'insufficient_data',
        severity: 'good',
        title: 'Sedang mengumpulkan data awal',
        detail: 'Teruskan pengukuran beberapa detik lagi agar penilaian koneksi lebih akurat.',
        tips: [
          'Tunggu minimal 3 siklus pengukuran sebelum mengambil kesimpulan.'
        ]
      };
    }

    if (isTunnel && dbm === null && externalPingMs === null) {
      return {
        code: 'tunnel_probe',
        severity: dropPct >= 10 ? 'weak' : 'good',
        title: dropPct >= 10 ? 'Koneksi lewat internet sempat tersendat' : 'HP terhubung lewat internet (Tunnel)',
        detail:
          'Respon (' +
          (pingMs !== null ? Math.round(pingMs) + ' ms' : '-') +
          ') mencakup jalur internet & server perantara. Lihat Laptop utama untuk hasil Wi-Fi & router langsung.',
        tips: [
          'Gunakan mode ini untuk mencatat area yang sering putus saat survei berjalan.',
          'Jangan bandingkan angka ping tunnel secara langsung dengan ping Wi-Fi lokal.'
        ]
      };
    }

    // Layer 1: Weak Wi-Fi radio signal
    if ((dbm !== null && dbm < -70) || (dbm === null && stabilityScore !== null && stabilityScore < 55 && !isTunnel)) {
      return {
        code: 'weak_wifi',
        severity: dbm !== null && dbm < -75 ? 'critical' : 'weak',
        title: 'Sinyal Wi-Fi mulai lemah di lokasi ini',
        detail:
          dbm !== null
            ? 'Kekuatan sinyal ' + Math.round(dbm) + ' dBm. Jarak atau halangan tembok membuat koneksi mudah melambat atau terputus.'
            : 'Kestabilan koneksi turun di lokasi ini. Kemungkinan posisi terlalu jauh dari router.',
        tips: [
          'Coba pindah lebih dekat ke router atau ke area yang lebih terbuka.',
          'Hindari penghalang tebal seperti tembok beton, cermin besar, atau pintu logam.',
          'Jika sinyal tetap lemah di ruangan ini, tandai di Peta Lokasi untuk pembanding.'
        ]
      };
    }

    // Layer 2: Wi-Fi connected, router reachable, but DNS fails
    if (!dnsOk && (gatewayPingMs !== null || dbm !== null)) {
      return {
        code: 'dns_failed',
        severity: 'critical',
        title: 'Wi-Fi tersambung, tetapi resolusi DNS gagal',
        detail: 'Perangkat bisa menjangkau jaringan lokal, namun nama alamat internet tidak bisa diterjemahkan oleh DNS.',
        tips: [
          'Periksa apakah jaringan memerlukan halaman login (captive portal).',
          'Coba atur DNS perangkat ke 1.1.1.1 atau 8.8.8.8 untuk menguji apakah DNS bawaan bermasalah.'
        ]
      };
    }

    // Layer 2 vs Layer 3: Local router healthy, external internet unreachable or slow
    if (externalOk === false && (gatewayPingMs !== null || (dbm !== null && dbm >= -67))) {
      return {
        code: 'no_internet',
        severity: 'critical',
        title: 'Wi-Fi tersambung, tetapi internet tidak dapat dijangkau',
        detail: 'Koneksi ke router lokal masih aktif, namun pengujian ke jalur internet gagal merespons.',
        tips: [
          'Periksa lampu indikator internet pada modem atau router.',
          'Cek apakah perlu login ulang pada halaman Wi-Fi publik.'
        ]
      };
    }

    if (gatewayPingMs !== null && gatewayPingMs >= 35) {
      return {
        code: 'router_congested',
        severity: gatewayPingMs >= 80 ? 'critical' : 'weak',
        title: 'Respon ke router lokal sedang lambat',
        detail: 'Ping ke router lokal tercatat ' + Math.round(gatewayPingMs) + ' ms. Gangguan kemungkinan terjadi di Wi-Fi atau router yang sedang sibuk.',
        tips: [
          'Periksa apakah ada perangkat lain yang sedang mengunduh atau mencadangkan file besar.',
          'Coba pindah ke pita 5 GHz jika router mendukungnya.'
        ]
      };
    }

    var effectiveInternetPing = externalPingMs !== null ? externalPingMs : (!isTunnel ? pingMs : null);
    if (
      (dbm === null || dbm >= -67) &&
      ((effectiveInternetPing !== null && effectiveInternetPing >= 110) || jitterMs >= 25 || dropPct >= 10)
    ) {
      return {
        code: 'internet_slow',
        severity: dropPct >= 20 || (effectiveInternetPing !== null && effectiveInternetPing >= 200) ? 'critical' : 'weak',
        title: 'Koneksi ke router bagus, tetapi jalur internet sedang lambat',
        detail:
          'Sinyal Wi-Fi cukup baik, namun respon internet ' +
          (effectiveInternetPing !== null ? Math.round(effectiveInternetPing) + ' ms' : 'tinggi') +
          ' (jitter ' + jitterMs + ' ms, gagal ' + dropPct + '%). Gangguan kemungkinan terjadi di jalur internet atau beban jaringan sedang tinggi.',
        tips: [
          'Jeda sementara unduhan besar, update sistem, atau backup cloud.',
          'Uji kembali beberapa menit lagi untuk memastikan apakah ini hanya lonjakan sesaat.'
        ]
      };
    }

    if (band.indexOf('2.4') !== -1 && (dbm === null || dbm >= -68)) {
      return {
        code: 'band_24_hint',
        severity: 'good',
        title: 'Koneksi kamu stabil di pita 2.4 GHz',
        detail: 'Respon saat ini lancar. Pita 2.4 GHz menjangkau lebih jauh, tetapi lebih mudah padat jika banyak jaringan di sekitar.',
        tips: [
          'Jika router menyediakan jaringan 5 GHz dan jaraknya dekat, pindah ke 5 GHz bisa membuat kecepatan lebih lega.'
        ]
      };
    }

    return {
      code: 'healthy',
      severity: 'excellent',
      title: 'Koneksi kamu stabil',
      detail:
        'Kekuatan sinyal dan respon berada di rentang nyaman' +
        (dnsMs !== null ? ' (DNS ' + Math.round(dnsMs) + ' ms)' : '') +
        '. Cocok untuk rapat video, browsing, dan streaming.',
      tips: [
        'Tandai titik ini di Peta Lokasi sebagai acuan lokasi yang nyaman.'
      ]
    };
  }

  function headingToCardinal(deg) {
    var d = toFiniteNumber(deg);
    if (d === null) return '-';
    var norm = ((d % 360) + 360) % 360;
    var dirs = ['U', 'TL', 'T', 'TG', 'S', 'BD', 'B', 'BL'];
    return dirs[Math.round(norm / 45) % 8];
  }

  /**
   * Timezone-safe 2-minute timeline builder.
   * Optional opts.tzOffsetMin (e.g. 420 for UTC+7, 0 for UTC) makes formatting deterministic in tests.
   */
  function buildTimelineSummary(samples, bucketSec, opts) {
    var sec = toFiniteNumber(bucketSec) || 120;
    var bucketMs = Math.max(30, sec) * 1000;
    var tzOffsetMin = opts && toFiniteNumber(opts.tzOffsetMin) !== null ? Number(opts.tzOffsetMin) : null;

    if (!Array.isArray(samples) || samples.length === 0) {
      return { bucketSec: sec, buckets: [], bestBucket: null, worstBucket: null, plainInsights: [] };
    }

    var sorted = samples
      .filter(function (s) { return s && typeof s === 'object' && toFiniteNumber(s.timestamp) !== null; })
      .slice()
      .sort(function (a, b) { return Number(a.timestamp) - Number(b.timestamp); });

    if (!sorted.length) {
      return { bucketSec: sec, buckets: [], bestBucket: null, worstBucket: null, plainInsights: [] };
    }

    var map = {};
    for (var i = 0; i < sorted.length; i++) {
      var s = sorted[i];
      var ts = Number(s.timestamp);
      var key = Math.floor(ts / bucketMs) * bucketMs;
      if (!map[key]) {
        var hh, mm;
        if (tzOffsetMin !== null) {
          var shifted = new Date(key + tzOffsetMin * 60000);
          hh = String(shifted.getUTCHours()).padStart(2, '0');
          mm = String(shifted.getUTCMinutes()).padStart(2, '0');
        } else {
          var d = new Date(key);
          hh = String(d.getHours()).padStart(2, '0');
          mm = String(d.getMinutes()).padStart(2, '0');
        }
        map[key] = {
          startTs: key,
          endTs: key + bucketMs,
          timeLabel: hh + ':' + mm,
          sampleCount: 0,
          mobileSamples: 0,
          offlineCount: 0,
          mPingSum: 0,
          mPingN: 0,
          mScoreSum: 0,
          mScoreN: 0,
          bDbmSum: 0,
          bDbmN: 0,
          bExtSum: 0,
          bExtN: 0,
          labels: {}
        };
      }
      var b = map[key];
      b.sampleCount++;
      var lbl = String(s.spotLabel || s.manualLabel || '').trim();
      if (lbl) b.labels[lbl] = true;

      var isBase = s.deviceId === 'base-laptop' || String(s.role || '').toUpperCase() === 'BASE';
      if (isBase) {
        var dbm = toFiniteNumber(s.emaDbm !== undefined && s.emaDbm !== null ? s.emaDbm : s.dbm);
        if (dbm !== null) { b.bDbmSum += dbm; b.bDbmN++; }
        var ext = toFiniteNumber(s.externalPingMs);
        if (ext !== null && ext >= 0) { b.bExtSum += ext; b.bExtN++; }
      } else {
        b.mobileSamples++;
        if (s.connected === false) {
          b.offlineCount++;
        } else {
          var mp = toFiniteNumber(s.emaPing !== undefined && s.emaPing !== null ? s.emaPing : s.pingMs);
          if (mp !== null && mp >= 0) { b.mPingSum += mp; b.mPingN++; }
        }
        var msc = toFiniteNumber(s.stabilityScore);
        if (msc !== null) { b.mScoreSum += msc; b.mScoreN++; }
      }
    }

    var buckets = Object.keys(map)
      .map(function (k) { return Number(k); })
      .sort(function (a, b) { return a - b; })
      .map(function (k) {
        var b = map[k];
        var offlinePct = b.mobileSamples ? Math.round((b.offlineCount / b.mobileSamples) * 100) : 0;
        var avgMobilePing = b.mPingN ? Math.round(b.mPingSum / b.mPingN) : null;
        var avgMobileScore = b.mScoreN ? Math.round(b.mScoreSum / b.mScoreN) : null;
        var avgBaseDbm = b.bDbmN ? Number((b.bDbmSum / b.bDbmN).toFixed(1)) : null;
        var avgBaseExtPing = b.bExtN ? Math.round(b.bExtSum / b.bExtN) : null;

        var statusKey = 'good';
        var statusLabel = 'Stabil';
        if (b.mobileSamples > 0) {
          if (offlinePct >= 30) { statusKey = 'critical'; statusLabel = 'Sering terputus'; }
          else if (offlinePct >= 10) { statusKey = 'weak'; statusLabel = 'Sempat terputus'; }
          else if (offlinePct === 0 && ((avgMobilePing !== null && avgMobilePing <= 120) || (avgMobileScore !== null && avgMobileScore >= 70))) {
            statusKey = 'excellent'; statusLabel = 'Paling stabil';
          } else if (avgMobilePing !== null && avgMobilePing >= 300) {
            statusKey = 'weak'; statusLabel = 'Respon lambat';
          }
        } else if (avgBaseDbm !== null && avgBaseDbm < -75) {
          statusKey = 'critical'; statusLabel = 'Sinyal lemah';
        }

        return {
          startTs: b.startTs,
          endTs: b.endTs,
          timeLabel: b.timeLabel,
          sampleCount: b.sampleCount,
          mobileSamples: b.mobileSamples,
          offlineCount: b.offlineCount,
          offlinePct: offlinePct,
          avgMobilePing: avgMobilePing,
          avgMobileScore: avgMobileScore,
          avgBaseDbm: avgBaseDbm,
          avgBaseExtPing: avgBaseExtPing,
          labels: Object.keys(b.labels),
          statusKey: statusKey,
          statusLabel: statusLabel
        };
      });

    var eligible = buckets.filter(function (b) { return b.mobileSamples >= 3; });
    var pool = eligible.length ? eligible : buckets;

    var bestBucket = null;
    var worstBucket = null;
    if (pool.length) {
      var byBest = pool.slice().sort(function (a, b) {
        if (a.offlinePct !== b.offlinePct) return a.offlinePct - b.offlinePct;
        if (a.avgMobilePing !== null && b.avgMobilePing !== null && a.avgMobilePing !== b.avgMobilePing) return a.avgMobilePing - b.avgMobilePing;
        return (b.avgMobileScore || 0) - (a.avgMobileScore || 0);
      });
      bestBucket = byBest[0];

      var byWorst = pool.slice().sort(function (a, b) {
        if (b.offlinePct !== a.offlinePct) return b.offlinePct - a.offlinePct;
        if (a.avgMobilePing !== null && b.avgMobilePing !== null && b.avgMobilePing !== a.avgMobilePing) return b.avgMobilePing - a.avgMobilePing;
        return (a.avgMobileScore || 0) - (b.avgMobileScore || 0);
      });
      worstBucket = byWorst[0];
    }

    var plainInsights = [];
    if (bestBucket) {
      plainInsights.push(
        'Periode paling stabil pada pukul ' + bestBucket.timeLabel +
        (bestBucket.labels.length ? ' (' + bestBucket.labels.join(', ') + ')' : '') +
        ': terputus ' + bestBucket.offlinePct + '%' +
        (bestBucket.avgMobilePing !== null ? ', respon rata-rata ' + bestBucket.avgMobilePing + ' ms' : '') + '.'
      );
    }
    if (worstBucket && worstBucket !== bestBucket) {
      plainInsights.push(
        'Periode paling terganggu pada pukul ' + worstBucket.timeLabel +
        (worstBucket.labels.length ? ' (' + worstBucket.labels.join(', ') + ')' : '') +
        ': terputus ' + worstBucket.offlinePct + '%' +
        (worstBucket.avgMobilePing !== null ? ', respon rata-rata ' + worstBucket.avgMobilePing + ' ms' : '') + '.'
      );
    }
    var baseBuckets = buckets.filter(function (b) { return b.avgBaseDbm !== null; });
    if (baseBuckets.length) {
      var bSum = 0;
      for (var bi = 0; bi < baseBuckets.length; bi++) bSum += baseBuckets[bi].avgBaseDbm;
      var avgDbmAll = (bSum / baseBuckets.length).toFixed(1);
      plainInsights.push('Sinyal Laptop utama rata-rata ' + avgDbmAll + ' dBm selama periode pemantauan.');
    }

    return {
      bucketSec: sec,
      buckets: buckets,
      bestBucket: bestBucket,
      worstBucket: worstBucket,
      plainInsights: plainInsights
    };
  }

  function extractSegmentsForDevice(deviceSamples, startIndex) {
    var sorted = deviceSamples.slice().sort(function (a, b) { return (Number(a.timestamp) || 0) - (Number(b.timestamp) || 0); });
    if (!sorted.length) return [];

    function classify(s) {
      if (s.connected === false) return 'deadzone';
      var lbl = String(s.spotLabel || s.manualLabel || '').trim();
      if (lbl) return 'label';
      if (s.motionState === 'diam') return 'stop';
      return 'walk';
    }

    var rawGroups = [];
    for (var i = 0; i < sorted.length; i++) {
      var s = sorted[i];
      var type = classify(s);
      var lbl = String(s.spotLabel || s.manualLabel || '').trim();
      var key = type === 'label' ? 'label:' + lbl : type;
      var last = rawGroups.length ? rawGroups[rawGroups.length - 1] : null;
      if (last && last.key === key) {
        last.items.push(s);
      } else {
        rawGroups.push({ key: key, type: type, label: lbl, items: [s] });
      }
    }

    var mergedGroups = [];
    for (var gIdx = 0; gIdx < rawGroups.length; gIdx++) {
      var g = rawGroups[gIdx];
      var t0 = Number(g.items[0].timestamp) || 0;
      var t1 = Number(g.items[g.items.length - 1].timestamp) || t0;
      var dur = (t1 - t0) / 1000;
      var isImportant = g.type === 'label' || (g.type === 'deadzone' && g.items.length >= 2);
      if (!isImportant && dur < 6 && mergedGroups.length > 0 && g.items.length < 2) {
        mergedGroups[mergedGroups.length - 1].items = mergedGroups[mergedGroups.length - 1].items.concat(g.items);
      } else {
        mergedGroups.push(g);
      }
    }

    var counters = { stop: 0, walk: 0, deadzone: 0 };
    var primaryDevId = sorted[0].deviceId || 'unknown';
    var primaryDevName = sorted[0].deviceName || primaryDevId;

    return mergedGroups.map(function (grp, idx) {
      var items = grp.items;
      var startedAt = Number(items[0].timestamp) || 0;
      var endedAt = Number(items[items.length - 1].timestamp) || startedAt;
      var durationSec = Math.max(0, Math.round((endedAt - startedAt) / 1000));

      var scoreSum = 0, scoreN = 0, dbmSum = 0, dbmN = 0, pingSum = 0, pingN = 0;
      var offlineCount = 0, xSum = 0, xN = 0, ySum = 0, yN = 0;
      var lat = null, lng = null, startSteps = null, endSteps = null;
      var distStart = null, distEnd = null, headingSumSin = 0, headingSumCos = 0, headingN = 0;

      for (var j = 0; j < items.length; j++) {
        var it = items[j];
        if (it.connected === false) offlineCount++;
        var sc = toFiniteNumber(it.stabilityScore);
        if (sc !== null) { scoreSum += sc; scoreN++; }
        var dbm = toFiniteNumber(it.manualDbm !== undefined && it.manualDbm !== null ? it.manualDbm : it.emaDbm !== undefined && it.emaDbm !== null ? it.emaDbm : it.dbm);
        if (dbm !== null) { dbmSum += dbm; dbmN++; }
        var pg = toFiniteNumber(it.emaPing !== undefined && it.emaPing !== null ? it.emaPing : it.pingMs);
        if (pg !== null && pg >= 0) { pingSum += pg; pingN++; }
        var px = toFiniteNumber(it.posX), py = toFiniteNumber(it.posY);
        if (px !== null && py !== null) { xSum += px; xN++; ySum += py; yN++; }
        var st = toFiniteNumber(it.steps);
        if (st !== null) {
          if (startSteps === null) startSteps = st;
          endSteps = st;
        }
        var dm = toFiniteNumber(it.distanceM);
        if (dm !== null) {
          if (distStart === null) distStart = dm;
          distEnd = dm;
        }
        var hd = toFiniteNumber(it.headingDeg);
        if (hd !== null) {
          var rad = (hd * Math.PI) / 180;
          headingSumSin += Math.sin(rad);
          headingSumCos += Math.cos(rad);
          headingN++;
        }
        if (lat === null && toFiniteNumber(it.lat) !== null && toFiniteNumber(it.lng) !== null) {
          lat = Number(it.lat);
          lng = Number(it.lng);
        }
      }

      var distanceM = distStart !== null && distEnd !== null ? Number(Math.max(0, distEnd - distStart).toFixed(1)) : 0;
      var avgHeading = headingN ? ((Math.atan2(headingSumSin, headingSumCos) * 180) / Math.PI + 360) % 360 : null;
      var headingCard = headingToCardinal(avgHeading);

      var name = grp.label;
      if (grp.type === 'deadzone') {
        counters.deadzone++;
        name = 'Area tanpa koneksi #' + counters.deadzone;
      } else if (grp.type === 'stop') {
        counters.stop++;
        name = 'Titik berhenti #' + counters.stop + (distanceM > 0 ? ' (' + Math.round(distanceM) + 'm ' + headingCard + ')' : '');
      } else if (grp.type === 'walk') {
        counters.walk++;
        name = 'Perpindahan #' + counters.walk + (distanceM > 0 ? ' (' + Math.round(distanceM) + 'm ' + headingCard + ')' : '');
      }

      return {
        id: 'seg_' + (startIndex + idx + 1),
        deviceId: primaryDevId,
        deviceName: primaryDevName,
        name: name,
        autoType: grp.type,
        startedAt: startedAt,
        endedAt: endedAt,
        durationSec: durationSec,
        startSteps: startSteps,
        endSteps: endSteps,
        distanceM: distanceM,
        headingCard: headingCard,
        avgScore: scoreN ? Math.round(scoreSum / scoreN) : 0,
        avgDbm: dbmN ? Number((dbmSum / dbmN).toFixed(1)) : null,
        avgPing: pingN ? Number((pingSum / pingN).toFixed(1)) : null,
        sampleCount: items.length,
        offlineCount: offlineCount,
        avgX: xN ? Number((xSum / xN).toFixed(2)) : null,
        avgY: yN ? Number((ySum / yN).toFixed(2)) : null,
        lat: lat,
        lng: lng,
        devices: [primaryDevName]
      };
    });
  }

  /**
   * Multi-device walk segmentation (fixes F-P1-06: never drops 2nd+ mobile devices!).
   */
  function extractWalkSegments(samples) {
    if (!Array.isArray(samples) || samples.length === 0) return [];
    var valid = samples.filter(function (s) { return s && typeof s === 'object'; });
    if (!valid.length) return [];

    var mobileByDevice = {};
    var mobileKeys = [];
    for (var i = 0; i < valid.length; i++) {
      var s = valid[i];
      var isBase = s.deviceId === 'base-laptop' || String(s.role || '').toUpperCase() === 'BASE';
      if (!isBase) {
        var did = String(s.deviceId || 'mobile');
        if (!mobileByDevice[did]) {
          mobileByDevice[did] = [];
          mobileKeys.push(did);
        }
        mobileByDevice[did].push(s);
      }
    }

    if (mobileKeys.length === 0) {
      return extractSegmentsForDevice(valid, 0);
    }

    var allSegments = [];
    for (var m = 0; m < mobileKeys.length; m++) {
      var segs = extractSegmentsForDevice(mobileByDevice[mobileKeys[m]], allSegments.length);
      allSegments = allSegments.concat(segs);
    }
    allSegments.sort(function (a, b) { return a.startedAt - b.startedAt; });
    return allSegments;
  }

  function summarizeSurvey(opts) {
    var o = opts || {};
    var samples = Array.isArray(o.samples) ? o.samples : [];
    var deadZones = Array.isArray(o.deadZones) ? o.deadZones : [];

    var groups = {};
    var devGroups = {};
    var allPings = [];
    var minTs = Infinity;
    var maxTs = -Infinity;

    for (var i = 0; i < samples.length; i++) {
      var s = samples[i];
      if (!s) continue;
      var ts = toFiniteNumber(s.timestamp) || 0;
      if (ts > 0) {
        if (ts < minTs) minTs = ts;
        if (ts > maxTs) maxTs = ts;
      }

      var did = String(s.deviceId || s.deviceName || 'unknown');
      if (!devGroups[did]) {
        devGroups[did] = {
          deviceId: did,
          deviceName: s.deviceName || did,
          role: s.role || 'PROBE',
          sampleCount: 0,
          offlineCount: 0,
          scoreSum: 0,
          scoreCount: 0,
          dbmSum: 0,
          dbmCount: 0,
          pingSum: 0,
          pingCount: 0,
          totalSteps: 0,
          distanceM: 0
        };
      }
      var dg = devGroups[did];
      dg.sampleCount++;
      if (s.connected === false) dg.offlineCount++;
      var dsc = toFiniteNumber(s.stabilityScore);
      if (dsc !== null) { dg.scoreSum += dsc; dg.scoreCount++; }
      var ddbm = toFiniteNumber(s.manualDbm !== undefined && s.manualDbm !== null ? s.manualDbm : s.emaDbm !== undefined && s.emaDbm !== null ? s.emaDbm : s.dbm);
      if (ddbm !== null) { dg.dbmSum += ddbm; dg.dbmCount++; }
      var dpg = toFiniteNumber(s.emaPing !== undefined && s.emaPing !== null ? s.emaPing : s.pingMs);
      if (dpg !== null && dpg >= 0) { dg.pingSum += dpg; dg.pingCount++; allPings.push(dpg); }
      var dst = toFiniteNumber(s.steps);
      if (dst !== null && dst > dg.totalSteps) dg.totalSteps = dst;
      var ddm = toFiniteNumber(s.distanceM);
      if (ddm !== null && ddm > dg.distanceM) dg.distanceM = ddm;

      var label = String(s.spotLabel || s.manualLabel || 'Tanpa Label').trim() || 'Tanpa Label';
      if (!groups[label]) {
        groups[label] = {
          spotLabel: label,
          scoreSum: 0,
          scoreCount: 0,
          dbmSum: 0,
          dbmCount: 0,
          pingSum: 0,
          pingCount: 0,
          offlineCount: 0,
          sampleCount: 0,
          devices: {}
        };
      }
      var g = groups[label];
      g.sampleCount++;
      if (s.connected === false) g.offlineCount++;

      var score = toFiniteNumber(s.stabilityScore);
      if (score !== null) { g.scoreSum += score; g.scoreCount++; }
      if (ddbm !== null) { g.dbmSum += ddbm; g.dbmCount++; }
      if (dpg !== null && dpg >= 0) { g.pingSum += dpg; g.pingCount++; }
      if (s.deviceName || s.deviceId) g.devices[s.deviceName || s.deviceId] = true;
    }

    var deviceBreakdown = Object.keys(devGroups).map(function (id) {
      var d = devGroups[id];
      return {
        deviceId: d.deviceId,
        deviceName: d.deviceName,
        role: d.role,
        sampleCount: d.sampleCount,
        offlineCount: d.offlineCount,
        avgScore: d.scoreCount ? Math.round(d.scoreSum / d.scoreCount) : 0,
        avgDbm: d.dbmCount ? Number((d.dbmSum / d.dbmCount).toFixed(1)) : null,
        avgPing: d.pingCount ? Number((d.pingSum / d.pingCount).toFixed(1)) : null,
        totalSteps: d.totalSteps,
        distanceM: Number(d.distanceM.toFixed(1))
      };
    });

    var spotStats = Object.keys(groups).map(function (key) {
      var g = groups[key];
      var avgScore = g.scoreCount ? Math.round(g.scoreSum / g.scoreCount) : 0;
      var avgDbm = g.dbmCount ? Number((g.dbmSum / g.dbmCount).toFixed(1)) : null;
      var avgPing = g.pingCount ? Number((g.pingSum / g.pingCount).toFixed(1)) : null;
      return {
        spotLabel: g.spotLabel,
        avgScore: avgScore,
        avgDbm: avgDbm,
        avgPing: avgPing,
        sampleCount: g.sampleCount,
        offlineCount: g.offlineCount,
        devices: Object.keys(g.devices),
        tier: getSignalTier({ dbm: avgDbm, stabilityScore: avgScore, connected: g.offlineCount < g.sampleCount })
      };
    });

    spotStats.sort(function (a, b) {
      if (b.avgScore !== a.avgScore) return b.avgScore - a.avgScore;
      if (a.avgDbm !== null && b.avgDbm !== null && b.avgDbm !== a.avgDbm) return b.avgDbm - a.avgDbm;
      if (a.avgPing !== null && b.avgPing !== null) return a.avgPing - b.avgPing;
      return b.sampleCount - a.sampleCount;
    });

    var top3Best = spotStats.slice(0, 3);
    var worstSpot = spotStats.length ? spotStats[spotStats.length - 1] : null;
    var pingStats = calcPingStats(allPings);

    var totalDeadZoneMs = 0;
    for (var d = 0; d < deadZones.length; d++) {
      var dz = deadZones[d];
      if (!dz) continue;
      if (toFiniteNumber(dz.durationMs) !== null) {
        totalDeadZoneMs += Math.max(0, Number(dz.durationMs));
      } else if (toFiniteNumber(dz.startedAt) !== null && toFiniteNumber(dz.endedAt) !== null) {
        totalDeadZoneMs += Math.max(0, Number(dz.endedAt) - Number(dz.startedAt));
      }
    }
    var totalDeadZoneSec = Math.round(totalDeadZoneMs / 1000);
    var durationSec = Number.isFinite(minTs) && Number.isFinite(maxTs) && maxTs >= minTs ? Math.round((maxTs - minTs) / 1000) : 0;

    var recommendation = 'Belum cukup data untuk menilai lokasi.';
    if (samples.length >= MIN_DIAGNOSIS_SAMPLES && top3Best.length > 0) {
      var best = top3Best[0];
      recommendation =
        best.spotLabel +
        ' memiliki koneksi paling stabil dari ' +
        spotStats.length +
        ' lokasi yang diperiksa (skor ' +
        best.avgScore +
        (best.avgDbm !== null ? ', ' + best.avgDbm + ' dBm' : '') +
        (best.avgPing !== null ? ', respon ' + best.avgPing + ' ms' : '') +
        ').';
      if (worstSpot && worstSpot.spotLabel !== best.spotLabel && worstSpot.avgScore < 60) {
        recommendation += ' Hindari ' + worstSpot.spotLabel + ' (skor ' + worstSpot.avgScore + ') untuk panggilan penting.';
      }
      if (deadZones.length > 0) {
        recommendation += ' Ditemukan ' + deadZones.length + ' kali area tanpa koneksi (' + totalDeadZoneSec + ' detik).';
      }
    }

    return {
      totalSamples: samples.length,
      durationSec: durationSec,
      medianPingMs: pingStats.median,
      minPingMs: pingStats.min,
      maxPingMs: pingStats.max,
      top3Best: top3Best,
      worstSpot: worstSpot,
      allSpots: spotStats,
      deviceBreakdown: deviceBreakdown,
      segments: extractWalkSegments(samples),
      timeline: buildTimelineSummary(samples, 120),
      deadZoneCount: deadZones.length,
      totalDeadZoneSec: totalDeadZoneSec,
      recommendation: recommendation
    };
  }

  /**
   * Honest before/after session comparison with method mismatch warnings (PRD §4.9).
   */
  function compareSessions(sessA, sessB) {
    var a = sessA || {};
    var b = sessB || {};
    var sumA = a.summary || summarizeSurvey({ samples: a.samples || [], deadZones: a.deadZones || [] });
    var sumB = b.summary || summarizeSurvey({ samples: b.samples || [], deadZones: b.deadZones || [] });

    var samplesA = Array.isArray(a.samples) ? a.samples : [];
    var samplesB = Array.isArray(b.samples) ? b.samples : [];
    var hasDbmA = samplesA.some(function (s) { return toFiniteNumber(s.emaDbm !== undefined ? s.emaDbm : s.dbm) !== null; });
    var hasDbmB = samplesB.some(function (s) { return toFiniteNumber(s.emaDbm !== undefined ? s.emaDbm : s.dbm) !== null; });

    var warnings = [];
    if (hasDbmA !== hasDbmB) {
      warnings.push('Kedua sesi memakai sumber pengukuran berbeda (satu memiliki data sinyal dBm, lainnya hanya respon ping).');
    }
    if (samplesA.length < MIN_DIAGNOSIS_SAMPLES || samplesB.length < MIN_DIAGNOSIS_SAMPLES) {
      warnings.push('Salah satu sesi memiliki terlalu sedikit sampel untuk perbandingan yang akurat.');
    }

    var medA = toFiniteNumber(sumA.medianPingMs);
    var medB = toFiniteNumber(sumB.medianPingMs);
    var dzA = Number(sumA.deadZoneCount) || 0;
    var dzB = Number(sumB.deadZoneCount) || 0;
    var bestScoreA = sumA.top3Best && sumA.top3Best[0] ? sumA.top3Best[0].avgScore : null;
    var bestScoreB = sumB.top3Best && sumB.top3Best[0] ? sumB.top3Best[0].avgScore : null;

    var highlights = [];
    if (medA !== null && medB !== null) {
      var diff = Math.round(medB - medA);
      if (diff < 0) highlights.push('Median ping turun dari ' + Math.round(medA) + ' ms menjadi ' + Math.round(medB) + ' ms (lebih cepat ' + Math.abs(diff) + ' ms).');
      else if (diff > 0) highlights.push('Median ping naik dari ' + Math.round(medA) + ' ms menjadi ' + Math.round(medB) + ' ms (lebih lambat ' + diff + ' ms).');
      else highlights.push('Median ping tetap sama di ' + Math.round(medB) + ' ms.');
    }
    if (dzA !== dzB) {
      highlights.push('Area tanpa koneksi ' + (dzB < dzA ? 'berkurang' : 'bertambah') + ' dari ' + dzA + ' kejadian menjadi ' + dzB + '.');
    } else {
      highlights.push('Jumlah area tanpa koneksi tetap ' + dzB + ' kejadian.');
    }

    return {
      before: { id: a.id, title: a.title || 'Sesi A', medianPingMs: medA, deadZoneCount: dzA, bestScore: bestScoreA, totalSamples: sumA.totalSamples || samplesA.length },
      after: { id: b.id, title: b.title || 'Sesi B', medianPingMs: medB, deadZoneCount: dzB, bestScore: bestScoreB, totalSamples: sumB.totalSamples || samplesB.length },
      pingDeltaMs: medA !== null && medB !== null ? Number((medB - medA).toFixed(1)) : null,
      deadZoneDelta: dzB - dzA,
      warnings: warnings,
      highlights: highlights
    };
  }

  function mergeSessions(sessionList) {
    var list = Array.isArray(sessionList) ? sessionList : [];
    var seenSamples = {};
    var seenDeadZones = {};
    var deviceMap = {};
    var mergedSamples = [];
    var mergedDeadZones = [];

    for (var i = 0; i < list.length; i++) {
      var item = list[i];
      if (!item) continue;
      var samples = Array.isArray(item) ? item : Array.isArray(item.samples) ? item.samples : [];
      var deadZones = !Array.isArray(item) && Array.isArray(item.deadZones) ? item.deadZones : [];

      for (var j = 0; j < samples.length; j++) {
        var s = samples[j];
        if (!s) continue;
        var sid = s.sampleId || (String(s.deviceId || 'unknown') + ':' + String(s.timestamp || j));
        if (seenSamples[sid]) continue;
        seenSamples[sid] = true;
        var copy = Object.assign({}, s, { sampleId: sid });
        mergedSamples.push(copy);

        var did = copy.deviceId || 'unknown';
        if (!deviceMap[did]) {
          deviceMap[did] = {
            deviceId: did,
            deviceName: copy.deviceName || did,
            role: copy.role || 'PROBE',
            sampleCount: 0
          };
        }
        deviceMap[did].sampleCount++;
      }

      for (var k = 0; k < deadZones.length; k++) {
        var dz = deadZones[k];
        if (!dz) continue;
        var dzId = dz.id || (String(dz.deviceId || 'unknown') + ':' + String(dz.startedAt || k));
        if (seenDeadZones[dzId]) continue;
        seenDeadZones[dzId] = true;
        mergedDeadZones.push(Object.assign({}, dz, { id: dzId }));
      }
    }

    mergedSamples.sort(function (a, b) {
      return (Number(a.timestamp) || 0) - (Number(b.timestamp) || 0);
    });
    mergedDeadZones.sort(function (a, b) {
      return (Number(a.startedAt) || 0) - (Number(b.startedAt) || 0);
    });

    return {
      version: VERSION,
      mergedAt: Date.now(),
      devices: Object.keys(deviceMap).map(function (id) {
        return deviceMap[id];
      }),
      samples: mergedSamples,
      deadZones: mergedDeadZones,
      summary: summarizeSurvey({ samples: mergedSamples, deadZones: mergedDeadZones })
    };
  }

  return {
    VERSION: VERSION,
    EMA_ALPHA: EMA_ALPHA,
    ALERT_DBM_DELTA: ALERT_DBM_DELTA,
    ALERT_PING_DELTA: ALERT_PING_DELTA,
    WORKLOAD_THRESHOLDS: WORKLOAD_THRESHOLDS,
    calcEMA: calcEMA,
    shouldTriggerAlert: shouldTriggerAlert,
    calcJitter: calcJitter,
    calcPingStats: calcPingStats,
    calcStabilityScore: calcStabilityScore,
    getSignalTier: getSignalTier,
    createSignalTracker: createSignalTracker,
    evaluateWorkloads: evaluateWorkloads,
    diagnoseConnection: diagnoseConnection,
    summarizeSurvey: summarizeSurvey,
    compareSessions: compareSessions,
    extractWalkSegments: extractWalkSegments,
    buildTimelineSummary: buildTimelineSummary,
    headingToCardinal: headingToCardinal,
    mergeSessions: mergeSessions
  };
});
