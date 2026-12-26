import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AuditorLiveClient } from '../src/auditor-live.js';

test('starts a pull session, maps Auditor SSE wall times, and deletes the session', async () => {
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    calls.push({ url, init });
    if (init.method === 'POST') return new Response(JSON.stringify({ id: 'live-1' }), { status: 202 });
    if (url.endsWith('/events')) {
      return new Response('event: transcript\ndata: {"sequence":7,"text":"Terve","language":"fi","wall_start":"2026-10-28T10:00:00.000Z","wall_end":"2026-10-28T10:00:01.000Z"}\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    }
    return new Response(JSON.stringify({ id: 'live-1' }), { status: 200 });
  };
  const client = new AuditorLiveClient({
    url: 'http://auditor:8090/',
    apiKey: 'secret',
    source: 'rtsp://mediamtx:8554/church',
    language: 'fi',
    fetchFn,
  });
  const transcripts = [];
  client.on('transcript', (event) => transcripts.push(event));
  await client.start();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(client.status().running, true);
  assert.equal(transcripts.length, 1);
  assert.equal(transcripts[0].text, 'Terve');
  assert.equal(transcripts[0].startMs, Date.parse('2026-10-28T10:00:00.000Z'));
  assert.equal(calls[0].url, 'http://auditor:8090/v1/live');
  assert.equal(calls[0].init.headers.authorization, 'Bearer secret');
  await client.stop();
  assert.equal(client.status().running, false);
  assert.equal(calls.at(-1).init.method, 'DELETE');
});


test('stop racing a pending start deletes the session created by the late response', async () => {
  let resolveStart;
  const calls = [];
  const client = new AuditorLiveClient({
    url: 'http://auditor:8090',
    source: 'rtsp://mediamtx:8554/church',
    fetchFn: async (url, init = {}) => {
      calls.push({ url, init });
      if (init.method === 'POST') {
        return await new Promise((resolve) => { resolveStart = resolve; });
      }
      return new Response('{}', { status: 200 });
    },
  });
  const starting = client.start();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const stopping = client.stop();
  resolveStart?.(new Response(JSON.stringify({ id: 'late-session' }), { status: 202 }));
  await Promise.all([starting, stopping]);
  assert.equal(client.status().running, false);
  assert.equal(calls.filter((call) => call.init.method === 'DELETE').length, 1);
  assert.ok(calls.at(-1).url.endsWith('/v1/live/late-session'));
});

test('push mode starts without liveSourceUrl and streams raw 16 kHz s16le PCM to /audio', async () => {
  const calls = [];
  const client = new AuditorLiveClient({
    url: 'http://auditor:8090',
    apiKey: 'secret',
    inputMode: 'push',
    language: 'fi',
    fetchFn: async (url, init = {}) => {
      calls.push({ url, init });
      if (init.method === 'POST' && url.endsWith('/v1/live')) {
        return new Response(JSON.stringify({ id: 'push-1' }), { status: 202 });
      }
      if (url.endsWith('/events')) {
        return new Response('', { headers: { 'content-type': 'text/event-stream' } });
      }
      if (url.endsWith('/audio')) {
        return new Response(JSON.stringify({ accepted_bytes: init.body?.length ?? 0 }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    },
  });

  await client.start();
  assert.equal(client.status().inputMode, 'push');
  const startBody = JSON.parse(calls[0].init.body);
  assert.equal(startBody.input_mode, 'push');

  const pcm = Buffer.alloc(3200, 1);
  client.pushPcm(pcm);
  await new Promise((resolve) => setTimeout(resolve, 20));

  const audioCalls = calls.filter((c) => c.url.endsWith('/v1/live/push-1/audio'));
  assert.equal(audioCalls.length, 1);
  assert.equal(audioCalls[0].init.headers['content-type'], 'application/octet-stream');
  assert.equal(audioCalls[0].init.body, pcm);

  await client.stop();
  const eofCall = calls.find((c) => c.url.endsWith('/v1/live/push-1/audio') && c.init.headers['x-eof'] === '1');
  assert.ok(eofCall, 'stop() sends x-eof: 1 to close push audio stream');
});

test('a 404 on the events stream ends the session once, without retrying the same id', async () => {
  const calls = [];
  let starts = 0;
  const client = new AuditorLiveClient({
    url: 'http://auditor:8090',
    source: 'rtsp://mediamtx:8554/church',
    fetchFn: async (url, init = {}) => {
      calls.push({ url, init });
      if (init.method === 'POST') {
        starts += 1;
        return new Response(JSON.stringify({ id: `a${starts}` }), { status: 202 });
      }
      return new Response('{"error":"unknown session"}', { status: 404 });
    },
  });
  const ended = [];
  client.on('session-ended', (event) => ended.push(event));
  await client.start();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(client.running, false);
  assert.deepEqual(ended, [{ sessionId: 'a1', status: 404 }]);
  assert.equal(calls.filter((call) => call.url.endsWith('/events')).length, 1);
  // A later start opens a fresh session rather than reporting the dead one as running.
  const second = await client.start();
  assert.equal(second.sessionId, 'a2');
  await client.stop();
});

test('an Auditor restart mid-session ends the session when the reconnect finds it unknown', async () => {
  let eventCalls = 0;
  const client = new AuditorLiveClient({
    url: 'http://auditor:8090',
    source: 'rtsp://mediamtx:8554/church',
    fetchFn: async (url, init = {}) => {
      if (init.method === 'POST') return new Response(JSON.stringify({ id: 'r1' }), { status: 202 });
      if (url.endsWith('/events')) {
        eventCalls += 1;
        // First stream closes as the Auditor restarts; the reconnect finds no such session.
        if (eventCalls === 1) return new Response('', { headers: { 'content-type': 'text/event-stream' } });
        return new Response('', { status: 404 });
      }
      return new Response('{}', { status: 200 });
    },
  });
  const ended = [];
  const errors = [];
  client.on('session-ended', (event) => ended.push(event));
  client.on('live-error', (err) => errors.push(err.message));
  await client.start();
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(client.running, false);
  assert.deepEqual(ended, [{ sessionId: 'r1', status: 404 }]);
  assert.ok(errors.length >= 1, 'the dropped stream is still reported while it reconnects');
});

test('the Auditor being away for a while keeps the session until it answers 404', async () => {
  let eventCalls = 0;
  const errors = [];
  const ended = [];
  const client = new AuditorLiveClient({
    url: 'http://auditor:8090',
    source: 'rtsp://mediamtx:8554/church',
    fetchFn: async (url, init = {}) => {
      if (init.method === 'POST') return new Response(JSON.stringify({ id: 'w1' }), { status: 202 });
      if (url.endsWith('/events')) {
        eventCalls += 1;
        if (eventCalls <= 2) throw new TypeError('fetch failed');
        return new Response('', { status: 404 });
      }
      return new Response('{}', { status: 200 });
    },
  });
  client.on('live-error', (err) => errors.push(err.message));
  client.on('session-ended', (event) => ended.push(event));
  await client.start();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(client.running, true, 'still running while the Auditor is unreachable');
  assert.equal(ended.length, 0);
  await new Promise((resolve) => setTimeout(resolve, 1000));
  assert.equal(client.running, false);
  assert.deepEqual(ended, [{ sessionId: 'w1', status: 404 }]);
  assert.ok(errors.some((message) => message.includes('fetch failed')));
});

test('a 404 on the audio push drops queued audio and ends the push session', async () => {
  const bodies = [];
  let audioCalls = 0;
  const ended = [];
  const client = new AuditorLiveClient({
    url: 'http://auditor:8090',
    inputMode: 'push',
    fetchFn: async (url, init = {}) => {
      if (init.method === 'POST' && url.endsWith('/v1/live')) return new Response(JSON.stringify({ id: 'p1' }), { status: 202 });
      if (url.endsWith('/events')) return new Response(new ReadableStream({ start() {} }), { headers: { 'content-type': 'text/event-stream' } });
      if (url.endsWith('/audio')) {
        audioCalls += 1;
        bodies.push(init.body);
        return new Response('', { status: 404 });
      }
      return new Response('{}', { status: 200 });
    },
  });
  client.on('session-ended', (event) => ended.push(event));
  await client.start();
  client.pushPcm(Buffer.alloc(640, 1));
  client.pushPcm(Buffer.alloc(640, 2));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(client.running, false);
  assert.deepEqual(ended, [{ sessionId: 'p1', status: 404 }]);
  assert.equal(audioCalls, 1, 'no further audio is sent to the dead session');
  await client.stop();
});

test('a 429 at start surfaces as busy with the Auditor Retry-After', async () => {
  const client = new AuditorLiveClient({
    url: 'http://auditor:8090',
    source: 'rtsp://mediamtx:8554/church',
    fetchFn: async () => new Response('{"error":"live session cap reached"}', { status: 429, headers: { 'retry-after': '30' } }),
  });
  await assert.rejects(client.start(), (err) => err.status === 429 && err.retryAfterSeconds === 30);
  assert.equal(client.running, false);
});

test('source-rate 48 kHz push sends sample-rate/channel headers and advances cursor by 96 bytes/ms', async () => {
  const startMeta = [];
  const audioRequests = [];
  const client = new AuditorLiveClient({
    url: 'http://auditor:8090',
    inputMode: 'push',
    sampleRate: 48000,
    channels: 1,
    captureStamps: true,
    fetchFn: async (url, init = {}) => {
      if (init.method === 'POST' && url.endsWith('/v1/live')) {
        startMeta.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ id: 'p48' }), { status: 202 });
      }
      if (url.endsWith('/events')) {
        return new Response(new ReadableStream({ start() {} }), { headers: { 'content-type': 'text/event-stream' } });
      }
      if (url.endsWith('/audio')) {
        audioRequests.push({ headers: init.headers, bytes: init.body.length });
        return new Response(JSON.stringify({ accepted_bytes: init.body.length }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    },
  });

  await client.start();
  assert.equal(startMeta[0].sample_rate, 48000);
  assert.equal(startMeta[0].channels, 1);

  // 9600 bytes = 100 ms at 48 kHz mono S16LE
  client.pushPcm(Buffer.alloc(9600, 1), 10_000);
  // Overlapping chunk starting at 10_050 ms should trim 50 ms (4800 bytes) -> 4800 bytes remaining starting at 10_100
  client.pushPcm(Buffer.alloc(9600, 2), 10_050);
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.ok(audioRequests.length >= 1);
  assert.equal(audioRequests[0].headers['x-sample-rate'], '48000');
  assert.equal(audioRequests[0].headers['x-channels'], '1');
  assert.equal(audioRequests[0].headers['x-capture-ms'], '10000');
  assert.ok(audioRequests[0].headers['x-sent-ms']);
  const totalBytes = audioRequests.reduce((sum, r) => sum + r.bytes, 0);
  assert.equal(totalBytes, 14400);
  await client.stop();
});
