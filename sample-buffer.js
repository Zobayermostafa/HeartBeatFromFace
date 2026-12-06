/**
 * Rolling buffer of average skin colour per camera frame.
 * Holds only the most recent `windowSec` seconds.
 */
export class SampleBuffer {
  constructor() {
    this.clear();
  }

  clear() {
    this.times = [];
    this.red = [];
    this.green = [];
    this.blue = [];
  }

  get length() {
    return this.times.length;
  }

  get lastTimeSec() {
    return this.times[this.times.length - 1];
  }

  /** Seconds between the oldest and newest sample (0 if fewer than two). */
  get spanSec() {
    return this.times.length > 1 ? this.lastTimeSec - this.times[0] : 0;
  }

  /** The arrays in the shape dsp.js expects. */
  get samples() {
    return { times: this.times, red: this.red, green: this.green, blue: this.blue };
  }

  /** Add a sample, then drop anything older than `windowSec`. */
  push(timeSec, [red, green, blue], windowSec) {
    this.times.push(timeSec);
    this.red.push(red);
    this.green.push(green);
    this.blue.push(blue);

    while (this.times.length > 0 && timeSec - this.times[0] > windowSec) {
      this.times.shift();
      this.red.shift();
      this.green.shift();
      this.blue.shift();
    }
  }
}
