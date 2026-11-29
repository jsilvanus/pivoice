import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TimingLog, textHash, validTtlMinutes } from '../src/timing-log.js';
import { AuditorLiveClient } from '../src/auditor-live.js';

const clock = (start = 1_700_000_000_000) => {
  let t = start;
  return { now: () => t, advance: (ms) => (t += ms) };
};

test('timing log is off by default and keeps nothing', () => {
  const lines = [];
  const log = new TimingLog({ app: 'pivoice', now: clock().now, write: (l) => lines.push(l) });
  log.record('vad_open', { startMs: 1 });
  assert.equal(log.state().timing, false);
  assert.equal(log.records().length, 0);
  assert.deepEqual(lines, []);
});

test('on: writes a timing line and keeps the record; off again after the TTL', () => {
  const c = clock();
  const lines = [];
  const log = new TimingLog({ app: 'pivoice', now: c.now, write: (l) => lines.push(l) });
  log.setState({ timing: true, ttlMinutes: 2 });
  log.record('vad_open', { startMs: 5 });
  assert.match(lines.at(-1), /^timing \{"app":"pivoice","stage":"vad_open","at":\d+,"startMs":5\}$/);
  c.advance(2 * 60_000 + 1);
  log.record('vad_close', { atMs: 9 });
  assert.equal(log.state().timing, false);
  assert.equal(log.records().length, 1);
  assert.ok(lines.some((l) => l.includes('turned off (ttl)')));
});

test('rate cap: 10 records a second, the rest counted as dropped', () => {
  const c = clock();
  const log = new TimingLog({ app: 'pivoice', now: c.now, write: () => {} });
  log.setState({ timing: true });
  for (let i = 0; i < 30; i++) log.record('push_stats', { i });
  assert.equal(log.state().records, 10);
  assert.equal(log.state().dropped, 20);
});

test('ring keeps the newest 1000 and truncates oversized records', () => {
  const c = clock();
  const log = new TimingLog({ app: 'pivoice', now: c.now, write: () => {} });
  log.setState({ timing: true });
  for (let i = 0; i < 1003; i++) {
    c.advance(1000);
    log.record('r', { i });
  }
  assert.equal(log.records({ limit: 5000 }).length, 1000);
  c.advance(1000);
  log.record('big', { blob: 'x'.repeat(2000) });
  assert.equal(log.records({ limit: 1 })[0].truncated, true);
});

test('since filters and validation of ttl; hash is 8 hex digits', () => {
  assert.equal(validTtlMinutes(240), 240);
  assert.equal(validTtlMinutes(0), null);
  assert.equal(validTtlMinutes('30'), null);
  assert.match(textHash('Terve'), /^[0-9a-f]{8}$/);
});

test('auditor client: transcript keeps the raw wall times and the sequence; auditor_event has no text', async () => {
  const lines = [];
  const timing = new TimingLog({ app: 'pivoice', enabled: true, now: Date.now, write: (l) => lines.push(l) });
  const client = new AuditorLiveClient({
    url: 'http://auditor:8090',
    source: 'rtsp://mediamtx:8554/church',
    timing,
    fetchFn: async (url, init = {}) => {
      if (init.method === 'POST') return new Response(JSON.stringify({ id: 'live-9' }), { status: 202 });
      if (String(url).endsWith('/events')) {
        return new Response('event: transcript\ndata: {"sequence":12,"text":"Salainen sana","language":"fi","wall_start":"2026-11-29T09:58:13Z","wall_end":"2026-11-29T09:58:15Z"}\n\n', { headers: { 'content-type': 'text/event-stream' } });
      }
      return new Response('{}', { status: 200 });
    },
  });
  const got = [];
  client.on('transcript', (e) => got.push(e));
  await client.start();
  await new Promise((r) => setTimeout(r, 15));
  await client.stop();
  assert.equal(got[0].wallStart, '2026-11-29T09:58:13Z');
  assert.equal(got[0].session, 'live-9');
  const rec = timing.records().find((r) => r.stage === 'auditor_event');
  assert.equal(rec.sequence, 12);
  assert.equal(rec.wallStart, '2026-11-29T09:58:13Z');
  assert.equal(rec.textLength, 'Salainen sana'.length);
  assert.equal(rec.textHash, textHash('Salainen sana'));
  assert.ok(!lines.join('\n').includes('Salainen'));
  assert.ok(timing.records().some((r) => r.stage === 'auditor_session' && r.sessionId === 'live-9'));
});

test('push mode: pushed blocks are summarised, not logged one by one', async () => {
  const c = clock();
  const timing = new TimingLog({ app: 'pivoice', enabled: true, now: c.now, write: () => {} });
  const client = new AuditorLiveClient({
    url: 'http://auditor:8090',
    timing,
    fetchFn: async (url, init = {}) => {
      if (init.method === 'POST' && !String(url).includes('/audio')) return new Response(JSON.stringify({ id: 'p1' }), { status: 202 });
      return new Response('{}', { status: 200 });
    },
  });
  await client.start({ delivery: null });
  client.pushPcm(Buffer.alloc(640), 1000);
  client.pushPcm(Buffer.alloc(640), 1020);
  client.pushPcm(Buffer.alloc(320), 1040);
  await client.stop();
  const stats = timing.records().filter((r) => r.stage === 'push_stats');
  assert.equal(stats.length, 0, 'nothing is emitted before the 10 s window closes');
  assert.ok(client.status().sessionId === null);
});
