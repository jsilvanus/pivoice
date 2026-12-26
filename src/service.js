import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { AuditorClient } from './auditor.js';
import { AuditorLiveClient } from './auditor-live.js';
import { TimingLog, validTtlMinutes } from './timing-log.js';
import { CaptureSupervisor, createSimulatedMixer, getAudioMixer, listAudioDevices, parseCardFromDevice, probeAudio, setAudioMixer } from './capture.js';
import { RelayCaptions } from './captions/relay.js';
import { StreamOnlineWatcher } from './captions/stream-status.js';
import { YouTubeCaptions } from './captions/youtube.js';
import { Chunker } from './pcm.js';
import { PcmRingBuffer } from './preroll.js';
import { RadioOutputs } from './radio.js';
import { Transcriber } from './transcriber.js';
import { VoiceGate } from './vad.js';
import { SpectralClassifier } from './spectral.js';
import { FeedbackDetector, feedbackDetectorStartsEnabled } from './feedback-guard.js';
import { SileroVad } from './silero-vad.js';
import { FrameLevelSampler, NoiseFloorError, summarizeNoiseFloor } from './noise-floor.js';
import { PiVoiceTelemetryPublisher } from './telemetry.js';
import { createTranslation } from './translation/index.js';
import { allowedDirections, baseLanguage, ROLLOUT_TARGETS, SOURCE_LANGUAGES, TARGET_LANGUAGES } from './translation/policy.js';

export class ServiceError extends Error {
  constructor(status, code, message, { retryAfterSeconds } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    if (retryAfterSeconds !== undefined) this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * Wires capture, voice detection, radio, transcription and caption delivery
 * together. Capture is shared: its PCM feeds the voice gate, the radio encoders
 * and the chunker. Every consumer follows its mode (on / off / auto) and can be
 * reconfigured without touching the others.
 */
export class PiVoiceService {
  #store;
  #now;
  #hub = new EventEmitter();
  #startedAt;
  #chunker;
  #preroll;
  #fetchFn;
  #createSender;
  #execFile;
  #spawn;
  #autoTimer = null;
  #autoCaptureStartedAt = null;
  #stream = null;
  #relay = null;
  #youtube = null;
  #telemetry = null;
  #liveAuditor = null;
  #pushAuditor = null;
  #liveFallbackActive = false;
  #liveRetryTimer = null;
  #meter = { rms: 0, rmsDbfs: null, peakDbfs: null, measuredAt: 0 };
  #vadOnDemand;
  #noiseSampling = false;
  #spectral;
  #feedback;
  #feedbackLast = null;
  #silero;
  #sileroInit = null;
  #auditorIdleTimer = null;
  #speechActive = false;
  #musicActive = false;
  #lastLabel = 'unknown';
  #simulatedMixer = null;
  /** Timing log for the caption chain (off by default; PIVOICE_TIMING_LOG=1 starts it on). */
  timing;
  #createTranslation;
  #translation = null;
  #uploadSession = `pivoice-${randomUUID().slice(0, 8)}`;

  constructor({
    store, spawn, fetchFn = globalThis.fetch, createSender, execFile, now = Date.now,
    minRestartMs, maxRestartMs, staleMs, telemetryHost, telemetryPort = 3101,
    createTranslationFn = createTranslation,
    vadOnDemand = !['0', 'off', 'false', 'no'].includes(String(process.env.PIVOICE_VAD_ON_DEMAND ?? '1').trim().toLowerCase()),
  }) {
    this.#vadOnDemand = Boolean(vadOnDemand);
    this.#store = store;
    this.#now = now;
    this.#startedAt = now();
    this.#fetchFn = fetchFn;
    this.#createSender = createSender;
    this.#execFile = execFile;
    this.#spawn = spawn;
    this.#createTranslation = createTranslationFn;
    this.#hub.setMaxListeners(0);
    this.timing = new TimingLog({
      app: 'pivoice',
      enabled: ['1', 'on', 'true', 'yes'].includes(String(process.env.PIVOICE_TIMING_LOG ?? '').trim().toLowerCase()),
      now,
    });

    const cfg = store.get();
    this.capture = new CaptureSupervisor({ config: cfg.capture, spawn, now, minRestartMs, maxRestartMs });
    this.radio = new RadioOutputs({ spawn, now, minRestartMs, maxRestartMs });
    this.transcriber = new Transcriber({ now, staleMs });
    this.#chunker = new Chunker({ chunkMs: cfg.capture.chunkSeconds * 1000 });
    this.#preroll = new PcmRingBuffer({ seconds: cfg.activity.prerollSeconds });
    this.#simulatedMixer = createSimulatedMixer();

    this.radio.configure({ targets: cfg.radio.targets, bitrate: cfg.radio.bitrate, sampleRate: cfg.capture.sampleRate, channels: cfg.capture.channels });
    this.#buildVoice(cfg);
    this.#spectral = new SpectralClassifier({ sampleRate: 16000 });
    // PA feedback detector: off at every start unless PIVOICE_FEEDBACK_DETECTOR_START=on. Reports only; the action happens in pisound.
    this.#feedback = new FeedbackDetector({ enabled: feedbackDetectorStartsEnabled() });
    this.#feedback.on('feedback', (report) => this.#onFeedback(report));
    this.#spectral.on('change', (status) => {
      const at = Number.isFinite(status.at) ? status.at : this.#now();
      this.timing.record('sound_label', { from: this.#lastLabel, to: status.label, at, confidence: status.confidence ?? null });
      this.#lastLabel = status.label;
      this.#publish('classification', status);
      this.#musicActive = status.label === 'music';
      if (this.#musicActive) this.#activityDetected('music');
      else this.#scheduleAuditorIdleClose();
    });
    this.#silero = new SileroVad();
    this.#silero.on('speech', (status) => {
      this.timing.record('silero_speech', { at: this.#now() });
      this.#speechActive = true;
      this.#publish('speech-detection', status);
      this.#activityDetected('speech');
    });
    this.#silero.on('silence', (status) => {
      this.timing.record('silero_silence', { at: this.#now() });
      this.#speechActive = false;
      this.#publish('speech-detection', status);
      this.#scheduleAuditorIdleClose();
    });
    this.#silero.on('status', (status) => {
      this.#speechActive = status.speaking;
      this.#publish('speech-detection', status);
    });
    this.#sileroInit = this.#silero.initialize();
    this.#applyAuditor(cfg);
    this.#buildCaptions(cfg);
    this.#buildTranslation(cfg);

    this.capture.on('pcm', ({ pcm, startMs }) => this.#onPcm(pcm, startMs));
    this.capture.on('source', ({ pcm, startMs }) => this.#onSourcePcm(pcm, startMs));
    this.capture.on('state', (status) => {
      // A restarted FFmpeg process starts a new sample-time epoch. Never join
      // buffered pre-restart audio to the new capture timeline.
      if (status.state === 'restarting') {
        this.#preroll.clear();
        this.#chunker = new Chunker({ chunkMs: this.#store.get().capture.chunkSeconds * 1000 });
        this.#spectral.reset();
        this.#silero.reset();
        this.#speechActive = false;
        this.#musicActive = false;
      }
      this.#publish('capture', status);
      this.#telemetry?.sendSnapshot();
    });
    this.transcriber.on('transcript', (event) => this.#onTranscript(event));
    this.transcriber.on('status', (status) => this.#publish('transcription', status));

    if (telemetryHost) {
      this.#telemetry = new PiVoiceTelemetryPublisher({
        host: telemetryHost,
        port: telemetryPort,
        now: this.#now,
        snapshot: () => this.telemetrySnapshot(),
      });
      this.#telemetry.start();
    }
  }

  subscribe(listener) {
    const handler = (event) => listener(event);
    this.#hub.on('event', handler);
    this.#syncSilero();
    return () => {
      this.#hub.off('event', handler);
      this.#syncSilero();
    };
  }

  /** Start according to the persisted capture policy (used at process startup). */
  startConfiguredCapture() {
    const cfg = this.#store.get().capture;
    if (cfg.policy === 'off') return this.status();
    if (cfg.policy === 'auto') {
      this.#scheduleAutoProbe(0);
      return this.status();
    }
    return this.startCapture();
  }

  /** Explicit operator start; overrides auto polling until explicitly stopped. */
  startCapture() {
    this.#uploadSession = `pivoice-${randomUUID().slice(0, 8)}`;
    clearTimeout(this.#autoTimer);
    this.#autoTimer = null;
    this.#autoCaptureStartedAt = null;
    this.capture.start();
    this.radio.start();
    this.#maybeStartAuditorLive('capture_start');
    return this.status();
  }

  stopCapture() {
    clearTimeout(this.#autoTimer);
    this.#autoTimer = null;
    this.#stopCaptureNow();
    return this.status();
  }

  #stopCaptureNow() {
    this.radio.stop();
    this.capture.stop();
    clearTimeout(this.#liveRetryTimer);
    this.#liveRetryTimer = null;
    this.#preroll.clear();
    this.#spectral.reset();
    this.#silero.reset();
    this.transcriber.clear();
    this.#liveAuditor?.stop();
    this.#autoCaptureStartedAt = null;
    this.#telemetry?.sendSnapshot();
  }

  #scheduleAutoProbe(delayMs) {
    clearTimeout(this.#autoTimer);
    const cfg = this.#store.get();
    if (cfg.capture.policy !== 'auto') return;
    this.#autoTimer = setTimeout(async () => {
      this.#autoTimer = null;
      if (this.capture.running || this.#store.get().capture.policy !== 'auto') return;
      try {
        const capture = this.#store.get().capture;
        const levelDbfs = capture.mode === 'simulated' ? -120 : await probeAudio({
          device: capture.device,
          channels: capture.channels,
          sampleRate: capture.sampleRate,
          durationSeconds: capture.autoProbeSeconds,
          spawn: this.#spawn,
        });
        this.#publish('capture-probe', { at: new Date(this.#now()).toISOString(), levelDbfs });
        if (levelDbfs >= this.#store.get().voice.thresholdDb) {
          this.#autoCaptureStartedAt = this.#now();
          this.capture.start();
          this.radio.start();
          this.#maybeStartAuditorLive('capture_start');
        } else {
          this.#scheduleAutoProbe(capture.autoPollMode === 'continuous' ? 0 : capture.autoPollSeconds * 1000);
        }
      } catch (err) {
        this.#publish('capture-probe', { at: new Date(this.#now()).toISOString(), error: err.message });
        this.#scheduleAutoProbe(this.#store.get().capture.autoPollMode === 'continuous' ? 0 : this.#store.get().capture.autoPollSeconds * 1000);
      }
    }, Math.max(0, delayMs));
    this.#autoTimer.unref?.();
  }

  /** Notify PiGateway when a status/health poll has completed. */
  /**
   * Samples the live input for `seconds` (capture must be running), treats it as room silence and derives
   * the level-gate floor from it. `dryRun` only reports; otherwise the floor is applied to the running
   * Silero gate (not persisted: PIVOICE_VAD_FLOOR_DBFS is still the start-up value).
   */
  async sampleNoiseFloor({ seconds, percentile, marginDb, dryRun }) {
    if (!this.capture.running) throw new ServiceError(409, 'capture_not_running', 'Start capture before sampling the noise floor');
    if (this.#noiseSampling) throw new ServiceError(409, 'busy', 'A noise floor sample is already running');
    this.#noiseSampling = true;
    const sampler = new FrameLevelSampler();
    const tap = ({ pcm }) => sampler.push(pcm);
    this.capture.on('pcm', tap);
    try {
      await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
    } finally {
      this.capture.off('pcm', tap);
      this.#noiseSampling = false;
    }
    let summary;
    try {
      summary = summarizeNoiseFloor(sampler.levels, { percentile, marginDb });
    } catch (err) {
      if (err instanceof NoiseFloorError) throw new ServiceError(422, err.code, err.message);
      throw err;
    }
    const previousFloorDbfs = this.#silero.floorDbfs;
    const applied = !dryRun;
    if (applied) this.#silero.setFloorDbfs(summary.floorDbfs);
    this.timing.record('noise_floor', { ...summary, applied, previousFloorDbfs });
    return { ...summary, seconds, dryRun, applied, previousFloorDbfs, floorDbfs: summary.floorDbfs, envValue: `PIVOICE_VAD_FLOOR_DBFS=${summary.floorDbfs}` };
  }

  /** GET /api/v1/feedback-guard: detector state and the last report. */
  feedbackGuardStatus() {
    return { ...this.#feedback.status, forwardUrl: process.env.PIVOICE_FEEDBACK_FORWARD_URL ? 'set' : null, lastForward: this.#feedbackLast };
  }

  /** PUT /api/v1/feedback-guard: runtime settings only; enabled resets to off at every start. */
  setFeedbackGuard(patch) {
    this.#feedback.configure(patch);
    this.timing.record('feedback_guard_settings', this.#feedback.settings);
    return this.feedbackGuardStatus();
  }

  /** A confirmed report: log it, then forward to pisound's guard route when configured. */
  async #onFeedback(report) {
    this.timing.record('feedback_guard_report', report);
    const url = process.env.PIVOICE_FEEDBACK_FORWARD_URL;
    if (!url) {
      this.#feedbackLast = { ...report, forwarded: false, reason: 'no_forward_url' };
      return;
    }
    const headers = { 'content-type': 'application/json' };
    if (process.env.PIVOICE_FEEDBACK_FORWARD_TOKEN) headers.authorization = `Bearer ${process.env.PIVOICE_FEEDBACK_FORWARD_TOKEN}`;
    try {
      const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ source: 'pivoice', ...report }), signal: AbortSignal.timeout(1500) });
      this.#feedbackLast = { ...report, forwarded: res.ok, status: res.status };
    } catch (err) {
      this.#feedbackLast = { ...report, forwarded: false, reason: err.name === 'TimeoutError' ? 'timeout' : 'unreachable' };
    }
  }

  pollCompleted() {
    this.#telemetry?.sendPollCompleted();
  }

  captionsStatus() {
    const cfg = this.#store.get();
    return {
      relay: { mode: cfg.captions.relay.mode, ...this.#relay.status() },
      youtube: {
        mode: cfg.captions.youtube.mode,
        effective: this.#youtubeWanted() ? 'on' : 'off',
        stream: this.#stream.status(),
        ...this.#youtube.status(),
      },
    };
  }

  /** The YouTube stream-online watcher (auto mode). Exposed for tests and for an operator poll. */
  get streamWatcher() {
    return this.#stream;
  }

  listDevices() {
    return listAudioDevices({ mode: this.#store.get().capture.mode, execFile: this.#execFile });
  }

  getMixer(card) {
    const targetCard = card || parseCardFromDevice(this.#store.get().capture.device);
    return getAudioMixer({
      mode: this.#store.get().capture.mode,
      card: targetCard,
      execFile: this.#execFile,
      simulatedState: this.#simulatedMixer,
    });
  }

  setMixer(card, body) {
    const targetCard = card || body?.card || parseCardFromDevice(this.#store.get().capture.device);
    const updates = Array.isArray(body?.controls) ? body.controls : [body];
    return setAudioMixer({
      mode: this.#store.get().capture.mode,
      card: targetCard,
      updates,
      execFile: this.#execFile,
      simulatedState: this.#simulatedMixer,
    });
  }

  /** Called after a configuration write. Restarts only what the change touches. */
  applyConfig(previous, next) {
    const changed = (section) => JSON.stringify(previous[section]) !== JSON.stringify(next[section]);

    if (changed('capture')) {
      const wasRunning = this.capture.running;
      if (wasRunning) this.stopCapture();
      this.capture.configure(next.capture);
      this.#chunker = new Chunker({ chunkMs: next.capture.chunkSeconds * 1000 });
      if (wasRunning) this.startConfiguredCapture();
    }
    if (changed('voice')) this.#buildVoice(next);
    if (changed('radio') || changed('capture')) this.radio.configure({ targets: next.radio.targets, bitrate: next.radio.bitrate, sampleRate: next.capture.sampleRate, channels: next.capture.channels });
    if (changed('auditor')) this.#applyAuditor(next);
    this.#syncSilero();
    if (changed('activity')) this.#preroll.configureSeconds(next.activity.prerollSeconds);
    if (changed('captions')) this.#buildCaptions(next);
    if (changed('translation')) this.#buildTranslation(next);
    else this.#syncTranslation();
  }

  status() {
    const cfg = this.#store.get();
    return {
      startedAt: new Date(this.#startedAt).toISOString(),
      uptimeSec: Math.round((this.#now() - this.#startedAt) / 1000),
      capture: { ...this.capture.status(), policy: cfg.capture.policy, autoPollMode: cfg.capture.autoPollMode, autoPollSeconds: cfg.capture.autoPollSeconds },
      auditorLive: {
        ...(this.#liveAuditor?.status() ?? { configured: false, running: false, sessionId: null }),
        fallbackActive: this.#liveFallbackActive,
      },
      preRoll: { durationMs: this.#preroll.durationMs, configuredSeconds: cfg.activity.prerollSeconds },
      voice: { open: this.voice.open, lastVoiceMs: Number.isFinite(this.voice.lastVoiceMs) ? this.voice.lastVoiceMs : null },
      spectral: this.#spectral.status,
      speechDetection: this.#silero.status,
      radio: this.radio.status(),
      transcription: { mode: cfg.auditor.mode, ...this.transcriber.status() },
      captions: this.captionsStatus(),
      translation: this.translationStatus(),
    };
  }

  /** Fixed-format snapshot used by the binary UDP telemetry publisher. */
  telemetrySnapshot() {
    const captureStatus = this.capture.status();
    const captureRunning = captureStatus.state === 'running' && captureStatus.running;
    const meterFresh = captureRunning && this.#now() - this.#meter.measuredAt <= 500;
    const radio = this.radio.status();
    const publisher = radio.some((target) => target.state === 'running')
      ? 'publishing'
      : radio.some((target) => target.state === 'restarting')
        ? 'reconnecting'
        : radio.some((target) => target.state === 'error')
          ? 'error'
          : 'stopped';
    return {
      rmsDbfs: meterFresh ? this.#meter.rmsDbfs : null,
      peakDbfs: meterFresh ? this.#meter.peakDbfs : null,
      classification: !captureRunning ? 'unknown' : this.#speechActive ? 'speech' : (this.#spectral.status.label === 'music' ? 'music' : (this.voice.open ? 'speech' : 'silence')),
      confidence: captureRunning && Number.isFinite(this.#spectral.status.confidence) ? Math.round(this.#spectral.status.confidence * 100) : null,
      capture: {
        state: captureStatus.state === 'running' && captureStatus.running
          ? 'running'
          : captureStatus.state === 'restarting' ? 'error' : 'stopped',
        // ffmpeg normalizes the analysis stream to S16LE; the ALSA input sample format
        // is not exposed by the current capture process, so report it as unknown.
        sampleFormat: 'unknown',
        channels: this.#store.get().capture.channels,
        sampleRateHz: this.#store.get().capture.sampleRate,
      },
      publisher,
    };
  }

  stop() {
    clearTimeout(this.#autoTimer);
    this.#autoTimer = null;
    this.#stream.stop();
    this.#relay.stop();
    this.#youtube.stop();
    this.#translation?.manager.stop();
    this.#translation?.gateway?.stop();
    this.stopCapture();
    this.#telemetry?.stop();
    clearTimeout(this.#auditorIdleTimer);
    this.#auditorIdleTimer = null;
    clearTimeout(this.#liveRetryTimer);
    this.#liveRetryTimer = null;
    this.#silero.close().catch(() => {});
  }

  #buildVoice(cfg) {
    this.voice = new VoiceGate(cfg.voice);
    this.voice.on('open', ({ preroll, startMs }) => {
      this.timing.record('vad_open', { startMs });
      this.radio.setVoice(true, preroll);
      // PiGateway, not the local VAD callback, opens activity-triggered sessions.
    });
    this.voice.on('close', ({ atMs } = {}) => {
      this.timing.record('vad_close', { atMs: atMs ?? null });
      this.radio.setVoice(false);
    });
    this.radio.setVoice(false);
  }

  #applyAuditor(cfg) {
    clearTimeout(this.#liveRetryTimer);
    this.#liveRetryTimer = null;
    this.#liveAuditor?.stop();
    const liveMode = cfg.auditor.liveMode ?? 'auto';
    const useLivePush = Boolean(cfg.auditor.url && liveMode === 'push');
    const useLivePull = Boolean(cfg.auditor.url && cfg.auditor.liveSourceUrl && (liveMode === 'pull' || liveMode === 'auto'));
    const useLive = useLivePush || useLivePull;
    const pushSource = useLivePush && cfg.auditor.pushQuality === 'source';
    this.#liveAuditor = useLive
      ? new AuditorLiveClient({
          url: cfg.auditor.url,
          apiKey: cfg.auditor.apiKey,
          source: useLivePush ? null : cfg.auditor.liveSourceUrl,
          inputMode: useLivePush ? 'push' : 'pull',
          language: cfg.auditor.language,
          sampleRate: pushSource ? cfg.capture.sampleRate : 16000,
          channels: pushSource ? cfg.capture.channels : 1,
          fetchFn: this.#fetchFn,
          timing: this.timing,
          captureStamps: cfg.auditor.captureStamps !== false,
        })
      : null;
    this.#pushAuditor = cfg.auditor.url
      ? new AuditorClient({
          url: cfg.auditor.url,
          apiKey: cfg.auditor.apiKey,
          timeoutMs: cfg.auditor.timeoutMs,
          fetchFn: this.#fetchFn,
        })
      : null;
    if (this.#liveAuditor) {
      this.#liveAuditor.on('transcript', (event) => this.#onTranscript(event));
      this.#liveAuditor.on('live-event', (event) => this.#publish('auditor-live', event));
      this.#liveAuditor.on('session-ended', ({ sessionId, status }) => {
        this.#publish('auditor-live', { type: 'session-ended', sessionId, status });
        this.#publish('activity-session', { state: 'ended', reason: `auditor-http-${status}`, sessionId, ...this.#liveAuditor.status() });
      });
      this.#liveAuditor.on('live-error', (err) => {
        this.#publish('auditor-live', { type: 'error', message: err.message });
        if (!this.#liveAuditor?.running) {
          this.#activatePushFallback(err);
        }
      });
      this.#liveAuditor.on('status', (status) => {
        this.#publish('auditor-live', { type: 'status', data: status });
        if (status.running && this.#liveFallbackActive) {
          this.#liveFallbackActive = false;
          this.transcriber.configure({ auditor: null, language: cfg.auditor.language, maxQueue: cfg.auditor.maxQueue });
          this.transcriber.clear();
          this.#publish('auditor-fallback', { active: false });
        }
      });
      // In pull mode, start with transcriber unconfigured; fallback activates if start fails
      this.transcriber.configure({ auditor: null, language: cfg.auditor.language, maxQueue: cfg.auditor.maxQueue });
      this.#liveFallbackActive = false;
    } else {
      this.transcriber.configure({ auditor: this.#pushAuditor, language: cfg.auditor.language, maxQueue: cfg.auditor.maxQueue });
      this.#liveFallbackActive = false;
    }
    if (this.capture.running) {
      this.#maybeStartAuditorLive(cfg.auditor.startWhen === 'capture_start' ? 'capture_start' : this.#spectral.status.label);
    }
  }

  #activityDetected(trigger) {
    // PiGateway owns session lifecycle. PiVoice only reports activity and retains PCM.
    this.#publish('activity', { trigger, at: new Date(this.#now()).toISOString() });
  }

  async startActivitySession(trigger = 'speech', delivery = null) {
    const cfg = this.#store.get().auditor;
    if (!this.capture.running) throw new ServiceError(409, 'capture_not_running', 'Capture must be running before an activity session can start');
    if (!this.#liveAuditor || cfg.mode === 'off') throw new ServiceError(409, 'auditor_not_configured', 'Auditor live mode is not configured or is disabled');
    if (cfg.startWhen === 'capture_start') throw new ServiceError(409, 'capture_start_mode', 'Auditor is configured to start with capture, not on activity');
    if (cfg.startWhen === 'speech' && trigger !== 'speech') throw new ServiceError(409, 'trigger_not_enabled', 'Auditor is configured to start on speech only');
    if (!['speech', 'music'].includes(trigger)) throw new ServiceError(400, 'invalid_trigger', 'trigger must be speech or music');
    const preRoll = this.#preroll.snapshotWithTiming();
    let status;
    try {
      status = await this.#liveAuditor.start({ preRollPcm: preRoll.pcm, preRollStartMs: preRoll.startMs, delivery });
    } catch (err) {
      // The Auditor's answer is an upstream failure, not a PiVoice bug: say so with the right status, not 500.
      if (err.status === 429) {
        throw new ServiceError(429, 'auditor_busy', err.message, { retryAfterSeconds: err.retryAfterSeconds ?? 30 });
      }
      throw new ServiceError(502, 'auditor_unavailable', err.message, { retryAfterSeconds: err.retryAfterSeconds });
    }
    this.#publish('activity-session', { state: 'running', trigger, preRollBytes: preRoll.pcm.length, ...status });
    return { ...status, trigger, preRollBytes: preRoll.pcm.length };
  }

  async stopActivitySession(reason = 'idle') {
    if (!this.#liveAuditor) return { configured: false, running: false, sessionId: null };
    // In continuous-ingest mode, ignore gateway idle-close requests; the Auditor
    // reader remains attached until capture itself stops, while its VAD gates inference.
    if (this.#store.get().auditor.startWhen === 'capture_start') return this.#liveAuditor.status();
    const status = await this.#liveAuditor.stop();
    this.#publish('activity-session', { state: 'stopped', reason, ...status });
    return status;
  }

  #scheduleAuditorIdleClose() {
    // Intentionally no local timer: PiGateway is the authoritative lifecycle owner.
  }

  #maybeStartAuditorLive(trigger) {
    const cfg = this.#store.get().auditor;
    if (!this.#liveAuditor || cfg.mode === 'off' || this.#liveAuditor.running) return;
    const shouldStart = cfg.startWhen === 'capture_start' && trigger === 'capture_start';
    if (shouldStart) {
      clearTimeout(this.#auditorIdleTimer);
      this.#auditorIdleTimer = null;
      const preRoll = this.#preroll.snapshotWithTiming();
      this.#liveAuditor.start({ preRollPcm: preRoll.pcm, preRollStartMs: preRoll.startMs })
        .then((status) => {
          if (!status.running) this.#activatePushFallback(new Error('Live session was not started'));
        })
        .catch((err) => {
          this.#publish('auditor-live', { type: 'error', message: err.message });
          this.#activatePushFallback(err);
        });
    }
  }

  #activatePushFallback(err) {
    if (!this.#pushAuditor) return;
    const cfg = this.#store.get();
    if (!this.#liveFallbackActive) {
      this.#liveFallbackActive = true;
      this.transcriber.configure({
        auditor: this.#pushAuditor,
        language: cfg.auditor.language,
        maxQueue: cfg.auditor.maxQueue,
      });
      this.#publish('auditor-fallback', { active: true, reason: err?.message || 'live_error' });
    }
    this.#scheduleLiveRetry();
  }

  #scheduleLiveRetry() {
    if (this.#liveRetryTimer) return;
    this.#liveRetryTimer = setTimeout(() => {
      this.#liveRetryTimer = null;
      const cfg = this.#store.get();
      if (this.capture.running && this.#liveAuditor && !this.#liveAuditor.running && cfg.auditor.mode !== 'off') {
        this.#maybeStartAuditorLive(cfg.auditor.startWhen === 'capture_start' ? 'capture_start' : this.#spectral.status.label);
      }
    }, 30000);
  }

  #buildCaptions(cfg) {
    if (this.#stream) {
      this.#stream.removeAllListeners();
      this.#stream.stop();
    }
    this.#relay?.stop();
    this.#youtube?.stop();
    this.#stream = new StreamOnlineWatcher({
      apiKey: cfg.captions.youtube.apiKey,
      videoId: cfg.captions.youtube.videoId,
      fetchFn: this.#fetchFn,
      now: this.#now,
    });
    this.#stream.on('change', () => {
      this.#publish('captions', this.captionsStatus());
      this.#syncCaptions();
    });
    this.#relay = new RelayCaptions({
      url: cfg.captions.relay.url,
      token: cfg.captions.relay.token,
      stream: cfg.captions.relay.stream,
      fetchFn: this.#fetchFn,
      now: this.#now,
    });
    this.#youtube = new YouTubeCaptions({
      streamKey: cfg.captions.youtube.streamKey,
      delayMs: cfg.captions.youtube.delayMs,
      createSender: this.#createSender,
    });
    this.#syncCaptions();
  }

  /** Relay runs whenever it is configured and not off. YouTube runs when wanted and configured. */
  #syncCaptions() {
    const cfg = this.#store.get();
    if (cfg.captions.relay.mode !== 'off' && this.#relay.configured) this.#relay.start();
    else this.#relay.stop();
    if (cfg.captions.youtube.mode === 'auto' && this.#stream.configured) this.#stream.start();
    else this.#stream.stop();
    try {
      if (this.#youtubeWanted()) this.#youtube.start();
      else this.#youtube.stop();
    } catch {
      // Not configured: the status shows it (configured: false). Nothing to recover from here.
    }
    this.#syncTranslation();
  }

  // YouTube "auto" means the stream is online, as reported by the stream watcher (polling the YouTube Data API).
  #youtubeWanted() {
    const mode = this.#store.get().captions.youtube.mode;
    return mode === 'on' || (mode === 'auto' && this.#stream.online);
  }

  /**
   * Whether anything reads Silero's result. Conservative: false only when every known consumer is absent.
   * Consumers: any event subscriber (SSE clients see 'speech-detection'/'activity'), auditor chunk gating
   * (`auditor.mode` auto with the push transcriber), and PiGateway (telemetry classification starts
   * activity sessions, which PiVoice only accepts with a live auditor, a non-off mode and a startWhen
   * other than capture_start). The relay/YouTube 'auto' modes use the energy gate, not Silero.
   */
  speechDetectionNeeded() {
    if (!this.#vadOnDemand) return true;
    if (this.#hub.listenerCount('event') > 0) return true;
    const auditor = this.#store.get().auditor;
    if (auditor.mode === 'auto' && this.transcriber.configured) return true;
    if (auditor.mode !== 'off' && auditor.startWhen !== 'capture_start' && this.#liveAuditor && (this.#telemetry || this.#liveAuditor.running)) return true;
    return false;
  }

  #syncSilero() {
    this.#silero.setSuspended(!this.speechDetectionNeeded());
  }

  #onPcm(pcm, startMs) {
    this.#meter = measurePcm(pcm, this.#now());
    this.#preroll.push(pcm, startMs);
    const endMs = startMs + pcm.length / 32;
    this.#syncSilero();
    this.#spectral.push(pcm, endMs);
    this.#feedback.push(pcm, startMs);
    this.#silero.push(pcm, endMs);
    this.voice.push(pcm, startMs, this.#meter.rms); // the meter already measured this buffer's RMS
    if (this.#liveAuditor?.running && this.#liveAuditor.inputMode === 'push' && this.#store.get().auditor.pushQuality !== 'source') {
      this.#liveAuditor.pushPcm(pcm, startMs);
    }
    const captureCfg = this.#store.get().capture;
    if (captureCfg.policy === 'auto' && this.#autoCaptureStartedAt !== null) {
      const lastSoundAt = Number.isFinite(this.voice.lastVoiceMs) && this.voice.lastVoiceMs >= this.#autoCaptureStartedAt
        ? this.voice.lastVoiceMs
        : this.#autoCaptureStartedAt;
      if (this.#now() - lastSoundAt >= captureCfg.autoQuietSeconds * 1000) {
        this.#stopCaptureNow();
        this.#scheduleAutoProbe(captureCfg.autoPollMode === 'continuous' ? 0 : captureCfg.autoPollSeconds * 1000);
        return;
      }
    }
    if (!this.transcriber.configured) return;
    for (const chunk of this.#chunker.push(pcm, startMs)) {
      if (this.#transcriptionWanted(chunk.startMs)) this.transcriber.enqueue(chunk);
    }
  }

  #onSourcePcm(pcm, startMs) {
    this.radio.write(pcm);
    if (this.#liveAuditor?.running && this.#liveAuditor.inputMode === 'push' && this.#store.get().auditor.pushQuality === 'source') {
      this.#liveAuditor.pushPcm(pcm, startMs);
    }
  }

  // Captions are only produced from speech, so "on" and "auto" differ only for chunks of silence.
  #transcriptionWanted(atMs) {
    const mode = this.#store.get().auditor.mode;
    const lastSpeechMs = this.#silero.ready ? this.#silero.lastSpeechAt : this.voice.lastVoiceMs;
    const speechActive = Number.isFinite(lastSpeechMs) && lastSpeechMs >= atMs;
    return mode === 'on' || (mode === 'auto' && speechActive);
  }

  #onTranscript(event) {
    this.#publish('transcript', event);
    const mode = this.#store.get().captions.relay.mode;
    if (mode === 'on' || (mode === 'auto' && this.voice.lastVoiceMs >= event.startMs)) this.#relay.push(event);
    if (this.#youtubeWanted()) this.#youtube.push(event);
    this.#translate(event);
  }

  // After the original captions, synchronously and guarded: translation never delays or breaks them.
  #translate(event) {
    const manager = this.#translation?.manager;
    if (!manager?.running) return;
    try {
      // Live modes key on the auditor session (the pair pigateway de-duplicates on); upload mode on a
      // random id per capture start (plan §5.1).
      const live = this.#liveAuditor?.running ? this.#liveAuditor.status().sessionId : null;
      manager.handle(event, { session: live ?? this.#uploadSession });
    } catch {
      // The manager already swallows its own errors; this is a second fence.
    }
  }

  /** Rebuilds the translation stack after its config changed. Off = nothing built, no timers. */
  #buildTranslation(cfg) {
    this.#translation?.manager.stop();
    this.#translation?.gateway?.stop();
    this.#translation?.manager.removeAllListeners();
    this.#translation = null;
    if (cfg.translation.mode === 'off') return;
    try {
      this.#translation = this.#createTranslation({ config: () => this.#store.get().translation, fetchFn: this.#fetchFn });
    } catch (err) {
      console.error('pivoice: translation could not be set up:', err.message);
      return;
    }
    const { manager, memory } = this.#translation;
    manager.on('translation', (event) => this.#onTranslation(event));
    manager.on('error', () => {});
    memory?.reload().catch(() => {});
    this.#syncTranslation();
  }

  // "auto" = while any caption output runs (plan §8.1).
  #translationWanted() {
    const mode = this.#store.get().translation.mode;
    if (mode === 'on') return true;
    if (mode !== 'auto' || !this.#relay) return false;
    return Boolean(this.#relay.status().running || this.#youtube?.status().running);
  }

  #syncTranslation() {
    const manager = this.#translation?.manager;
    if (!manager) return;
    if (this.#translationWanted()) manager.start();
    else manager.stop();
    const gateway = this.#translation.gateway;
    if (gateway) {
      if (this.#translationWanted() && this.#store.get().translation.publish.gateway && gateway.configured) gateway.start();
      else gateway.stop();
    }
  }

  #onTranslation(event) {
    const publish = this.#store.get().translation.publish;
    if (publish.events) this.#publish('translation', event);
    if (publish.gateway) {
      try {
        this.#translation?.gateway?.push(event);
      } catch {
        // Publishing to the gateway never disturbs captions.
      }
    }
    if (publish.relay && this.#store.get().captions.relay.mode !== 'off') {
      // The relay takes translations as ordinary segments with their own language (plan §9.1).
      this.#relay.push({ seq: event.sourceSeq, language: event.lang, text: event.text, startMs: event.startMs, endMs: event.endMs });
    }
  }

  /** GET /api/v1/translation: counts, routes and availability, never caption text. */
  translationStatus() {
    const cfg = this.#store.get();
    const manager = this.#translation?.manager;
    const base = { mode: cfg.translation.mode, targets: cfg.translation.targets, running: false, routes: {}, perTarget: {}, skipped: { unsupportedSource: 0, unavailable: 0 }, memory: null };
    if (!manager) return base;
    const s = manager.status({ source: baseLanguage(cfg.auditor.language) });
    return { ...base, running: s.running, routes: s.routes, perTarget: s.targets, skipped: s.skipped, memory: s.memory, gateway: this.#translation.gateway?.status() ?? null };
  }

  /** GET /api/v1/translation/languages: the policy table and what can run now. */
  translationLanguages() {
    const cfg = this.#store.get();
    const manager = this.#translation?.manager;
    return {
      sources: [...SOURCE_LANGUAGES],
      targets: [...TARGET_LANGUAGES],
      rolloutTargets: [...ROLLOUT_TARGETS],
      directions: allowedDirections().map(({ source, target }) => ({
        source,
        target,
        configured: cfg.translation.targets.includes(target),
        available: manager ? Boolean(manager.availability(source)[target]) : false,
      })),
    };
  }

  /** PUT /api/v1/translation with reloadMemory: re-reads the memory file. */
  async reloadTranslationMemory() {
    const memory = this.#translation?.memory;
    if (!memory) return null;
    return memory.reload();
  }

  #publish(type, data) {
    this.#hub.emit('event', { type, data });
  }
}

function measurePcm(pcm, measuredAt) {
  const samples = Math.floor(pcm.length / 2);
  if (!samples) return { rms: 0, rmsDbfs: null, peakDbfs: null, measuredAt };
  let sumSquares = 0;
  let peak = 0;
  for (let offset = 0; offset + 1 < pcm.length; offset += 2) {
    const sample = pcm.readInt16LE(offset);
    const magnitude = Math.abs(sample);
    sumSquares += sample * sample;
    if (magnitude > peak) peak = magnitude;
  }
  const rms = Math.sqrt(sumSquares / samples);
  const dbfs = (value) => value <= 0 ? -120 : 20 * Math.log10(value / 32768);
  return { rms, rmsDbfs: dbfs(rms), peakDbfs: dbfs(peak), measuredAt };
}
