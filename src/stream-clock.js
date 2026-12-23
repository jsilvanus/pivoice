/**
 * Capture time of the PCM that the capture process emits.
 *
 * The stream has no clock of its own: the first chunk is stamped with the time it arrived, and
 * every later sample is that base plus its position in the stream. A sound card's sample clock
 * is not exactly the host clock (tens of ppm), so the base is corrected slowly: once per window
 * of stream time, the median lag between arrival and stamp is compared with the first window's
 * lag and the base moves by the difference. The median keeps one late read (event-loop stall,
 * a burst out of the pipe) from moving it; a window's median shifts it by only a few ms at
 * typical drift, so stamps stay within tens of ms of the host clock over hours.
 */
export class StreamClock {
  #now;
  #windowMs;
  #base = null;
  #lagBaseline = null;
  #windowStartMs = null;
  #lags = [];

  constructor({ now = Date.now, windowMs = 60_000 } = {}) {
    this.#now = now;
    this.#windowMs = windowMs;
  }

  /** Stamp (epoch ms) of the sample at `offsetMs` into the stream. Call in stream order, once per chunk. */
  stamp(offsetMs) {
    const now = this.#now();
    if (this.#base === null) this.#base = now;
    if (this.#windowStartMs === null) this.#windowStartMs = offsetMs;
    this.#lags.push(now - (this.#base + offsetMs));
    if (offsetMs - this.#windowStartMs >= this.#windowMs) this.#closeWindow(offsetMs);
    return Math.round(this.#base + offsetMs);
  }

  /** Stamp without drift tracking (for a second stream that shares the base). */
  at(offsetMs) {
    if (this.#base === null) this.#base = this.#now();
    return Math.round(this.#base + offsetMs);
  }

  #closeWindow(offsetMs) {
    const sorted = this.#lags.slice().sort((a, b) => a - b);
    const median = sorted[sorted.length >> 1];
    if (this.#lagBaseline === null) this.#lagBaseline = median;
    else this.#base += median - this.#lagBaseline;
    this.#lags = [];
    this.#windowStartMs = offsetMs;
  }
}
