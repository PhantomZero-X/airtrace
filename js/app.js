/* AirTrace app — webcam + MediaPipe HandLandmarker, fully client-side.
   Video frames never leave this tab: no uploads, no storage, no analytics. */
const L = window.AirTraceLogic;
const R = window.AirTraceRecognize;

const MEDIAPIPE_VERSION = '0.10.14';
const VISION_BUNDLE_URL =
  `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MEDIAPIPE_VERSION}/vision_bundle.mjs`;
const WASM_URL =
  `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MEDIAPIPE_VERSION}/wasm`;
const MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';

const $ = (id) => document.getElementById(id);
const els = {
  video: $('video'), overlay: $('overlay'), stage: $('stage'),
  stageMessage: $('stageMessage'), msgTitle: $('stageMessageTitle'),
  msgBody: $('stageMessageBody'), startBtn: $('startBtn'), stageHint: $('stageHint'),
  toggleBtn: $('toggleBtn'), cameraSelect: $('cameraSelect'),
  modeSelect: $('modeSelect'), mirrorToggle: $('mirrorToggle'),
  overlayToggle: $('overlayToggle'), skeletonToggle: $('skeletonToggle'),
  swatches: $('swatches'), colorInput: $('colorInput'),
  sizeRange: $('sizeRange'), sizeOutput: $('sizeOutput'),
  undoBtn: $('undoBtn'), clearBtn: $('clearBtn'), saveBtn: $('saveBtn'),
  drawing: $('drawing'), drawPlaceholder: $('drawPlaceholder'),
  statusPill: $('statusPill'), penIndicator: $('penIndicator'),
  statFps: $('statFps'), statHands: $('statHands'),
  statHandedness: $('statHandedness'), statPen: $('statPen'),
  statTaps: $('statTaps'), statStrokes: $('statStrokes'),
  tabWrite: $('tabWrite'), tabPin: $('tabPin'),
  writePanel: $('writePanel'), pinPanel: $('pinPanel'),
  recognizeBtn: $('recognizeBtn'), copyTextBtn: $('copyTextBtn'),
  exportBtn: $('exportBtn'), charsetSelect: $('charsetSelect'),
  recognizedText: $('recognizedText'), recognizeStatus: $('recognizeStatus'),
  candidateList: $('candidateList'),
  pinchRange: $('pinchRange'), pinchOutput: $('pinchOutput'),
  smoothRange: $('smoothRange'), smoothOutput: $('smoothOutput'),
  pinPhase: $('pinPhase'), pinDots: $('pinDots'), pinMessage: $('pinMessage'),
  pinWrap: $('pinWrap'), pinPad: $('pinPad'), pinCursor: $('pinCursor'),
  pinSubmitBtn: $('pinSubmitBtn'), pinResetBtn: $('pinResetBtn'),
  pinRandomToggle: $('pinRandomToggle'),
};
const overlayCtx = els.overlay.getContext('2d');
const drawCtx = els.drawing.getContext('2d');

const state = {
  running: false,
  starting: false,
  stream: null,
  landmarker: null,
  modelLoading: null,
  rafId: null,
  lastVideoTime: -1,
  lastTimestamp: 0,
  strokes: new L.StrokeManager(),
  pinch: new L.PinchDetector(),
  tap: new L.TapDetector(),
  smoother: new L.PointSmoother({ minCutoff: 1.4, beta: 0.05 }),
  fps: new L.FpsMeter(),
  penDown: false,
  color: '#2dd4bf',
  size: 4,
  lastHands: [],        // [{landmarks, handedness}] display-space
  penPoint: null,       // display-space, for overlay highlight
  appMode: 'write',     // 'write' | 'pin'
  pinchHeld: false,     // pinch state in PIN mode (no drawing there)
  cursorSmoother: new L.PointSmoother({ minCutoff: 1.8, beta: 0.06 }),
  pin: new R.PinPad(),
  dwell: new R.DwellSelector({ dwellMs: 600, debounceMs: 350 }),
  pinHoverKey: null,
  charMeta: [],         // [{pos}] mapping candidate chips to textarea offsets
};

/* ---------------- UI helpers ---------------- */
function setStatus(text, kind = 'idle') {
  els.statusPill.textContent = text;
  els.statusPill.className = 'pill' + (kind === 'idle' ? ' pill-idle' : ` pill-${kind}`);
}
function showMessage(title, body, { error = false, button = null, hint = '' } = {}) {
  els.msgTitle.textContent = title;
  els.msgBody.textContent = body;
  els.stageMessage.classList.toggle('is-error', error);
  els.stageMessage.hidden = false;
  els.stageHint.textContent = hint;
  if (button) {
    els.startBtn.hidden = false;
    els.startBtn.textContent = button;
  } else {
    els.startBtn.hidden = true;
  }
}
function hideMessage() { els.stageMessage.hidden = true; }

function updateStats({ fps, hands, handedness } = {}) {
  if (fps !== undefined) els.statFps.textContent = fps ? Math.round(fps) : '—';
  if (hands !== undefined) els.statHands.textContent = String(hands);
  if (handedness !== undefined) els.statHandedness.textContent = handedness || '—';
  els.statPen.textContent = state.penDown ? 'DOWN' : 'up';
  els.statTaps.textContent = String(state.tap.count);
  els.statStrokes.textContent = String(state.strokes.strokeCount);
  els.penIndicator.hidden = !state.penDown || state.appMode !== 'write';
  els.drawPlaceholder.style.display = state.strokes.strokeCount ? 'none' : '';
}

/* ---------------- Drawing canvas ---------------- */
function renderDrawing() {
  const { width: w, height: h } = els.drawing;
  drawCtx.fillStyle = '#000';
  drawCtx.fillRect(0, 0, w, h);
  drawCtx.lineCap = 'round';
  drawCtx.lineJoin = 'round';
  for (const stroke of state.strokes.strokes) {
    drawCtx.strokeStyle = stroke.color;
    drawCtx.fillStyle = stroke.color;
    drawCtx.lineWidth = stroke.size * (w / 480); // scale with canvas res
    const pts = stroke.points;
    if (pts.length === 1) {
      drawCtx.beginPath();
      drawCtx.arc(pts[0].x * w, pts[0].y * h, drawCtx.lineWidth / 2, 0, Math.PI * 2);
      drawCtx.fill();
      continue;
    }
    drawCtx.beginPath();
    drawCtx.moveTo(pts[0].x * w, pts[0].y * h);
    for (let i = 1; i < pts.length; i++) drawCtx.lineTo(pts[i].x * w, pts[i].y * h);
    drawCtx.stroke();
  }
  updateStats();
}

/* ---------------- Overlay rendering ---------------- */
function resizeOverlay() {
  const rect = els.stage.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  els.overlay.width = Math.round(rect.width * dpr);
  els.overlay.height = Math.round(rect.height * dpr);
}
window.addEventListener('resize', resizeOverlay);

function renderOverlay() {
  const w = els.overlay.width, h = els.overlay.height;
  overlayCtx.clearRect(0, 0, w, h);
  if (!state.running) return;
  const rect = L.containRect(w, h, els.video.videoWidth, els.video.videoHeight);
  const px = (p) => ({ x: rect.x + p.x * rect.w, y: rect.y + p.y * rect.h });
  const scale = Math.min(window.devicePixelRatio || 1, 2);

  // Strokes overlaid on the video (display space matches stored points)
  if (els.overlayToggle.checked) {
    overlayCtx.lineCap = 'round';
    overlayCtx.lineJoin = 'round';
    for (const stroke of state.strokes.strokes) {
      overlayCtx.strokeStyle = stroke.color;
      overlayCtx.globalAlpha = 0.85;
      overlayCtx.lineWidth = stroke.size * scale;
      const pts = stroke.points;
      if (pts.length === 1) {
        const p = px(pts[0]);
        overlayCtx.beginPath();
        overlayCtx.arc(p.x, p.y, overlayCtx.lineWidth / 2, 0, Math.PI * 2);
        overlayCtx.fillStyle = stroke.color;
        overlayCtx.fill();
        continue;
      }
      overlayCtx.beginPath();
      const p0 = px(pts[0]);
      overlayCtx.moveTo(p0.x, p0.y);
      for (let i = 1; i < pts.length; i++) { const p = px(pts[i]); overlayCtx.lineTo(p.x, p.y); }
      overlayCtx.stroke();
    }
    overlayCtx.globalAlpha = 1;
  }

  // Hand skeletons — teal polyline + dots, amber fingertips
  if (els.skeletonToggle.checked) {
    for (const hand of state.lastHands) {
      const pts = hand.landmarks.map(px);
      overlayCtx.strokeStyle = 'rgba(45, 212, 191, 0.9)';
      overlayCtx.lineWidth = 2.2 * scale;
      overlayCtx.lineCap = 'round';
      for (const [a, b] of L.HAND_CONNECTIONS) {
        overlayCtx.beginPath();
        overlayCtx.moveTo(pts[a].x, pts[a].y);
        overlayCtx.lineTo(pts[b].x, pts[b].y);
        overlayCtx.stroke();
      }
      const fingertips = new Set([4, 8, 12, 16, 20]);
      pts.forEach((p, i) => {
        overlayCtx.beginPath();
        overlayCtx.arc(p.x, p.y, (fingertips.has(i) ? 4.5 : 3) * scale, 0, Math.PI * 2);
        overlayCtx.fillStyle = fingertips.has(i) ? '#fbbf24' : '#2dd4bf';
        overlayCtx.fill();
      });
    }
  }

  // Pen point highlight (grows when pen is down)
  if (state.penPoint) {
    const p = px(state.penPoint);
    overlayCtx.beginPath();
    overlayCtx.arc(p.x, p.y, (state.penDown ? 13 : 9) * scale, 0, Math.PI * 2);
    overlayCtx.strokeStyle = state.penDown ? '#fbbf24' : 'rgba(45,212,191,0.8)';
    overlayCtx.lineWidth = 2.5 * scale;
    overlayCtx.stroke();
  }
}

/* ---------------- Model loading ---------------- */
async function loadModel() {
  if (state.landmarker) return state.landmarker;
  if (state.modelLoading) return state.modelLoading;
  state.modelLoading = (async () => {
    const { FilesetResolver, HandLandmarker } = await import(VISION_BUNDLE_URL);
    const vision = await FilesetResolver.forVisionTasks(WASM_URL);
    const options = (delegate) => ({
      baseOptions: { modelAssetPath: MODEL_URL, delegate },
      runningMode: 'VIDEO',
      numHands: 2,
      minHandDetectionConfidence: 0.5,
      minHandPresenceConfidence: 0.5,
      minTrackingConfidence: 0.5,
    });
    try {
      state.landmarker = await HandLandmarker.createFromOptions(vision, options('GPU'));
    } catch (gpuErr) {
      console.warn('GPU delegate failed, falling back to CPU:', gpuErr);
      state.landmarker = await HandLandmarker.createFromOptions(vision, options('CPU'));
    }
    return state.landmarker;
  })();
  try {
    return await state.modelLoading;
  } catch (err) {
    state.modelLoading = null; // allow retry
    throw err;
  }
}

/* ---------------- Camera ---------------- */
function cameraErrorInfo(err) {
  switch (err && err.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return ['Camera permission denied',
        'Your browser blocked camera access. Click the camera icon in the address bar, allow access for this site, then hit retry. AirTrace cannot work without seeing your hand — and it never sends the video anywhere.'];
    case 'NotFoundError':
    case 'OverconstrainedError':
      return ['No camera found',
        'No usable webcam was detected. Plug one in (or pick a different camera below), then hit retry.'];
    case 'NotReadableError':
      return ['Camera is busy',
        'Another app is holding your camera hostage. Close Zoom/Meet/OBS or whatever is using it, then hit retry.'];
    default:
      return ['Camera failed to start',
        `Something broke starting the camera (${(err && err.name) || 'unknown error'}). Hit retry — if it keeps failing, try a different browser or camera.`];
  }
}

async function listCameras(selectedId) {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const cams = devices.filter((d) => d.kind === 'videoinput');
    els.cameraSelect.innerHTML = '';
    cams.forEach((cam, i) => {
      const opt = document.createElement('option');
      opt.value = cam.deviceId;
      opt.textContent = cam.label || `Camera ${i + 1}`;
      els.cameraSelect.appendChild(opt);
    });
    if (selectedId) els.cameraSelect.value = selectedId;
    els.cameraSelect.disabled = cams.length < 2;
  } catch { /* picker is best-effort */ }
}

async function startCamera(deviceId) {
  const constraints = {
    audio: false,
    video: deviceId
      ? { deviceId: { exact: deviceId }, width: { ideal: 1280 }, height: { ideal: 960 } }
      : { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 960 } },
  };
  const stream = await navigator.mediaDevices.getUserMedia(constraints);
  state.stream = stream;
  els.video.srcObject = stream;
  await els.video.play();
  const track = stream.getVideoTracks()[0];
  await listCameras(track && track.getSettings().deviceId);
}

function stopCamera() {
  if (state.stream) {
    state.stream.getTracks().forEach((t) => t.stop());
    state.stream = null;
  }
  els.video.srcObject = null;
}

/* ---------------- Tracking loop ---------------- */
function setPenDown(down, point) {
  if (down === state.penDown) return;
  state.penDown = down;
  if (down && point) {
    state.smoother.reset();
    const p = state.smoother.update(point, performance.now());
    state.strokes.begin(p, { color: state.color, size: state.size, tMs: performance.now() });
    renderDrawing();
  } else if (!down) {
    state.strokes.end(performance.now());
    renderDrawing();
  }
  updateStats();
}

function processResults(results, tMs) {
  const mirrored = els.mirrorToggle.checked;
  const hands = (results.landmarks || []).map((landmarks, i) => ({
    raw: landmarks,
    landmarks: landmarks.map((p) => L.toDisplayPoint(p, mirrored)),
    handedness: results.handedness?.[i]?.[0]?.categoryName || '',
  }));
  state.lastHands = hands;

  const primary = hands[0];
  if (!primary) {
    state.penPoint = null;
    state.pinch.reset();
    state.pinchHeld = false;
    if (state.penDown) setPenDown(false);
    if (state.appMode === 'pin') updatePinCursor(null, tMs);
    setStatus(state.running ? 'No hand' : 'Idle', state.running ? 'warn' : 'idle');
    updateStats({ hands: 0, handedness: '—' });
    return;
  }
  if (state.running) setStatus('Live', 'live');

  const indexTip = primary.landmarks[L.LM.INDEX_TIP];
  const thumbTip = primary.landmarks[L.LM.THUMB_TIP];

  if (state.appMode === 'pin') {
    // PIN mode: index fingertip is a cursor over THIS app's keypad.
    // Dwell 600ms or pinch to select. Nothing is drawn or recorded.
    const cursor = state.cursorSmoother.update(indexTip, tMs);
    state.penPoint = cursor;
    const ratio = L.pinchRatio(primary.raw);
    const transition = state.pinch.update(ratio);
    if (transition === 'down') state.pinchHeld = true;
    else if (transition === 'up') state.pinchHeld = false;
    updatePinCursor(cursor, tMs, transition === 'down');
    updateStats({
      hands: hands.length,
      handedness: hands.map((hd) => hd.handedness).filter(Boolean).join(' + ') || '—',
    });
    return;
  }

  const mode = els.modeSelect.value;

  // Tap counter runs on the index fingertip, always. Counting only.
  if (state.tap.update(indexTip, tMs)) updateStats();

  let penRaw;
  if (mode === 'trail') {
    penRaw = indexTip;
    if (!state.penDown) setPenDown(true, penRaw);
  } else {
    penRaw = { x: (indexTip.x + thumbTip.x) / 2, y: (indexTip.y + thumbTip.y) / 2 };
    const ratio = L.pinchRatio(primary.raw);
    const transition = state.pinch.update(ratio);
    if (transition === 'down') setPenDown(true, penRaw);
    else if (transition === 'up') setPenDown(false);
  }

  const smoothed = state.smoother.update(penRaw, tMs);
  state.penPoint = smoothed;
  if (state.penDown && state.strokes.addPoint(smoothed, tMs)) renderDrawing();

  updateStats({
    hands: hands.length,
    handedness: hands.map((hd) => hd.handedness).filter(Boolean).join(' + ') || '—',
  });
}

function loop() {
  if (!state.running) return;
  state.rafId = requestAnimationFrame(loop);
  const video = els.video;
  if (!state.landmarker || video.readyState < 2) return;
  if (video.currentTime === state.lastVideoTime) return;
  state.lastVideoTime = video.currentTime;

  let tMs = performance.now();
  if (tMs <= state.lastTimestamp) tMs = state.lastTimestamp + 1; // detectForVideo demands monotonic ts
  state.lastTimestamp = tMs;

  try {
    const results = state.landmarker.detectForVideo(video, tMs);
    processResults(results, tMs);
  } catch (err) {
    console.error('detectForVideo failed:', err);
  }
  renderOverlay();
  updateStats({ fps: state.fps.tick(tMs) });
}

/* ---------------- Start / stop ---------------- */
async function start() {
  if (state.running || state.starting) return;
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    setStatus('Blocked', 'error');
    showMessage('Secure context required',
      'Browsers only allow camera access on HTTPS pages (or localhost). Open the live HTTPS version of AirTrace and it will work.',
      { error: true, button: 'Retry' });
    return;
  }
  state.starting = true;
  els.startBtn.disabled = true;
  els.toggleBtn.disabled = true;
  setStatus('Starting…', 'warn');
  showMessage('Starting camera…', 'Allow camera access when your browser asks. Loading the hand-tracking model at the same time.', { hint: 'Video is processed locally in this tab. Nothing is uploaded.' });

  const deviceId = els.cameraSelect.value || undefined;
  try {
    await Promise.all([
      startCamera(deviceId),
      loadModel().catch((err) => { throw Object.assign(err, { isModelError: true }); }),
    ]);
  } catch (err) {
    console.error(err);
    stopCamera();
    state.starting = false;
    els.startBtn.disabled = false;
    els.toggleBtn.disabled = false;
    setStatus('Error', 'error');
    if (err.isModelError) {
      showMessage('Tracking model failed to load',
        'The MediaPipe model could not be downloaded from the CDN. Check your connection (ad-blockers sometimes eat jsDelivr/Google Storage), then hit retry.',
        { error: true, button: 'Retry' });
    } else {
      const [title, body] = cameraErrorInfo(err);
      showMessage(title, body, { error: true, button: 'Retry' });
    }
    return;
  }

  state.starting = false;
  state.running = true;
  state.lastVideoTime = -1;
  state.fps.reset();
  els.startBtn.disabled = false;
  els.toggleBtn.disabled = false;
  els.toggleBtn.textContent = 'Stop camera';
  els.video.classList.toggle('mirrored', els.mirrorToggle.checked);
  hideMessage();
  setStatus('Live', 'live');
  resizeOverlay();
  updateStats({ hands: 0, handedness: '—' });
  loop();
}

function stop() {
  state.running = false;
  if (state.rafId) cancelAnimationFrame(state.rafId);
  if (state.penDown) setPenDown(false);
  stopCamera();
  state.lastHands = [];
  state.penPoint = null;
  renderOverlay();
  els.toggleBtn.textContent = 'Start camera';
  setStatus('Idle', 'idle');
  updateStats({ fps: 0, hands: 0, handedness: '—' });
  showMessage('Camera stopped.',
    'Your drawing is still on the canvas — save it, clear it, or start again and keep writing.',
    { button: 'Start camera' });
}

/* ---------------- Controls wiring ---------------- */
els.startBtn.addEventListener('click', start);
els.toggleBtn.addEventListener('click', () => (state.running ? stop() : start()));

els.cameraSelect.addEventListener('change', async () => {
  if (!state.running) return;
  const deviceId = els.cameraSelect.value || undefined;
  stopCamera();
  try {
    await startCamera(deviceId);
    state.lastVideoTime = -1;
  } catch (err) {
    const [title, body] = cameraErrorInfo(err);
    stop();
    setStatus('Error', 'error');
    showMessage(title, body, { error: true, button: 'Retry' });
  }
});

els.mirrorToggle.addEventListener('change', () => {
  els.video.classList.toggle('mirrored', els.mirrorToggle.checked);
  if (state.penDown) setPenDown(false); // avoid a mirrored jump mid-stroke
  state.smoother.reset();
});
els.modeSelect.addEventListener('change', () => {
  if (state.penDown) setPenDown(false);
  state.pinch.reset();
  state.smoother.reset();
});
els.overlayToggle.addEventListener('change', renderOverlay);
els.skeletonToggle.addEventListener('change', renderOverlay);

els.swatches.addEventListener('click', (e) => {
  const btn = e.target.closest('.swatch');
  if (!btn) return;
  state.color = btn.dataset.color;
  els.colorInput.value = state.color;
  els.swatches.querySelectorAll('.swatch').forEach((s) => s.classList.toggle('is-active', s === btn));
});
els.colorInput.addEventListener('input', () => {
  state.color = els.colorInput.value;
  els.swatches.querySelectorAll('.swatch').forEach((s) => s.classList.remove('is-active'));
});
els.sizeRange.addEventListener('input', () => {
  state.size = Number(els.sizeRange.value);
  els.sizeOutput.textContent = els.sizeRange.value;
});

els.undoBtn.addEventListener('click', () => {
  if (state.penDown) setPenDown(false);
  state.strokes.undo();
  renderDrawing();
});
els.clearBtn.addEventListener('click', () => {
  if (state.penDown) setPenDown(false);
  state.strokes.clear();
  els.recognizedText.value = '';
  els.candidateList.innerHTML = '';
  els.recognizeStatus.textContent = '';
  state.charMeta = [];
  renderDrawing();
});
els.saveBtn.addEventListener('click', () => {
  renderDrawing();
  const a = document.createElement('a');
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  a.download = `airtrace-${stamp}.png`;
  a.href = els.drawing.toDataURL('image/png');
  a.click();
});

document.addEventListener('visibilitychange', () => {
  // Browsers throttle rAF in hidden tabs; nothing to do but avoid a
  // timestamp backlog when we come back.
  if (!document.hidden) state.lastVideoTime = -1;
});

/* ---------------- App mode tabs ---------------- */
function setAppMode(mode) {
  if (mode === state.appMode) return;
  if (state.penDown) setPenDown(false);
  state.appMode = mode;
  state.pinch.reset();
  state.pinchHeld = false;
  state.dwell.reset();
  state.cursorSmoother.reset();
  els.tabWrite.classList.toggle('is-active', mode === 'write');
  els.tabPin.classList.toggle('is-active', mode === 'pin');
  els.tabWrite.setAttribute('aria-selected', String(mode === 'write'));
  els.tabPin.setAttribute('aria-selected', String(mode === 'pin'));
  els.writePanel.hidden = mode !== 'write';
  els.pinPanel.hidden = mode !== 'pin';
  if (mode !== 'pin') updatePinCursor(null, performance.now());
  resizeOverlay();
  updateStats();
}
els.tabWrite.addEventListener('click', () => setAppMode('write'));
els.tabPin.addEventListener('click', () => setAppMode('pin'));

/* ---------------- Handwriting recognition ---------------- */
function runRecognition() {
  if (!state.strokes.strokeCount) {
    els.recognizeStatus.textContent = 'Nothing to recognize yet — pinch and write something first.';
    return;
  }
  if (state.penDown) setPenDown(false);
  const result = R.recognizeText(state.strokes.strokes, { charset: els.charsetSelect.value });
  els.recognizedText.value = result.text;
  els.candidateList.innerHTML = '';
  state.charMeta = [];

  let pos = 0;
  let total = 0;
  let lowCount = 0;
  let confSum = 0;
  result.words.forEach((word, wi) => {
    if (wi > 0) {
      pos += 1; // space or newline
      const sep = document.createElement('span');
      sep.className = 'cand-space';
      sep.textContent = word.lineBreakBefore ? '↵' : '·';
      els.candidateList.appendChild(sep);
    }
    word.chars.forEach((c) => {
      const metaIndex = state.charMeta.length;
      state.charMeta.push({ pos });
      pos += 1;
      total += 1;
      confSum += c.confidence;
      if (c.lowConfidence) lowCount += 1;

      const box = document.createElement('div');
      box.className = 'candidate-char' + (c.lowConfidence ? ' is-low' : '');
      const main = document.createElement('div');
      main.className = 'cand-main';
      main.textContent = c.char;
      const conf = document.createElement('div');
      conf.className = 'cand-conf';
      conf.textContent = `${Math.round(c.confidence * 100)}% match`;
      const chips = document.createElement('div');
      chips.className = 'cand-chips';
      c.candidates.forEach((cand) => {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'cand-chip';
        chip.title = `Use "${cand.char}" (${Math.round(cand.confidence * 100)}% match)`;
        chip.textContent = cand.char;
        const small = document.createElement('small');
        small.textContent = `${Math.round(cand.confidence * 100)}%`;
        chip.appendChild(small);
        chip.addEventListener('click', () => {
          const at = state.charMeta[metaIndex].pos;
          const text = els.recognizedText.value;
          els.recognizedText.value = text.slice(0, at) + cand.char + text.slice(at + 1);
          main.textContent = cand.char;
          box.classList.remove('is-low');
        });
        chips.appendChild(chip);
      });
      box.append(main, conf, chips);
      els.candidateList.appendChild(box);
    });
  });

  const avg = total ? Math.round((confSum / total) * 100) : 0;
  els.recognizeStatus.textContent = total
    ? `${total} character${total === 1 ? '' : 's'} recognized locally, average match ${avg}%.`
      + (lowCount
        ? ` ${lowCount} low-confidence character${lowCount === 1 ? '' : 's'} shown as ? — pick a candidate chip or rewrite bigger and more separated.`
        : ' Tap a candidate chip to swap any character.')
    : 'No characters found in those strokes.';
}
els.recognizeBtn.addEventListener('click', runRecognition);
els.charsetSelect.addEventListener('change', () => {
  if (state.strokes.strokeCount && els.recognizedText.value) runRecognition();
});

els.copyTextBtn.addEventListener('click', async () => {
  const text = els.recognizedText.value;
  if (!text) {
    els.recognizeStatus.textContent = 'Nothing to copy yet.';
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    els.recognizeStatus.textContent = 'Copied to clipboard.';
  } catch {
    els.recognizedText.select();
    document.execCommand('copy');
    els.recognizeStatus.textContent = 'Copied to clipboard.';
  }
});

els.exportBtn.addEventListener('click', () => {
  const blob = new Blob([JSON.stringify(state.strokes.exportData(), null, 2)],
    { type: 'application/json' });
  const a = document.createElement('a');
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  a.download = `airtrace-strokes-${stamp}.json`;
  a.href = URL.createObjectURL(blob);
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

/* ---------------- Tuning sliders ---------------- */
els.pinchRange.addEventListener('input', () => {
  const down = Number(els.pinchRange.value);
  state.pinch.downThreshold = down;
  state.pinch.upThreshold = down + 0.13; // keep the hysteresis band
  els.pinchOutput.textContent = down.toFixed(2);
});
els.smoothRange.addEventListener('input', () => {
  const cutoff = Number(els.smoothRange.value);
  els.smoothOutput.textContent = cutoff.toFixed(1);
  // Lower cutoff = smoother but laggier; higher = snappier but jitterier.
  state.smoother = new L.PointSmoother({ minCutoff: cutoff, beta: 0.05 });
  state.cursorSmoother = new L.PointSmoother({ minCutoff: cutoff + 0.4, beta: 0.06 });
});

/* ---------------- Air PIN pad ----------------
   Only this app's on-screen keypad, only intentional taps in front of
   the user's own camera. Digits are never rendered, logged, or stored. */
const PIN_HINT = 'Hover a key with your index fingertip for 0.6s, or pinch to tap it. Keyboard and mouse/touch also work.';

function renderPinPad() {
  const digits = els.pinRandomToggle.checked
    ? R.shuffledDigits()
    : ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'];
  const slots = [...digits.slice(0, 9), 'clear', digits[9], 'back'];
  els.pinPad.innerHTML = '';
  for (const key of slots) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pin-key' + (/^[0-9]$/.test(key) ? '' : ' is-action');
    btn.dataset.key = key;
    btn.setAttribute('aria-label',
      key === 'back' ? 'Backspace' : key === 'clear' ? 'Clear entry' : `Digit ${key}`);
    const span = document.createElement('span');
    span.textContent = key === 'back' ? '⌫' : key === 'clear' ? 'Clear' : key;
    btn.appendChild(span);
    btn.addEventListener('click', () => pinInput(key));
    els.pinPad.appendChild(btn);
  }
}

function renderPin(message, kind = '') {
  const pin = state.pin;
  els.pinPhase.textContent = pin.phase === 'set'
    ? `Set a demo PIN (${pin.minLength}–${pin.maxLength} digits)`
    : 'Re-enter your demo PIN';
  const totalDots = pin.phase === 'verify' && pin.demoLength ? pin.demoLength : pin.maxLength;
  els.pinDots.innerHTML = '';
  for (let i = 0; i < totalDots; i++) {
    const dot = document.createElement('span');
    dot.className = 'pin-dot' + (i < pin.entryLength ? ' is-filled' : '');
    els.pinDots.appendChild(dot);
  }
  els.pinSubmitBtn.textContent = pin.phase === 'set' ? 'Set PIN' : 'Check PIN';
  els.pinSubmitBtn.disabled = !pin.canSubmit;
  if (message !== undefined) {
    els.pinMessage.textContent = message;
    els.pinMessage.className = 'pin-message' + (kind ? ` is-${kind}` : '');
  }
}

function pinInput(key) {
  const event = state.pin.input(key, performance.now());
  const btn = els.pinPad.querySelector(`[data-key="${key}"]`);
  if (btn) {
    btn.classList.add('is-pressed');
    setTimeout(() => btn.classList.remove('is-pressed'), 160);
  }
  switch (event) {
    case 'set':
      renderPin('Demo PIN set. Now re-enter it to prove the pad works. It exists only in this tab\'s memory.', 'good');
      break;
    case 'match':
      renderPin('Match. That is exactly the demo PIN you set. Entry auto-cleared.', 'good');
      break;
    case 'mismatch':
      renderPin('No match. Entry auto-cleared — try again, or reset the demo.', 'bad');
      break;
    case 'too-short':
      renderPin(`Too short — a demo PIN needs at least ${state.pin.minLength} digits.`, 'bad');
      break;
    case 'full':
      renderPin(`Maximum ${state.pin.maxLength} digits. Hit Set PIN, backspace, or clear.`, 'bad');
      break;
    case 'incomplete':
      renderPin('Entry incomplete.', 'bad');
      break;
    default:
      renderPin(PIN_HINT);
  }
}

/* Fingertip cursor over the keypad. point is display-space 0..1, mapped
   onto the keypad box; hover is resolved against the real key rects. */
function updatePinCursor(point, tMs, pinchPressed = false) {
  if (!point || state.appMode !== 'pin') {
    els.pinCursor.hidden = true;
    state.pinHoverKey = null;
    state.dwell.update(null, tMs);
    els.pinPad.querySelectorAll('.pin-key').forEach((k) => {
      k.classList.remove('is-hover');
      k.style.setProperty('--dwell', '0');
      k.style.setProperty('--dwell-on', '0');
    });
    return;
  }
  const wrapRect = els.pinWrap.getBoundingClientRect();
  const cx = wrapRect.left + point.x * wrapRect.width;
  const cy = wrapRect.top + point.y * wrapRect.height;
  els.pinCursor.hidden = false;
  els.pinCursor.style.left = `${point.x * 100}%`;
  els.pinCursor.style.top = `${point.y * 100}%`;
  els.pinCursor.classList.toggle('is-pinch', state.pinchHeld);

  const hit = document.elementFromPoint(cx, cy);
  const keyEl = hit && hit.closest ? hit.closest('.pin-key') : null;
  const hoverKey = keyEl && els.pinPad.contains(keyEl) ? keyEl.dataset.key : null;
  state.pinHoverKey = hoverKey;

  let fired = null;
  if (pinchPressed && hoverKey) fired = state.dwell.pinchSelect(hoverKey, tMs);
  if (!fired) fired = state.dwell.update(hoverKey, tMs);
  if (fired) pinInput(fired);

  const progress = state.dwell.progress(tMs);
  els.pinPad.querySelectorAll('.pin-key').forEach((k) => {
    const isHover = k.dataset.key === hoverKey;
    k.classList.toggle('is-hover', isHover);
    k.style.setProperty('--dwell', isHover ? String(progress) : '0');
    k.style.setProperty('--dwell-on', isHover && progress > 0 ? '1' : '0');
  });
}

els.pinSubmitBtn.addEventListener('click', () => pinInput('submit'));
els.pinResetBtn.addEventListener('click', () => {
  state.pin.reset();
  state.dwell.reset();
  renderPin('Demo wiped. Set a new demo PIN whenever you are ready.');
});
els.pinRandomToggle.addEventListener('change', () => {
  renderPinPad();
  renderPin(els.pinRandomToggle.checked
    ? 'Randomized layout on. Shoulder-surfers hate this one trick.'
    : PIN_HINT);
});

/* Idle auto-clear for unfinished PIN entries. */
setInterval(() => {
  if (state.pin.tick(performance.now()) === 'auto-cleared') {
    renderPin('Entry auto-cleared after 3 idle seconds. Nothing was stored.', 'bad');
  }
}, 250);

/* Keyboard fallback for the PIN pad (accessibility + no-camera testing). */
document.addEventListener('keydown', (e) => {
  if (state.appMode !== 'pin') return;
  const tag = (e.target && e.target.tagName) || '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  if (/^[0-9]$/.test(e.key)) pinInput(e.key);
  else if (e.key === 'Backspace') { e.preventDefault(); pinInput('back'); }
  else if (e.key === 'Enter') pinInput('submit');
  else if (e.key === 'Escape') pinInput('clear');
});

renderPinPad();
renderPin(PIN_HINT);

/* ---------------- Init ---------------- */
resizeOverlay();
renderDrawing();
updateStats({ fps: 0, hands: 0, handedness: '—' });
if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
  setStatus('Blocked', 'error');
  showMessage('Secure context required',
    'Browsers only allow camera access on HTTPS pages (or localhost). Open the live HTTPS version of AirTrace and it will work.',
    { error: true, button: 'Retry' });
}
