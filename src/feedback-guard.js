// PA feedback detector. Pure JS, no native deps. Looks for a narrowband tone that appears with a sharp
// rise and then stays on one frequency for several analysis windows. Feedback behaves that way; speech,
// choir, organ and test tones do not, because they do not start from nothing and climb in one spot.
// The detector only reports. Whatever acts on a report (alert, mute) lives in pisound behind its gate.

import { EventEmitter } from 'node:events';

export const FEEDBACK_SAMPLE_RATE = 16000;
export const FEEDBACK_FFT_SIZE = 4096; // 256 ms per window, 3.9 Hz bins
export const FEEDBACK_DEFAULTS = Object.freeze({
  enabled: false,
  prominenceDb: 18, // peak above the median level of the 200 Hz to 6 kHz band
  growthDb: 6, // rise over the previous window that starts a run
  windows: 3, // consecutive stable windows needed to report (about 0.8 s)
  minLevelDbfs: -50, // window RMS floor; silence can never trigger
  holdOffSeconds: 30, // after a report, stay quiet for this long
});
export const FEEDBACK_LIMITS = Object.freeze({
  prominenceDb: [6, 40],
  growthDb: [1, 30],
  windows: [2, 10],
  minLevelDbfs: [-80, -20],
  holdOffSeconds: [1, 600],
});

const N = FEEDBACK_FFT_SIZE;
const BIN_HZ = FEEDBACK_SAMPLE_RATE / N;
const LO_BIN = Math.ceil(200 / BIN_HZ);
const HI_BIN = Math.floor(6000 / BIN_HZ);
const STABLE_BINS = 6; // about 23 Hz at 200 Hz, about 90 Hz at 6 kHz: keeps a howl that drifts a little
const WINDOW = Float64Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1)));
const COS = Float64Array.from({ length: N / 2 }, (_, i) => Math.cos((2 * Math.PI * i) / N));
const SIN = Float64Array.from({ length: N / 2 }, (_, i) => -Math.sin((2 * Math.PI * i) / N));
const REV = new Uint32Array(N);
for (let i = 0, bits = Math.log2(N); i < N; i++) {
  let r = 0;
  for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
  REV[i] = r;
}

/** In-place iterative radix-2 FFT on re/im (length N). */
function fft(re, im) {
  for (let i = 0; i < N; i++) {
    const j = REV[i];
    if (j > i) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let size = 2; size <= N; size <<= 1) {
    const half = size >> 1;
    const step = N / size;
    for (let start = 0; start < N; start += size) {
      for (let k = 0; k < half; k++) {
        const wr = COS[k * step];
        const wi = SIN[k * step];
        const a = start + k;
        const b = a + half;
        const tr = re[b] * wr - im[b] * wi;
        const ti = re[b] * wi + im[b] * wr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
      }
    }
  }
}

/** Analyses one window of N float samples (-1..1). Returns the per-bin dB spectrum and levels. */
export function analyseWindow(samples) {
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  let sumSq = 0;
  for (let i = 0; i < N; i++) {
    re[i] = samples[i] * WINDOW[i];
    sumSq += samples[i] * samples[i];
  }
  fft(re, im);
  const db = new Float32Array(N / 2 + 1);
  for (let k = 0; k <= N / 2; k++) db[k] = 10 * Math.log10(re[k] * re[k] + im[k] * im[k] + 1e-12);
  const band = Array.from(db.subarray(LO_BIN, HI_BIN + 1)).sort((a, b) => a - b);
  const medianDb = band[band.length >> 1];
  let peakBin = LO_BIN;
  for (let k = LO_BIN; k <= HI_BIN; k++) if (db[k] > db[peakBin]) peakBin = k;
  const rms = Math.sqrt(sumSq / N);
  return {
    db,
    peakBin,
    peakHz: Math.round(peakBin * BIN_HZ),
    peakDb: db[peakBin],
    medianDb,
    prominenceDb: db[peakBin] - medianDb,
    levelDbfs: rms <= 0 ? -120 : 20 * Math.log10(rms),
  };
}

/**
 * Start-up state of the detector, from PIVOICE_FEEDBACK_DETECTOR_START. Only the exact value 'on' starts it.
 * Anything else (including unset) starts it off. The detector only reports; mute stays in pisound.
 */
export function feedbackDetectorStartsEnabled(env = process.env) {
  return env.PIVOICE_FEEDBACK_DETECTOR_START === 'on';
}

export function parseFeedbackGuardSettings(body = {}) {
  const allowed = new Set(['enabled', 'prominenceDb', 'growthDb', 'windows', 'minLevelDbfs', 'holdOffSeconds']);
  for (const key of Object.keys(body)) if (!allowed.has(key)) throw new RangeError(`unknown field: ${key}`);
  const out = {};
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') throw new RangeError('enabled must be true or false');
    out.enabled = body.enabled;
  }
  for (const [key, [min, max]] of Object.entries(FEEDBACK_LIMITS)) {
    if (body[key] === undefined) continue;
    const v = body[key];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) throw new RangeError(`${key} must be a number from ${min} to ${max}`);
    out[key] = v;
  }
  return out;
}

/**
 * Streaming detector. Feed 16 kHz mono PCM16 LE. Emits 'feedback' with { freqHz, levelDbfs,
 * prominenceDb, growthDb, windows, at } when a run is confirmed. Does no work while disabled.
 */
export class FeedbackDetector extends EventEmitter {
  #settings;
  #buf = new Float64Array(N);
  #fill = 0;
  #pending = null; // odd byte left over between pushes
  #prev = null; // previous analysed window
  #run = null; // { bin, count, freqHz }
  #holdUntil = 0;
  #last = null; // last confirmed report
  #windowsSeen = 0;

  constructor(settings = {}) {
    super();
    this.#settings = { ...FEEDBACK_DEFAULTS, ...settings };
  }

  get settings() { return { ...this.#settings }; }

  configure(patch) {
    this.#settings = { ...this.#settings, ...patch };
    this.#resetRun();
    return this.settings;
  }

  get status() {
    return {
      enabled: this.#settings.enabled,
      settings: this.settings,
      windowsSeen: this.#windowsSeen,
      inRun: this.#run ? { freqHz: this.#run.freqHz, count: this.#run.count } : null,
      holdOffActive: Date.now() < this.#holdUntil,
      lastReport: this.#last,
    };
  }

  #resetRun() {
    this.#run = null;
    this.#prev = null;
    this.#fill = 0;
    this.#pending = null;
  }

  push(pcm, atMs = Date.now()) {
    if (!this.#settings.enabled) return;
    let data = pcm;
    if (this.#pending) {
      data = Buffer.concat([this.#pending, pcm]);
      this.#pending = null;
    }
    const even = data.length - (data.length % 2);
    if (even < data.length) this.#pending = Buffer.from(data.subarray(even));
    for (let i = 0; i < even; i += 2) {
      this.#buf[this.#fill++] = data.readInt16LE(i) / 32768;
      if (this.#fill === N) {
        this.#fill = 0;
        this.#onWindow(atMs);
      }
    }
  }

  #onWindow(atMs) {
    const w = analyseWindow(this.#buf);
    this.#windowsSeen++;
    const s = this.#settings;
    const current = { bin: w.peakBin, db: w.peakDb };
    let growthDb = null;
    if (this.#prev) {
      let prevNear = -Infinity;
      for (let k = Math.max(0, w.peakBin - STABLE_BINS); k <= Math.min(N / 2, w.peakBin + STABLE_BINS); k++) {
        if (this.#prev.db[k] > prevNear) prevNear = this.#prev.db[k];
      }
      growthDb = w.peakDb - prevNear;
    }
    this.#prev = { db: w.db };
    const qualifies = w.levelDbfs >= s.minLevelDbfs && w.prominenceDb >= s.prominenceDb;
    if (!qualifies) {
      this.#run = null;
      return;
    }
    if (this.#run && Math.abs(current.bin - this.#run.bin) <= STABLE_BINS) {
      // A run keeps going on the same frequency, growth no longer needed (a howl can saturate).
      this.#run.bin = current.bin;
      this.#run.freqHz = w.peakHz;
      this.#run.count++;
      this.#run.lastLevel = w.levelDbfs;
      this.#run.lastProminence = w.prominenceDb;
    } else if (growthDb !== null && growthDb >= s.growthDb) {
      this.#run = { bin: current.bin, freqHz: w.peakHz, count: 1, lastLevel: w.levelDbfs, lastProminence: w.prominenceDb, growthDb };
    } else {
      this.#run = null;
      return;
    }
    if (this.#run.count >= s.windows && atMs >= this.#holdUntil) {
      const report = {
        freqHz: this.#run.freqHz,
        levelDbfs: Number(this.#run.lastLevel.toFixed(1)),
        prominenceDb: Number(this.#run.lastProminence.toFixed(1)),
        growthDb: Number(this.#run.growthDb.toFixed(1)),
        windows: this.#run.count,
        at: atMs,
      };
      this.#holdUntil = atMs + s.holdOffSeconds * 1000;
      this.#last = report;
      this.#run = null;
      this.emit('feedback', report);
    }
  }
}
