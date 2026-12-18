/* AirTrace DOM smoke tests — minimal fake DOM, no jsdom dependency.
   Loads logic.js + recognize.js + app.js in a vm sandbox and drives the
   real wiring: mode tabs, PIN pad clicks/keyboard, recognize-with-no-
   strokes, sliders. Camera/MediaPipe are never touched.
   Run: node tests/test-dom.js */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let failures = 0;
function check(name, ok, extra) {
  console.log((ok ? 'PASS' : 'FAIL') + '  ' + name + (extra ? '  [' + extra + ']' : ''));
  if (!ok) failures++;
}

class ClassList {
  constructor(el) { this.el = el; }
  add(...cs) { cs.forEach((c) => this.el._classes.add(c)); }
  remove(...cs) { cs.forEach((c) => this.el._classes.delete(c)); }
  contains(c) { return this.el._classes.has(c); }
  toggle(c, force) {
    const on = force === undefined ? !this.contains(c) : !!force;
    if (on) this.add(c); else this.remove(c);
    return on;
  }
}

class El {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this._classes = new Set();
    this.classList = new ClassList(this);
    this.dataset = {};
    this.style = { setProperty() {} };
    this._listeners = {};
    this.textContent = '';
    this.value = '';
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.width = 960;
    this.height = 720;
  }
  set className(v) { this._classes = new Set(String(v).split(/\s+/).filter(Boolean)); }
  get className() { return [...this._classes].join(' '); }
  set innerHTML(v) { if (v === '') this.children = []; this._html = v; }
  get innerHTML() { return this._html || ''; }
  appendChild(child) { this.children.push(child); child.parent = this; return child; }
  append(...kids) { kids.forEach((k) => this.appendChild(k)); }
  addEventListener(type, fn) { (this._listeners[type] ||= []).push(fn); }
  dispatch(type, event = {}) {
    (this._listeners[type] || []).forEach((fn) => fn({ target: this, preventDefault() {}, ...event }));
  }
  click() { this.dispatch('click'); }
  setAttribute() {}
  getBoundingClientRect() { return { left: 0, top: 0, width: 400, height: 300 }; }
  getContext() {
    return new Proxy({}, {
      get: (t, prop) => (prop in t ? t[prop] : () => {}),
      set: (t, prop, v) => { t[prop] = v; return true; },
    });
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  querySelectorAll(sel) {
    const all = [];
    const walk = (el) => { el.children.forEach((c) => { all.push(c); walk(c); }); };
    walk(this);
    const keyMatch = sel.match(/\[data-key="(.+)"\]/);
    if (keyMatch) return all.filter((el) => el.dataset.key === keyMatch[1]);
    if (sel.startsWith('.')) return all.filter((el) => el._classes.has(sel.slice(1)));
    return all;
  }
  closest(sel) {
    let el = this;
    while (el) {
      if (sel.startsWith('.') && el._classes && el._classes.has(sel.slice(1))) return el;
      el = el.parent;
    }
    return null;
  }
  contains(el) {
    let cur = el;
    while (cur) { if (cur === this) return true; cur = cur.parent; }
    return false;
  }
  select() {}
  toDataURL() { return 'data:image/png;base64,'; }
}

const byId = {};
const documentStub = {
  getElementById(id) { return (byId[id] ||= new El('div')); },
  createElement(tag) { return new El(tag); },
  addEventListener(type, fn) { (this._listeners ||= {}); (this._listeners[type] ||= []).push(fn); },
  elementFromPoint() { return null; },
  execCommand() { return true; },
  hidden: false,
};
// Sensible defaults the app reads at init / in handlers.
documentStub.getElementById('mirrorToggle').checked = true;
documentStub.getElementById('overlayToggle').checked = true;
documentStub.getElementById('skeletonToggle').checked = true;
documentStub.getElementById('modeSelect').value = 'pinch';
documentStub.getElementById('charsetSelect').value = 'all';
documentStub.getElementById('pinPanel').hidden = true;

const sandbox = {
  console,
  document: documentStub,
  navigator: {}, // no mediaDevices: app must show secure-context state, not crash
  performance: { now: () => Date.now() },
  requestAnimationFrame: () => 0,
  cancelAnimationFrame: () => {},
  setInterval, setTimeout, clearTimeout,
  Blob: class Blob {},
  URL: { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} },
  devicePixelRatio: 1,
  isSecureContext: false,
  addEventListener: () => {},
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);

const root = path.join(__dirname, '..');
for (const file of ['js/logic.js', 'js/recognize.js', 'js/app.js']) {
  vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), sandbox, { filename: file });
}
check('app boots without camera APIs', true);
check('logic + recognize globals exposed',
  !!sandbox.AirTraceLogic && !!sandbox.AirTraceRecognize);

const $ = (id) => documentStub.getElementById(id);
const keyBtn = (key) => $('pinPad').querySelector(`[data-key="${key}"]`);

check('pin pad renders 12 keys', $('pinPad').children.length === 12,
  'keys=' + $('pinPad').children.length);
check('pin phase starts at set', /Set a demo PIN/.test($('pinPhase').textContent));
check('submit disabled before entry', $('pinSubmitBtn').disabled === true);

// Set demo PIN 2580 by clicking keys.
['2', '5', '8', '0'].forEach((k) => keyBtn(k).click());
check('dots fill as digits are entered',
  $('pinDots').children.filter((d) => d._classes.has('is-filled')).length === 4);
check('submit enabled at 4 digits', $('pinSubmitBtn').disabled === false);
check('entered digits never rendered as text',
  !$('pinDots').children.some((d) => /[0-9]/.test(d.textContent)));
$('pinSubmitBtn').click();
check('phase moves to re-enter after set', /Re-enter/.test($('pinPhase').textContent));
check('entry cleared after set',
  $('pinDots').children.filter((d) => d._classes.has('is-filled')).length === 0);

// Wrong PIN -> mismatch message; correct PIN -> match (auto-submit).
['2', '5', '8', '1'].forEach((k) => keyBtn(k).click());
check('mismatch reported', /No match/.test($('pinMessage').textContent));
['2', '5', '8', '0'].forEach((k) => keyBtn(k).click());
check('match reported on correct re-entry', /Match/.test($('pinMessage').textContent));

// Mode tabs.
$('tabPin').click();
check('PIN tab shows pin panel, hides write panel',
  $('pinPanel').hidden === false && $('writePanel').hidden === true);
$('tabWrite').click();
check('write tab restores write panel',
  $('pinPanel').hidden === true && $('writePanel').hidden === false);

// Recognize with no strokes: honest status, no crash, no fake text.
$('recognizeBtn').click();
check('recognize with no strokes says so',
  /Nothing to recognize/.test($('recognizeStatus').textContent)
  && $('recognizedText').value === '');

// Keyboard fallback in PIN mode.
$('tabPin').click();
const keydown = (documentStub._listeners.keydown || [])[0];
check('keyboard handler registered', typeof keydown === 'function');
keydown({ key: '7', target: { tagName: 'BODY' }, preventDefault() {} });
check('keyboard digit enters PIN',
  $('pinDots').children.filter((d) => d._classes.has('is-filled')).length === 1);
keydown({ key: 'Backspace', target: { tagName: 'BODY' }, preventDefault() {} });
check('keyboard backspace removes digit',
  $('pinDots').children.filter((d) => d._classes.has('is-filled')).length === 0);
keydown({ key: '7', target: { tagName: 'TEXTAREA' }, preventDefault() {} });
check('keyboard ignored while typing in a field',
  $('pinDots').children.filter((d) => d._classes.has('is-filled')).length === 0);

// Randomized layout toggle keeps a full keypad.
$('pinRandomToggle').checked = true;
$('pinRandomToggle').dispatch('change');
const digitKeys = $('pinPad').children.map((b) => b.dataset.key).filter((k) => /^[0-9]$/.test(k));
check('randomized layout still has all digits',
  digitKeys.length === 10 && [...digitKeys].sort().join('') === '0123456789');

// Reset wipes the demo.
$('pinResetBtn').click();
check('reset returns to set phase', /Set a demo PIN/.test($('pinPhase').textContent));

// Sliders wire without crashing.
$('pinchRange').value = '0.40';
$('pinchRange').dispatch('input');
check('pinch slider updates output', $('pinchOutput').textContent === '0.40');
$('smoothRange').value = '2.0';
$('smoothRange').dispatch('input');
check('smoothing slider updates output', $('smoothOutput').textContent === '2.0');

console.log(failures === 0 ? '\nALL DOM TESTS PASS' : '\n' + failures + ' FAILURES');
process.exit(failures === 0 ? 0 : 1);
