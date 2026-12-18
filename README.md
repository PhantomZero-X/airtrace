# AirTrace

Live hand tracking and air-writing in your browser. Pinch your thumb and
index finger together and write in the air — AirTrace tracks your hand
through your webcam in real time, reconstructs your strokes on a canvas,
recognizes your handwriting locally, and offers an on-screen air PIN pad
you tap with your fingertip.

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
- **Air PIN pad safety line:** the pad only reads taps you intentionally
  make on *this app's own on-screen keypad* in front of your own camera.
  It does not — and will not — infer a PIN from a physical phone, a hidden
  screen, or another person's hand movements. The demo PIN lives only in
  tab memory (private fields): never displayed, logged, stored in
  localStorage, or transmitted. Entries auto-clear after 3 idle seconds
  and immediately on submit; Reset wipes the demo completely.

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
- **Handwriting recognition:** strokes are segmented into characters and
  words (pen lifts, pauses, horizontal gaps) and matched locally against
  letter/digit templates ($1-Unistroke-style resampling + chamfer
  distance). Top-3 candidates with match scores per character; tap a
  candidate chip to correct a character. Low-confidence characters show
  as `?` instead of a confident guess. Charset selector (letters+digits,
  letters, digits, uppercase+digits) helps with twins like O/0 and S/5.
  Recognized text is editable and copyable; raw strokes export as JSON.
- **Air PIN pad:** large on-screen keypad, index fingertip as cursor,
  select by 600 ms dwell (progress ring) or pinch-tap, with debounce.
  Set a 4–6 digit demo PIN, then re-enter it to test matching. Masked
  dots only, optional randomized layout against shoulder-surfing,
  keyboard/mouse/touch fallback.
- Pinch-sensitivity and smoothing-cutoff sliders for tuning to your hand
  and camera.
- Camera picker, mirror toggle, skeleton/stroke overlay toggles.
- Stroke color (swatches + custom) and size, undo, clear, save PNG,
  export strokes JSON.
- Honest error states: permission denied, no camera, camera busy,
  insecure context, model download failure — all with retry.

## How it works

Vanilla HTML/CSS/JS, no build step.

- `js/logic.js` — pure, DOM-free logic: pinch ratio + hysteresis detector,
  One Euro / EMA smoothing, tap detector, stroke manager (with timestamps
  and JSON export), FPS meter, coordinate mapping. Unit-tested in Node.
- `js/recognize.js` — pure recognition/PIN logic: stroke segmentation,
  $1-style template recognizer (A–Z, a–z, 0–9), the demo-PIN state
  machine (digits in private fields only), dwell/pinch selector with
  debounce, randomized-layout shuffle.
- `js/app.js` — camera handling (`getUserMedia`), MediaPipe Tasks Vision
  `HandLandmarker` loaded via dynamic ES-module import from CDN
  (GPU delegate with CPU fallback), render loop, overlay + canvas drawing,
  mode tabs, recognition UI, PIN pad cursor/dwell wiring.
- `tests/test-logic.js` — Node tests: pinch/smoothing/taps/strokes plus
  segmentation, recognizer sanity, PIN state machine, dwell, shuffle.
- `tests/test-dom.js` — dependency-free DOM smoke tests driving the real
  app wiring (tabs, PIN clicks/keyboard, recognition empty state).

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
node tests/test-dom.js
```

## Tips

- Good, even lighting matters more than any setting.
- Keep your whole hand in frame, roughly 40–80 cm from the camera.
- Write big and slow; tiny fast scribbles turn to spaghetti.
- For recognition: separated **print** letters/digits, one character at a
  time, clear gaps between characters, wider gaps between words. Brief
  pause between characters helps segmentation.
- PIN pad: keep your fingertip steady over a key for the dwell ring, or
  pinch to tap. If the cursor jitters, lower the smoothing cutoff.
- First start downloads ~8 MB of model/WASM; later starts use the cache.

## Limitations

- Tracking quality depends on your camera, lighting, and device speed.
  Occlusion (fingers hiding each other, hand leaving frame) breaks
  landmarks until the hand is visible again.
- The pinch threshold is tuned for typical webcams; very small/large hands
  or extreme angles may need the pinch-sensitivity slider or trail mode.
- **Recognition is a template matcher, not OCR.** It expects separated
  print characters. Cursive, connected, tiny, rotated, or overlapping
  writing will score low and show as `?` — by design, rather than faking
  a confident answer. Case twins (c/C, o/O) and lookalikes (O/0, S/5,
  Z/2, I/1/l) are genuinely ambiguous; use the charset selector and
  candidate chips. Segmentation heuristics can merge narrow characters
  written too close (e.g. "ll" vs "H") — spacing and pauses help.
- The PIN pad is a demo of intentional air-tap input, not a security
  product. Anyone who can see your screen and hand can see your taps;
  the randomized layout only raises the bar a little. Never use a real
  PIN you care about as the demo PIN.
- Mobile browsers work, but a front camera + holding the phone makes
  air-writing awkward. Desktop/laptop is the sweet spot.
- Real-webcam behavior (pinch feel, dwell steadiness, recognition on real
  handwriting) can only be verified on your device; automated tests use
  synthetic landmarks and a fake DOM.
