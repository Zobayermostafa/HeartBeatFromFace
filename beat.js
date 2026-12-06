/**
 * Beat feedback: vibration, a beep, and a visual pulse, fired in time with the
 * detected heartbeat.
 *
 * The app tells us when a real beat happened (`referenceSec`) and how fast
 * they are coming (`bpm`). We then predict the following beats and fire at
 * each one, and the app re-aligns us about once a second.
 */
import { BEAT } from "./config.js";

export class BeatFeedback {
  #view;
  #now;
  #timerId = null;
  #referenceSec = 0;
  #periodSec = 0;
  #audioContext = null;

  /**
   * @param {object} view  needs: vibrateOn, beepOn, hapticLabel, flashBeat()
   * @param {() => number} [now]  clock in seconds (injectable for tests)
   */
  constructor(view, now = () => performance.now() / 1000) {
    this.#view = view;
    this.#now = now;
  }

  /** Browsers only allow sound after a tap, so call this from a click handler. */
  enableAudio() {
    try {
      if (!this.#audioContext) {
        const AudioContextClass = window.AudioContext || window.webkitAudioContext;
        this.#audioContext = new AudioContextClass();
      }
      if (this.#audioContext.state === "suspended") this.#audioContext.resume();
    } catch {
      // Audio unavailable: the beep option just stays silent.
    }
  }

  /**
   * Re-align to the latest measurement.
   * @param {number|null} referenceSec  time of a recent real beat (kept from before if null)
   * @param {number|null} bpm           current heart rate
   * @param {boolean} isClear           only fire while the reading is clear
   */
  sync({ referenceSec, bpm, isClear }) {
    if (referenceSec) this.#referenceSec = referenceSec;
    this.#periodSec = bpm ? 60 / bpm : 0;

    if (isClear) this.#scheduleNext();
    else this.cancel();
  }

  cancel() {
    clearTimeout(this.#timerId);
    this.#timerId = null;
  }

  /** Beats fall at referenceSec + n * period. Wait for the next one. */
  #scheduleNext() {
    this.cancel();
    if (!this.#periodSec || !this.#referenceSec) return;

    const nowSec = this.#now();
    const beatNumber = Math.ceil((nowSec - this.#referenceSec) / this.#periodSec + BEAT.scheduleLookahead);
    const nextBeatSec = this.#referenceSec + beatNumber * this.#periodSec;
    const delayMs = Math.max(0, (nextBeatSec - nowSec) * 1000);

    this.#timerId = setTimeout(() => {
      this.#fire();
      this.#scheduleNext();
    }, delayMs);
  }

  #fire() {
    if (this.#view.vibrateOn) this.#vibrate();
    if (this.#view.beepOn) this.#beep();
    this.#view.flashBeat();
  }

  #vibrate() {
    if (navigator.vibrate) {
      navigator.vibrate(BEAT.vibrateMs);
      return;
    }
    // iPhone Safari has no vibrate API. Clicking a hidden "switch" checkbox
    // gives a haptic tick on iOS 17.4+ (best effort, may stay silent).
    try {
      this.#view.hapticLabel.click();
    } catch {
      // Unsupported: ignore.
    }
  }

  #beep() {
    const audio = this.#audioContext;
    if (!audio) return;

    const oscillator = audio.createOscillator();
    const gain = audio.createGain();
    const t = audio.currentTime;

    oscillator.frequency.value = BEAT.beepHz;
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(BEAT.beepPeakGain, t + BEAT.beepAttackSec);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + BEAT.beepDecaySec);

    oscillator.connect(gain);
    gain.connect(audio.destination);
    oscillator.start(t);
    oscillator.stop(t + BEAT.beepStopSec);
  }
}
