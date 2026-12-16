# AirTrace

Live hand tracking and air-writing in your browser. Pinch your thumb and
index finger together and write in the air — AirTrace tracks your hand
through your webcam in real time and reconstructs your strokes on a canvas.

**Live:** https://phantomzero-x.github.io/airtrace/

## Privacy

Everything runs locally in your browser tab:

- Video frames are processed in memory by MediaPipe's WebAssembly hand
  landmarker and discarded immediately.
- Nothing is uploaded, recorded, stored, or shared. No accounts, no
  analytics, no cookies.
- The only network requests are the MediaPipe library/model files from the
  jsDelivr and Google Storage CDNs on first load (cached after that).
- The tap counter only counts fingertip taps for fun. It does not read,
  interpret, or transmit anything you type or write.

## Features

- Real-time tracking of up to 2 hands (21 landmarks each), teal skeleton
  overlay with amber fingertips, handedness + FPS + tracking status.
- **Pinch to draw:** thumb-tip to index-tip pinch (scale-normalized, with
  hysteresis) puts the pen down; release lifts it. Strokes are smoothed
  with a One Euro filter so lines look like writing, not a seismograph.
- **Index-finger trail mode:** always-on drawing that follows your index
  fingertip.
- Strokes reconstructed live on a separate black canvas, optionally
  overlaid on the video too.
- Tap counter (fingertip velocity-reversal detection).
- Camera picker, mirror toggle, skeleton/stroke overlay toggles.
- Stroke color (swatches + custom) and size, undo, clear, save PNG.
- Honest error states: permission denied, no camera, camera busy,
  insecure context, model download failure — all with retry.

## How it works

Vanilla HTML/CSS/JS, no build step.

- `js/logic.js` — pure, DOM-free logic: pinch ratio + hysteresis detector,
  One Euro / EMA smoothing, tap detector, stroke manager, FPS meter,
  coordinate mapping. Unit-tested in Node.
- `js/app.js` — camera handling (`getUserMedia`), MediaPipe Tasks Vision
  `HandLandmarker` loaded via dynamic ES-module import from CDN
  (GPU delegate with CPU fallback), render loop, overlay + canvas drawing.
- `tests/test-logic.js` — Node tests with synthetic landmark data.

Hand tracking model:
[MediaPipe Hand Landmarker](https://ai.google.dev/edge/mediapipe/solutions/vision/hand_landmarker)
(float16, via Google Storage CDN), library `@mediapipe/tasks-vision`
via jsDelivr.

## Run locally

Camera access requires a secure context: HTTPS or `localhost`.

```sh
cd airtrace
python3 -m http.server 8000
# open http://localhost:8000
```

Run the logic tests:

```sh
node tests/test-logic.js
```

## Tips

- Good, even lighting matters more than any setting.
- Keep your whole hand in frame, roughly 40–80 cm from the camera.
- Write big and slow; tiny fast scribbles turn to spaghetti.
- First start downloads ~8 MB of model/WASM; later starts use the cache.

## Limitations

- Tracking quality depends on your camera, lighting, and device speed.
- The pinch threshold is tuned for typical webcams; very small/large hands
  or extreme angles may need the trail mode instead.
- Mobile browsers work, but a front camera + holding the phone makes
  air-writing awkward. Desktop/laptop is the sweet spot.
