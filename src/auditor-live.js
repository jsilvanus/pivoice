import { EventEmitter } from 'node:events';
import { textHash } from './timing-log.js';

const PUSH_STATS_MS = 10_000;
const PREROLL_BYTES_PER_MS = 32; // #preroll is always 16 kHz mono PCM16
const CONTIGUOUS_TOLERANCE_MS = 2;

/** Controls an Auditor live session (direct PCM push or RTSP/SRT pull). */
export class AuditorLiveClient extends EventEmitter {
  #baseUrl;
  #apiKey;
  #source;
  #inputMode;
  #language;
  #sampleRate;
  #channels;
  #bytesPerMs;
  #maxPushBodyBytes;
  #fetch;
  #sessionId = null;
  #controller = null;
  #stopping = false;
  #generation = 0;
  #startPromise = null;
  #pcmQueue = [];
  #pcmPumping = false;
  #maxQueuedChunks = 64;
  #captureStamps;
  #cursorMs = null; // capture time where the next pushed audio must start (after the pre-roll)
  #timing = null;
  #sentLog = []; // recent POSTs: { endMs: capture end of the POST, sentAt: when pivoice sent it }
  #statsTimer = null;
  #stats = null;

  constructor({ url, apiKey, source = null, inputMode = null, language = 'fi', sampleRate = 16000, channels = 1, fetchFn = globalThis.fetch, timing = null, captureStamps = false }) {
    super();
    this.#timing = timing;
    this.#captureStamps = Boolean(captureStamps);
    this.#baseUrl = url.replace(/\/$/, '');
    this.#apiKey = apiKey;
    this.#source = source;
    this.#inputMode = inputMode || (source ? 'pull' : 'push');
    this.#language = language;
    this.#sampleRate = Number(sampleRate) || 16000;
    this.#channels = Number(channels) || 1;
    this.#bytesPerMs = (this.#sampleRate * this.#channels * 2) / 1000;
    this.#maxPushBodyBytes = this.#sampleRate * this.#channels * 2;
    this.#fetch = fetchFn;
  }

  get inputMode() { return this.#inputMode; }
  get running() { return this.#sessionId !== null && !this.#stopping; }
  status() {
    const configured = Boolean(this.#baseUrl && (this.#inputMode === 'push' || this.#source));
    return { configured, running: this.running, sessionId: this.#sessionId, inputMode: this.#inputMode, sampleRate: this.#sampleRate, channels: this.#channels };
  }

  async start(options = {}) {
    if (this.running) return this.status();
    if (this.#startPromise) return this.#startPromise;
    const generation = ++this.#generation;
    this.#stopping = false;
    // Audio captured from now on is pushed after the pre-roll; the pre-roll already covers what came before.
    const { preRollPcm = null, preRollStartMs = null } = options;
    this.#cursorMs = this.#captureStamps && Buffer.isBuffer(preRollPcm) && preRollPcm.length > 0 && Number.isFinite(preRollStartMs)
      ? preRollStartMs + preRollPcm.length / PREROLL_BYTES_PER_MS
      : null;
    const pending = this.#startSession(options, generation);
    this.#startPromise = pending;
    try {
      return await pending;
    } catch (err) {
      if (!this.running) this.#pcmQueue = [];
      throw err;
    } finally {
      if (this.#startPromise === pending) this.#startPromise = null;
    }
  }

  async #startSession({ preRollPcm = null, preRollStartMs = null, delivery = null } = {}, generation) {
    if (!this.#baseUrl || (this.#inputMode === 'pull' && !this.#source)) {
      throw new Error('Auditor live source URL is not configured');
    }
    const metadata = {
      ...(this.#inputMode === 'push'
        ? {
            input_mode: 'push',
            source: 'pcm://push',
            ...(this.#sampleRate !== 16000 || this.#channels !== 1
              ? { sample_rate: this.#sampleRate, channels: this.#channels }
              : {}),
          }
        : { source: this.#source }),
      language: this.#language,
      client_ref: 'pivoice-main',
      ...(delivery ? { delivery } : {}),
    };
    let request;
    if (Buffer.isBuffer(preRollPcm) && preRollPcm.length > 0) {
      const form = new FormData();
      form.set('metadata', JSON.stringify({
        ...metadata,
        has_preroll: true,
        ...(Number.isFinite(preRollStartMs) ? { preroll_start_ms: preRollStartMs } : {}),
      }));
      form.set('preroll', new Blob([preRollPcm], { type: 'application/octet-stream' }), 'preroll.pcm');
      request = { method: 'POST', headers: this.#headers(), body: form };
    } else {
      request = {
        method: 'POST',
        headers: this.#headers({ 'content-type': 'application/json' }),
        body: JSON.stringify(metadata),
      };
    }
    const response = await this.#fetch(`${this.#baseUrl}/v1/live`, request);
    if (!response.ok) {
      const err = new Error(`Auditor live start failed (HTTP ${response.status})`);
      err.status = response.status;
      const retryAfter = Number(response.headers?.get?.('retry-after'));
      if (Number.isFinite(retryAfter) && retryAfter >= 0) err.retryAfterSeconds = retryAfter;
      throw err;
    }
    const body = await response.json();
    const id = body.id ?? body.session_id ?? body.session?.id;
    if (typeof id !== 'string' || !id) throw new Error('Auditor live start response did not contain a session id');
    // stop() can race the HTTP start response. If the request created a session
    // after stop was requested, delete it rather than leaving an orphan behind.
    if (generation !== this.#generation || this.#stopping) {
      await this.#fetch(`${this.#baseUrl}/v1/live/${encodeURIComponent(id)}`, {
        method: 'DELETE', headers: this.#headers(),
      }).catch(() => {});
      return this.status();
    }
    this.#sessionId = id;
    void this.#pumpPcm(); // audio captured while the start request was in flight
    this.#timing?.record('auditor_session', {
      sessionId: id,
      inputMode: this.#inputMode,
      prerollStartMs: preRollStartMs,
      prerollBytes: preRollPcm ? preRollPcm.length : 0,
    });
    if (this.#timing && this.#inputMode === 'push') {
      this.#stats = { blocks: 0, bytes: 0, firstCaptureMs: null, lastCaptureMs: null, droppedBlocks: 0 };
      this.#statsTimer = setInterval(() => this.#emitPushStats(), PUSH_STATS_MS);
      this.#statsTimer.unref?.();
    }
    this.#controller = new AbortController();
    void this.#readEvents(id, this.#controller.signal).catch((err) => {
      if (!this.#stopping) this.emit('live-error', err);
    });
    this.emit('status', this.status());
    return this.status();
  }

  async stop() {
    this.#stopping = true;
    this.#generation++;
    const id = this.#sessionId;
    if (!id) {
      if (this.#startPromise) await this.#startPromise.catch(() => undefined);
      this.emit('status', this.status());
      return this.status();
    }
    this.#controller?.abort();
    this.#controller = null;
    this.#sessionId = null;
    this.#clearPushStats();
    this.#pcmQueue = [];
    try {
      if (this.#inputMode === 'push') {
        await this.#fetch(`${this.#baseUrl}/v1/live/${encodeURIComponent(id)}/audio`, {
          method: 'POST',
          headers: this.#headers({ 'content-type': 'application/octet-stream', 'x-eof': '1' }),
          body: new Uint8Array(0),
        }).catch(() => {});
      }
      await this.#fetch(`${this.#baseUrl}/v1/live/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: this.#headers(),
      });
    } catch (err) {
      this.emit('live-error', err);
    }
    this.emit('status', this.status());
    return this.status();
  }

  /**
   * Queues raw 16 kHz mono s16le PCM for a push-mode session. With `captureMs` (epoch ms of the first
   * sample, from this process's clock) and capture stamps on, the audio goes out with its time, so the
   * Auditor can time it without guessing from arrival. Audio that the pre-roll already covers is cut off.
   * Audio is accepted while the start request is in flight and sent once the session exists.
   */
  pushPcm(pcm, captureMs = null) {
    if (this.#inputMode !== 'push' || !Buffer.isBuffer(pcm) || pcm.length === 0) return;
    if (!this.running && !this.#startPromise) return;
    let stamp = this.#captureStamps && Number.isFinite(captureMs) ? captureMs : null;
    let data = pcm;
    const frameAlign = this.#channels * 2;
    if (stamp !== null && this.#cursorMs !== null) {
      if (stamp + data.length / this.#bytesPerMs <= this.#cursorMs) return;
      if (stamp < this.#cursorMs) {
        let skip = Math.round((this.#cursorMs - stamp) * this.#bytesPerMs);
        skip -= skip % frameAlign;
        data = data.subarray(skip);
        stamp += skip / this.#bytesPerMs;
      }
    }
    if (stamp !== null) this.#cursorMs = stamp + data.length / this.#bytesPerMs;
    if (this.#stats) {
      this.#stats.blocks++;
      this.#stats.bytes += data.length;
      if (stamp !== null) {
        this.#stats.firstCaptureMs ??= stamp;
        this.#stats.lastCaptureMs = stamp;
      }
    }
    if (this.#pcmQueue.length >= this.#maxQueuedChunks) {
      this.#pcmQueue.shift();
      if (this.#stats) this.#stats.droppedBlocks++;
    }
    this.#pcmQueue.push({ pcm: data, captureMs: stamp });
    void this.#pumpPcm();
  }

  /** When the first POST covering `captureEndMs` was sent (pivoice clock), or null. */
  #sentAtFor(captureEndMs) {
    const hit = this.#sentLog.find((entry) => entry.endMs >= captureEndMs);
    return hit ? hit.sentAt : null;
  }

  /** Timing record summarising the pushed blocks since the last one (not one record per block). */
  #emitPushStats() {
    if (!this.#stats) return;
    this.#timing?.record('push_stats', { ...this.#stats, queueLength: this.#pcmQueue.length, sessionId: this.#sessionId });
    this.#stats = { blocks: 0, bytes: 0, firstCaptureMs: null, lastCaptureMs: null, droppedBlocks: 0 };
  }

  #clearPushStats() {
    if (this.#statsTimer) clearInterval(this.#statsTimer);
    this.#statsTimer = null;
    this.#stats = null;
  }

  async #pumpPcm() {
    if (this.#pcmPumping) return;
    this.#pcmPumping = true;
    try {
      while (this.#pcmQueue.length > 0 && this.running) {
        const id = this.#sessionId;
        const first = this.#pcmQueue.shift();
        if (!id || !first) break;
        // Join a backlog into one POST, but only pieces that follow on from each other in time.
        const parts = [first.pcm];
        let bytes = first.pcm.length;
        let next = first.captureMs === null ? null : first.captureMs + first.pcm.length / this.#bytesPerMs;
        while (this.#pcmQueue.length > 0 && bytes < this.#maxPushBodyBytes) {
          const item = this.#pcmQueue[0];
          if (next !== null && (item.captureMs === null || Math.abs(item.captureMs - next) > CONTIGUOUS_TOLERANCE_MS)) break;
          this.#pcmQueue.shift();
          parts.push(item.pcm);
          bytes += item.pcm.length;
          if (next !== null) next = item.captureMs + item.pcm.length / this.#bytesPerMs;
        }
        const body = parts.length === 1 ? first.pcm : Buffer.concat(parts);
        const extra = { 'content-type': 'application/octet-stream' };
        if (this.#sampleRate !== 16000 || this.#channels !== 1) {
          extra['x-sample-rate'] = String(this.#sampleRate);
          extra['x-channels'] = String(this.#channels);
        }
        if (first.captureMs !== null) extra['x-capture-ms'] = String(first.captureMs);
        // Pivoice's clock at send time, so the auditor can return it with the utterance (optional).
        if (first.captureMs !== null) extra['x-sent-ms'] = String(Date.now());
        if (next !== null) {
          this.#sentLog.push({ endMs: next, sentAt: Date.now() });
          if (this.#sentLog.length > 200) this.#sentLog.shift();
        }
        const res = await this.#fetch(`${this.#baseUrl}/v1/live/${encodeURIComponent(id)}/audio`, {
          method: 'POST',
          headers: this.#headers(extra),
          body,
        });
        if (res.status === 404 || res.status === 410) {
          this.#sessionGone(id, res.status);
          break;
        }
        if (!res.ok) {
          throw new Error(`Auditor live audio push failed (HTTP ${res.status})`);
        }
      }
    } catch (err) {
      if (!this.#stopping) this.emit('live-error', err);
    } finally {
      this.#pcmPumping = false;
    }
  }

  /**
   * The Auditor answered 404/410 for this session: it is gone. Stop treating it as running, drop
   * queued audio, and tell PiGateway (which owns the lifecycle and decides whether to open a new one).
   */
  #sessionGone(id, status) {
    if (this.#sessionId !== id) return;
    this.#sessionId = null;
    this.#controller?.abort();
    this.#controller = null;
    this.#clearPushStats();
    this.#pcmQueue = [];
    this.#timing?.record('auditor_session_ended', { sessionId: id, status, at: Date.now() });
    this.emit('session-ended', { sessionId: id, status });
    this.emit('status', this.status());
  }

  #headers(extra = {}) {
    return { ...extra, ...(this.#apiKey ? { authorization: `Bearer ${this.#apiKey}` } : {}) };
  }

  async #readEvents(id, signal) {
    let lastEventId = null;
    let backoffMs = 250;
    while (!signal.aborted && this.#sessionId === id) {
      try {
        const headers = this.#headers({ accept: 'text/event-stream' });
        if (lastEventId !== null) headers['last-event-id'] = lastEventId;
        const response = await this.#fetch(`${this.#baseUrl}/v1/live/${encodeURIComponent(id)}/events`, {
          headers, signal,
        });
        if (response.status === 404 || response.status === 410) {
          // The Auditor no longer knows this session (it restarted, or closed it). Retrying the same id never helps.
          this.#sessionGone(id, response.status);
          return;
        }
        if (!response.ok || !response.body) throw new Error(`Auditor live events failed (HTTP ${response.status})`);
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let pending = '';
        let eventName = 'message';
        let eventId = null;
        let dataLines = [];
        const dispatch = () => {
          if (!dataLines.length) {
            eventName = 'message';
            return;
          }
          const raw = dataLines.join('\n');
          dataLines = [];
          try {
            const data = JSON.parse(raw);
            if (eventName === 'transcript') {
              const startMs = Date.parse(data.wall_start);
              const endMs = Date.parse(data.wall_end);
              if (Number.isFinite(startMs) && Number.isFinite(endMs)) {
                const text = String(data.text ?? '');
                const event = {
                  seq: Number(data.sequence) || 0, chunkSeq: null, startMs, endMs,
                  text, language: data.language ?? this.#language,
                  // Raw values as the auditor sent them, for the timing log.
                  session: id, wallStart: data.wall_start, wallEnd: data.wall_end,
                  // Optional. When pivoice sent the POST that carried the utterance's last sound (pivoice clock),
                  // and the auditor's own queue/transcribe durations (auditor clock).
                  sentToAuditorAt: this.#sentAtFor(endMs),
                  auditorTiming: data.timing && typeof data.timing === 'object' ? data.timing : null,
                };
                this.#timing?.record('auditor_event', {
                  session: id,
                  sequence: Number(data.sequence) || 0,
                  wallStart: data.wall_start,
                  wallEnd: data.wall_end,
                  receivedAt: Date.now(),
                  sentToAuditorAt: event.sentToAuditorAt,
                  auditorTiming: event.auditorTiming,
                  textLength: text.length,
                  textHash: text ? textHash(text.trim()) : null,
                });
                this.emit('transcript', event);
              }
            } else if (eventName === 'status' || eventName === 'error') {
              this.emit('live-event', { type: eventName, data });
            }
          } catch {
            this.emit('live-event', { type: 'parse-error' });
          }
          if (eventId !== null) lastEventId = eventId;
          eventId = null;
          eventName = 'message';
        };
        try {
          while (!signal.aborted && this.#sessionId === id) {
            const { value, done } = await reader.read();
            if (done) break;
            pending += decoder.decode(value, { stream: true });
            let newline;
            while ((newline = pending.indexOf('\n')) >= 0) {
              const line = pending.slice(0, newline).replace(/\r$/, '');
              pending = pending.slice(newline + 1);
              if (!line) dispatch();
              else if (line.startsWith('id:')) eventId = line.slice(3).trim();
              else if (line.startsWith('event:')) eventName = line.slice(6).trim();
              else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
            }
          }
        } finally {
          try { await reader.cancel(); } catch {}
        }
        if (signal.aborted || this.#sessionId !== id) return;
        throw new Error('Auditor live event stream ended; reconnecting');
      } catch (err) {
        if (signal.aborted || this.#sessionId !== id) return;
        this.emit('live-error', err);
        await new Promise((resolve) => {
          const onAbort = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', onAbort);
            resolve();
          };
          const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
          }, backoffMs);
          timer.unref?.();
          signal.addEventListener('abort', onAbort, { once: true });
          if (signal.aborted) onAbort();
        });
        backoffMs = Math.min(5000, backoffMs * 2);
      }
    }
  }
}
