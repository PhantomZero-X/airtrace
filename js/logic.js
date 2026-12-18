/* AirTrace pure logic: smoothing, pinch detection, tap detection, strokes.
   No DOM, no camera — unit-testable in Node (tests/test-logic.js) and
   loaded as a classic script in the browser (window.AirTraceLogic). */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.AirTraceLogic = api;
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict';

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  function dist2d(a, b) {
    const dx = a.x - b.x, dy = a.y - b.y;
    return Math.hypot(dx, dy);
  }

  /* MediaPipe hand landmark indices */
  const LM = {
    WRIST: 0, THUMB_TIP: 4, INDEX_TIP: 8, MIDDLE_TIP: 12,
    RING_TIP: 16, PINKY_TIP: 20, MIDDLE_MCP: 9,
  };

  /* 21-landmark skeleton connections (MediaPipe hand topology). */
  const HAND_CONNECTIONS = [
    [0, 1], [1, 2], [2, 3], [3, 4],          // thumb
    [0, 5], [5, 6], [6, 7], [7, 8],          // index
    [5, 9], [9, 10], [10, 11], [11, 12],     // middle
    [9, 13], [13, 14], [14, 15], [15, 16],   // ring
    [13, 17], [17, 18], [18, 19], [19, 20],  // pinky
    [0, 17],                                  // palm base
  ];

  /* Pinch ratio: thumb-tip↔index-tip distance normalized by hand size
     (wrist↔middle-MCP), so it works near or far from the camera.
     ~0 = fingers touching, ~1+ = wide open. */
  function pinchRatio(landmarks) {
    if (!landmarks || landmarks.length < 21) return Infinity;
    const handSize = dist2d(landmarks[LM.WRIST], landmarks[LM.MIDDLE_MCP]);
    if (handSize < 1e-6) return Infinity;
    return dist2d(landmarks[LM.THUMB_TIP], landmarks[LM.INDEX_TIP]) / handSize;
  }

  /* Pinch state machine with hysteresis so the pen doesn't flicker
     when the ratio hovers at the threshold. */
  class PinchDetector {
    constructor({ downThreshold = 0.32, upThreshold = 0.45 } = {}) {
      this.downThreshold = downThreshold;
      this.upThreshold = upThreshold;
      this.isDown = false;
    }
    /* Returns 'down' | 'up' | null for a transition, else null. */
    update(ratio) {
      if (!this.isDown && ratio < this.downThreshold) {
        this.isDown = true;
        return 'down';
      }
      if (this.isDown && ratio > this.upThreshold) {
        this.isDown = false;
        return 'up';
      }
      return null;
    }
    reset() { this.isDown = false; }
  }

  /* Exponential moving average smoother for a 2D point. */
  class EmaSmoother {
    constructor(alpha = 0.45) { this.alpha = alpha; this.value = null; }
    update(point) {
      if (!this.value) { this.value = { x: point.x, y: point.y }; return this.value; }
      const a = this.alpha;
      this.value = {
        x: a * point.x + (1 - a) * this.value.x,
        y: a * point.y + (1 - a) * this.value.y,
      };
      return this.value;
    }
    reset() { this.value = null; }
  }

  /* One Euro filter (Casiez et al.) — low jitter when slow, low lag when
     fast. This is what makes air-writing lines look like writing instead
     of a seismograph. */
  class OneEuroFilter {
    constructor({ minCutoff = 1.2, beta = 0.04, dCutoff = 1.0 } = {}) {
      this.minCutoff = minCutoff;
      this.beta = beta;
      this.dCutoff = dCutoff;
      this.xPrev = null; this.dxPrev = 0; this.tPrev = null;
    }
    static alpha(cutoff, dtSeconds) {
      const tau = 1 / (2 * Math.PI * cutoff);
      return 1 / (1 + tau / dtSeconds);
    }
    update(x, tMs) {
      if (this.xPrev === null) {
        this.xPrev = x; this.tPrev = tMs; this.dxPrev = 0;
        return x;
      }
      const dt = Math.max((tMs - this.tPrev) / 1000, 1e-3);
      const dx = (x - this.xPrev) / dt;
      const aD = OneEuroFilter.alpha(this.dCutoff, dt);
      const dxHat = aD * dx + (1 - aD) * this.dxPrev;
      const cutoff = this.minCutoff + this.beta * Math.abs(dxHat);
      const a = OneEuroFilter.alpha(cutoff, dt);
      const xHat = a * x + (1 - a) * this.xPrev;
      this.xPrev = xHat; this.dxPrev = dxHat; this.tPrev = tMs;
      return xHat;
    }
    reset() { this.xPrev = null; this.dxPrev = 0; this.tPrev = null; }
  }

  class PointSmoother {
    constructor(options) {
      this.fx = new OneEuroFilter(options);
      this.fy = new OneEuroFilter(options);
    }
    update(point, tMs) {
      return { x: this.fx.update(point.x, tMs), y: this.fy.update(point.y, tMs) };
    }
    reset() { this.fx.reset(); this.fy.reset(); }
  }

  /* Tap detector: counts fingertip taps from vertical velocity reversal.
     Finger moves down fast (image y increases), then snaps back up past a
     minimum travel distance. Counting only — taps are never interpreted
     as input of any kind. */
  class TapDetector {
    constructor({ velThreshold = 0.55, minTravel = 0.025, cooldownMs = 280 } = {}) {
      this.velThreshold = velThreshold; // normalized units / second
      this.minTravel = minTravel;
      this.cooldownMs = cooldownMs;
      this.count = 0;
      this.resetMotion();
      this.lastTapAt = -Infinity;
    }
    resetMotion() {
      this.prevY = null; this.prevT = null; this.velY = 0;
      this.phase = 'idle'; // idle -> down -> (tap) -> idle
      this.startY = null; this.peakY = null;
    }
    /* Feed index-tip point + timestamp ms. Returns true on a tap. */
    update(point, tMs) {
      if (this.prevY === null) {
        this.prevY = point.y; this.prevT = tMs;
        return false;
      }
      const dt = Math.max((tMs - this.prevT) / 1000, 1e-3);
      const rawVel = (point.y - this.prevY) / dt;
      this.velY = 0.55 * rawVel + 0.45 * this.velY; // light smoothing
      this.prevY = point.y; this.prevT = tMs;

      if (this.phase === 'idle') {
        if (this.velY > this.velThreshold) {
          this.phase = 'down';
          this.startY = point.y;
          this.peakY = point.y;
        }
        return false;
      }
      // phase === 'down': track deepest point, watch for snap-back up
      if (point.y > this.peakY) this.peakY = point.y;
      if (this.velY < -this.velThreshold) {
        const travel = this.peakY - this.startY;
        this.phase = 'idle';
        if (travel >= this.minTravel && tMs - this.lastTapAt >= this.cooldownMs) {
          this.lastTapAt = tMs;
          this.count += 1;
          return true;
        }
      }
      return false;
    }
    reset() { this.count = 0; this.lastTapAt = -Infinity; this.resetMotion(); }
  }

  /* Stroke collection for the drawing canvas. Points are normalized
     display-space coordinates (0..1), so rendering is resolution-free. */
  class StrokeManager {
    constructor({ minPointDistance = 0.0022 } = {}) {
      this.strokes = [];
      this.current = null;
      this.minPointDistance = minPointDistance;
    }
    begin(point, { color = '#2dd4bf', size = 4, tMs = null } = {}) {
      this.current = {
        color, size, startedAt: tMs, endedAt: null,
        points: [{ x: point.x, y: point.y, t: tMs }],
      };
      this.strokes.push(this.current);
      return this.current;
    }
    addPoint(point, tMs = null) {
      if (!this.current) return false;
      const pts = this.current.points;
      const last = pts[pts.length - 1];
      if (dist2d(last, point) < this.minPointDistance) return false;
      pts.push({ x: point.x, y: point.y, t: tMs });
      return true;
    }
    end(tMs = null) {
      // Drop accidental single-dot strokes shorter than a tap of ink?
      // No — a dot is a deliberate mark in air-writing (i-dots!). Keep it.
      const finished = this.current;
      if (finished) finished.endedAt = tMs;
      this.current = null;
      return finished;
    }
    /* Plain JSON-able snapshot for stroke export. Contains only the
       user's own stroke coordinates/timing — never video. */
    exportData() {
      return {
        app: 'AirTrace', version: 2,
        strokes: this.strokes.map((s) => ({
          color: s.color, size: s.size,
          startedAt: s.startedAt, endedAt: s.endedAt,
          points: s.points.map((p) => ({ x: p.x, y: p.y, t: p.t ?? null })),
        })),
      };
    }
    get isDrawing() { return this.current !== null; }
    undo() {
      if (this.current) { this.current = null; }
      return this.strokes.pop() || null;
    }
    clear() { this.strokes = []; this.current = null; }
    get strokeCount() { return this.strokes.length; }
    get pointCount() {
      return this.strokes.reduce((n, s) => n + s.points.length, 0);
    }
  }

  /* Rolling FPS meter. */
  class FpsMeter {
    constructor(windowSize = 30) { this.samples = []; this.windowSize = windowSize; }
    tick(tMs) {
      this.samples.push(tMs);
      if (this.samples.length > this.windowSize) this.samples.shift();
      if (this.samples.length < 2) return 0;
      const span = (this.samples[this.samples.length - 1] - this.samples[0]) / 1000;
      return span > 0 ? (this.samples.length - 1) / span : 0;
    }
    reset() { this.samples = []; }
  }

  /* Map a normalized landmark to display space, honoring mirror mode. */
  function toDisplayPoint(point, mirrored) {
    return { x: mirrored ? 1 - point.x : point.x, y: point.y };
  }

  /* Letterbox rect for object-fit: contain inside a container. */
  function containRect(containerW, containerH, contentW, contentH) {
    if (!contentW || !contentH) return { x: 0, y: 0, w: containerW, h: containerH };
    const scale = Math.min(containerW / contentW, containerH / contentH);
    const w = contentW * scale, h = contentH * scale;
    return { x: (containerW - w) / 2, y: (containerH - h) / 2, w, h };
  }

  return {
    clamp, dist2d, LM, HAND_CONNECTIONS, pinchRatio, PinchDetector,
    EmaSmoother, OneEuroFilter, PointSmoother, TapDetector,
    StrokeManager, FpsMeter, toDisplayPoint, containRect,
  };
});
