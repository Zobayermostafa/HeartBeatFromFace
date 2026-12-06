/**
 * Every tunable number lives here. To change how the app behaves, edit a value
 * in this file instead of hunting through the logic.
 */

// ---------------------------------------------------------------------------
// Signal processing
// ---------------------------------------------------------------------------

/** Camera frames are resampled to this fixed rate before analysis. */
export const SAMPLE_RATE_HZ = 30;

/** How often the BPM estimate is recomputed. */
export const ESTIMATE_INTERVAL_MS = 1000;

/** Plausible heart-rate range: 0.7 Hz = 42 BPM, 3.5 Hz = 210 BPM. */
export const HEART_BAND_HZ = { min: 0.7, max: 3.5 };

/** Frequency resolution of the spectrum we search for the heartbeat. */
export const SPECTRUM_STEP_HZ = 0.01;
export const SPECTRUM_BIN_COUNT =
  Math.round((HEART_BAND_HZ.max - HEART_BAND_HZ.min) / SPECTRUM_STEP_HZ) + 1;

/** Power within this distance of the peak (or its 2nd harmonic) counts as signal. */
export const HARMONIC_TOLERANCE_HZ = 0.12;

/** Window length of the POS face algorithm. */
export const POS_WINDOW_SEC = 1.6;

/** How much of the old spectrum is kept when a new one arrives (averages out noise). */
export const SPECTRUM_BLEND = { previous: 0.55, latest: 0.45 };

/** How much of the old BPM is kept when a new one arrives (keeps the number steady). */
export const BPM_BLEND = { previous: 0.7, latest: 0.3 };

/** If frames stop for longer than this, the buffered samples are thrown away. */
export const GAP_RESET_SEC = 1.0;

// ---------------------------------------------------------------------------
// Reading quality (SNR = signal-to-noise ratio of the spectrum peak)
// ---------------------------------------------------------------------------

export const SNR_THRESHOLD = {
  show: 0.5,   // below this no BPM is shown
  clear: 1.2,  // at or above this the reading is "clear" and beat feedback starts
};

/** The quality ring is full at this SNR. */
export const RING_FULL_SNR = 2;

// ---------------------------------------------------------------------------
// Per-mode settings
// ---------------------------------------------------------------------------

export const MODES = {
  face: {
    windowSec: 15,       // seconds of history analysed
    minSec: 8,           // seconds needed before the first reading
    warmupMs: 1000,      // ignore frames while the camera settles
    lockDelayMs: 1500,   // when to freeze auto-exposure
    sampleWidth: 240,    // pixels wide the frame is shrunk to for sampling
  },
  finger: {
    windowSec: 12,
    minSec: 6,
    warmupMs: 2500,
    lockDelayMs: 3000,
    sampleWidth: 48,
  },
};

// ---------------------------------------------------------------------------
// Camera
// ---------------------------------------------------------------------------

export const VIDEO_CONSTRAINTS = {
  face: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 } },
  // Rear camera: facingMode / deviceId are added in camera.js
  finger: { width: { ideal: 320 }, height: { ideal: 240 }, frameRate: { ideal: 30 } },
};

/** localStorage key that remembers which rear lens the user picked. */
export const LENS_STORAGE_KEY = "pulsecam.lens";

export const MEDIAPIPE = {
  wasmUrl: "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm",
  modelUrl:
    "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task",
};

// ---------------------------------------------------------------------------
// Face mode
// ---------------------------------------------------------------------------

export const FACE = {
  /** Face-mesh landmark indices outlining forehead, left cheek, right cheek. */
  regions: [
    [67, 109, 10, 338, 297, 299, 337, 151, 108, 69],
    [118, 119, 100, 126, 209, 49, 129, 203, 205, 50],
    [347, 348, 329, 355, 429, 279, 358, 423, 425, 280],
  ],
  shrink: 0.8,               // pull each region toward its centre to avoid hair and edges
  detectEveryNFrames: 2,     // run the (slower) face detector on every Nth frame
  regionSmoothing: 0.5,      // 0 = never move, 1 = jump straight to the new position
  framesBeforeFaceLost: 5,   // detections missed in a row before "No face found"

  minRegionPixels: 50,       // skip frames where the regions cover fewer pixels
  minSkinPixels: 50,         // use only skin-coloured pixels if at least this many ...
  minSkinFraction: 0.4,      // ... and at least this fraction of the region
  skin: {
    minLuma: 40,             // darker pixels are ignored
    maxLuma: 245,            // brighter (clipped) pixels are ignored
    cr: { min: 130, max: 180 },
    cb: { min: 75, max: 135 },
  },

  noseLandmark: 1,           // used to detect head movement
  motionWindowSec: 2,
  motionMinSamples: 5,       // need MORE than this many nose positions to judge motion
  motionLimit: 0.012,        // spread (fraction of frame) above which we say "Hold still"
};

// ---------------------------------------------------------------------------
// Fingertip mode
// ---------------------------------------------------------------------------

export const FINGER = {
  cropStart: 0.25,        // sample the centre of the frame: from 25% ...
  cropSize: 0.5,          // ... covering 50% of its width and height
  minRed: 80,             // lens counts as covered when red is above this ...
  minRedToGreen: 1.4,     // ... and red is this many times stronger than green
  clippedRed: 250,        // red above this means the image is blown out
};

// ---------------------------------------------------------------------------
// Beat feedback
// ---------------------------------------------------------------------------

export const BEAT = {
  vibrateMs: 35,
  beepHz: 880,
  beepPeakGain: 0.25,
  beepAttackSec: 0.005,
  beepDecaySec: 0.06,
  beepStopSec: 0.07,
  flashMs: 130,                 // how long the circle "swells" on a beat
  scheduleLookahead: 0.05,      // fraction of a beat; avoids firing the same beat twice
  peakEdgeIgnoreSec: 0.4,       // the newest 0.4 s of the waveform is unreliable
  minPeakHeight: 0.3,           // a peak must reach this fraction of the tallest one
  minPeakSpacing: 0.6,          // peaks closer than this fraction of a beat are merged
  minPeakSpacingSamples: 3,
};

// ---------------------------------------------------------------------------
// Display
// ---------------------------------------------------------------------------

export const WAVE_DISPLAY_SEC = 8;

export const SLOW_FPS = {
  showNoteBelow: 20,   // append "(N fps)" to a problem message below this
  hintBelow: 15,       // say "camera running slowly" below this
};
