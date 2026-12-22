import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FeedbackDetector, parseFeedbackGuardSettings, analyseWindow, FEEDBACK_FFT_SIZE, feedbackDetectorStartsEnabled } from '../src/feedback-guard.js';

const RATE = 16000;
const N = FEEDBACK_FFT_SIZE;

function pcmFrom(samples) {
  const out = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32767))), i * 2);
  return out;
}

// Deterministic low-level noise so the band has a realistic median.
function noise(count, amp, seed = 7) {
  let s = seed;
  return Array.from({ length: count }, () => {
    s = (1664525 * s + 1013904223) >>> 0;
    return ((s / 0xffffffff) * 2 - 1) * amp;
  });
}

/** Tone whose amplitude follows `envelope(t)` (t in seconds). */
function toneWithEnvelope(freq, seconds, envelope) {
  const count = Math.round(seconds * RATE);
  return Array.from({ length: count }, (_, i) => {
    const t = i / RATE;
    return envelope(t) * Math.sin((2 * Math.PI * freq * i) / RATE);
  });
}

function feed(detector, samples, startMs = 0, chunk = 1024) {
  const reports = [];
  detector.on('feedback', (r) => reports.push(r));
  for (let i = 0; i < samples.length; i += chunk) {
    const at = startMs + Math.round((i / RATE) * 1000);
    detector.push(pcmFrom(samples.slice(i, i + chunk)), at);
  }
  return reports;
}

test('detector is off by default and does no work while off', () => {
  const d = new FeedbackDetector();
  const reports = feed(d, toneWithEnvelope(1200, 2, (t) => Math.min(1, t)).concat(noise(0, 0)));
  assert.equal(d.status.enabled, false);
  assert.equal(d.status.windowsSeen, 0);
  assert.equal(reports.length, 0);
});

test('a tone that starts quietly and keeps climbing on one frequency is reported', () => {
  const d = new FeedbackDetector({ enabled: true });
  const bed = noise(RATE * 2, 0.003);
  const howl = toneWithEnvelope(1250, 2, (t) => 0.02 * Math.exp(3 * t)); // grows about 26 dB per second
  const mix = bed.map((v, i) => v + howl[i]);
  const reports = feed(d, mix, 0);
  assert.ok(reports.length >= 1, 'expected at least one feedback report');
  assert.ok(Math.abs(reports[0].freqHz - 1250) <= 8, `freq ${reports[0].freqHz}`);
  assert.ok(reports[0].windows >= 3);
});

test('a steady tone (organ-like, no growth) is not reported', () => {
  const d = new FeedbackDetector({ enabled: true });
  const mix = noise(RATE * 3, 0.003).map((v, i) => v + 0.2 * Math.sin((2 * Math.PI * 440 * i) / RATE));
  assert.equal(feed(d, mix).length, 0);
});

test('speech-like broadband noise bursts are not reported', () => {
  const d = new FeedbackDetector({ enabled: true });
  const bursts = [];
  for (let b = 0; b < 8; b++) {
    const burst = noise(Math.round(0.2 * RATE), 0.2, 100 + b);
    bursts.push(...burst, ...new Array(Math.round(0.2 * RATE)).fill(0));
  }
  assert.equal(feed(d, bursts).length, 0);
});

test('silence never triggers, even with a faint tone', () => {
  const d = new FeedbackDetector({ enabled: true });
  const faint = toneWithEnvelope(1250, 2, (t) => 0.00001 * Math.exp(4 * t));
  assert.equal(feed(d, faint).length, 0);
});

test('hold-off stops repeat reports after a detection', () => {
  const d = new FeedbackDetector({ enabled: true, holdOffSeconds: 60 });
  const howl = toneWithEnvelope(1250, 4, (t) => 0.02 * Math.exp(3 * t));
  const first = feed(d, howl, 0);
  const again = feed(d, toneWithEnvelope(1250, 1, (t) => 0.02 * Math.exp(3 * t)), 4000);
  assert.ok(first.length >= 1);
  assert.equal(again.length, 0);
});

test('analyseWindow finds a pure tone at the right frequency', () => {
  const w = analyseWindow(Float64Array.from({ length: N }, (_, i) => 0.5 * Math.sin((2 * Math.PI * 1000 * i) / RATE)));
  assert.ok(Math.abs(w.peakHz - 1000) <= 4);
  assert.ok(w.prominenceDb > 30);
});

test('settings parser accepts known fields and rejects the rest', () => {
  assert.deepEqual(parseFeedbackGuardSettings({ enabled: true, growthDb: 8 }), { enabled: true, growthDb: 8 });
  assert.throws(() => parseFeedbackGuardSettings({ mode: 'mute' }), RangeError);
  assert.throws(() => parseFeedbackGuardSettings({ enabled: 'yes' }), RangeError);
  assert.throws(() => parseFeedbackGuardSettings({ windows: 1 }), RangeError);
});

test('detector start-up state comes only from PIVOICE_FEEDBACK_DETECTOR_START=on', () => {
  assert.equal(feedbackDetectorStartsEnabled({}), false);
  assert.equal(feedbackDetectorStartsEnabled({ PIVOICE_FEEDBACK_DETECTOR_START: 'off' }), false);
  assert.equal(feedbackDetectorStartsEnabled({ PIVOICE_FEEDBACK_DETECTOR_START: 'mute' }), false);
  assert.equal(feedbackDetectorStartsEnabled({ PIVOICE_FEEDBACK_DETECTOR_START: 'on' }), true);
  assert.equal(new FeedbackDetector({ enabled: feedbackDetectorStartsEnabled({}) }).status.enabled, false);
  assert.equal(new FeedbackDetector({ enabled: feedbackDetectorStartsEnabled({ PIVOICE_FEEDBACK_DETECTOR_START: 'on' }) }).status.enabled, true);
});
