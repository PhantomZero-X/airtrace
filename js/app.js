/* AirTrace app — webcam + MediaPipe HandLandmarker, fully client-side.
   Video frames never leave this tab: no uploads, no storage, no analytics. */
const L = window.AirTraceLogic;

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
  els.penIndicator.hidden = !state.penDown;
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
    state.strokes.begin(p, { color: state.color, size: state.size });
    renderDrawing();
  } else if (!down) {
    state.strokes.end();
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
    if (state.penDown) setPenDown(false);
    updateStats({ hands: 0, handedness: '—' });
    return;
  }

  const indexTip = primary.landmarks[L.LM.INDEX_TIP];
  const thumbTip = primary.landmarks[L.LM.THUMB_TIP];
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
  if (state.penDown && state.strokes.addPoint(smoothed)) renderDrawing();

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
