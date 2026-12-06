/**
 * App controller: connects the camera, signal processing, beat feedback and
 * the page. All numbers live in config.js; the maths lives in dsp.js.
 */
import { FaceLandmarker, FilesetResolver } from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs";
import {
  ESTIMATE_INTERVAL_MS, SAMPLE_RATE_HZ, GAP_RESET_SEC, BPM_BLEND, SNR_THRESHOLD,
  RING_FULL_SNR, MODES, MEDIAPIPE, FACE, FINGER, BEAT, WAVE_DISPLAY_SEC, SLOW_FPS,
} from "./config.js";
import { estimateHeartRate } from "./dsp.js";
import { SampleBuffer } from "./sample-buffer.js";
import { BeatFeedback } from "./beat.js";
import { Camera } from "./camera.js";

// ---------------------------------------------------------------------------
// Page elements
// ---------------------------------------------------------------------------
const $ = (id) => document.getElementById(id);
const video = $("v"), overlay = $("ov"), overlayCtx = overlay.getContext("2d"), mirror = $("mir");
const waveCanvas = $("wave"), waveCtx = waveCanvas.getContext("2d");
const startButton = $("btn"), numberEl = $("num"), statusEl = $("status");
const stageEl = $("stage"), arcEl = $("arc"), echoEl = $("echo");
const faceButton = $("mFace"), fingerButton = $("mFinger");
const lensRow = $("lensRow"), lensName = $("lensName"), lensButton = $("lensBtn");
const vibrateOption = $("optVib"), beepOption = $("optBeep");
const faceTip = $("tipFace"), fingerTip = $("tipFinger");
const sampleCanvas = document.createElement("canvas");
const sampleCtx = sampleCanvas.getContext("2d", { willReadFrequently: true });
const maskCanvas = document.createElement("canvas");
const maskCtx = maskCanvas.getContext("2d", { willReadFrequently: true });

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
const camera = new Camera(video);
const buffer = new SampleBuffer();
const beat = new BeatFeedback({
  get vibrateOn() { return vibrateOption.checked; },
  get beepOn() { return beepOption.checked; },
  hapticLabel: $("hapLabel"),
  flashBeat,
});

let mode = "face";
let running = false;
let landmarker = null;

let smoothedBpm = null;   // null = no reliable reading
let snr = 0;
let wave = null;
let spectrum = null;      // averaged spectrum, fed back into estimateHeartRate
let lastEstimateMs = 0;
let startedAtMs = 0;

let regions = null;       // smoothed face regions, null = no face
let missedDetections = 0;
let frameCount = 0;
let lastDetectMs = 0;
let nosePositions = [];   // [time, x, y]

let lastVideoTime = -1;
let fps = 0, fpsFrames = 0, fpsWindowStart = 0;

if (!("vibrate" in navigator)) $("note").hidden = false;

// ---------------------------------------------------------------------------
// Small UI helpers
// ---------------------------------------------------------------------------
function setStatus(text, kind) {
  statusEl.textContent = text;
  statusEl.className = kind ? "s-" + kind : "";
}
function setRing(fraction) {
  arcEl.style.strokeDashoffset = 100 * (1 - Math.max(0, Math.min(1, fraction)));
}
function setNumber(value) {
  numberEl.textContent = value == null ? "–" : Math.round(value);
}
function showNoReading(statusText, kind) {
  setNumber(null);
  numberEl.classList.add("dim");
  setRing(0);
  setStatus(statusText, kind);
}
function updateLensLabel() {
  lensName.textContent = camera.lensLabel;
}
function flashBeat() {
  stageEl.classList.add("beat");
  setTimeout(() => stageEl.classList.remove("beat"), BEAT.flashMs);
  echoEl.classList.remove("pulse");
  void echoEl.offsetWidth; // restart the CSS animation
  echoEl.classList.add("pulse");
}

function setMode(newMode) {
  if (running) return;
  mode = newMode;
  faceButton.setAttribute("aria-pressed", mode === "face");
  fingerButton.setAttribute("aria-pressed", mode === "finger");
  lensRow.hidden = mode !== "finger";
  faceTip.hidden = mode !== "face";
  fingerTip.hidden = mode !== "finger";
  setNumber(null);
  numberEl.classList.remove("dim");
  setRing(0);
  setStatus("Tap Start", "");
}
faceButton.onclick = () => setMode("face");
fingerButton.onclick = () => setMode("finger");
setMode("face");

// ---------------------------------------------------------------------------
// Signal state
// ---------------------------------------------------------------------------
function resetSignal() {
  beat.cancel();
  buffer.clear();
  smoothedBpm = null;
  spectrum = null;
  wave = null;
  snr = 0;
  nosePositions = [];
}

/** Store one colour sample, and recompute the heart rate about once a second. */
function pushSample(timeSec, rgb) {
  if (buffer.length && timeSec - buffer.lastTimeSec > GAP_RESET_SEC) resetSignal();

  const settings = MODES[mode];
  if (performance.now() - startedAtMs < settings.warmupMs) return; // camera warm-up

  buffer.push(timeSec, rgb, settings.windowSec);

  const nowMs = performance.now();
  if (nowMs - lastEstimateMs >= ESTIMATE_INTERVAL_MS && buffer.spanSec >= settings.minSec) {
    lastEstimateMs = nowMs;
    updateEstimate();
  }
}

function updateEstimate() {
  const result = estimateHeartRate(buffer.samples, {
    mode,
    minSeconds: MODES[mode].minSec,
    previousSpectrum: spectrum,
  });
  if (!result) return;

  spectrum = result.spectrum;
  snr = result.snr;
  wave = result.wave;

  if (snr >= SNR_THRESHOLD.show) {
    smoothedBpm = smoothedBpm == null
      ? result.bpm
      : BPM_BLEND.previous * smoothedBpm + BPM_BLEND.latest * result.bpm;
  } else {
    smoothedBpm = null;
  }

  beat.sync({
    referenceSec: result.lastPeakTimeSec,
    bpm: smoothedBpm,
    isClear: running && smoothedBpm != null && snr >= SNR_THRESHOLD.clear,
  });
  drawWave();
}

/** Show the number, status text and quality ring for the current state. */
function render(problemHint) {
  const { minSec } = MODES[mode];
  const span = buffer.spanSec;
  const isClear = snr >= SNR_THRESHOLD.clear;

  if (smoothedBpm != null) {
    setNumber(smoothedBpm);
    numberEl.classList.toggle("dim", !isClear);
    setStatus(isClear ? "Clear reading" : "Weak signal, hold still", isClear ? "ok" : "warn");
    setRing(snr / RING_FULL_SNR);
  } else if (span < minSec) {
    setNumber(null);
    numberEl.classList.add("dim");
    setStatus(`Measuring… ${Math.round((100 * span) / minSec)}%`, "warn");
    setRing(span / minSec);
  } else {
    const slowNote = fps > 0 && fps < SLOW_FPS.showNoteBelow ? ` (${Math.round(fps)} fps)` : "";
    setNumber(null);
    numberEl.classList.add("dim");
    setStatus(problemHint + slowNote, "bad");
    setRing(0);
  }
}

// ---------------------------------------------------------------------------
// Fingertip mode
// ---------------------------------------------------------------------------
function processFinger(timeSec) {
  const width = sampleCanvas.width, height = sampleCanvas.height;
  sampleCtx.drawImage(video, 0, 0, width, height);

  const x = Math.floor(width * FINGER.cropStart), y = Math.floor(height * FINGER.cropStart);
  const w = Math.floor(width * FINGER.cropSize), h = Math.floor(height * FINGER.cropSize);
  const pixels = sampleCtx.getImageData(x, y, w, h).data;

  let red = 0, green = 0, blue = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    red += pixels[i]; green += pixels[i + 1]; blue += pixels[i + 2];
  }
  const count = w * h;
  red /= count; green /= count; blue /= count;

  const covered = red > FINGER.minRed && red > FINGER.minRedToGreen * green;
  if (!covered) {
    if (buffer.length) resetSignal();
    showNoReading("Cover the lens next to the flash until the preview turns red", "warn");
    return;
  }

  pushSample(timeSec, [red, green, blue]);
  const clipped = red > FINGER.clippedRed;
  render(clipped ? "Press more lightly, the image is too bright" : "Keep your finger still and cover the lens fully");
}

// ---------------------------------------------------------------------------
// Face mode
// ---------------------------------------------------------------------------
function updateRegions(landmarks) {
  const latest = FACE.regions.map((indices) => indices.map((i) => [landmarks[i].x, landmarks[i].y]));
  const keep = 1 - FACE.regionSmoothing, take = FACE.regionSmoothing;
  regions = regions
    ? regions.map((poly, a) => poly.map((p, b) => [keep * p[0] + take * latest[a][b][0], keep * p[1] + take * latest[a][b][1]]))
    : latest;
}

/** Pull a polygon toward its centre to stay clear of hair and face edges. */
function shrinkRegion(poly) {
  let cx = 0, cy = 0;
  for (const p of poly) { cx += p[0]; cy += p[1]; }
  cx /= poly.length; cy /= poly.length;
  return poly.map((p) => [cx + (p[0] - cx) * FACE.shrink, cy + (p[1] - cy) * FACE.shrink]);
}

function detectFace(timeSec) {
  const detectMs = Math.max(performance.now(), lastDetectMs + 1); // must increase every call
  lastDetectMs = detectMs;
  const landmarks = landmarker.detectForVideo(video, detectMs).faceLandmarks?.[0];

  if (landmarks) {
    updateRegions(landmarks);
    missedDetections = 0;
    const nose = landmarks[FACE.noseLandmark];
    nosePositions.push([timeSec, nose.x, nose.y]);
    while (nosePositions.length && timeSec - nosePositions[0][0] > FACE.motionWindowSec) nosePositions.shift();
  } else if (++missedDetections > FACE.framesBeforeFaceLost) {
    regions = null;
  }
}

/** Draw the regions into the mask canvas and onto the visible overlay. */
function drawRegions(polys) {
  const mw = maskCanvas.width, mh = maskCanvas.height;
  maskCtx.fillStyle = "#000"; maskCtx.fillRect(0, 0, mw, mh);
  maskCtx.fillStyle = "#fff";
  overlayCtx.strokeStyle = "rgba(255,255,255,.85)"; overlayCtx.lineWidth = 2;

  for (const poly of polys) {
    maskCtx.beginPath(); overlayCtx.beginPath();
    poly.forEach(([px, py], k) => {
      if (k) { maskCtx.lineTo(px * mw, py * mh); overlayCtx.lineTo(px * overlay.width, py * overlay.height); }
      else { maskCtx.moveTo(px * mw, py * mh); overlayCtx.moveTo(px * overlay.width, py * overlay.height); }
    });
    maskCtx.closePath(); maskCtx.fill();
    overlayCtx.closePath(); overlayCtx.stroke();
  }
}

/**
 * Average colour of the masked pixels. Prefers well-exposed, skin-coloured
 * pixels when there are enough of them. Returns null if the regions are too small.
 */
function averageRegionColour(pixels, mask) {
  const sum = [0, 0, 0], skinSum = [0, 0, 0];
  let count = 0, skinCount = 0;
  const { skin } = FACE;

  for (let i = 0; i < mask.length; i += 4) {
    if (mask[i] <= 127) continue;
    const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
    sum[0] += r; sum[1] += g; sum[2] += b; count++;

    const luma = 0.299 * r + 0.587 * g + 0.114 * b;
    const cr = 128 + 0.713 * (r - luma), cb = 128 + 0.564 * (b - luma);
    if (luma > skin.minLuma && luma < skin.maxLuma &&
        cr > skin.cr.min && cr < skin.cr.max && cb > skin.cb.min && cb < skin.cb.max) {
      skinSum[0] += r; skinSum[1] += g; skinSum[2] += b; skinCount++;
    }
  }
  if (count < FACE.minRegionPixels) return null;

  const useSkin = skinCount >= FACE.minSkinPixels && skinCount > FACE.minSkinFraction * count;
  const [total, n] = useSkin ? [skinSum, skinCount] : [sum, count];
  return [total[0] / n, total[1] / n, total[2] / n];
}

/** Head movement = spread of the nose position over the last couple of seconds. */
function isHeadMoving() {
  const n = nosePositions.length;
  if (n <= FACE.motionMinSamples) return false;

  let mx = 0, my = 0;
  for (const p of nosePositions) { mx += p[1]; my += p[2]; }
  mx /= n; my /= n;
  let variance = 0;
  for (const p of nosePositions) variance += (p[1] - mx) ** 2 + (p[2] - my) ** 2;
  return Math.sqrt(variance / n) > FACE.motionLimit;
}

function processFace(timeSec) {
  frameCount++;
  if (frameCount % FACE.detectEveryNFrames === 0 || !regions) detectFace(timeSec);

  overlayCtx.clearRect(0, 0, overlay.width, overlay.height);
  if (!regions) {
    showNoReading("No face found. Centre your face in the circle.", "bad");
    return;
  }

  const width = sampleCanvas.width, height = sampleCanvas.height;
  sampleCtx.drawImage(video, 0, 0, width, height);
  const pixels = sampleCtx.getImageData(0, 0, width, height).data;

  drawRegions(regions.map(shrinkRegion));
  const mask = maskCtx.getImageData(0, 0, width, height).data;

  const colour = averageRegionColour(pixels, mask);
  if (!colour) return;
  pushSample(timeSec, colour);

  render(
    isHeadMoving() ? "Hold still"
      : fps < SLOW_FPS.hintBelow ? "The camera is running slowly. Add more light."
      : "Move to brighter, even light"
  );
}

// ---------------------------------------------------------------------------
// Frame loop
// ---------------------------------------------------------------------------
function scheduleFrame() {
  if (!running) return;
  if ("requestVideoFrameCallback" in video) video.requestVideoFrameCallback(onFrame);
  else requestAnimationFrame(onFrame);
}

function onFrame(_now, metadata) {
  if (!running) return;
  if (video.currentTime !== lastVideoTime && video.readyState >= 2) {
    lastVideoTime = video.currentTime;
    const frameMs = metadata && (metadata.captureTime || metadata.presentationTime)
      ? (metadata.captureTime || metadata.presentationTime)
      : performance.now();
    const timeSec = frameMs / 1000;

    fpsFrames++;
    if (timeSec - fpsWindowStart >= 1) {
      fps = fpsFrames / (timeSec - fpsWindowStart);
      fpsFrames = 0;
      fpsWindowStart = timeSec;
    }
    if (mode === "finger") processFinger(timeSec);
    else processFace(timeSec);
  }
  scheduleFrame();
}

// ---------------------------------------------------------------------------
// Start / stop / lens
// ---------------------------------------------------------------------------
async function loadModel() {
  const fileset = await FilesetResolver.forVisionTasks(MEDIAPIPE.wasmUrl);
  const options = (delegate) => ({
    baseOptions: { modelAssetPath: MEDIAPIPE.modelUrl, delegate },
    runningMode: "VIDEO",
    numFaces: 1,
  });
  try { landmarker = await FaceLandmarker.createFromOptions(fileset, options("GPU")); }
  catch { landmarker = await FaceLandmarker.createFromOptions(fileset, options("CPU")); }
}

function sizeCanvases() {
  const { width, height } = camera.videoSize;
  overlay.width = width;
  overlay.height = height;
  const sampleWidth = MODES[mode].sampleWidth;
  sampleCanvas.width = maskCanvas.width = sampleWidth;
  sampleCanvas.height = maskCanvas.height = Math.round((sampleWidth * height) / width);
}

/** After the camera opens: start fresh, light the torch, freeze exposure later. */
async function beginCapture() {
  sizeCanvases();
  resetSignal();
  startedAtMs = performance.now();
  if (mode === "finger") await camera.enableTorch();
}

async function lockExposure() {
  if (!running) return;
  if (await camera.lockExposure()) resetSignal();
}

async function start() {
  startButton.disabled = true;
  setStatus("Loading…", "");
  try {
    if (beepOption.checked) beat.enableAudio();
    if (mode === "face" && !landmarker) await loadModel();

    await camera.open(mode);
    mirror.style.transform = mode === "finger" ? "none" : "scaleX(-1)";
    if (mode === "finger") updateLensLabel();

    lastEstimateMs = 0; regions = null; missedDetections = 0; frameCount = 0;
    await beginCapture();

    running = true;
    stageEl.classList.add("live");
    startButton.textContent = "Stop";
    startButton.classList.add("stop");
    faceButton.disabled = fingerButton.disabled = true;
    setStatus("Measuring… 0%", "warn");
    scheduleFrame();
    setTimeout(lockExposure, MODES[mode].lockDelayMs); // let auto-exposure settle first
  } catch (error) {
    setStatus(
      location.protocol === "http:" && location.hostname !== "localhost"
        ? "The camera needs a secure (https) page."
        : "Couldn't start: " + (error.message || error),
      "bad"
    );
  }
  startButton.disabled = false;
}

function stop() {
  running = false;
  beat.cancel();
  camera.stop();
  overlayCtx.clearRect(0, 0, overlay.width, overlay.height);
  stageEl.classList.remove("live");
  startButton.textContent = "Start measuring";
  startButton.classList.remove("stop");
  faceButton.disabled = fingerButton.disabled = false;
  setRing(0);
  numberEl.classList.add("dim");
  setStatus("Stopped", "");
}

async function switchLens() {
  if (!camera.selectNextLens()) return;
  if (!running) { updateLensLabel(); return; }

  lensButton.disabled = true;
  try {
    await camera.open("finger");
    updateLensLabel();
    await beginCapture();
    setTimeout(lockExposure, MODES.finger.lockDelayMs);
  } catch (error) {
    setStatus("Lens error: " + (error.message || error), "bad");
  }
  lensButton.disabled = false;
}

// ---------------------------------------------------------------------------
// Waveform
// ---------------------------------------------------------------------------
function drawWave() {
  const dpr = window.devicePixelRatio || 1;
  const w = waveCanvas.clientWidth, h = waveCanvas.clientHeight;
  if (waveCanvas.width !== Math.round(w * dpr)) {
    waveCanvas.width = Math.round(w * dpr);
    waveCanvas.height = Math.round(h * dpr);
  }
  waveCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  waveCtx.clearRect(0, 0, w, h);
  if (!wave) return;

  const shown = wave.slice(-WAVE_DISPLAY_SEC * SAMPLE_RATE_HZ);
  let mean = 0;
  for (const v of shown) mean += v;
  mean /= shown.length;
  let tallest = 1e-9;
  for (const v of shown) tallest = Math.max(tallest, Math.abs(v - mean));

  waveCtx.strokeStyle = getComputedStyle(document.documentElement).getPropertyValue("--blood").trim() || "#B01F32";
  waveCtx.lineWidth = 1.75; waveCtx.lineJoin = "round"; waveCtx.lineCap = "round";
  waveCtx.beginPath();
  shown.forEach((v, i) => {
    const x = (i / (shown.length - 1)) * w;
    const y = h / 2 - ((v - mean) / tallest) * (h / 2 - 8);
    if (i) waveCtx.lineTo(x, y); else waveCtx.moveTo(x, y);
  });
  waveCtx.stroke();
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------
startButton.onclick = () => (running ? stop() : start());
lensButton.onclick = switchLens;
beepOption.onchange = () => { if (beepOption.checked) beat.enableAudio(); };
document.addEventListener("visibilitychange", () => { if (document.hidden && running) stop(); });
