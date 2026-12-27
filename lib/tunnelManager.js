'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes auto-stop safety

function findCloudflaredPath() {
  // Prefer fixed Program Files paths over untrusted PATH entries
  const candidates = [
    'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
    'C:\\Program Files\\cloudflared\\cloudflared.exe'
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  const pathEnv = process.env.PATH || '';
  for (const dir of pathEnv.split(path.delimiter)) {
    const exe = path.join(dir, os.platform() === 'win32' ? 'cloudflared.exe' : 'cloudflared');
    if (dir && fs.existsSync(exe)) return exe;
  }
  return null;
}

function createTunnelManager(options = {}) {
  let tunnelUrl = process.env.PUBLIC_URL || null;
  let tunnelProc = null;
  let startedAt = null;
  let autoStopTimer = null;
  const idleTimeoutMs = Number(options.idleTimeoutMs) || DEFAULT_IDLE_TIMEOUT_MS;

  function clearAutoStop() {
    if (autoStopTimer) {
      clearTimeout(autoStopTimer);
      autoStopTimer = null;
    }
  }

  function stop() {
    clearAutoStop();
    if (tunnelProc) {
      try { tunnelProc.kill(); } catch (_) {}
      tunnelProc = null;
    }
    tunnelUrl = null;
    startedAt = null;
  }

  function start(port) {
    if (tunnelProc && tunnelUrl) {
      return Promise.resolve({ active: true, tunnelUrl, startedAt });
    }
    const cfPath = findCloudflaredPath();
    if (!cfPath) {
      return Promise.reject(new Error('cloudflared belum terpasang di PC ini.'));
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const proc = spawn(cfPath, ['tunnel', '--url', `http://127.0.0.1:${port}`, '--no-autoupdate'], {
        windowsHide: true
      });
      tunnelProc = proc;

      const connectTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          stop();
          reject(new Error('Waktu tunggu habis saat membuka koneksi lewat internet.'));
        }
      }, 20000);

      const handleChunk = (buf) => {
        const text = String(buf || '');
        const m = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
        if (m && !settled) {
          settled = true;
          clearTimeout(connectTimer);
          tunnelUrl = m[0];
          startedAt = Date.now();
          clearAutoStop();
          autoStopTimer = setTimeout(() => {
            console.log('[Tunnel] Auto-stop setelah batas waktu keamanan aktif.');
            stop();
          }, idleTimeoutMs);
          if (autoStopTimer.unref) autoStopTimer.unref();
          resolve({ active: true, tunnelUrl, startedAt });
        }
      };

      proc.stdout.on('data', handleChunk);
      proc.stderr.on('data', handleChunk);
      proc.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(connectTimer);
          stop();
          reject(err);
        }
      });
      proc.on('exit', () => {
        if (tunnelProc === proc) {
          clearAutoStop();
          tunnelProc = null;
          tunnelUrl = null;
          startedAt = null;
        }
        if (!settled) {
          settled = true;
          clearTimeout(connectTimer);
          reject(new Error('Proses cloudflared berhenti sebelum tunnel aktif.'));
        }
      });
    });
  }

  function setManualUrl(url) {
    if (!url) {
      tunnelUrl = null;
      return null;
    }
    const clean = String(url).trim().replace(/\/+$/, '');
    if (!/^https:\/\/[^\s]+$/i.test(clean)) {
      throw new Error('URL publik harus menggunakan HTTPS yang valid.');
    }
    tunnelUrl = clean;
    return tunnelUrl;
  }

  function getStatus() {
    return {
      available: Boolean(findCloudflaredPath()),
      active: Boolean(tunnelProc && tunnelUrl),
      tunnelUrl,
      startedAt
    };
  }

  return {
    start,
    stop,
    setManualUrl,
    getStatus,
    findCloudflaredPath
  };
}

module.exports = { createTunnelManager, findCloudflaredPath };
