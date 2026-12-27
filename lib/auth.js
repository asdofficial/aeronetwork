'use strict';

const crypto = require('crypto');

const PAIR_CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const COMPANION_TOKEN_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const PROXY_HEADERS = [
  'cf-connecting-ip',
  'cf-ray',
  'x-forwarded-for',
  'x-real-ip',
  'forwarded',
  'true-client-ip'
];

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function parseCookies(req) {
  const raw = req.headers && req.headers.cookie ? String(req.headers.cookie) : '';
  const map = Object.create(null);
  if (!raw) return map;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k && k !== '__proto__' && k !== 'constructor' && k !== 'prototype') {
      try {
        map[k] = decodeURIComponent(v);
      } catch (_) {
        map[k] = v;
      }
    }
  }
  return map;
}

function hasProxyHeaders(req) {
  if (!req || !req.headers) return false;
  for (const h of PROXY_HEADERS) {
    if (req.headers[h] !== undefined && String(req.headers[h]).trim() !== '') {
      return true;
    }
  }
  return false;
}

function isLoopbackIp(req) {
  const ip = String((req.socket && req.socket.remoteAddress) || req.ip || '');
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function isTrueLocalRequest(req) {
  return isLoopbackIp(req) && !hasProxyHeaders(req);
}

function isTunnelRequest(req) {
  if (hasProxyHeaders(req)) return true;
  const host = String((req.headers && req.headers.host) || '').toLowerCase();
  return host.endsWith('.trycloudflare.com');
}

function createAuthManager(store, options = {}) {
  const hostToken =
    (options.hostToken && String(options.hostToken).trim()) ||
    (process.env.AERO_HOST_TOKEN && String(process.env.AERO_HOST_TOKEN).trim()) ||
    crypto.randomBytes(32).toString('hex');

  const bootNonce =
    (options.bootNonce && String(options.bootNonce).trim()) ||
    (process.env.AERO_BOOT_NONCE && String(process.env.AERO_BOOT_NONCE).trim()) ||
    crypto.randomBytes(16).toString('hex');

  const requireExplicitHostToken =
    Boolean(options.requireExplicitHostToken) || process.env.AERO_REQUIRE_HOST_TOKEN === '1';

  // Active pairing codes: Map<code, { code, createdAt, expiresAt, role, uses, maxUses }>
  const pairCodes = new Map();

  function prunePairCodes() {
    const now = Date.now();
    for (const [code, entry] of pairCodes.entries()) {
      if (entry.expiresAt <= now || entry.uses >= entry.maxUses) {
        pairCodes.delete(code);
      }
    }
  }

  function createPairCode({ ttlMs = PAIR_CODE_TTL_MS, maxUses = 5 } = {}) {
    prunePairCodes();
    const code = crypto.randomBytes(9).toString('base64url'); // 72-bit URL-safe code
    const now = Date.now();
    const entry = {
      code,
      createdAt: now,
      expiresAt: now + Math.max(60000, Math.min(3600000, Number(ttlMs) || PAIR_CODE_TTL_MS)),
      uses: 0,
      maxUses: Math.max(1, Math.min(20, Number(maxUses) || 5))
    };
    pairCodes.set(code, entry);
    return entry;
  }

  function getOrCreateActivePairCode() {
    prunePairCodes();
    const now = Date.now();
    for (const entry of pairCodes.values()) {
      if (entry.expiresAt - now > 60000 && entry.uses < entry.maxUses) {
        return entry;
      }
    }
    return createPairCode();
  }

  function rotatePairCode() {
    pairCodes.clear();
    return createPairCode();
  }

  function redeemPairCode(code, { deviceName = '', role = 'ROAM' } = {}) {
    prunePairCodes();
    const cleanCode = String(code || '').trim();
    const entry = pairCodes.get(cleanCode);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now() || entry.uses >= entry.maxUses) {
      pairCodes.delete(cleanCode);
      return null;
    }

    entry.uses += 1;
    if (entry.uses >= entry.maxUses) {
      pairCodes.delete(cleanCode);
    }

    const safeRole = String(role || 'ROAM').toUpperCase() === 'PROBE' ? 'PROBE' : 'ROAM';
    const deviceId = `dev_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const cleanName = String(deviceName || '').trim().slice(0, 48) || (safeRole === 'ROAM' ? 'HP Survei' : 'Perangkat Pembanding');
    const rawToken = `ac_${crypto.randomBytes(24).toString('hex')}`;
    const tokenHash = hashToken(rawToken);
    const now = Date.now();
    const expiresAt = now + COMPANION_TOKEN_TTL_MS;

    store.savePairedDevice({
      tokenHash,
      deviceId,
      deviceName: cleanName,
      role: safeRole,
      pairedAt: now,
      expiresAt,
      lastSeen: now,
      revoked: 0
    });

    return {
      token: rawToken,
      deviceId,
      deviceName: cleanName,
      role: safeRole,
      expiresAt
    };
  }

  function extractToken(req) {
    const authHeader = req.headers && req.headers.authorization ? String(req.headers.authorization) : '';
    if (authHeader.toLowerCase().startsWith('bearer ')) {
      return authHeader.slice(7).trim();
    }
    const xToken = req.headers && req.headers['x-aero-token'] ? String(req.headers['x-aero-token']).trim() : '';
    if (xToken) return xToken;
    const cookies = parseCookies(req);
    if (cookies.aero_token) return cookies.aero_token;
    return null;
  }

  function resolveSession(req) {
    const token = extractToken(req);
    if (!token) return null;

    if (timingSafeEqualStr(token, hostToken)) {
      // Host token is ONLY valid from true loopback (never via Cloudflare tunnel/reverse proxy!)
      if (!isTrueLocalRequest(req)) {
        return null;
      }
      return {
        isHost: true,
        role: 'HOST',
        deviceId: 'base-laptop',
        deviceName: 'Laptop Utama'
      };
    }

    const rec = store.getPairedDeviceByHash(hashToken(token));
    if (!rec || rec.revoked || rec.expiresAt <= Date.now()) {
      return null;
    }
    store.touchPairedDevice(rec.tokenHash);
    return {
      isHost: false,
      role: rec.role === 'PROBE' ? 'PROBE' : 'ROAM',
      deviceId: rec.deviceId,
      deviceName: rec.deviceName,
      tokenHash: rec.tokenHash,
      expiresAt: rec.expiresAt
    };
  }

  function securityHeadersMiddleware(req, res, next) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(self), geolocation=(self), microphone=()');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; font-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self';"
    );
    next();
  }

  function csrfProtectionMiddleware(req, res, next) {
    const method = String(req.method || 'GET').toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
      return next();
    }

    const secFetchSite = String((req.headers && req.headers['sec-fetch-site']) || '').toLowerCase();
    if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
      return res.status(403).json({ ok: false, error: 'Permintaan lintas situs ditolak.' });
    }

    const origin = req.headers && req.headers.origin ? String(req.headers.origin) : '';
    if (origin) {
      const reqHost = String((req.headers && req.headers.host) || '').toLowerCase();
      try {
        const parsedOrigin = new URL(origin);
        if (parsedOrigin.host.toLowerCase() !== reqHost) {
          return res.status(403).json({ ok: false, error: 'Origin permintaan tidak cocok.' });
        }
      } catch (_) {
        return res.status(403).json({ ok: false, error: 'Origin tidak valid.' });
      }
    }

    // Require either custom auth header or X-Requested-With on browser mutating requests
    // (blocks simple cross-origin form/fetch(no-cors) CSRF on localhost).
    const hasCustomHeader = Boolean(
      (req.headers && req.headers['x-aero-token']) ||
      (req.headers && req.headers.authorization) ||
      (req.headers && req.headers['x-requested-with']) ||
      (req.headers && String(req.headers['content-type'] || '').toLowerCase().includes('application/json'))
    );
    // Note: application/json cannot be sent via HTML form or fetch(no-cors), so browser triggers CORS preflight which we don't allow.
    if (!hasCustomHeader) {
      return res.status(403).json({ ok: false, error: 'Header keamanan permintaan tidak lengkap.' });
    }

    next();
  }

  function requireAuth(req, res, next) {
    const session = resolveSession(req);
    if (!session) {
      return res.status(401).json({
        ok: false,
        code: 'AUTH_REQUIRED',
        error: 'Perangkat belum dipasangkan atau sesi sudah berakhir. Pindai QR dari laptop utama.'
      });
    }
    req.aeroAuth = session;
    next();
  }

  function requireHost(req, res, next) {
    if (!isTrueLocalRequest(req)) {
      return res.status(403).json({
        ok: false,
        code: 'HOST_ONLY',
        error: 'Tindakan ini hanya boleh dilakukan langsung dari laptop utama.'
      });
    }
    const session = resolveSession(req);
    if (!session || !session.isHost) {
      return res.status(403).json({
        ok: false,
        code: 'HOST_AUTH_REQUIRED',
        error: 'Akses host diperlukan.'
      });
    }
    req.aeroAuth = session;
    next();
  }

  function setTokenCookie(res, token, maxAgeSec, isSecure) {
    const parts = [
      `aero_token=${encodeURIComponent(token)}`,
      'HttpOnly',
      'SameSite=Strict',
      'Path=/',
      `Max-Age=${maxAgeSec}`
    ];
    if (isSecure) parts.push('Secure');
    res.setHeader('Set-Cookie', parts.join('; '));
  }

  function clearTokenCookie(res) {
    res.setHeader('Set-Cookie', 'aero_token=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
  }

  return {
    hostToken,
    bootNonce,
    requireExplicitHostToken,
    isTrueLocalRequest,
    isTunnelRequest,
    hasProxyHeaders,
    createPairCode,
    getOrCreateActivePairCode,
    rotatePairCode,
    redeemPairCode,
    resolveSession,
    securityHeadersMiddleware,
    csrfProtectionMiddleware,
    requireAuth,
    requireHost,
    setTokenCookie,
    clearTokenCookie,
    hashToken
  };
}

module.exports = {
  createAuthManager,
  isTrueLocalRequest,
  isTunnelRequest,
  hasProxyHeaders,
  hashToken
};
