/**
 * Camera access: opening the front or rear camera, choosing and pinning a
 * rear lens, switching the flash on, and freezing auto-exposure.
 */
import { VIDEO_CONSTRAINTS, LENS_STORAGE_KEY } from "./config.js";

const getStream = (video) => navigator.mediaDevices.getUserMedia({ video, audio: false });

const stopTracks = (stream) => stream.getTracks().forEach((track) => track.stop());

/** Read from localStorage; returns null if storage is blocked. */
function readSavedLensId() {
  try {
    return localStorage.getItem(LENS_STORAGE_KEY);
  } catch {
    return null;
  }
}

function saveLensId(deviceId) {
  try {
    localStorage.setItem(LENS_STORAGE_KEY, deviceId);
  } catch {
    // Storage blocked: the choice just won't be remembered.
  }
}

export class Camera {
  /** @param {HTMLVideoElement} video */
  constructor(video) {
    this.video = video;
    this.stream = null;
    this.rearLenses = [];
    this.lensIndex = 0;
  }

  /** Start the front ("face") or rear ("finger") camera and play it into the video element. */
  async open(mode) {
    this.stop();
    const stream = mode === "finger" ? await this.#openRearLens() : await getStream(VIDEO_CONSTRAINTS.face);
    this.stream = stream;
    this.video.srcObject = stream;
    await this.video.play();
  }

  stop() {
    if (this.stream) stopTracks(this.stream);
    this.stream = null;
    this.video.srcObject = null;
  }

  get videoSize() {
    return { width: this.video.videoWidth, height: this.video.videoHeight };
  }

  // -------------------------------------------------------------------------
  // Rear lenses
  // -------------------------------------------------------------------------

  /** Human-readable name of the selected lens, e.g. "Back Camera (1 of 3)". */
  get lensLabel() {
    if (this.rearLenses.length === 0) return "Rear camera";
    const lens = this.rearLenses[this.lensIndex];
    return `${lens.label || "Camera"} (${this.lensIndex + 1} of ${this.rearLenses.length})`;
  }

  /** Move to the next rear lens and remember it. Returns false if there is only the default camera. */
  selectNextLens() {
    if (this.rearLenses.length === 0) return false;
    this.lensIndex = (this.lensIndex + 1) % this.rearLenses.length;
    saveLensId(this.rearLenses[this.lensIndex].deviceId);
    return true;
  }

  /**
   * Open the rear camera, then pin one specific physical lens. Without pinning,
   * iPhones may silently swap lenses when a finger gets close to the camera.
   */
  async #openRearLens() {
    const rear = VIDEO_CONSTRAINTS.finger;
    let stream = await getStream({ facingMode: { ideal: "environment" }, ...rear });

    // Lens names are only visible after camera permission has been granted
    await this.#discoverRearLenses();
    const wanted = this.rearLenses[this.lensIndex];
    const currentId = stream.getVideoTracks()[0].getSettings().deviceId;
    if (wanted && wanted.deviceId !== currentId) {
      stopTracks(stream);
      stream = await getStream({ deviceId: { exact: wanted.deviceId }, ...rear });
    }
    return stream;
  }

  /**
   * List single rear lenses. The combined "Dual"/"Triple" cameras are skipped
   * because those are the ones that switch lenses automatically.
   */
  async #discoverRearLenses() {
    if (this.rearLenses.length > 0) return;

    const devices = await navigator.mediaDevices.enumerateDevices();
    this.rearLenses = devices.filter(
      (device) =>
        device.kind === "videoinput" &&
        /back|rear|environment/i.test(device.label) &&
        !/dual|triple/i.test(device.label)
    );

    // Prefer the lens the user chose last time, else the plain main "Back Camera"
    const savedId = readSavedLensId();
    let index = this.rearLenses.findIndex((device) => device.deviceId === savedId);
    if (index < 0) index = this.rearLenses.findIndex((device) => /^back camera$/i.test(device.label.trim()));
    this.lensIndex = Math.max(0, index);
  }

  // -------------------------------------------------------------------------
  // Flash and exposure
  // -------------------------------------------------------------------------

  get #track() {
    return this.stream && this.stream.getVideoTracks()[0];
  }

  /** Turn the flash on, if the device allows it (Android Chrome does; iPhone Safari does not). */
  async enableTorch() {
    try {
      const track = this.#track;
      const capabilities = track.getCapabilities ? track.getCapabilities() : {};
      if (capabilities.torch) await track.applyConstraints({ advanced: [{ torch: true }] });
    } catch {
      // No flash control available: carry on without it.
    }
  }

  /**
   * Freeze exposure and white balance so the camera's auto-adjust doesn't wipe
   * out the tiny pulse signal. Only done when the device reports its current values.
   * @returns {Promise<boolean>} true if anything was locked
   */
  async lockExposure() {
    try {
      const track = this.#track;
      if (!track || !track.getCapabilities) return false;

      const capabilities = track.getCapabilities();
      const settings = track.getSettings();
      const lock = {};

      if (capabilities.exposureMode?.includes("manual") && settings.exposureTime) {
        lock.exposureMode = "manual";
        lock.exposureTime = settings.exposureTime;
      }
      if (capabilities.whiteBalanceMode?.includes("manual") && settings.colorTemperature) {
        lock.whiteBalanceMode = "manual";
        lock.colorTemperature = settings.colorTemperature;
      }

      if (Object.keys(lock).length === 0) return false;
      await track.applyConstraints({ advanced: [lock] });
      return true;
    } catch {
      return false; // Not supported on this device.
    }
  }
}
