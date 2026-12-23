import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AuditorLiveClient } from '../src/auditor-live.js';
import { StreamClock } from '../src/stream-clock.js';

const pcm = (ms) => Buffer.alloc(Math.round(ms * 32));

function fakeAuditor({ holdAudio = null } = {}) {
  const posts = [];
  const fetchFn = async (url, init = {}) => {
    if (init.method === 'POST' && url.endsWith('/v1/live')) {
      return new Response(JSON.stringify({ id: 'live-1' }), { status: 202 });
    }
    if (init.method === 'POST' && url.endsWith('/audio')) {
      posts.push({ stamp: init.headers['x-capture-ms'] ?? null, bytes: init.body.length });
      if (holdAudio && posts.length === 1) await holdAudio;
      return new Response(JSON.stringify({ accepted_bytes: init.body.length }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  };
  return { posts, fetchFn };
}

test('pre-roll covers the start: pushed audio is cut where the pre-roll ends and carries capture times', async () => {
  const { posts, fetchFn } = fakeAuditor();
  const client = new AuditorLiveClient({ url: 'http://auditor:8090', inputMode: 'push', captureStamps: true, fetchFn });
  await client.start({ preRollPcm: pcm(300), preRollStartMs: 1000 }); // covers 1000..1300
  client.pushPcm(pcm(100), 1200); // entirely inside the pre-roll: dropped
  client.pushPcm(pcm(100), 1290); // 10 ms overlap: cut to 1300..1390
  client.pushPcm(pcm(100), 1400); // 10 ms gap after 1390
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(posts.map((p) => p.stamp), ['1300', '1400']);
  assert.deepEqual(posts.map((p) => p.bytes), [Math.round(90 * 32), 100 * 32]);
  await client.stop();
});

test('audio that arrives while the start request is in flight is sent after the session exists', async () => {
  const { posts, fetchFn } = fakeAuditor();
  const client = new AuditorLiveClient({ url: 'http://auditor:8090', inputMode: 'push', captureStamps: true, fetchFn });
  const starting = client.start({});
  client.pushPcm(pcm(100), 5000);
  await starting;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(posts.map((p) => p.stamp), ['5000']);
  await client.stop();
});

test('a stalled upload is joined into one contiguous POST and keeps its capture time', async () => {
  let release;
  const hold = new Promise((resolve) => { release = resolve; });
  const { posts, fetchFn } = fakeAuditor({ holdAudio: hold });
  const client = new AuditorLiveClient({ url: 'http://auditor:8090', inputMode: 'push', captureStamps: true, fetchFn });
  await client.start({});
  client.pushPcm(pcm(100), 2000); // POST 1 stalls on this
  client.pushPcm(pcm(100), 2100);
  client.pushPcm(pcm(100), 2200);
  await new Promise((resolve) => setTimeout(resolve, 10));
  release();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(posts.map((p) => p.stamp), ['2000', '2100']);
  assert.deepEqual(posts.map((p) => p.bytes), [100 * 32, 200 * 32]);
  await client.stop();
});

test('with captureStamps off nothing is cut and no capture header is sent (old behaviour)', async () => {
  const { posts, fetchFn } = fakeAuditor();
  const client = new AuditorLiveClient({ url: 'http://auditor:8090', inputMode: 'push', captureStamps: false, fetchFn });
  await client.start({ preRollPcm: pcm(300), preRollStartMs: 1000 });
  client.pushPcm(pcm(100), 1200);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(posts.map((p) => p.stamp), [null]);
  assert.equal(posts[0].bytes, 100 * 32);
  await client.stop();
});

test('stream clock stays within 0.3 s over two hours at 100 ppm, with late reads', () => {
  const PPM = 100;
  const T0 = 1_800_000_000_000; // epoch ms
  let offsetMs = 0;
  let arrival = 0;
  const clock = new StreamClock({ now: () => arrival });
  let worst = 0;
  const chunkMs = 100;
  for (let i = 0; i < (2 * 3600 * 1000) / chunkMs; i++) {
    const trueMs = T0 + offsetMs * (1 + PPM / 1e6); // the sound card runs slow
    const latency = 40 + (i > 0 && i % 997 === 0 ? 500 : (i % 7)); // a late read now and then (never the first)
    arrival = trueMs + latency;
    const stamp = clock.stamp(offsetMs);
    worst = Math.max(worst, Math.abs(stamp - trueMs));
    offsetMs += chunkMs;
  }
  assert.ok(worst < 300, `worst error ${worst} ms`);
});

test('stream clock without drift keeps a constant lag and does not move', () => {
  const T0 = 1_800_000_000_000;
  let arrival = 0;
  const clock = new StreamClock({ now: () => arrival });
  for (let offset = 0; offset < 600_000; offset += 100) {
    arrival = T0 + offset + 30;
    assert.equal(clock.stamp(offset), T0 + 30 + offset); // the first arrival is the base
  }
});
