import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ROUTES } from '../src/server.js';

test('logging routes are in the route table', () => {
  assert.equal(ROUTES['GET /api/v1/logging'], 'getLogging');
  assert.equal(ROUTES['PUT /api/v1/logging'], 'setLogging');
  assert.equal(ROUTES['GET /api/v1/logging/timing'], 'getLoggingTiming');
});
