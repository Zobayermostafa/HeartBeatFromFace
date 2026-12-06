/**
 * Signal processing: turns buffered camera colours into a heart rate.
 * Everything here is a pure function (no DOM, no global state), so it can be
 * tested on its own: see tests/dsp.test.mjs.
 *
 * Pipeline:
 *   colour samples -> resample to a fixed rate -> pulse signal(s)
 *   -> power spectrum -> strongest peak = heart rate
 */
import {
  SAMPLE_RATE_HZ,
  HEART_BAND_HZ,
  SPECTRUM_STEP_HZ,
  SPECTRUM_BIN_COUNT,
  HARMONIC_TOLERANCE_HZ,
  POS_WINDOW_SEC,
  SPECTRUM_BLEND,
  BEAT,
} from "./config.js";

/** Frequency (Hz) that spectrum bin number `bin` represents. */
export const binFrequencyHz = (bin) => HEART_BAND_HZ.min + bin * SPECTRUM_STEP_HZ;

const clamp01 = (x) => Math.min(1, Math.max(0, x));

// ---------------------------------------------------------------------------
// Small array helpers
// ---------------------------------------------------------------------------

/** Centred moving average (edges use a shorter window). */
export function movingAverage(values, width) {
  const half = Math.floor(width / 2);
  const prefixSums = new Float64Array(values.length + 1);
  for (let i = 0; i < values.length; i++) prefixSums[i + 1] = prefixSums[i] + values[i];

  const out = new Float64Array(values.length);
  for (let i = 0; i < values.length; i++) {
    const left = Math.max(0, i - half);
    const right = Math.min(values.length, i + half + 1);
    out[i] = (prefixSums[right] - prefixSums[left]) / (right - left);
  }
  return out;
}

export function subtract(a, b) {
  const out = new Float64Array(a.length);
  for (let i = 0; i < a.length; i++) out[i] = a[i] - b[i];
  return out;
}

const negate = (values) => values.map((v) => -v);

/**
 * Crude band-pass: remove the slow drift (a 1 second moving average), then
 * smooth out fast noise with a short moving average.
 */
function bandPass(values, noiseSmoothingWidth) {
  const slowDrift = movingAverage(values, SAMPLE_RATE_HZ);
  return movingAverage(subtract(values, slowDrift), noiseSmoothingWidth);
}

// ---------------------------------------------------------------------------
// Step 1: resample to a uniform rate
// ---------------------------------------------------------------------------

/**
 * Camera frames arrive at uneven times. Linearly interpolate the red, green
 * and blue series onto an even grid of `length` points at SAMPLE_RATE_HZ.
 * @returns {Float64Array[]} [red, green, blue]
 */
export function resampleUniform({ times, red, green, blue }, startSec, length) {
  const sources = [red, green, blue];
  const channels = sources.map(() => new Float64Array(length));

  let i = 0;
  for (let k = 0; k < length; k++) {
    const t = startSec + k / SAMPLE_RATE_HZ;
    while (i < times.length - 2 && times[i + 1] < t) i++;

    const gap = Math.max(times[i + 1] - times[i], 1e-6);
    const fraction = clamp01((t - times[i]) / gap);
    for (let c = 0; c < 3; c++) {
      channels[c][k] = sources[c][i] + fraction * (sources[c][i + 1] - sources[c][i]);
    }
  }
  return channels;
}

// ---------------------------------------------------------------------------
// Step 2: extract a pulse signal
// ---------------------------------------------------------------------------

const mean = (values, start, count) => {
  let sum = 0;
  for (let i = 0; i < count; i++) sum += values[start + i];
  return sum / count;
};

const standardDeviation = (values, meanValue) => {
  let squares = 0;
  for (let i = 0; i < values.length; i++) squares += (values[i] - meanValue) ** 2;
  return Math.sqrt(squares / values.length);
};

/**
 * Face mode: POS (Plane-Orthogonal-to-Skin, Wang et al. 2017).
 * Slides a short window over the colours; inside each window it combines the
 * channels so that lighting and motion cancel and the pulse stays. The window
 * results are added together (overlap-add) into one pulse signal.
 */
export function extractFacePulse([red, green, blue]) {
  const windowLen = Math.floor(POS_WINDOW_SEC * SAMPLE_RATE_HZ);
  const pulse = new Float64Array(red.length);
  const chromA = new Float64Array(windowLen); // green - blue
  const chromB = new Float64Array(windowLen); // green + blue - 2*red

  for (let start = 0; start + windowLen <= red.length; start++) {
    const meanR = mean(red, start, windowLen) + 1e-9;
    const meanG = mean(green, start, windowLen) + 1e-9;
    const meanB = mean(blue, start, windowLen) + 1e-9;

    // Normalise each channel by its window mean, then form the two projections
    for (let i = 0; i < windowLen; i++) {
      const r = red[start + i] / meanR;
      const g = green[start + i] / meanG;
      const b = blue[start + i] / meanB;
      chromA[i] = g - b;
      chromB[i] = g + b - 2 * r;
    }

    // Weight the second projection so both have equal spread, then combine
    const weight =
      standardDeviation(chromA, mean(chromA, 0, windowLen)) /
      (standardDeviation(chromB, mean(chromB, 0, windowLen)) + 1e-9);

    let combinedMean = 0;
    for (let i = 0; i < windowLen; i++) combinedMean += chromA[i] + weight * chromB[i];
    combinedMean /= windowLen;

    for (let i = 0; i < windowLen; i++) {
      pulse[start + i] += chromA[i] + weight * chromB[i] - combinedMean;
    }
  }
  return bandPass(pulse, 5);
}

/**
 * Fingertip mode: the flash lights the finger, so the red and green channels
 * carry the pulse directly. Return both; the caller keeps the cleaner one.
 */
export function extractFingerPulses([red, green]) {
  return [bandPass(red, 3), bandPass(green, 3)];
}

// ---------------------------------------------------------------------------
// Step 3: find the heartbeat in the spectrum
// ---------------------------------------------------------------------------

/**
 * Power at each frequency in the heart-rate band (a direct DFT with a Hann
 * window), scaled so all bins add up to 1.
 */
export function powerSpectrum(signal) {
  const n = signal.length;
  const hann = new Float64Array(n);
  for (let k = 0; k < n; k++) hann[k] = 0.5 - 0.5 * Math.cos((2 * Math.PI * k) / (n - 1));

  const power = new Float64Array(SPECTRUM_BIN_COUNT);
  let total = 0;
  for (let bin = 0; bin < SPECTRUM_BIN_COUNT; bin++) {
    const omega = (2 * Math.PI * binFrequencyHz(bin)) / SAMPLE_RATE_HZ;
    let real = 0;
    let imag = 0;
    for (let k = 0; k < n; k++) {
      const value = signal[k] * hann[k];
      real += value * Math.cos(omega * k);
      imag -= value * Math.sin(omega * k);
    }
    power[bin] = real * real + imag * imag;
    total += power[bin];
  }

  for (let bin = 0; bin < SPECTRUM_BIN_COUNT; bin++) power[bin] /= total + 1e-12;
  return power;
}

/**
 * Strongest frequency in a spectrum, plus its signal-to-noise ratio:
 * power near the peak and its 2nd harmonic, divided by all other power.
 */
export function findSpectrumPeak(spectrum) {
  let peakBin = 0;
  for (let bin = 1; bin < SPECTRUM_BIN_COUNT; bin++) {
    if (spectrum[bin] > spectrum[peakBin]) peakBin = bin;
  }
  const frequencyHz = binFrequencyHz(peakBin);

  let signal = 0;
  let noise = 0;
  for (let bin = 0; bin < SPECTRUM_BIN_COUNT; bin++) {
    const f = binFrequencyHz(bin);
    const nearPeak = Math.abs(f - frequencyHz) < HARMONIC_TOLERANCE_HZ;
    const nearHarmonic = Math.abs(f - 2 * frequencyHz) < HARMONIC_TOLERANCE_HZ;
    if (nearPeak || nearHarmonic) signal += spectrum[bin];
    else noise += spectrum[bin];
  }
  return { frequencyHz, snr: signal / (noise + 1e-12) };
}

/** Of several candidate signals, pick the one with the cleanest spectrum. */
function pickCleanest(candidates) {
  let best = null;
  for (const signal of candidates) {
    const spectrum = powerSpectrum(signal);
    const { snr } = findSpectrumPeak(spectrum);
    if (!best || snr > best.snr) best = { signal, spectrum, snr };
  }
  return best;
}

/** Mix the newest spectrum into the previous one so random noise averages out. */
export function blendSpectra(previous, latest) {
  if (!previous) return Float64Array.from(latest);
  const blended = new Float64Array(latest.length);
  for (let bin = 0; bin < latest.length; bin++) {
    blended[bin] = SPECTRUM_BLEND.previous * previous[bin] + SPECTRUM_BLEND.latest * latest[bin];
  }
  return blended;
}

// ---------------------------------------------------------------------------
// Beat timing
// ---------------------------------------------------------------------------

/**
 * Time (seconds) of the most recent clear heartbeat peak in the waveform,
 * or null if none. The newest part of the waveform is ignored because the
 * filters are unreliable at the edge.
 */
export function findLastPeakTime(wave, startSec, frequencyHz) {
  const beatSamples = SAMPLE_RATE_HZ / frequencyHz;
  const minSpacing = Math.max(BEAT.minPeakSpacingSamples, Math.floor(BEAT.minPeakSpacing * beatSamples));

  let tallest = 0;
  for (const value of wave) tallest = Math.max(tallest, Math.abs(value));

  const searchEnd = wave.length - Math.floor(BEAT.peakEdgeIgnoreSec * SAMPLE_RATE_HZ) - 1;
  let lastPeak = -1;
  for (let k = 2; k < searchEnd; k++) {
    const isLocalMax = wave[k] > wave[k - 1] && wave[k] >= wave[k + 1];
    const isTallEnough = wave[k] > BEAT.minPeakHeight * tallest;
    if (!isLocalMax || !isTallEnough) continue;

    const farFromLastPeak = lastPeak < 0 || k - lastPeak >= minSpacing;
    if (farFromLastPeak || wave[k] > wave[lastPeak]) lastPeak = k;
  }
  return lastPeak < 0 ? null : startSec + lastPeak / SAMPLE_RATE_HZ;
}

// ---------------------------------------------------------------------------
// The whole pipeline
// ---------------------------------------------------------------------------

/**
 * Estimate heart rate from buffered colour samples.
 *
 * @param {{times:number[], red:number[], green:number[], blue:number[]}} samples
 * @param {object} options
 * @param {"face"|"finger"} options.mode
 * @param {number} options.minSeconds   Return null until this much data exists.
 * @param {Float64Array|null} options.previousSpectrum  Spectrum from the last call.
 * @returns {null | {bpm:number, snr:number, wave:Float64Array,
 *                   lastPeakTimeSec:number|null, spectrum:Float64Array}}
 */
export function estimateHeartRate(samples, { mode, minSeconds, previousSpectrum }) {
  const startSec = samples.times[0];
  const endSec = samples.times[samples.times.length - 1];
  const length = Math.floor((endSec - startSec) * SAMPLE_RATE_HZ);
  if (length < minSeconds * SAMPLE_RATE_HZ) return null;

  const channels = resampleUniform(samples, startSec, length);
  const candidates = mode === "finger" ? extractFingerPulses(channels) : [extractFacePulse(channels)];

  const best = pickCleanest(candidates);
  const spectrum = blendSpectra(previousSpectrum, best.spectrum);
  const peak = findSpectrumPeak(spectrum);

  // Fingertip: more blood absorbs more red light, so flip the wave to make beats point up.
  const wave = mode === "finger" ? negate(best.signal) : best.signal;

  return {
    bpm: peak.frequencyHz * 60,
    snr: peak.snr,
    wave,
    lastPeakTimeSec: findLastPeakTime(wave, startSec, peak.frequencyHz),
    spectrum,
  };
}
