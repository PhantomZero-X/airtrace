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

/* ================= AirTrace 2: recognition + air PIN pad ================= */
const R = require('../js/recognize.js');

function mkStroke(pts, t0 = 0) {
  return {
    startedAt: t0, endedAt: t0 + 500,
    points: pts.map((p, i) => ({ x: p[0], y: p[1], t: t0 + i * 50 })),
  };
}

/* ---- stroke timestamps + export (logic.js) ---- */
{
  const s = new L.StrokeManager();
  s.begin({ x: 0.1, y: 0.1 }, { tMs: 1000 });
  s.addPoint({ x: 0.2, y: 0.2 }, 1100);
  s.end(1200);
  check('stroke: timestamps recorded',
    s.strokes[0].startedAt === 1000 && s.strokes[0].endedAt === 1200
    && s.strokes[0].points[1].t === 1100);
  const data = s.exportData();
  check('stroke: export JSON round-trips',
    JSON.parse(JSON.stringify(data)).strokes[0].points.length === 2);
}

/* ---- adjustable pinch threshold (slider wiring target) ---- */
{
  const p = new L.PinchDetector({ downThreshold: 0.5, upThreshold: 0.63 });
  check('pinch: custom threshold fires earlier', p.update(0.45) === 'down');
  check('pinch: custom hysteresis holds', p.update(0.55) === null && p.isDown);
  check('pinch: custom threshold releases', p.update(0.7) === 'up');
}

/* ---- recognizer sanity ---- */
{
  const A = [mkStroke([[0.1, 0.5], [0.25, 0.1], [0.4, 0.5]]),
    mkStroke([[0.17, 0.37], [0.33, 0.37]], 600)];
  const topA = R.recognizeCharacter(A, { charset: 'upperDigits' });
  check('recognize: A is top-1 with high confidence',
    topA[0].char === 'A' && topA[0].confidence > 0.8,
    topA.map((c) => c.char + ':' + c.confidence.toFixed(2)).join(' '));
  check('recognize: returns top-3 sorted',
    topA.length === 3 && topA[0].confidence >= topA[1].confidence
    && topA[1].confidence >= topA[2].confidence);

  const seven = [mkStroke([[0.1, 0.1], [0.4, 0.1], [0.22, 0.5]])];
  check('recognize: 7 in digits charset',
    R.recognizeCharacter(seven, { charset: 'digits' })[0].char === '7');

  const O = [mkStroke([[0.25, 0.1], [0.38, 0.15], [0.4, 0.3], [0.35, 0.47],
    [0.25, 0.5], [0.13, 0.45], [0.1, 0.3], [0.13, 0.15], [0.25, 0.1]])];
  check('recognize: O beats 0 at cap height',
    R.recognizeCharacter(O, { relativeHeight: 1 })[0].char === 'O');

  // Random scribble must NOT come back confident — honesty check.
  const scribble = [mkStroke([[0.1, 0.1], [0.4, 0.45], [0.12, 0.48], [0.42, 0.12],
    [0.2, 0.3], [0.38, 0.28], [0.15, 0.42]])];
  const scrib = R.recognizeCharacter(scribble, {});
  check('recognize: scribble stays low-confidence', scrib[0].confidence < 0.75,
    scrib[0].char + ':' + scrib[0].confidence.toFixed(2));

  check('recognize: empty strokes -> no candidates',
    R.recognizeCharacter([], {}).length === 0);
  check('templates cover A-Z a-z 0-9', Object.keys(R.TEMPLATES).length === 62);
}

/* ---- segmentation + full text pipeline ---- */
{
  const H = [mkStroke([[0.05, 0.1], [0.05, 0.5]]),
    mkStroke([[0.31, 0.1], [0.31, 0.5]], 600),
    mkStroke([[0.05, 0.3], [0.31, 0.3]], 1200)];
  const I = [mkStroke([[0.47, 0.1], [0.47, 0.5]], 1800),
    mkStroke([[0.41, 0.1], [0.53, 0.1]], 2400),
    mkStroke([[0.41, 0.5], [0.53, 0.5]], 3000)];
  check('segment: H stems stay one character',
    R.segmentStrokes(H)[0].chars.length === 1);
  check('recognizeText: HI reads as HI',
    R.recognizeText([...H, ...I], { charset: 'letters' }).text === 'HI');

  const A = [mkStroke([[0.05, 0.5], [0.2, 0.1], [0.35, 0.5]]),
    mkStroke([[0.12, 0.37], [0.28, 0.37]], 600)];
  const seven = [mkStroke([[0.55, 0.1], [0.85, 0.1], [0.65, 0.5]], 2600)];
  check('recognizeText: wide gap becomes a space',
    R.recognizeText([...A, ...seven], {}).text === 'A 7');

  const iChar = [mkStroke([[0.2, 0.28], [0.2, 0.5]]), mkStroke([[0.2, 0.16]], 600)];
  check('segment: i dot joins its stem',
    R.segmentStrokes(iChar)[0].chars.length === 1
    && R.recognizeText(iChar, { charset: 'letters' }).text === 'i');

  const tChar = [mkStroke([[0.2, 0.14], [0.2, 0.48], [0.27, 0.5]]),
    mkStroke([[0.1, 0.26], [0.3, 0.26]], 600)];
  check('recognizeText: crossed t reads as t',
    R.recognizeText(tChar, { charset: 'letters' }).text === 't');

  check('recognizeText: empty input -> empty text',
    R.recognizeText([], {}).text === '');
}

/* ---- PIN pad state machine ---- */
{
  const pin = new R.PinPad();
  check('pin: starts in set phase, empty', pin.phase === 'set' && pin.entryLength === 0);
  check('pin: too-short submit rejected',
    pin.input('1', 0) === 'digit' && pin.input('submit', 10) === 'too-short'
    && pin.phase === 'set');
  pin.input('clear', 20);
  '2580'.split('').forEach((d, i) => pin.input(d, 100 + i * 100));
  check('pin: entry length tracked, digits not exposed',
    pin.entryLength === 4 && !JSON.stringify(pin).includes('2580'));
  check('pin: submit sets demo, clears entry, moves to verify',
    pin.input('submit', 600) === 'set' && pin.phase === 'verify'
    && pin.entryLength === 0 && pin.demoLength === 4 && pin.hasDemo);
  check('pin: demo PIN absent from serialized state',
    !JSON.stringify(pin).includes('2580'));
  // wrong entry auto-submits at full length and clears
  let ev = null;
  '2581'.split('').forEach((d, i) => { ev = pin.input(d, 1000 + i * 100); });
  check('pin: mismatch detected + entry auto-cleared',
    ev === 'mismatch' && pin.entryLength === 0 && pin.lastResult === 'mismatch');
  '2580'.split('').forEach((d, i) => { ev = pin.input(d, 2000 + i * 100); });
  check('pin: correct re-entry matches', ev === 'match' && pin.entryLength === 0);

  // backspace / clear / max length
  const p2 = new R.PinPad();
  '1234567'.split('').forEach((d, i) => p2.input(d, i * 10));
  check('pin: entry capped at maxLength', p2.entryLength === 6);
  check('pin: backspace removes one', p2.input('back', 100) === 'back' && p2.entryLength === 5);
  check('pin: clear empties', p2.input('clear', 110) === 'clear' && p2.entryLength === 0);
  check('pin: backspace on empty is noop', p2.input('back', 120) === 'noop');

  // idle auto-clear
  const p3 = new R.PinPad();
  p3.input('9', 1000); p3.input('9', 1100);
  check('pin: no auto-clear before 3s idle', p3.tick(3999) === null && p3.entryLength === 2);
  check('pin: auto-clear after 3s idle',
    p3.tick(4100) === 'auto-cleared' && p3.entryLength === 0);

  // reset wipes demo too
  pin.reset();
  check('pin: reset wipes demo and returns to set',
    pin.phase === 'set' && !pin.hasDemo && pin.demoLength === 0);
}

/* ---- dwell selector ---- */
{
  const d = new R.DwellSelector({ dwellMs: 600, debounceMs: 350 });
  check('dwell: hover start does not fire', d.update('5', 0) === null);
  check('dwell: progress tracks hover', Math.abs(d.progress(300) - 0.5) < 0.01);
  check('dwell: fires at 600ms', d.update('5', 600) === '5');
  check('dwell: does not refire while still hovering', d.update('5', 2000) === null);
  check('dwell: leaving rearms', d.update(null, 2100) === null && d.update('5', 2200) === null);
  check('dwell: fires again after re-hover', d.update('5', 2900) === '5');
  check('dwell: moving to another key resets timer',
    d.update('6', 3000) === null && d.update('6', 3400) === null);
  check('dwell: pinch select fires immediately', d.pinchSelect('6', 3450) === '6');
  check('dwell: pinch then dwell does not double-fire', d.update('6', 4200) === null);
  check('dwell: debounce blocks instant second pinch', d.pinchSelect('7', 3500) === null);
}

/* ---- randomized layout ---- */
{
  let seed = 42;
  const rng = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const shuffled = R.shuffledDigits(rng);
  check('shuffle: is a permutation of 0-9',
    shuffled.length === 10 && [...shuffled].sort().join('') === '0123456789');
  check('shuffle: actually reorders', shuffled.join('') !== '1234567890');
}

console.log(failures === 0 ? '\nALL TESTS PASS' : '\n' + failures + ' FAILURES');
process.exit(failures === 0 ? 0 : 1);
