/**
 * Timing log: one JSON record per caption-chain event, written as a `timing {...}` line and kept in a ring.
 * Off by default (PIVOICE_TIMING_LOG=1 starts it on). Switched at runtime (PUT /api/v1/logging); it switches
 * itself off after a TTL. Records never hold transcript text: only its length and an 8-hex sha1.
 */

import { createHash } from 'node:crypto';

export const TIMING_DEFAULT_TTL_MINUTES = 240;
export const TIMING_MIN_TTL_MINUTES = 1;
export const TIMING_MAX_TTL_MINUTES = 1440;
const RING_SIZE = 1000;
const MAX_PER_SECOND = 10;
const MAX_RECORD_BYTES = 1024;

export function validTtlMinutes(value) {
  if (typeof value !== 'number' || !Number.isInteger(value)) return null;
  if (value < TIMING_MIN_TTL_MINUTES || value > TIMING_MAX_TTL_MINUTES) return null;
  return value;
}

export function textHash(text) {
  return createHash('sha1').update(String(text), 'utf8').digest('hex').slice(0, 8);
}

export class TimingLog {
  #app;
  #timing = false;
  #untilMs = null;
  #ttlMinutes = TIMING_DEFAULT_TTL_MINUTES;
  #dropped = 0;
  #records = 0;
  #ring = [];
  #windowSecond = 0;
  #windowCount = 0;
  #now;
  #write;

  /**
   * @param {object} options
   * @param {string} options.app
   * @param {boolean} [options.enabled] startup state (from env)
   * @param {() => number} [options.now]
   * @param {(line: string) => void} [options.write]
   */
  constructor({ app, enabled = false, now = Date.now, write = (line) => console.log(line) }) {
    this.#app = app;
    this.#now = now;
    this.#write = write;
    if (enabled) this.setState({ timing: true });
  }

  /** True while records are kept. Switches itself off when the TTL has passed. */
  isOn() {
    if (this.#timing && this.#untilMs !== null && this.#now() >= this.#untilMs) {
      this.#timing = false;
      this.#untilMs = null;
      this.#write(`timing log turned off (ttl) app=${this.#app}`);
    }
    return this.#timing;
  }

  setState({ timing, ttlMinutes }) {
    if (timing) {
      if (ttlMinutes !== undefined) this.#ttlMinutes = ttlMinutes;
      this.#timing = true;
      this.#untilMs = this.#now() + this.#ttlMinutes * 60_000;
      this.#write(`timing log on app=${this.#app} ttl=${this.#ttlMinutes}min`);
    } else {
      if (this.#timing) this.#write(`timing log off app=${this.#app}`);
      this.#timing = false;
      this.#untilMs = null;
    }
    return this.state();
  }

  state() {
    this.isOn();
    return {
      timing: this.#timing,
      until: this.#untilMs === null ? null : new Date(this.#untilMs).toISOString(),
      dropped: this.#dropped,
      records: this.#records,
    };
  }

  /** Writes one record when timing is on and the rate cap allows it. Never pass caption text in `fields`. */
  record(stage, fields = {}) {
    if (!this.isOn()) return;
    const at = this.#now();
    const second = Math.floor(at / 1000);
    if (second !== this.#windowSecond) {
      this.#windowSecond = second;
      this.#windowCount = 0;
    }
    if (this.#windowCount >= MAX_PER_SECOND) {
      this.#dropped++;
      return;
    }
    this.#windowCount++;
    let record = { app: this.#app, stage, at, ...fields };
    let line = `timing ${JSON.stringify(record)}`;
    if (line.length > MAX_RECORD_BYTES) {
      record = { app: this.#app, stage, at, truncated: true };
      line = `timing ${JSON.stringify(record)}`;
    }
    this.#records++;
    this.#ring.push(record);
    if (this.#ring.length > RING_SIZE) this.#ring.shift();
    this.#write(line);
  }

  /** Records at or after `since` (epoch ms), oldest first; the newest `limit` of them. */
  records({ since = 0, limit = 200 } = {}) {
    const n = Math.min(Math.max(limit, 1), RING_SIZE);
    const matching = this.#ring.filter((r) => r.at >= since);
    return matching.slice(Math.max(0, matching.length - n));
  }
}
