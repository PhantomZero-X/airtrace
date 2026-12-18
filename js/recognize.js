/* AirTrace recognition + air-PIN logic. Pure, DOM-free, unit-testable.
 *
 * Handwriting: stroke segmentation (pen lifts, pauses, horizontal gaps)
 * plus a local $1-Unistroke-style template recognizer for letters/digits.
 * It is a template matcher, not magic OCR: scores are match quality, and
 * low scores are reported as low instead of being dressed up.
 *
 * Air PIN pad: a state machine for entering a demo PIN on THIS app's own
 * on-screen keypad only. It never reads a physical phone, a hidden screen,
 * or anyone else's hand. The PIN lives in private fields, in memory only:
 * never displayed, logged, stored, or transmitted. */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.AirTraceRecognize = api;
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict';

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  /* ---------------- geometry helpers ---------------- */
  function strokeBBox(stroke) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of stroke.points) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
    if (!isFinite(minX)) { minX = minY = maxX = maxY = 0; }
    return { minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY };
  }
  function unionBBox(a, b) {
    const minX = Math.min(a.minX, b.minX), minY = Math.min(a.minY, b.minY);
    const maxX = Math.max(a.maxX, b.maxX), maxY = Math.max(a.maxY, b.maxY);
    return { minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY };
  }
  function pathLength(points) {
    let len = 0;
    for (let i = 1; i < points.length; i++) {
      len += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
    }
    return len;
  }
  /* Resample a polyline to n equidistant points ($1 recognizer step 1). */
  function resample(points, n) {
    if (!points.length) return [];
    if (points.length === 1 || n <= 1) {
      return Array.from({ length: Math.max(n, 1) }, () => ({ x: points[0].x, y: points[0].y }));
    }
    const total = pathLength(points);
    if (total < 1e-9) {
      return Array.from({ length: n }, () => ({ x: points[0].x, y: points[0].y }));
    }
    const step = total / (n - 1);
    const out = [{ x: points[0].x, y: points[0].y }];
    let carried = 0;
    let prev = points[0];
    for (let i = 1; i < points.length && out.length < n; i++) {
      let cur = points[i];
      let seg = Math.hypot(cur.x - prev.x, cur.y - prev.y);
      while (carried + seg >= step && out.length < n) {
        const t = seg < 1e-9 ? 0 : (step - carried) / seg;
        const p = { x: prev.x + t * (cur.x - prev.x), y: prev.y + t * (cur.y - prev.y) };
        out.push(p);
        cur = { x: cur.x, y: cur.y };
        seg = Math.hypot(cur.x - p.x, cur.y - p.y);
        prev = p;
        carried = 0;
      }
      carried += seg;
      prev = points[i];
    }
    while (out.length < n) out.push({ x: points[points.length - 1].x, y: points[points.length - 1].y });
    return out;
  }
  /* Flatten multi-stroke input to a fixed-size point set: each stroke gets
     a share of the budget proportional to its length (dots still count),
     so pen-up jumps never become fake ink. */
  function flattenStrokes(strokes, total = 64) {
    const usable = strokes.filter((s) => s.points && s.points.length);
    if (!usable.length) return [];
    const lengths = usable.map((s) => Math.max(pathLength(s.points), 1e-4));
    const sum = lengths.reduce((a, b) => a + b, 0);
    let out = [];
    usable.forEach((s, i) => {
      const share = Math.max(2, Math.round((lengths[i] / sum) * total));
      out = out.concat(resample(s.points, share));
    });
    return resample(out, total);
  }
  /* Translate centroid to origin, scale so the larger bbox dimension is 1
     (aspect preserved — a tall thin "1" must not become a fat "O"). */
  function normalizePoints(points) {
    if (!points.length) return points;
    let cx = 0, cy = 0, minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of points) {
      cx += p.x; cy += p.y;
      minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
      minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
    }
    cx /= points.length; cy /= points.length;
    const scale = Math.max(maxX - minX, maxY - minY, 1e-9);
    return points.map((p) => ({ x: (p.x - cx) / scale, y: (p.y - cy) / scale }));
  }
  function meanPointDistance(a, b) {
    const n = Math.min(a.length, b.length);
    if (!n) return Infinity;
    let sum = 0;
    for (let i = 0; i < n; i++) sum += Math.hypot(a[i].x - b[i].x, a[i].y - b[i].y);
    return sum / n;
  }
  /* Symmetric chamfer distance: order/direction invariant, forgiving when
     the user draws strokes in a different order than the template. */
  function chamferDistance(a, b) {
    if (!a.length || !b.length) return Infinity;
    const oneWay = (from, to) => {
      let sum = 0;
      for (const p of from) {
        let best = Infinity;
        for (const q of to) {
          const d = (p.x - q.x) ** 2 + (p.y - q.y) ** 2;
          if (d < best) best = d;
        }
        sum += Math.sqrt(best);
      }
      return sum / from.length;
    };
    return (oneWay(a, b) + oneWay(b, a)) / 2;
  }

  /* ---------------- character templates ----------------
     Compact polylines on a 0..10 grid (y down, descenders to ~13).
     Strokes separated by ';', points by spaces, coords by commas.
     `h` = expected height as a fraction of full cap height, used with
     line context to tell 'c' from 'C', 'o' from 'O', etc. */
  const T = (h, s) => ({ h, s });
  const TEMPLATE_DEFS = {
    A: T(1, '1,10 5,0 9,10;2.6,6.5 7.4,6.5'),
    B: T(1, '2,0 2,10;2,0 6,0 8,2 8,4 6,5.5 2,5.5;6,5.5 8.5,7 8.5,9 6,10 2,10'),
    C: T(1, '8.5,2 6,0 3.5,0.5 1.5,3 1.5,7 3.5,9.5 6,10 8.5,8'),
    D: T(1, '2,0 2,10;2,0 6,0 8.5,2.5 8.5,7.5 6,10 2,10'),
    E: T(1, '8,0 2,0 2,10 8,10;2,5 6.5,5'),
    F: T(1, '8,0 2,0 2,10;2,5 6.5,5'),
    G: T(1, '8.5,2.5 6,0 3.5,0.5 1.5,3 1.5,7 3.5,9.5 6,10 8.5,9 8.5,5.5 5.5,5.5'),
    H: T(1, '2,0 2,10;8,0 8,10;2,5 8,5'),
    I: T(1, '5,0 5,10;2.5,0 7.5,0;2.5,10 7.5,10'),
    J: T(1, '8,0 8,7 6.5,9.5 3.5,10 1.5,8'),
    K: T(1, '2,0 2,10;8,0 2.5,5.5;3.5,4.5 8,10'),
    L: T(1, '2,0 2,10 8,10'),
    M: T(1, '1,10 1,0 5,6 9,0 9,10'),
    N: T(1, '2,10 2,0 8,10 8,0'),
    O: T(1, '5,0 7.5,1 8.5,3.5 8.5,6.5 7.5,9 5,10 2.5,9 1.5,6.5 1.5,3.5 2.5,1 5,0'),
    P: T(1, '2,10 2,0 6.5,0 8.5,2 8.5,4.5 6.5,6 2,6'),
    Q: T(1, '5,0 7.5,1 8.5,3.5 8.5,6.5 7.5,9 5,10 2.5,9 1.5,6.5 1.5,3.5 2.5,1 5,0;6,7 9,10.5'),
    R: T(1, '2,10 2,0 6.5,0 8.5,2 8.5,4.5 6.5,6 2,6;5,6 8.5,10'),
    S: T(1, '8,2 6,0 3.5,0.5 2,2.5 3,4.5 7,6 8,8 6.5,10 3.5,10 1.5,8'),
    T: T(1, '1,0 9,0;5,0 5,10'),
    U: T(1, '2,0 2,7 3.5,9.5 6.5,9.5 8,7 8,0'),
    V: T(1, '1,0 5,10 9,0'),
    W: T(1, '0.5,0 2.5,10 5,3 7.5,10 9.5,0'),
    X: T(1, '1.5,0 8.5,10;8.5,0 1.5,10'),
    Y: T(1, '1,0 5,4.5 9,0;5,4.5 5,10'),
    Z: T(1, '1.5,0 8.5,0 1.5,10 8.5,10'),
    a: T(0.6, '7,4.5 4.5,4 2,5.5 2,8.5 4.5,10 7,9 7,4.5;7,4.5 7,10'),
    b: T(1, '2.5,0 2.5,10;2.5,6 5,4.5 7.5,5.5 7.5,8.5 5,10 2.5,9.5'),
    c: T(0.6, '7.5,5.5 5,4 2.5,5 2.5,8.5 5,10 7.5,9'),
    d: T(1, '7.5,0 7.5,10;7.5,6 5,4.5 2.5,5.5 2.5,8.5 5,10 7.5,9.5'),
    e: T(0.6, '2.5,7 7.5,7 7,5 5,4 2.8,5 2.5,8 4.5,10 7.5,9'),
    f: T(1, '7,1.5 5,0 3.5,1 3.5,10;1.5,4.5 6,4.5'),
    g: T(1.3, '7.5,4.5 4.5,4 2,5.5 2,8.5 4.5,10 7.5,9 7.5,4.5;7.5,4.5 7.5,11 6,13 3,13 2,11.5'),
    h: T(1, '2.5,0 2.5,10;2.5,6.5 4.5,4.5 7,4.8 7.5,10'),
    i: T(0.85, '5,4.5 5,10;5,1.8'),
    j: T(1.15, '6,4.5 6,11 4.5,13 2.5,12.5;6,1.8'),
    k: T(1, '2.5,0 2.5,10;7,4.5 3,7.5;4,6.8 7.5,10'),
    l: T(1, '5,0 5,10'),
    m: T(0.6, '1.5,10 1.5,4.5;1.5,6 3.5,4.5 5,5 5,10;5,6 7,4.5 8.5,5 8.5,10'),
    n: T(0.6, '2,10 2,4.5;2,6.5 4.5,4.5 7,5 7.5,10'),
    o: T(0.6, '5,4.2 7,5 7.4,7.2 6.6,9.5 5,10 3.4,9.5 2.6,7.2 3,5 5,4.2'),
    p: T(1.3, '2.5,13 2.5,4.5;2.5,6 5,4.5 7.5,5.5 7.5,8.5 5,10 2.5,9.5'),
    q: T(1.3, '7.5,13 7.5,4.5;7.5,6 5,4.5 2.5,5.5 2.5,8.5 5,10 7.5,9.5'),
    r: T(0.6, '2.5,10 2.5,4.5;2.5,6.5 5,4.5 7.5,5'),
    s: T(0.6, '7.5,5.5 5.5,4 3.5,4.5 3,6.3 6.5,7.5 7,9 5.5,10 3,9.8 2.2,8.8'),
    t: T(0.9, '5,1.5 5,9 6.5,10;2,4.5 8,4.5'),
    u: T(0.6, '2,4.5 2,8.5 4,10 7,9 7.5,4.5;7.5,4.5 7.5,10'),
    v: T(0.6, '1.5,4.5 5,10 8.5,4.5'),
    w: T(0.6, '0.5,4.5 2.5,10 5,5.5 7.5,10 9.5,4.5'),
    x: T(0.6, '2,4.5 8,10;8,4.5 2,10'),
    y: T(1.3, '1.5,4.5 5,9 8.5,4.5;5,9 4,12.5 2,13'),
    z: T(0.6, '2,4.5 8,4.5 2,10 8,10'),
    '0': T(1, '5,0 7,1 7.8,4 7.8,6.5 7,9.5 5,10 3,9.5 2.2,6.5 2.2,4 3,1 5,0'),
    '1': T(1, '3.5,2.5 6,0 6,10;3,10 8.5,10'),
    '2': T(1, '2.5,2.5 4.5,0.5 7,0.5 8,2.5 7,5 2,10 8.5,10'),
    '3': T(1, '2.5,1.5 5,0 7.5,1.5 7,4 4.5,5 7,5.5 8,8 6,10 3,10 1.8,8.5'),
    '4': T(1, '6.5,10 6.5,0 1.5,7 9,7'),
    '5': T(1, '8,0 3,0 2.8,4.5 6,4 8,6 7.5,9 5,10 2.5,9'),
    '6': T(1, '7.5,1.5 4.5,0.5 2.5,3 2,7 3.5,9.5 6,10 8,8.5 8,6 6,4.8 3.5,5.5 2.2,7'),
    '7': T(1, '1.5,0 8.5,0 4.5,10'),
    '8': T(1, '5,5 3,3.5 3.5,1 5,0 6.5,1 7,3.5 5,5 3,7 3.5,9.5 5,10 6.5,9.5 7,7 5,5'),
    '9': T(1, '2.5,8.5 5.5,9.5 7.5,7 8,3 6.5,0.5 4,0 2,1.5 2,4 4,5.2 6.5,4.5 7.8,3'),
  };

  function parseTemplate(def) {
    return def.s.split(';').map((strokeStr) => ({
      points: strokeStr.trim().split(/\s+/).map((pair) => {
        const [x, y] = pair.split(',').map(Number);
        return { x, y };
      }),
    }));
  }
  const TEMPLATES = {};
  for (const [ch, def] of Object.entries(TEMPLATE_DEFS)) {
    const strokes = parseTemplate(def);
    const flat = flattenStrokes(strokes, 64);
    const bbox = strokes.map(strokeBBox).reduce(unionBBox);
    TEMPLATES[ch] = {
      char: ch,
      heightFrac: def.h,
      strokeCount: strokes.length,
      aspect: bbox.w / Math.max(bbox.h, 1e-9),
      points: normalizePoints(flat),
    };
  }
  const CHARSETS = {
    all: Object.keys(TEMPLATES).join(''),
    letters: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz',
    digits: '0123456789',
    upperDigits: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
  };

  /* Match score from distance: ~0.05 (clean) -> ~0.92, 0.16 -> 0.5,
     0.25 (probably wrong) -> ~0.12. A score, not a probability. */
  function scoreFromDistance(d) {
    return 1 / (1 + Math.exp((d - 0.16) / 0.045));
  }

  /* Recognize one character's strokes. Returns top-N candidates sorted by
     confidence. relativeHeight = char height / line cap height, when the
     caller has line context; omit it and case twins (c/C) stay ambiguous,
     which is the honest answer without context. */
  function recognizeCharacter(strokes, { charset = 'all', topN = 3, relativeHeight = null } = {}) {
    const chars = CHARSETS[charset] || charset;
    const flat = flattenStrokes(strokes, 64);
    if (!flat.length) return [];
    const candidate = normalizePoints(flat);
    const bbox = strokes.filter((s) => s.points.length).map(strokeBBox).reduce(unionBBox);
    const aspect = bbox.w / Math.max(bbox.h, 1e-9);
    const results = [];
    for (const ch of chars) {
      const tpl = TEMPLATES[ch];
      if (!tpl) continue;
      let d = 0.6 * meanPointDistance(candidate, tpl.points)
        + 0.4 * chamferDistance(candidate, tpl.points);
      d += 0.035 * Math.min(Math.abs(strokes.length - tpl.strokeCount), 3);
      d += 0.04 * Math.abs(Math.log(Math.max(aspect, 0.05) / Math.max(tpl.aspect, 0.05)));
      if (relativeHeight !== null && relativeHeight > 0) {
        d += 0.09 * Math.abs(Math.log(relativeHeight / tpl.heightFrac));
      }
      results.push({ char: ch, confidence: scoreFromDistance(d), distance: d });
    }
    results.sort((a, b) => b.confidence - a.confidence);
    return results.slice(0, topN);
  }

  /* ---------------- segmentation ----------------
     Group strokes (in writing order) into characters, then words.
     Same character: strokes overlap horizontally or sit very close
     (i-dots, t-crosses, H bars). New character: a real horizontal gap,
     or a long pause before a non-overlapping stroke. New word: a wide
     gap or a long pause + gap. New line: big vertical jump + x reset. */
  function segmentStrokes(strokes) {
    const usable = strokes.filter((s) => s.points && s.points.length);
    if (!usable.length) return [];
    const heights = usable.map((s) => Math.max(strokeBBox(s).h, 0.01)).sort((a, b) => a - b);
    // 75th percentile: partial strokes (crossbars, dots) drag a median down.
    const medH = heights[Math.min(heights.length - 1, Math.floor(heights.length * 0.75))] || 0.1;
    const charGap = 0.42 * medH;   // closer than this = same character
    const wordGap = 0.95 * medH;   // wider than this = new word

    const words = [];
    let word = null;      // { chars: [], lineBreakBefore }
    let charStrokes = null;
    let charBBox = null;
    let prevStroke = null;

    const flushChar = () => {
      if (!charStrokes) return;
      word.chars.push({ strokes: charStrokes, bbox: charBBox });
      charStrokes = null; charBBox = null;
    };
    const flushWord = () => {
      flushChar();
      if (word && word.chars.length) words.push(word);
      word = null;
    };

    for (const stroke of usable) {
      const bb = strokeBBox(stroke);
      if (!word) {
        word = { chars: [], lineBreakBefore: words.length > 0 && !!stroke._lineBreak };
        charStrokes = [stroke]; charBBox = bb; prevStroke = stroke;
        continue;
      }
      const gap = bb.minX - charBBox.maxX;
      const pause = (stroke.startedAt != null && prevStroke.endedAt != null)
        ? stroke.startedAt - prevStroke.endedAt : 0;
      const centerDy = Math.abs((bb.minY + bb.maxY) / 2 - (charBBox.minY + charBBox.maxY) / 2);
      const xReset = bb.minX < charBBox.minX - 0.5 * medH;
      const newLine = centerDy > 1.1 * medH && xReset;

      /* Decision order matters: a wide internal gap (H stems) must not
         split a character, while a modest gap after an already-wide
         character usually means the next letter. Advance width (where
         the stroke starts relative to the character's left edge) is the
         strongest signal; raw gap alone is ambiguous. */
      const advance = bb.minX - charBBox.minX;
      const mergedW = Math.max(charBBox.maxX, bb.maxX) - charBBox.minX;
      const isWordBreak = !newLine && gap > 0.08 * medH
        && ((gap >= 0.48 * medH && charBBox.w > 0.35 * medH)
          || (pause > 1600 && gap > 0.10 * medH));
      const isCharBreak = !newLine && !isWordBreak && gap > 0.08 * medH
        && ((gap > charGap && charBBox.w > 0.20 * medH)
          || advance > 0.85 * medH
          || mergedW > 1.10 * Math.max(medH, charBBox.h)
          || pause > 900);

      if (newLine) {
        flushWord();
        word = { chars: [], lineBreakBefore: true };
        charStrokes = [stroke]; charBBox = bb;
      } else if (isWordBreak) {
        flushWord();
        word = { chars: [], lineBreakBefore: false };
        charStrokes = [stroke]; charBBox = bb;
      } else if (isCharBreak) {
        flushChar();
        charStrokes = [stroke]; charBBox = bb;
      } else {
        charStrokes.push(stroke);
        charBBox = unionBBox(charBBox, bb);
      }
      prevStroke = stroke;
    }
    flushWord();
    return words;
  }

  /* Full pipeline: strokes -> words of recognized characters.
     Low-confidence characters become '?' in the text (never a confident
     guess), with their top-3 candidates still returned for the UI. */
  function recognizeText(strokes, { charset = 'all', lowConfidence = 0.45 } = {}) {
    const words = segmentStrokes(strokes);
    if (!words.length) return { text: '', words: [] };
    // Line cap-height estimate: 90th percentile character height.
    const charHeights = [];
    words.forEach((w) => w.chars.forEach((c) => charHeights.push(c.bbox.h)));
    charHeights.sort((a, b) => a - b);
    const capH = charHeights[Math.min(charHeights.length - 1, Math.floor(charHeights.length * 0.9))] || 0.1;

    let text = '';
    const outWords = words.map((w, wi) => {
      if (wi > 0) text += w.lineBreakBefore ? '\n' : ' ';
      const chars = w.chars.map((c) => {
        const candidates = recognizeCharacter(c.strokes, {
          charset, topN: 3, relativeHeight: c.bbox.h / capH,
        });
        const best = candidates[0] || { char: '?', confidence: 0 };
        const low = best.confidence < lowConfidence;
        text += low ? '?' : best.char;
        return {
          char: low ? '?' : best.char,
          bestChar: best.char,
          confidence: best.confidence,
          lowConfidence: low,
          candidates,
          bbox: c.bbox,
          strokeCount: c.strokes.length,
        };
      });
      return { chars, lineBreakBefore: w.lineBreakBefore };
    });
    return { text, words: outWords };
  }

  /* ---------------- air PIN pad ----------------
     Demo-PIN state machine. Phases: 'set' -> 'verify' -> (match/mismatch
     result, entry auto-cleared, stays in 'verify' for another try).
     Digits exist only in private fields. Getters expose lengths and
     phase only — there is deliberately no way to read the PIN back out. */
  class PinPad {
    #demo = null;
    #entry = [];
    #lastInputAt = null;
    constructor({ minLength = 4, maxLength = 6, autoClearMs = 3000 } = {}) {
      this.minLength = minLength;
      this.maxLength = maxLength;
      this.autoClearMs = autoClearMs;
      this.phase = 'set'; // 'set' | 'verify'
      this.lastResult = null; // 'match' | 'mismatch' | 'set' | null
    }
    get entryLength() { return this.#entry.length; }
    get demoLength() { return this.#demo ? this.#demo.length : 0; }
    get hasDemo() { return this.#demo !== null; }
    get canSubmit() {
      return this.phase === 'set'
        ? this.#entry.length >= this.minLength
        : this.#demo !== null && this.#entry.length === this.#demo.length;
    }
    /* key: '0'..'9' | 'back' | 'clear' | 'submit'. Returns an event
       string describing what happened; never returns digits. */
    input(key, tMs = null) {
      if (/^[0-9]$/.test(key)) {
        if (this.#entry.length >= this.maxLength) return 'full';
        this.#entry.push(key);
        this.#lastInputAt = tMs;
        this.lastResult = null;
        // In verify phase, a complete entry submits itself.
        if (this.phase === 'verify' && this.canSubmit) return this.#submit();
        return 'digit';
      }
      if (key === 'back') {
        if (!this.#entry.length) return 'noop';
        this.#entry.pop();
        this.#lastInputAt = tMs;
        return 'back';
      }
      if (key === 'clear') {
        if (!this.#entry.length) return 'noop';
        this.#entry = [];
        this.#lastInputAt = tMs;
        return 'clear';
      }
      if (key === 'submit') return this.#submit();
      return 'noop';
    }
    #submit() {
      if (this.phase === 'set') {
        if (this.#entry.length < this.minLength) return 'too-short';
        this.#demo = this.#entry;
        this.#entry = [];
        this.phase = 'verify';
        this.lastResult = 'set';
        return 'set';
      }
      if (!this.#demo || this.#entry.length !== this.#demo.length) return 'incomplete';
      const match = this.#entry.every((d, i) => d === this.#demo[i]);
      this.#entry = []; // auto-clear on submit, always
      this.lastResult = match ? 'match' : 'mismatch';
      return this.lastResult;
    }
    /* Idle auto-clear: an unfinished entry evaporates after autoClearMs. */
    tick(tMs) {
      if (this.#entry.length && this.#lastInputAt !== null
        && tMs - this.#lastInputAt >= this.autoClearMs) {
        this.#entry = [];
        this.#lastInputAt = null;
        return 'auto-cleared';
      }
      return null;
    }
    /* Wipe everything, including the demo PIN. */
    reset() {
      this.#demo = null;
      this.#entry = [];
      this.#lastInputAt = null;
      this.phase = 'set';
      this.lastResult = null;
    }
  }

  /* Dwell + pinch selection with debounce for the keypad cursor.
     update(hoverKey, t) fires once when the same key is hovered for
     dwellMs; it will not refire until the cursor leaves/changes key.
     pinchSelect(key, t) fires immediately (pinch = click) and suppresses
     a dwell double-fire on the same key. */
  class DwellSelector {
    constructor({ dwellMs = 600, debounceMs = 350 } = {}) {
      this.dwellMs = dwellMs;
      this.debounceMs = debounceMs;
      this.hoverKey = null;
      this.hoverSince = null;
      this.firedKey = null;
      this.lastFiredAt = -Infinity;
    }
    progress(tMs) {
      if (!this.hoverKey || this.hoverSince === null || this.firedKey === this.hoverKey) return 0;
      return clamp((tMs - this.hoverSince) / this.dwellMs, 0, 1);
    }
    update(hoverKey, tMs) {
      if (hoverKey !== this.hoverKey) {
        this.hoverKey = hoverKey;
        this.hoverSince = hoverKey ? tMs : null;
        if (hoverKey !== this.firedKey) this.firedKey = null;
        return null;
      }
      if (!hoverKey || this.firedKey === hoverKey) return null;
      if (tMs - this.hoverSince >= this.dwellMs
        && tMs - this.lastFiredAt >= this.debounceMs) {
        this.firedKey = hoverKey;
        this.lastFiredAt = tMs;
        return hoverKey;
      }
      return null;
    }
    pinchSelect(key, tMs) {
      if (!key) return null;
      if (tMs - this.lastFiredAt < this.debounceMs) return null;
      if (this.firedKey === key && this.hoverKey === key) return null;
      this.firedKey = key;
      this.lastFiredAt = tMs;
      this.hoverSince = tMs; // dwell timer restarts; no double-fire
      return key;
    }
    reset() {
      this.hoverKey = null; this.hoverSince = null;
      this.firedKey = null; this.lastFiredAt = -Infinity;
    }
  }

  /* Fisher-Yates shuffle of the digit keys for the randomized layout. */
  function shuffledDigits(rng = Math.random) {
    const digits = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'];
    for (let i = digits.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [digits[i], digits[j]] = [digits[j], digits[i]];
    }
    return digits;
  }

  return {
    strokeBBox, unionBBox, pathLength, resample, flattenStrokes,
    normalizePoints, meanPointDistance, chamferDistance,
    TEMPLATES, CHARSETS, scoreFromDistance,
    recognizeCharacter, segmentStrokes, recognizeText,
    PinPad, DwellSelector, shuffledDigits,
  };
});
