import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FRAME_BYTES, FrameLevelSampler, NoiseFloorError, frameDbfs, parseNoiseFloorOptions, percentile, summarizeNoiseFloor,
} from '../src/noise-floor.js';
import { SileroVad } from '../src/silero-vad.js';
import { PiVoiceService } from '../src/service.js';
import { fakeSpawn, tempStore } from './helpers.js';

const frame = (amplitude) => {
  const b = Buffer.alloc(FRAME_BYTES);
  for (let i = 0; i < FRAME_BYTES / 2; i++) b.writeInt16LE(i % 2 ? amplitude : -amplitude, i * 2);
  return b;
};
const dbOf = (amplitude) => 20 * Math.log10(amplitude / 32768);

test('parseNoiseFloorOptions applies defaults and rejects bad input', () => {
  assert.deepEqual(parseNoiseFloorOptions(), { seconds: 10, percentile: 95, marginDb: 6, dryRun: false });
  assert.deepEqual(parseNoiseFloorOptions({ seconds: 5, dryRun: true }), { seconds: 5, percentile: 95, marginDb: 6, dryRun: true });
  assert.throws(() => parseNoiseFloorOptions({ seconds: 1 }), /seconds must be a number from 3 to 120/);
  assert.throws(() => parseNoiseFloorOptions({ marginDb: 'x' }), /marginDb/);
  assert.throws(() => parseNoiseFloorOptions({ dryRun: 'yes' }), /dryRun must be a boolean/);
  assert.throws(() => parseNoiseFloorOptions({ floor: -70 }), /unknown field: floor/);
});

test('frameDbfs measures a constant-amplitude frame and digital silence', () => {
  assert.ok(Math.abs(frameDbfs(frame(5)) - dbOf(5)) < 0.01);
  assert.equal(frameDbfs(Buffer.alloc(FRAME_BYTES)), -120);
});

test('FrameLevelSampler keeps a partial frame until the next chunk completes it', () => {
  const sampler = new FrameLevelSampler();
  const bytes = Buffer.concat([frame(5), frame(5), frame(5)]);
  sampler.push(bytes.subarray(0, 1500));
  assert.equal(sampler.levels.length, 1);
  sampler.push(bytes.subarray(1500));
  assert.equal(sampler.levels.length, 3);
});

test('percentile uses nearest rank', () => {
  assert.equal(percentile([1, 2, 3, 4, 5], 50), 3);
  assert.equal(percentile([1, 2, 3, 4, 5], 100), 5);
  assert.equal(percentile([1, 2, 3, 4, 5], 95), 5);
});

test('room silence at about -81 dBFS gives a floor 6 dB above it (about -75, the current setting)', () => {
  const levels = Array(400).fill(dbOf(3)); // about -80.8 dBFS
  const s = summarizeNoiseFloor(levels, { percentile: 95, marginDb: 6 });
  assert.equal(s.frames, 400);
  assert.equal(s.noiseDbfs, -80.8);
  assert.equal(s.floorDbfs, -74.8);
});

test('the floor is clamped to a safe range', () => {
  const quiet = summarizeNoiseFloor(Array(100).fill(-120), { percentile: 95, marginDb: 0 });
  assert.equal(quiet.floorDbfs, -90);
  const loud = summarizeNoiseFloor(Array(100).fill(-50), { percentile: 95, marginDb: 20 });
  assert.equal(loud.floorDbfs, -40);
});

test('speech in the sample is refused, as is a sample that is too short', () => {
  const speech = Array(200).fill(-10);
  assert.throws(() => summarizeNoiseFloor(speech, { percentile: 95, marginDb: 6 }), (err) => err instanceof NoiseFloorError && err.code === 'not_silence');
  assert.throws(() => summarizeNoiseFloor(Array(5).fill(-80), { percentile: 95, marginDb: 6 }), (err) => err.code === 'too_few_frames');
});

test('SileroVad floor can be changed at runtime and turned off', () => {
  const vad = new SileroVad({ floorDbfs: -60, runtime: { Tensor: class {} }, session: { run: async () => ({}) } });
  assert.equal(vad.floorDbfs, -60);
  assert.equal(vad.setFloorDbfs(-72), -72);
  assert.equal(vad.floorDbfs, -72);
  assert.equal(vad.setFloorDbfs(null), null);
  assert.equal(vad.floorDbfs, null);
  assert.throws(() => vad.setFloorDbfs(0), RangeError);
  assert.throws(() => vad.setFloorDbfs('loud'), RangeError);
});

test('service samples the live input, reports a dry run, and applies the floor when asked', async () => {
  const { store } = await tempStore({ capture: { mode: 'alsa' } });
  const spawn = fakeSpawn();
  const service = new PiVoiceService({ store, spawn, now: () => 0 });
  try {
    await assert.rejects(() => service.sampleNoiseFloor({ seconds: 3, percentile: 95, marginDb: 6, dryRun: true }), { code: 'capture_not_running' });
    service.startCapture();
    const ffmpeg = spawn.children[0];
    let feeding = true;
    const feeder = (async () => {
      while (feeding) {
        ffmpeg.stdout.write(Buffer.concat([frame(3), frame(3)]));
        await new Promise((r) => setTimeout(r, 20));
      }
    })();
    const dry = await service.sampleNoiseFloor({ seconds: 3, percentile: 95, marginDb: 6, dryRun: true });
    assert.equal(dry.applied, false);
    assert.equal(dry.dryRun, true);
    assert.ok(dry.frames >= 20, `frames ${dry.frames}`);
    assert.ok(Math.abs(dry.floorDbfs - (dbOf(3) + 6)) < 0.2, `floor ${dry.floorDbfs}`);
    const applied = await service.sampleNoiseFloor({ seconds: 3, percentile: 95, marginDb: 6, dryRun: false });
    assert.equal(applied.applied, true);
    assert.equal(applied.previousFloorDbfs, -60);
    assert.equal(applied.envValue, `PIVOICE_VAD_FLOOR_DBFS=${applied.floorDbfs}`);
    feeding = false;
    await feeder;
  } finally {
    service.stop();
  }
});

test('POST /api/v1/vad/noise-floor validates the body and needs a bearer token', async () => {
  const { createServer } = await import('../src/server.js');
  const { store } = await tempStore({ capture: { mode: 'alsa' } });
  const service = new PiVoiceService({ store, spawn: fakeSpawn(), now: () => 0 });
  const server = createServer({ service, store, token: 'tok' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const unauth = await fetch(`${base}/api/v1/vad/noise-floor`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(unauth.status, 401);
    const bad = await fetch(`${base}/api/v1/vad/noise-floor`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer tok' }, body: JSON.stringify({ seconds: 1 }),
    });
    assert.equal(bad.status, 400);
    const notRunning = await fetch(`${base}/api/v1/vad/noise-floor`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer tok' }, body: JSON.stringify({ seconds: 3 }),
    });
    assert.equal(notRunning.status, 409);
    assert.equal((await notRunning.json()).error.code, 'capture_not_running');
  } finally {
    service.stop();
    server.close();
  }
});
