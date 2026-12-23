import { createHash, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { ZodError } from 'zod';
import { decide, readAccessKeys } from './access.js';
import { redactConfig } from './config.js';
import { ServiceError } from './service.js';
import { validTtlMinutes } from './timing-log.js';
import { parseNoiseFloorOptions } from './noise-floor.js';
import { parseFeedbackGuardSettings } from './feedback-guard.js';

const MAX_BODY_BYTES = 64 * 1024;

/** Maps `METHOD /path` to the OpenAPI operationId (openapi/openapi.yaml). */
export const ROUTES = {
  'GET /api/v1/status': 'getStatus',
  'GET /api/v1/audio/devices': 'listAudioDevices',
  'GET /api/v1/audio/mixer': 'getAudioMixer',
  'PUT /api/v1/audio/mixer': 'setAudioMixer',
  'GET /api/v1/config': 'getConfig',
  'PUT /api/v1/config': 'updateConfig',
  'POST /api/v1/capture/start': 'startCapture',
  'POST /api/v1/capture/stop': 'stopCapture',
  'GET /api/v1/transcription/events': 'streamTranscriptionEvents',
  'GET /api/v1/activity/idle-close': 'getActivityIdleClose',
  'PUT /api/v1/activity/idle-close': 'setActivityIdleClose',
  'POST /api/v1/activity/session/start': 'startActivitySession',
  'POST /api/v1/activity/session/stop': 'stopActivitySession',
  'GET /api/v1/radio': 'getRadio',
  'GET /api/v1/captions/status': 'getCaptionsStatus',
  'GET /api/v1/translation': 'getTranslation',
  'PUT /api/v1/translation': 'updateTranslation',
  'GET /api/v1/translation/languages': 'getTranslationLanguages',
  'GET /api/v1/logging': 'getLogging',
  'PUT /api/v1/logging': 'setLogging',
  'GET /api/v1/logging/timing': 'getLoggingTiming',
  'POST /api/v1/vad/noise-floor': 'sampleNoiseFloor',
  'GET /api/v1/feedback-guard': 'getFeedbackGuard',
  'PUT /api/v1/feedback-guard': 'setFeedbackGuard',
};

const TRANSLATION_PUT_KEYS = new Set(['mode', 'targets', 'routes', 'hostedEnabled', 'reloadMemory']);

const digest = (value) => createHash('sha256').update(value).digest();

export function createServer({ service, store, token = null, allowInsecure = false, access = { mode: 'off', keys: [] } }) {
  if (!token && !allowInsecure) {
    throw new Error('PIVOICE_API_TOKEN is required (PIVOICE_ALLOW_INSECURE=1 starts an open server for tests only)');
  }
  const expected = token ? digest(token) : null;

  const authorised = (req) => {
    if (!expected) return true;
    const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
    return Boolean(m) && timingSafeEqual(digest(m[1]), expected);
  };

  const handlers = {
    getStatus: () => {
      const body = service.status();
      service.pollCompleted();
      return { body };
    },
    listAudioDevices: async () => ({ body: await service.listDevices() }),
    getAudioMixer: async ({ url }) => {
      const card = url.searchParams.get('card') || undefined;
      return { body: await service.getMixer(card) };
    },
    setAudioMixer: async ({ body, url }) => {
      if (!body || typeof body !== 'object') throw new HttpError(400, 'invalid_request', 'Body is required');
      if (!body.control && (!Array.isArray(body.controls) || body.controls.length === 0)) {
        throw new HttpError(400, 'invalid_request', 'Body must specify control or controls');
      }
      const card = url.searchParams.get('card') || body.card || undefined;
      return { body: await service.setMixer(card, body) };
    },
    getFeedbackGuard: () => ({ body: service.feedbackGuardStatus() }),
    setFeedbackGuard: ({ body }) => {
      let patch;
      try {
        patch = parseFeedbackGuardSettings(body ?? {});
      } catch (err) {
        throw new HttpError(400, 'invalid_request', err.message);
      }
      return { body: service.setFeedbackGuard(patch) };
    },
    getLogging: () => ({ body: service.timing.state() }),
    setLogging: ({ body }) => {
      const b = body ?? {};
      if (typeof b.timing !== 'boolean') throw new HttpError(400, 'invalid_request', 'timing must be true or false');
      if (b.ttlMinutes !== undefined && validTtlMinutes(b.ttlMinutes) === null) {
        throw new HttpError(400, 'invalid_request', 'ttlMinutes must be an integer from 1 to 1440');
      }
      return { body: service.timing.setState({ timing: b.timing, ...(b.ttlMinutes !== undefined ? { ttlMinutes: b.ttlMinutes } : {}) }) };
    },
    getLoggingTiming: ({ url }) => {
      const since = Number(url.searchParams.get('since') ?? 0);
      const limit = url.searchParams.get('limit') === null ? 200 : Number(url.searchParams.get('limit'));
      if (!Number.isFinite(since) || since < 0) throw new HttpError(400, 'invalid_request', 'since must be epoch milliseconds');
      if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new HttpError(400, 'invalid_request', 'limit must be an integer from 1 to 1000');
      return { body: { records: service.timing.records({ since, limit }) } };
    },
    getConfig: () => ({ body: redactConfig(store.get()) }),
    updateConfig: async ({ body }) => {
      const { previous, current } = await store.update(body);
      service.applyConfig(previous, current);
      return { body: redactConfig(current) };
    },
    startCapture: () => ({ body: service.startCapture() }),
    stopCapture: () => ({ body: service.stopCapture() }),
    getActivityIdleClose: () => ({ body: { idleCloseSeconds: store.get().activity.idleCloseSeconds, prerollSeconds: store.get().activity.prerollSeconds } }),
    startActivitySession: async ({ body }) => {
      if (!body || Object.keys(body).some((key) => key !== 'trigger' && key !== 'delivery')) throw new HttpError(400, 'invalid_request', 'Body may contain only trigger and delivery');
      return { body: await service.startActivitySession(body.trigger ?? 'speech', body.delivery) };
    },
    stopActivitySession: async ({ body }) => {
      if (!body || Object.keys(body).some((key) => key !== 'reason')) throw new HttpError(400, 'invalid_request', 'Body may contain only reason');
      return { body: await service.stopActivitySession(body.reason ?? 'gateway') };
    },
    sampleNoiseFloor: async ({ body }) => {
      let options;
      try {
        options = parseNoiseFloorOptions(body ?? {});
      } catch (err) {
        throw new HttpError(400, 'invalid_request', err.message);
      }
      return { body: await service.sampleNoiseFloor(options) };
    },
    setActivityIdleClose: async ({ body }) => {
      if (!body || Object.keys(body).length !== 1 || !Object.hasOwn(body, 'idleCloseSeconds')) {
        throw new HttpError(400, 'invalid_request', 'Body must contain only idleCloseSeconds');
      }
      const { previous, current } = await store.update({ activity: { idleCloseSeconds: body.idleCloseSeconds } });
      service.applyConfig(previous, current);
      return { body: { idleCloseSeconds: current.activity.idleCloseSeconds, prerollSeconds: current.activity.prerollSeconds } };
    },
    getRadio: () => ({ body: { targets: service.radio.status() } }),
    getCaptionsStatus: () => ({ body: service.captionsStatus() }),
    getTranslation: () => ({ body: service.translationStatus() }),
    getTranslationLanguages: () => ({ body: service.translationLanguages() }),
    updateTranslation: async ({ body }) => {
      if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((key) => !TRANSLATION_PUT_KEYS.has(key))) {
        throw new HttpError(400, 'invalid_request', 'Body may contain only mode, targets, routes, hostedEnabled and reloadMemory');
      }
      const patch = {};
      if (body.mode !== undefined) patch.mode = body.mode;
      if (body.targets !== undefined) patch.targets = body.targets;
      if (body.routes !== undefined) patch.routes = body.routes;
      if (body.hostedEnabled !== undefined) patch.hosted = { enabled: body.hostedEnabled };
      if (Object.keys(patch).length > 0) {
        const { previous, current } = await store.update({ translation: patch });
        service.applyConfig(previous, current);
      }
      if (body.reloadMemory === true) await service.reloadTranslationMemory();
      return { body: service.translationStatus() };
    },
  };

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/health') return sendJson(res, 200, { status: 'ok' });
    if (req.method === 'GET' && url.pathname === '/ready') return sendJson(res, 200, { status: 'ready' });

    const operationId = ROUTES[`${req.method} ${url.pathname}`];
    if (!operationId) return sendError(res, 404, 'not_found', 'No such route');
    if (access.mode !== 'off') {
      const decision = decide(req.method, url.pathname, req.headers.authorization, access.keys);
      if (access.mode === 'on') {
        if (!decision.allowed) {
          if (decision.status === 401) res.setHeader('WWW-Authenticate', 'Bearer');
          return sendError(res, decision.status, decision.status === 401 ? 'unauthorized' : 'forbidden', decision.status === 401 ? 'A valid access key is required' : 'Access key level is too low');
        }
        // Level passed: skip the legacy token check.
        return runOperation(req, res, operationId, url);
      }
      if (!decision.allowed) console.warn(`pivoice: access_would_refuse ${req.method} ${url.pathname} required=${decision.required} presented=${decision.presented ?? 'none'}`);
    }
    if (!authorised(req)) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      return sendError(res, 401, 'unauthorized', 'A valid bearer token is required');
    }
    return runOperation(req, res, operationId, url);
  }

  async function runOperation(req, res, operationId, url) {
    if (operationId === 'streamTranscriptionEvents') return streamEvents(req, res, service);

    try {
      const body = req.method === 'PUT' || req.method === 'POST' ? await readJson(req) : undefined;
      const result = await handlers[operationId]({ body, url });
      return sendJson(res, result.status ?? 200, result.body);
    } catch (err) {
      if (err instanceof ZodError) {
        const issues = err.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
        return sendError(res, 400, 'invalid_config', 'Configuration is invalid', issues);
      }
      if (err instanceof ServiceError) {
        if (err.retryAfterSeconds !== undefined) res.setHeader('Retry-After', String(Math.ceil(err.retryAfterSeconds)));
        return sendError(res, err.status, err.code, err.message);
      }
      if (err instanceof HttpError) return sendError(res, err.status, err.code, err.message);
      console.error('pivoice: request failed:', operationId, err.message);
      return sendError(res, 500, 'internal', 'Internal error');
    }
  }

  return http.createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) sendError(res, 500, 'internal', 'Internal error');
    });
  });
}

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'payload_too_large', 'Request body is too large');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'invalid_json', 'Request body is not valid JSON');
  }
}

function streamEvents(req, res, service) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  res.write(': connected\n\n');
  const unsubscribe = service.subscribe(({ type, data }) => {
    res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  });
  const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
  req.on('close', () => {
    clearInterval(ping);
    unsubscribe();
  });
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function sendError(res, status, code, message, details) {
  sendJson(res, status, { error: { code, message, ...(details ? { details } : {}) } });
}
