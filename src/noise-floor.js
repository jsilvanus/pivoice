// Automatic noise floor for the Silero level gate. The operator samples the input during room silence;
// the floor is the chosen percentile of frame levels plus a margin, so the gate skips only frames that
// are clearly quieter than the room. Pure functions here; the capture tap lives in service.js.

/** Same frame as the Silero gate: 512 samples of 16-bit mono = 1024 bytes (32 ms at 16 kHz). */
export const FRAME_BYTES = 1024;

export const NOISE_FLOOR_DEFAULTS = Object.freeze({ seconds: 10, percentile: 95, marginDb: 6 });
export const NOISE_FLOOR_LIMITS = Object.freeze({
  seconds: [3, 120],
  percentile: [50, 100],
  marginDb: [0, 20],
  minFloorDbfs: -90,
  maxFloorDbfs: -40,
  // Above this the sample is more likely speech than room silence, so refuse to set a floor from it.
  speechGuardDbfs: -45,
  minFrames: 20, // about 0.6 s of audio
});

/** Validates a request body. Returns normalised options; throws RangeError with a readable message. */
export function parseNoiseFloorOptions(body = {}) {
  const allowed = new Set(['seconds', 'percentile', 'marginDb', 'dryRun']);
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) throw new RangeError(`unknown field: ${key}`);
  }
  const num = (key, fallback, [min, max]) => {
    const value = body[key] ?? fallback;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
      throw new RangeError(`${key} must be a number from ${min} to ${max}`);
    }
    return value;
  };
  if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') throw new RangeError('dryRun must be a boolean');
  return {
    seconds: num('seconds', NOISE_FLOOR_DEFAULTS.seconds, NOISE_FLOOR_LIMITS.seconds),
    percentile: num('percentile', NOISE_FLOOR_DEFAULTS.percentile, NOISE_FLOOR_LIMITS.percentile),
    marginDb: num('marginDb', NOISE_FLOOR_DEFAULTS.marginDb, NOISE_FLOOR_LIMITS.marginDb),
    dryRun: body.dryRun === true,
  };
}

/** Accumulates PCM from the capture tap and turns it into per-frame RMS levels in dBFS. */
export class FrameLevelSampler {
  #remainder = Buffer.alloc(0);
  #levels = [];

  push(pcm) {
    const data = this.#remainder.length ? Buffer.concat([this.#remainder, pcm]) : pcm;
    let offset = 0;
    for (; offset + FRAME_BYTES <= data.length; offset += FRAME_BYTES) {
      this.#levels.push(frameDbfs(data, offset));
    }
    this.#remainder = Buffer.from(data.subarray(offset));
  }

  get levels() { return this.#levels; }
}

/** RMS of one 512-sample frame in dBFS (digital silence = -120). */
export function frameDbfs(buffer, offset = 0) {
  let sumSquares = 0;
  for (let i = 0; i < FRAME_BYTES; i += 2) {
    const sample = buffer.readInt16LE(offset + i);
    sumSquares += sample * sample;
  }
  const rms = Math.sqrt(sumSquares / (FRAME_BYTES / 2));
  return rms <= 0 ? -120 : 20 * Math.log10(rms / 32768);
}

/** Nearest-rank percentile of a non-empty numeric array. */
export function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))];
}

export class NoiseFloorError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/**
 * Turns sampled frame levels into a floor. Throws NoiseFloorError when the sample is too short
 * or too loud to be room silence.
 */
export function summarizeNoiseFloor(levels, { percentile: p, marginDb }) {
  const L = NOISE_FLOOR_LIMITS;
  if (levels.length < L.minFrames) {
    throw new NoiseFloorError('too_few_frames', `only ${levels.length} frames captured; is capture running?`);
  }
  const noiseDbfs = percentile(levels, p);
  if (noiseDbfs > L.speechGuardDbfs) {
    throw new NoiseFloorError(
      'not_silence',
      `input is too loud to be room silence (P${p} ${noiseDbfs.toFixed(1)} dBFS, limit ${L.speechGuardDbfs}); sample again with nobody speaking`,
    );
  }
  const floorDbfs = Math.min(L.maxFloorDbfs, Math.max(L.minFloorDbfs, noiseDbfs + marginDb));
  return {
    frames: levels.length,
    percentile: p,
    marginDb,
    noiseDbfs: round1(noiseDbfs),
    meanDbfs: round1(levels.reduce((sum, v) => sum + v, 0) / levels.length),
    peakDbfs: round1(Math.max(...levels)),
    floorDbfs: round1(floorDbfs),
  };
}

const round1 = (value) => Math.round(value * 10) / 10;
