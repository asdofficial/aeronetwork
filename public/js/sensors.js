// Opt-in sensors (step/compass, separate GPS with clearWatch), Camera (off by default), and Local Video Sync (with ObjectURL revocation)

export class SensorController {
  constructor() {
    this.motionActive = false;
    this.gpsActive = false;
    this.steps = 0;
    this.distanceM = 0;
    this.headingDeg = null;
    this.posX = 0;
    this.posY = 0;
    this.lat = null;
    this.lng = null;
    this.gpsAccuracyM = null;
    this.motionState = 'diam';
    this._lastStepAt = 0;
    this._geoWatchId = null;
    this._onMotion = this._handleMotion.bind(this);
    this._onOrientation = this._handleOrientation.bind(this);
    this._hasAbsoluteOrientation = false;
  }

  resetWalk() {
    this.steps = 0;
    this.distanceM = 0;
    this.posX = 0;
    this.posY = 0;
    this.motionState = 'diam';
  }

  _handleMotion(e) {
    const acc = e.accelerationIncludingGravity || e.acceleration;
    if (!acc) return;
    const mag = Math.sqrt((acc.x || 0) ** 2 + (acc.y || 0) ** 2 + (acc.z || 0) ** 2);
    const dyn = Math.abs(mag - 9.81);
    const now = Date.now();
    if (dyn > 1.6 && now - this._lastStepAt > 380) {
      this._lastStepAt = now;
      this.steps += 1;
      const stride = 0.65;
      this.distanceM = Number((this.steps * stride).toFixed(1));
      const rad = ((this.headingDeg || 0) * Math.PI) / 180;
      this.posX = Number((this.posX + Math.sin(rad) * stride).toFixed(2));
      this.posY = Number((this.posY + Math.cos(rad) * stride).toFixed(2));
      this.motionState = 'jalan';
    } else if (now - this._lastStepAt > 2500) {
      this.motionState = 'diam';
    }
  }

  _handleOrientation(e) {
    if (e.type === 'deviceorientationabsolute' && e.alpha !== null) {
      this._hasAbsoluteOrientation = true;
    } else if (this._hasAbsoluteOrientation && e.type === 'deviceorientation') {
      return;
    }
    if (typeof e.webkitCompassHeading === 'number' && Number.isFinite(e.webkitCompassHeading)) {
      this.headingDeg = Math.round(e.webkitCompassHeading);
    } else if (typeof e.alpha === 'number' && Number.isFinite(e.alpha)) {
      this.headingDeg = Math.round((360 - e.alpha) % 360);
    }
  }

  async startMotion() {
    if (this.motionActive) return { ok: true };
    if (!window.isSecureContext) {
      return { ok: false, error: 'Sensor gerak memerlukan koneksi HTTPS (aktifkan Hubungkan lewat internet).' };
    }
    if (typeof DeviceMotionEvent !== 'undefined' && typeof DeviceMotionEvent.requestPermission === 'function') {
      const perm = await DeviceMotionEvent.requestPermission();
      if (perm !== 'granted') return { ok: false, error: 'Izin sensor gerak ditolak.' };
    }
    if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
      try { await DeviceOrientationEvent.requestPermission(); } catch (_) {}
    }
    window.addEventListener('devicemotion', this._onMotion);
    window.addEventListener('deviceorientationabsolute', this._onOrientation);
    window.addEventListener('deviceorientation', this._onOrientation);
    this.motionActive = true;
    return { ok: true };
  }

  stopMotion() {
    if (!this.motionActive) return;
    window.removeEventListener('devicemotion', this._onMotion);
    window.removeEventListener('deviceorientationabsolute', this._onOrientation);
    window.removeEventListener('deviceorientation', this._onOrientation);
    this.motionActive = false;
    this.motionState = 'diam';
  }

  startGps(onUpdate) {
    if (this.gpsActive) return { ok: true };
    if (!window.isSecureContext || !navigator.geolocation) {
      return { ok: false, error: 'GPS tidak tersedia di browser ini atau membutuhkan HTTPS.' };
    }
    this._geoWatchId = navigator.geolocation.watchPosition(
      (pos) => {
        this.lat = Number(pos.coords.latitude.toFixed(6));
        this.lng = Number(pos.coords.longitude.toFixed(6));
        this.gpsAccuracyM = Math.round(pos.coords.accuracy || 0);
        if (typeof onUpdate === 'function') onUpdate(this.getSnapshot());
      },
      () => {},
      { enableHighAccuracy: true, maximumAge: 5000, timeout: 10000 }
    );
    this.gpsActive = true;
    return { ok: true };
  }

  stopGps() {
    if (this._geoWatchId !== null && navigator.geolocation) {
      try { navigator.geolocation.clearWatch(this._geoWatchId); } catch (_) {}
      this._geoWatchId = null;
    }
    this.gpsActive = false;
  }

  stopAll() {
    this.stopMotion();
    this.stopGps();
  }

  getSnapshot() {
    return {
      motionActive: this.motionActive,
      gpsActive: this.gpsActive,
      steps: this.motionActive ? this.steps : null,
      distanceM: this.motionActive ? this.distanceM : null,
      headingDeg: this.motionActive ? this.headingDeg : null,
      posX: this.motionActive ? this.posX : null,
      posY: this.motionActive ? this.posY : null,
      motionState: this.motionActive ? this.motionState : null,
      lat: this.gpsActive ? this.lat : null,
      lng: this.gpsActive ? this.lng : null,
      gpsAccuracyM: this.gpsActive ? this.gpsAccuracyM : null
    };
  }
}

export class CameraController {
  constructor() {
    this.stream = null;
    this.videoEl = null;
    this.active = false;
  }

  async start(videoEl) {
    if (this.active) return { ok: true };
    if (!window.isSecureContext || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      return { ok: false, error: 'Kamera memerlukan izin browser dan koneksi HTTPS (atau localhost).' };
    }
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 960 }, height: { ideal: 540 } },
        audio: false
      });
      this.videoEl = videoEl;
      videoEl.srcObject = this.stream;
      await videoEl.play();
      this.active = true;
      return { ok: true };
    } catch (err) {
      return { ok: false, error: `Kamera tidak dapat dinyalakan: ${err.message}` };
    }
  }

  stop() {
    if (this.stream) {
      this.stream.getTracks().forEach((t) => {
        try { t.stop(); } catch (_) {}
      });
      this.stream = null;
    }
    if (this.videoEl) {
      this.videoEl.srcObject = null;
      this.videoEl = null;
    }
    this.active = false;
  }

  captureJpeg(maxWidth = 720, quality = 0.72) {
    if (!this.active || !this.videoEl || !this.videoEl.videoWidth) return null;
    const ratio = Math.min(1, maxWidth / this.videoEl.videoWidth);
    const w = Math.round(this.videoEl.videoWidth * ratio);
    const h = Math.round(this.videoEl.videoHeight * ratio);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(this.videoEl, 0, 0, w, h);
    return canvas.toDataURL('image/jpeg', quality);
  }
}

export class VideoSyncController {
  constructor() {
    this.objectUrl = null;
    this.videoEl = null;
    this.videoStartMs = null;
  }

  loadFile(file, videoEl) {
    this.dispose();
    if (!file || !videoEl) return null;
    this.videoEl = videoEl;
    this.objectUrl = URL.createObjectURL(file);
    videoEl.src = this.objectUrl;
    return new Promise((resolve) => {
      videoEl.onloadedmetadata = () => {
        const durMs = Math.round((videoEl.duration || 0) * 1000);
        this.videoStartMs = file.lastModified ? file.lastModified - durMs : null;
        resolve({ durationSec: videoEl.duration || 0, estimatedStartMs: this.videoStartMs });
      };
    });
  }

  seekToTimestamp(targetMs) {
    if (!this.videoEl || !Number.isFinite(this.videoEl.duration)) return { ok: false, outOfRange: true };
    if (this.videoStartMs === null) return { ok: false, outOfRange: true };
    const offsetSec = (Number(targetMs) - this.videoStartMs) / 1000;
    const outOfRange = offsetSec < 0 || offsetSec > this.videoEl.duration;
    const clamped = Math.max(0, Math.min(this.videoEl.duration, offsetSec));
    this.videoEl.currentTime = clamped;
    return { ok: true, outOfRange, offsetSec: clamped };
  }

  captureFrame(maxWidth = 800, quality = 0.76) {
    if (!this.videoEl || !this.videoEl.videoWidth) return null;
    const ratio = Math.min(1, maxWidth / this.videoEl.videoWidth);
    const w = Math.round(this.videoEl.videoWidth * ratio);
    const h = Math.round(this.videoEl.videoHeight * ratio);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(this.videoEl, 0, 0, w, h);
    return canvas.toDataURL('image/jpeg', quality);
  }

  dispose() {
    if (this.objectUrl) {
      try { URL.revokeObjectURL(this.objectUrl); } catch (_) {}
      this.objectUrl = null;
    }
    if (this.videoEl) {
      this.videoEl.removeAttribute('src');
      this.videoEl.load();
    }
    this.videoStartMs = null;
  }
}

export class WakeLockController {
  constructor() {
    this.sentinel = null;
  }

  async acquire() {
    if (!('wakeLock' in navigator) || !window.isSecureContext) return false;
    try {
      this.sentinel = await navigator.wakeLock.request('screen');
      this.sentinel.addEventListener('release', () => { this.sentinel = null; });
      return true;
    } catch (_) {
      return false;
    }
  }

  async release() {
    if (this.sentinel) {
      try { await this.sentinel.release(); } catch (_) {}
      this.sentinel = null;
    }
  }
}
