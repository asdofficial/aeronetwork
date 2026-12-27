'use strict';

const { execFile } = require('child_process');
const dns = require('dns');
const net = require('net');
const os = require('os');

function execFileAsync(cmd, args, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        return reject(new Error(stderr ? stderr.trim() : err.message));
      }
      resolve(stdout || '');
    });
  });
}

function inferBandFromChannel(channel, bandText = null, radioType = null) {
  if (bandText) {
    const bt = String(bandText).toLowerCase();
    if (bt.includes('6')) return '6 GHz';
    if (bt.includes('5')) return '5 GHz';
    if (bt.includes('2.4') || bt.includes('2,4')) return '2.4 GHz';
  }
  const ch = Number(channel);
  if (!Number.isFinite(ch) || ch <= 0) return null;
  if (ch <= 14) return '2.4 GHz';
  if (ch > 177) return '6 GHz';
  // Channels 32..177 overlap between 5 GHz and 6 GHz when Band line is absent on 802.11ax/be
  const rt = String(radioType || '').toLowerCase();
  if (rt.includes('802.11be') || rt.includes('wi-fi 7')) return '5 / 6 GHz';
  if (rt.includes('802.11ax') && (ch === 37 || ch === 53 || ch === 69 || ch === 85 || ch === 101 || ch === 117 || ch === 133 || ch === 149)) {
    return '5 / 6 GHz';
  }
  return '5 GHz';
}

function normalizeWifiStandard(radioType) {
  if (!radioType) return null;
  const rt = String(radioType).trim();
  const lower = rt.toLowerCase();
  if (lower.includes('802.11be')) return 'Wi-Fi 7 (802.11be)';
  if (lower.includes('802.11ax')) return 'Wi-Fi 6/6E (802.11ax)';
  if (lower.includes('802.11ac')) return 'Wi-Fi 5 (802.11ac)';
  if (lower.includes('802.11n')) return 'Wi-Fi 4 (802.11n)';
  if (lower.includes('802.11a') || lower.includes('802.11g')) return rt;
  return rt;
}

/**
 * Locale-agnostic parser for `netsh wlan show interfaces`.
 * Supports English, Indonesian, German, French, Spanish, and structural value-based fallback
 * so non-English Windows installations never falsely report DISCONNECTED.
 */
function parseWindowsNetsh(stdout) {
  const text = String(stdout || '');
  const lines = text.split(/\r?\n/);

  // Parse key:value pairs preserving order
  const kv = [];
  for (const line of lines) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    if (key) kv.push({ key, keyLower: key.toLowerCase(), val });
  }

  const findByKeys = (regex) => {
    const item = kv.find((p) => regex.test(p.keyLower));
    return item ? item.val : null;
  };

  // State detection (English + Indonesian + common locales + structural fallback)
  const rawState = findByKeys(/^(state|status|keadaan|zustand|état|estado)$/);
  const stateLower = rawState ? rawState.toLowerCase() : '';
  const explicitlyDisconnected = /(disconnect|terputus|tidak terhubung|getrennt|déconnecté|desconectado)/.test(stateLower);
  const explicitlyConnected = /(^connected$|terhubung|tersambung|verbunden|connecté|conectado)/.test(stateLower);

  // Structural cues for an active connection (BSSID MAC + Signal %)
  const signalPair = kv.find((p) => /^\d{1,3}\s*%$/.test(p.val));
  const bssidPair = kv.find((p) => /^(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i.test(p.val) && !/physical|fisik|mac|physische/i.test(p.keyLower));

  const connected = explicitlyConnected || (!explicitlyDisconnected && Boolean(signalPair && bssidPair));

  if (!connected) {
    const adapterName = findByKeys(/^(name|nama|nom|nombre)$/) || null;
    return {
      supported: true,
      connected: false,
      state: 'DISCONNECTED',
      source: 'netsh',
      platform: 'win32',
      adapterName,
      ssid: null,
      bssid: null,
      band: null,
      channel: null,
      channelWidthMhz: null,
      radioType: null,
      wifiStandard: null,
      rxRateMbps: null,
      txRateMbps: null,
      linkSpeedMbps: null,
      signalPct: null,
      rssiDbm: null,
      rssiEstimated: false
    };
  }

  const adapterName = findByKeys(/^(name|nama|nom|nombre)$/) || null;
  const ssid = findByKeys(/^ssid$/) || null;
  const bssidRaw = findByKeys(/^(ap\s+)?bssid$/) || (bssidPair ? bssidPair.val : null);
  const bandRaw = findByKeys(/^(band|pita|bande|banda)$/) ||
    (kv.find((p) => /^(2[.,]4|5|6)\s*ghz/i.test(p.val)) || {}).val || null;
  const channelRaw = findByKeys(/^(channel|saluran|kanal|canal)$/);
  const radioRaw = findByKeys(/^(radio type|tipe radio|funktyp|type de radio|tipo de radio)$/) ||
    (kv.find((p) => /802\.11/i.test(p.val)) || {}).val || null;
  const rxRaw = findByKeys(/(receive rate|kecepatan terima|empfangsrate|taux de réception|velocidad de recepción)/);
  const txRaw = findByKeys(/(transmit rate|kecepatan kirim|übertragungsrate|taux de transmission|velocidad de transmisión)/);
  const signalRaw = findByKeys(/^(signal|sinyal|señal)$/) || (signalPair ? signalPair.val : null);
  const rssiRaw = findByKeys(/^rssi$/);

  const channelMatch = channelRaw ? String(channelRaw).match(/(\d+)/) : null;
  const channel = channelMatch ? Number(channelMatch[1]) : null;
  const rxMatch = rxRaw ? String(rxRaw).replace(',', '.').match(/([\d.]+)/) : null;
  const txMatch = txRaw ? String(txRaw).replace(',', '.').match(/([\d.]+)/) : null;
  const rxRateMbps = rxMatch ? Number(rxMatch[1]) : null;
  const txRateMbps = txMatch ? Number(txMatch[1]) : null;
  const sigMatch = signalRaw ? String(signalRaw).match(/(\d+)/) : null;
  const signalPct = sigMatch ? Math.min(100, Math.max(0, Number(sigMatch[1]))) : null;
  const rssiMatch = rssiRaw ? String(rssiRaw).match(/(-?\d+)/) : null;

  const hasExactRssi = Boolean(rssiMatch);
  const rssiDbm = hasExactRssi
    ? Number(rssiMatch[1])
    : signalPct !== null
      ? Math.round(signalPct / 2 - 100)
      : null;

  return {
    supported: true,
    connected: true,
    state: 'CONNECTED',
    source: 'netsh',
    platform: 'win32',
    adapterName,
    ssid: ssid ? ssid.trim() : null,
    bssid: bssidRaw ? bssidRaw.trim().toLowerCase() : null,
    band: inferBandFromChannel(channel, bandRaw, radioRaw),
    channel,
    channelWidthMhz: null,
    radioType: radioRaw ? radioRaw.trim() : null,
    wifiStandard: normalizeWifiStandard(radioRaw),
    rxRateMbps,
    txRateMbps,
    linkSpeedMbps: txRateMbps !== null ? txRateMbps : rxRateMbps,
    signalPct,
    rssiDbm,
    rssiEstimated: !hasExactRssi && rssiDbm !== null
  };
}

function parseMacAirport(stdout) {
  const ssidMatch = stdout.match(/^\s*SSID:\s*(.+)$/im);
  const bssidMatch = stdout.match(/^\s*BSSID:\s*([0-9a-f:]+)/im);
  const rssiMatch = stdout.match(/^\s*agrCtlRSSI:\s*(-?\d+)/im);
  const channelMatch = stdout.match(/^\s*channel:\s*(\d+)/im);
  const txMatch = stdout.match(/^\s*lastTxRate:\s*(\d+)/im);

  const connected = Boolean(ssidMatch && ssidMatch[1].trim());
  const channel = channelMatch ? Number(channelMatch[1]) : null;
  const txRateMbps = txMatch ? Number(txMatch[1]) : null;
  const rssiDbm = rssiMatch ? Number(rssiMatch[1]) : null;

  return {
    supported: true,
    connected,
    state: connected ? 'CONNECTED' : 'DISCONNECTED',
    source: 'airport',
    platform: 'darwin',
    adapterName: 'Wi-Fi',
    ssid: connected ? ssidMatch[1].trim() : null,
    bssid: bssidMatch ? bssidMatch[1].trim().toLowerCase() : null,
    band: inferBandFromChannel(channel),
    channel,
    channelWidthMhz: null,
    radioType: null,
    wifiStandard: null,
    rxRateMbps: null,
    txRateMbps,
    linkSpeedMbps: txRateMbps,
    signalPct: rssiDbm !== null ? Math.max(0, Math.min(100, (rssiDbm + 100) * 2)) : null,
    rssiDbm,
    rssiEstimated: false
  };
}

function parseLinuxNmcli(stdout) {
  const lines = stdout.split(/\r?\n/).filter(Boolean);
  const activeLine = lines.find((line) => line.startsWith('yes:'));
  if (!activeLine) {
    return {
      supported: true,
      connected: false,
      state: 'DISCONNECTED',
      source: 'nmcli',
      platform: 'linux',
      adapterName: null,
      ssid: null,
      bssid: null,
      band: null,
      channel: null,
      channelWidthMhz: null,
      radioType: null,
      wifiStandard: null,
      rxRateMbps: null,
      txRateMbps: null,
      linkSpeedMbps: null,
      signalPct: null,
      rssiDbm: null,
      rssiEstimated: false
    };
  }

  const parts = activeLine.replace(/\\:/g, '__COLON__').split(':').map((p) => p.replace(/__COLON__/g, ':'));
  const ssid = parts[1] || null;
  const bssid = parts[2] ? parts[2].toLowerCase() : null;
  const channel = parts[3] ? Number(parts[3]) : null;
  const freqStr = parts[4] || '';
  const rateMatch = (parts[5] || '').match(/(\d+)/);
  const signalPct = parts[6] ? Number(parts[6]) : null;
  const band = freqStr.startsWith('5') ? '5 GHz' : freqStr.startsWith('6') ? '6 GHz' : inferBandFromChannel(channel);
  const linkSpeedMbps = rateMatch ? Number(rateMatch[1]) : null;

  return {
    supported: true,
    connected: true,
    state: 'CONNECTED',
    source: 'nmcli',
    platform: 'linux',
    adapterName: null,
    ssid,
    bssid,
    band,
    channel,
    channelWidthMhz: null,
    radioType: null,
    wifiStandard: null,
    rxRateMbps: null,
    txRateMbps: linkSpeedMbps,
    linkSpeedMbps,
    signalPct,
    rssiDbm: signalPct !== null ? Math.round(signalPct / 2 - 100) : null,
    rssiEstimated: signalPct !== null
  };
}

async function scanWifi() {
  const platform = os.platform();
  const timestamp = Date.now();
  try {
    if (platform === 'win32') {
      const out = await execFileAsync('netsh', ['wlan', 'show', 'interfaces'], 4000);
      return { ...parseWindowsNetsh(out), timestamp };
    }
    if (platform === 'darwin') {
      const out = await execFileAsync(
        '/System/Library/PrivateFrameworks/Apple80211.framework/Versions/Current/Resources/airport',
        ['-I'],
        4000
      );
      return { ...parseMacAirport(out), timestamp };
    }
    if (platform === 'linux') {
      const out = await execFileAsync(
        'nmcli',
        ['-t', '-f', 'active,ssid,bssid,chan,freq,rate,signal', 'dev', 'wifi'],
        4000
      );
      return { ...parseLinuxNmcli(out), timestamp };
    }
  } catch (err) {
    return {
      supported: false,
      connected: false,
      state: 'DISCONNECTED',
      source: 'fallback',
      platform,
      reason: err.message,
      adapterName: null,
      ssid: null,
      bssid: null,
      band: null,
      channel: null,
      channelWidthMhz: null,
      radioType: null,
      wifiStandard: null,
      rxRateMbps: null,
      txRateMbps: null,
      linkSpeedMbps: null,
      signalPct: null,
      rssiDbm: null,
      rssiEstimated: false,
      timestamp
    };
  }

  return {
    supported: false,
    connected: false,
    state: 'DISCONNECTED',
    source: 'fallback',
    platform,
    reason: 'Platform belum didukung untuk pembacaan radio Wi-Fi langsung.',
    timestamp
  };
}

let cachedNetConfig = null;
let cachedNetConfigAt = 0;

function parseWindowsDefaultGateway(routeStdout) {
  const lines = String(routeStdout || '').split(/\r?\n/);
  for (const line of lines) {
    const m = line.match(/^\s*0\.0\.0\.0\s+0\.0\.0\.0\s+(\d+\.\d+\.\d+\.\d+)\s+(\d+\.\d+\.\d+\.\d+)/);
    if (m && m[1] !== '0.0.0.0') {
      return { gatewayIp: m[1], localIp: m[2] };
    }
  }
  return { gatewayIp: null, localIp: null };
}

async function getNetworkConfig(force = false) {
  const now = Date.now();
  if (!force && cachedNetConfig && now - cachedNetConfigAt < 30000) {
    return cachedNetConfig;
  }

  const dnsServers = (() => {
    try { return dns.getServers().slice(0, 4); } catch (_) { return []; }
  })();

  let localIp = null;
  let activeAdapter = null;
  const ifaces = os.networkInterfaces();
  const candidates = [];
  for (const [name, addrs] of Object.entries(ifaces)) {
    for (const info of addrs || []) {
      if (info.family === 'IPv4' && !info.internal) {
        candidates.push({ name, address: info.address, isWifi: /wi-?fi|wlan|wireless/i.test(name) });
      }
    }
  }
  candidates.sort((a, b) => Number(b.isWifi) - Number(a.isWifi));
  if (candidates.length) {
    localIp = candidates[0].address;
    activeAdapter = candidates[0].name;
  }

  let gatewayIp = null;
  if (os.platform() === 'win32') {
    try {
      const out = await execFileAsync('route', ['print', '0.0.0.0'], 2500);
      const parsed = parseWindowsDefaultGateway(out);
      if (parsed.gatewayIp) gatewayIp = parsed.gatewayIp;
      if (parsed.localIp) localIp = parsed.localIp;
    } catch (_) {}
  }

  cachedNetConfig = {
    adapterName: activeAdapter,
    localIp,
    gatewayIp,
    dnsServers,
    updatedAt: now
  };
  cachedNetConfigAt = now;
  return cachedNetConfig;
}

function probeTcpHost(host, port = 443, timeoutMs = 2200, acceptRefusedAsAlive = false) {
  return new Promise((resolve) => {
    if (!host) return resolve({ ok: false, host: null, latencyMs: null });
    const start = Date.now();
    let settled = false;
    const socket = net.createConnection({ host, port });

    const done = (ok) => {
      if (settled) return;
      settled = true;
      const latencyMs = ok ? Math.max(1, Date.now() - start) : null;
      try { socket.destroy(); } catch (_) {}
      resolve({ ok, host, latencyMs });
    };

    socket.setTimeout(timeoutMs);
    socket.on('connect', () => done(true));
    socket.on('timeout', () => done(false));
    socket.on('error', (err) => {
      // On local gateway probes, TCP RST (ECONNREFUSED) proves the router replied in 1 RTT!
      if (acceptRefusedAsAlive && err && err.code === 'ECONNREFUSED') {
        return done(true);
      }
      done(false);
    });
  });
}

async function probeGatewayLatency(gatewayIp) {
  if (!gatewayIp) return { ok: false, host: null, latencyMs: null };
  // Try port 80 first (router admin UI) or 53 (DNS); ECONNREFUSED RST still gives real LAN RTT.
  const first = await probeTcpHost(gatewayIp, 80, 1200, true);
  if (first.ok) return first;
  return probeTcpHost(gatewayIp, 53, 1200, true);
}

async function probeDnsLatency(hostname = 'cloudflare.com') {
  const start = Date.now();
  try {
    await Promise.race([
      dns.promises.lookup(hostname),
      new Promise((_, reject) => setTimeout(() => reject(new Error('DNS timeout')), 2200))
    ]);
    return { ok: true, hostname, latencyMs: Math.max(1, Date.now() - start) };
  } catch (err) {
    return { ok: false, hostname, latencyMs: null, error: err.message };
  }
}

async function probeExternalLatency() {
  const first = await probeTcpHost('1.1.1.1', 443, 2200, false);
  if (first.ok) return first;
  return probeTcpHost('8.8.8.8', 443, 2200, false);
}

module.exports = {
  scanWifi,
  getNetworkConfig,
  probeGatewayLatency,
  probeDnsLatency,
  probeExternalLatency,
  parseWindowsNetsh,
  parseWindowsDefaultGateway,
  inferBandFromChannel
};
