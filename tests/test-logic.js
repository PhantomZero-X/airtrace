/* AirTrace logic tests — pure functions, mocked landmarks, no camera.
   Run: node tests/test-logic.js */
'use strict';
const L = require('../js/logic.js');

let failures = 0;
function check(name, ok, extra) {
  console.log((ok ? 'PASS' : 'FAIL') + '  ' + name + (extra ? '  [' + extra + ']' : ''));
  if (!ok) failures++;
}
const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;

/* ---- pinchRatio with a synthetic hand ---- */
function makeHand({ thumb, index, wrist = { x: 0.5, y: 0.9 }, middleMcp = { x: 0.5, y: 0.6 } }) {
  const lm = Array.from({ length: 21 }, () => ({ x: 0.5, y: 0.5 }));
  lm[L.LM.WRIST] = wrist;
  lm[L.LM.MIDDLE_MCP] = middleMcp;
  lm[L.LM.THUMB_TIP] = thumb;
  lm[L.LM.INDEX_TIP] = index;
  return lm;
}
// hand size = 0.3; tips touching -> ratio 0
check('pinch ratio 0 when tips touch',
  near(L.pinchRatio(makeHand({ thumb: { x: 0.5, y: 0.4 }, index: { x: 0.5, y: 0.4 } })), 0));
// tips 0.15 apart, hand size 0.3 -> ratio 0.5
check('pinch ratio scale-normalized',
  near(L.pinchRatio(makeHand({ thumb: { x: 0.425, y: 0.4 }, index: { x: 0.575, y: 0.4 } })), 0.5));
// same relative pinch, hand twice as big (closer to camera) -> same ratio
check('pinch ratio invariant to distance',
  near(L.pinchRatio(makeHand({
    thumb: { x: 0.35, y: 0.2 }, index: { x: 0.65, y: 0.2 },
    wrist: { x: 0.5, y: 1.0 }, middleMcp: { x: 0.5, y: 0.4 },
  })), 0.5));
check('pinch ratio Infinity on garbage input', L.pinchRatio(null) === Infinity && L.pinchRatio([]) === Infinity);

/* ---- PinchDetector hysteresis ---- */
{
  const p = new L.PinchDetector();
  check('pinch: open hand no event', p.update(0.8) === null && !p.isDown);
  check('pinch: closing fires down once', p.update(0.2) === 'down' && p.isDown && p.update(0.2) === null);
  check('pinch: hysteresis band holds state', p.update(0.4) === null && p.isDown);
  check('pinch: opening fires up once', p.update(0.6) === 'up' && !p.isDown && p.update(0.6) === null);
  check('pinch: band from open side does not trigger', p.update(0.4) === null && !p.isDown);
}

/* ---- EMA smoother ---- */
{
  const e = new L.EmaSmoother(0.5);
  check('ema: first point passes through', near(e.update({ x: 0, y: 0 }).x, 0));
  check('ema: halfway to new point', near(e.update({ x: 1, y: 2 }).x, 0.5));
  e.reset();
  check('ema: reset reseeds', near(e.update({ x: 3, y: 3 }).x, 3));
}

/* ---- One Euro filter ---- */
{
  const f = new L.OneEuroFilter();
  check('one-euro: first sample passes through', f.update(0.5, 0) === 0.5);
  // jitter around a fixed point gets damped
  let out = 0;
  for (let i = 1; i <= 60; i++) out = f.update(0.5 + (i % 2 ? 0.01 : -0.01), i * 16.7);
  check('one-euro: jitter damped below input amplitude', Math.abs(out - 0.5) < 0.005, 'out=' + out.toFixed(4));
  // a real fast move is tracked, not lagged to death
  const g = new L.OneEuroFilter();
  g.update(0, 0);
  let v = 0;
  for (let i = 1; i <= 30; i++) v = g.update(Math.min(i * 0.05, 1), i * 16.7);
  check('one-euro: fast move tracked', v > 0.9, 'v=' + v.toFixed(3));
  const ps = new L.PointSmoother();
  const p0 = ps.update({ x: 0.2, y: 0.8 }, 0);
  check('point smoother: seeds both axes', p0.x === 0.2 && p0.y === 0.8);
}

/* ---- TapDetector ---- */
function feedTap(detector, t0) {
  // fingertip: rest, dive down fast, snap back up, rest. 60fps steps.
  const ys = [0.50, 0.50, 0.53, 0.57, 0.61, 0.64, 0.65, 0.62, 0.57, 0.52, 0.50, 0.50, 0.50];
  let taps = 0;
  ys.forEach((y, i) => { if (detector.update({ x: 0.5, y }, t0 + i * 16.7)) taps++; });
  return taps;
}
{
  const t = new L.TapDetector();
  check('tap: one dive-and-return counts once', feedTap(t, 0) === 1 && t.count === 1);
  check('tap: second tap after cooldown counts', feedTap(t, 1000) === 1 && t.count === 2);

  const slow = new L.TapDetector();
  let slowTaps = 0;
  for (let i = 0; i <= 120; i++) {
    const y = 0.5 + 0.1 * Math.sin(i / 120 * Math.PI * 2); // slow wave, 2s period
    if (slow.update({ x: 0.5, y }, i * 16.7)) slowTaps++;
  }
  check('tap: slow drift is not a tap', slowTaps === 0);

  const still = new L.TapDetector();
  let stillTaps = 0;
  for (let i = 0; i < 120; i++) {
    if (still.update({ x: 0.5, y: 0.5 + (i % 2 ? 0.001 : -0.001) }, i * 16.7)) stillTaps++;
  }
  check('tap: jitter is not a tap', stillTaps === 0);

  const dbl = new L.TapDetector();
  feedTap(dbl, 0);
  const immediate = feedTap(dbl, 230); // inside 280ms cooldown window of first tap (~t=150)
  check('tap: cooldown blocks double-count', dbl.count === 1, 'count=' + dbl.count + ' immediate=' + immediate);
}

/* ---- StrokeManager ---- */
{
  const s = new L.StrokeManager();
  check('stroke: empty at start', s.strokeCount === 0 && !s.isDrawing);
  s.begin({ x: 0.1, y: 0.1 }, { color: '#fff', size: 3 });
  check('stroke: begin starts drawing', s.isDrawing && s.strokeCount === 1);
  check('stroke: near-duplicate point rejected', s.addPoint({ x: 0.1005, y: 0.1005 }) === false);
  check('stroke: real point accepted', s.addPoint({ x: 0.2, y: 0.2 }) === true);
  s.end();
  check('stroke: end stops drawing, keeps stroke', !s.isDrawing && s.strokeCount === 1 && s.pointCount === 2);
  s.begin({ x: 0.5, y: 0.5 }); s.end(); // dot stroke (i-dot) is kept
  check('stroke: dot stroke kept', s.strokeCount === 2);
  s.undo();
  check('stroke: undo removes last', s.strokeCount === 1);
  s.clear();
  check('stroke: clear empties', s.strokeCount === 0 && s.pointCount === 0);
  check('stroke: undo on empty is safe', s.undo() === null);
}

/* ---- FpsMeter / mapping helpers ---- */
{
  const fps = new L.FpsMeter();
  let v = 0;
  for (let i = 0; i <= 30; i++) v = fps.tick(i * (1000 / 60));
  check('fps: 60fps stream reads ~60', Math.abs(v - 60) < 1, 'fps=' + v.toFixed(1));

  check('mirror mapping flips x only',
    L.toDisplayPoint({ x: 0.25, y: 0.7 }, true).x === 0.75 &&
    L.toDisplayPoint({ x: 0.25, y: 0.7 }, false).x === 0.25);

  const r = L.containRect(800, 600, 1280, 720); // 16:9 in 4:3 box
  check('containRect letterboxes', near(r.w, 800) && near(r.h, 450) && near(r.y, 75) && near(r.x, 0));
  const r2 = L.containRect(400, 800, 640, 480);
  check('containRect pillarboxes portrait', near(r2.w, 400) && near(r2.h, 300) && near(r2.y, 250));
}

check('hand connections cover 21 landmarks',
  new Set(L.HAND_CONNECTIONS.flat()).size === 21);

console.log(failures === 0 ? '\nALL TESTS PASS' : '\n' + failures + ' FAILURES');
process.exit(failures === 0 ? 0 : 1);
