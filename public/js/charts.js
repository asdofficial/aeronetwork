import { sanitizeHexColor } from './api.js';

function getThemeColors() {
  const isLight = document.documentElement.dataset.theme === 'light';
  return isLight
    ? {
        grid: 'rgba(17, 24, 39, 0.08)',
        text: '#4B5563',
        axis: '#9CA3AF',
        deadBg: 'rgba(220, 38, 38, 0.10)',
        goodLine: 'rgba(21, 128, 61, 0.35)',
        weakLine: 'rgba(180, 83, 9, 0.35)',
        tooltipBg: '#111827',
        tooltipText: '#F9FAFB',
        surface: '#FFFFFF'
      }
    : {
        grid: 'rgba(148, 163, 184, 0.12)',
        text: '#94A3B8',
        axis: '#475569',
        deadBg: 'rgba(248, 113, 113, 0.14)',
        goodLine: 'rgba(74, 222, 128, 0.30)',
        weakLine: 'rgba(251, 191, 36, 0.30)',
        tooltipBg: '#1E293B',
        tooltipText: '#F8FAFC',
        surface: '#131924'
      };
}

function syncCanvasSize(canvas) {
  const rect = canvas.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.max(240, Math.round(rect.width));
  const h = Math.max(160, Math.round(rect.height));
  const targetW = Math.round(w * dpr);
  const targetH = Math.round(h * dpr);
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }
  return { w, h, dpr };
}

export class LiveSignalChart {
  constructor(canvas) {
    this.canvas = canvas;
    this.hoverX = null;
    this.lastRenderArgs = null;
    if (canvas) {
      canvas.addEventListener('pointermove', (e) => {
        const rect = canvas.getBoundingClientRect();
        this.hoverX = e.clientX - rect.left;
        if (this.lastRenderArgs) this.render(this.lastRenderArgs);
      });
      canvas.addEventListener('pointerleave', () => {
        this.hoverX = null;
        if (this.lastRenderArgs) this.render(this.lastRenderArgs);
      });
    }
  }

  render({ samples = [], devices = [], metric = 'score' }) {
    if (!this.canvas) return;
    this.lastRenderArgs = { samples, devices, metric };
    const { w, h, dpr } = syncCanvasSize(this.canvas);
    const ctx = this.canvas.getContext('2d');
    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    const theme = getThemeColors();
    const pad = { top: 14, right: 32, bottom: 26, left: 46 };
    const plotW = w - pad.left - pad.right;
    const plotH = h - pad.top - pad.bottom;

    // Metric range
    let minY = 0;
    let maxY = 100;
    let unit = '';
    if (metric === 'dbm') {
      minY = -95;
      maxY = -35;
      unit = ' dBm';
    } else if (metric === 'ping') {
      minY = 0;
      maxY = 250;
      unit = ' ms';
      for (const s of samples) {
        const v = Number(s.emaPing ?? s.pingMs);
        if (Number.isFinite(v) && v > maxY) maxY = Math.min(1000, Math.ceil(v / 50) * 50);
      }
    }

    const yFor = (val) => pad.top + plotH - ((val - minY) / (maxY - minY || 1)) * plotH;

    // Horizontal grid & Y labels
    ctx.strokeStyle = theme.grid;
    ctx.fillStyle = theme.text;
    ctx.font = '11px "Cascadia Mono", Consolas, monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    const ticks = 4;
    for (let i = 0; i <= ticks; i++) {
      const val = minY + ((maxY - minY) * i) / ticks;
      const y = yFor(val);
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(pad.left + plotW, y);
      ctx.stroke();
      ctx.fillText(Math.round(val) + (metric === 'dbm' ? '' : ''), pad.left - 8, y);
    }

    // Threshold guides for dBm (-67 good / -75 weak)
    if (metric === 'dbm') {
      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = theme.goodLine;
      ctx.beginPath();
      ctx.moveTo(pad.left, yFor(-67));
      ctx.lineTo(pad.left + plotW, yFor(-67));
      ctx.stroke();
      ctx.strokeStyle = theme.weakLine;
      ctx.beginPath();
      ctx.moveTo(pad.left, yFor(-75));
      ctx.lineTo(pad.left + plotW, yFor(-75));
      ctx.stroke();
      ctx.restore();
    }

    if (!samples.length) {
      ctx.fillStyle = theme.text;
      ctx.font = '13px "Segoe UI Variable", "Segoe UI", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Menunggu data pengukuran masuk...', pad.left + plotW / 2, pad.top + plotH / 2);
      ctx.restore();
      return;
    }

    // Single O(N) pass grouping by deviceId
    let minTs = Infinity;
    let maxTs = -Infinity;
    const byDevice = new Map();
    const deadBands = [];
    for (const s of samples) {
      const ts = Number(s.timestamp) || 0;
      if (ts < minTs) minTs = ts;
      if (ts > maxTs) maxTs = ts;
      if (!byDevice.has(s.deviceId)) byDevice.set(s.deviceId, []);
      byDevice.get(s.deviceId).push(s);
      if (s.connected === false) deadBands.push(ts);
    }
    const span = Math.max(1000, maxTs - minTs);
    const xFor = (ts) => pad.left + ((ts - minTs) / span) * plotW;

    // Highlight disconnected bands with subtle red strip
    if (deadBands.length) {
      ctx.fillStyle = theme.deadBg;
      for (const ts of deadBands) {
        const x = xFor(ts);
        ctx.fillRect(Math.max(pad.left, x - 3), pad.top, 6, plotH);
      }
    }

    const devMap = new Map(devices.map((d) => [d.deviceId, d]));
    const plottedPoints = [];

    for (const [did, list] of byDevice.entries()) {
      const dev = devMap.get(did);
      const color = sanitizeHexColor(dev && dev.color, '#0A84FF');
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.beginPath();
      let penDown = false;

      for (const s of list) {
        let val = null;
        if (metric === 'score') val = Number.isFinite(Number(s.stabilityScore)) ? Number(s.stabilityScore) : null;
        else if (metric === 'dbm') val = Number.isFinite(Number(s.emaDbm ?? s.dbm)) ? Number(s.emaDbm ?? s.dbm) : null;
        else if (metric === 'ping') val = Number.isFinite(Number(s.emaPing ?? s.pingMs)) ? Number(s.emaPing ?? s.pingMs) : null;

        if (val === null || s.connected === false) {
          penDown = false;
          continue;
        }
        const clamped = Math.max(minY, Math.min(maxY, val));
        const x = xFor(s.timestamp);
        const y = yFor(clamped);
        plottedPoints.push({ x, y, val, ts: s.timestamp, name: (dev && dev.deviceName) || s.deviceName || did, color });
        if (!penDown) {
          ctx.moveTo(x, y);
          penDown = true;
        } else {
          ctx.lineTo(x, y);
        }
      }
      ctx.stroke();
    }

    // X-axis time labels
    ctx.fillStyle = theme.text;
    ctx.font = '11px "Cascadia Mono", Consolas, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (let i = 0; i <= 4; i++) {
      const ts = minTs + (span * i) / 4;
      const d = new Date(ts);
      const lbl = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
      ctx.fillText(lbl, pad.left + (plotW * i) / 4, pad.top + plotH + 8);
    }

    // Hover crosshair & tooltip
    if (this.hoverX !== null && this.hoverX >= pad.left && this.hoverX <= pad.left + plotW && plottedPoints.length) {
      let nearest = null;
      let bestDist = Infinity;
      for (const pt of plottedPoints) {
        const dist = Math.abs(pt.x - this.hoverX);
        if (dist < bestDist) {
          bestDist = dist;
          nearest = pt;
        }
      }
      if (nearest && bestDist < 36) {
        ctx.save();
        ctx.strokeStyle = theme.axis;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(nearest.x, pad.top);
        ctx.lineTo(nearest.x, pad.top + plotH);
        ctx.stroke();
        ctx.restore();

        ctx.fillStyle = nearest.color;
        ctx.beginPath();
        ctx.arc(nearest.x, nearest.y, 4.5, 0, Math.PI * 2);
        ctx.fill();

        const d = new Date(nearest.ts);
        const tStr = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
        const label = `${nearest.name}: ${Math.round(nearest.val)}${unit} (${tStr})`;
        ctx.font = '12px "Segoe UI Variable", "Segoe UI", sans-serif';
        const tw = ctx.measureText(label).width + 16;
        const tx = Math.min(w - tw - 8, Math.max(8, nearest.x - tw / 2));
        const ty = Math.max(8, nearest.y - 34);
        ctx.fillStyle = theme.tooltipBg;
        ctx.beginPath();
        ctx.roundRect(tx, ty, tw, 24, 6);
        ctx.fill();
        ctx.fillStyle = theme.tooltipText;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, tx + 8, ty + 12);
      }
    }

    ctx.restore();
  }
}

export class LocationMapCanvas {
  constructor(canvas, onPinPlace) {
    this.canvas = canvas;
    this.floorplanImg = null;
    this.pins = []; // { xNorm, yNorm, label, score, dbm, pingMs, connected }
    this.onPinPlace = onPinPlace;
    if (canvas) {
      canvas.addEventListener('click', (e) => {
        if (!this.onPinPlace) return;
        const rect = canvas.getBoundingClientRect();
        const xNorm = Math.max(0.02, Math.min(0.98, (e.clientX - rect.left) / rect.width));
        const yNorm = Math.max(0.02, Math.min(0.98, (e.clientY - rect.top) / rect.height));
        this.onPinPlace({ xNorm, yNorm });
      });
    }
  }

  setFloorplanImage(img) {
    this.floorplanImg = img;
  }

  setPins(pins) {
    this.pins = Array.isArray(pins) ? pins : [];
  }

  render({ samples = [], deadZones = [] }) {
    if (!this.canvas) return;
    const { w, h, dpr } = syncCanvasSize(this.canvas);
    const ctx = this.canvas.getContext('2d');
    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    const theme = getThemeColors();
    const pad = 28;

    if (this.floorplanImg) {
      const scale = Math.min((w - 16) / this.floorplanImg.width, (h - 16) / this.floorplanImg.height);
      const dw = this.floorplanImg.width * scale;
      const dh = this.floorplanImg.height * scale;
      ctx.globalAlpha = 0.82;
      ctx.drawImage(this.floorplanImg, (w - dw) / 2, (h - dh) / 2, dw, dh);
      ctx.globalAlpha = 1;
    } else {
      // Subtle coordinate grid
      ctx.strokeStyle = theme.grid;
      for (let x = pad; x < w; x += 36) {
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, h);
        ctx.stroke();
      }
      for (let y = pad; y < h; y += 36) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.stroke();
      }
    }

    // Draw actual sensor walk points if present (never mix different devices into one polyline!)
    const posSamples = samples.filter((s) => Number.isFinite(Number(s.posX)) && Number.isFinite(Number(s.posY)));
    if (posSamples.length >= 2) {
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (const s of posSamples) {
        if (s.posX < minX) minX = s.posX;
        if (s.posX > maxX) maxX = s.posX;
        if (s.posY < minY) minY = s.posY;
        if (s.posY > maxY) maxY = s.posY;
      }
      const spanX = Math.max(2, maxX - minX);
      const spanY = Math.max(2, maxY - minY);
      const toX = (x) => pad + ((x - minX) / spanX) * (w - pad * 2);
      const toY = (y) => h - pad - ((y - minY) / spanY) * (h - pad * 2);

      const byDev = new Map();
      for (const s of posSamples) {
        if (!byDev.has(s.deviceId)) byDev.set(s.deviceId, []);
        byDev.get(s.deviceId).push(s);
      }

      for (const list of byDev.values()) {
        for (let i = 1; i < list.length; i++) {
          const prev = list[i - 1];
          const curr = list[i];
          ctx.strokeStyle = curr.connected === false
            ? '#F87171'
            : curr.stabilityScore >= 80
              ? '#4ADE80'
              : curr.stabilityScore >= 60
                ? '#60A5FA'
                : '#FBBF24';
          ctx.lineWidth = 3;
          ctx.beginPath();
          ctx.moveTo(toX(prev.posX), toY(prev.posY));
          ctx.lineTo(toX(curr.posX), toY(curr.posY));
          ctx.stroke();
        }
      }
    }

    // Draw manual floorplan / measured location pins
    for (const pin of this.pins) {
      const px = pin.xNorm * w;
      const py = pin.yNorm * h;
      const color = pin.connected === false
        ? '#F87171'
        : pin.score >= 80
          ? '#4ADE80'
          : pin.score >= 60
            ? '#60A5FA'
            : '#FBBF24';

      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(px, py, 9, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#0B0F17';
      ctx.lineWidth = 2;
      ctx.stroke();

      ctx.fillStyle = theme.tooltipBg;
      const lbl = `${pin.label} (${pin.dbm !== null ? `${Math.round(pin.dbm)} dBm` : `${pin.score}`})`;
      ctx.font = '11px "Segoe UI Variable", "Segoe UI", sans-serif';
      const tw = ctx.measureText(lbl).width + 12;
      const bx = Math.min(w - tw - 6, Math.max(6, px - tw / 2));
      const by = Math.max(6, py - 28);
      ctx.beginPath();
      ctx.roundRect(bx, by, tw, 20, 5);
      ctx.fill();
      ctx.fillStyle = theme.tooltipText;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(lbl, bx + 6, by + 10);
    }

    if (!this.floorplanImg && posSamples.length < 2 && this.pins.length === 0) {
      ctx.fillStyle = theme.text;
      ctx.font = '13px "Segoe UI Variable", "Segoe UI", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Unggah denah ruangan atau klik area ini untuk menandai titik pengukuran nyata.', w / 2, h / 2);
    }

    // Legend chip showing dead-zone count if any
    if (deadZones.length > 0) {
      ctx.fillStyle = theme.tooltipBg;
      ctx.beginPath();
      ctx.roundRect(10, h - 30, 175, 22, 6);
      ctx.fill();
      ctx.fillStyle = '#F87171';
      ctx.font = '11px "Segoe UI Variable", "Segoe UI", sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(`Area tanpa koneksi: ${deadZones.length} kali`, 18, h - 19);
    }

    ctx.restore();
  }
}
