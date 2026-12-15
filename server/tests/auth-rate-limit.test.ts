/**
 * Credential endpoints have a tighter budget than the rest of the API: they are
 * the only routes where an attacker can guess a secret. The limiter is keyed by
 * IP, shared across sign-in routes and skips successful requests, so a
 * legitimate user is never locked out by their own successful sign-ins.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';

import { createApp } from '../src/app.js';
import { createTestContext, type TestContext } from './harness.js';

let context: TestContext;
let app: Express;

beforeAll(async () => {
  context = await createTestContext({ AUTH_RATE_LIMIT_MAX: '3', RATE_LIMIT_MAX: '1000' });
  app = createApp(context.services);
});

afterAll(async () => {
  await context.close();
});

describe('credential rate limiting', () => {
  it('blocks a run of failed sign-ins with the standard error envelope', async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const response = await request(app)
        .post('/api/v1/auth/login')
        .send({ email: 'nobody@example.test', password: 'wrong-password-123' });
      expect(response.status).toBe(401);
    }

    const limited = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'nobody@example.test', password: 'wrong-password-123' });
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('RATE_LIMITED');
    expect(limited.body.error.requestId).toBeTruthy();
  });

  it('does not spend the credential budget on the session endpoint', async () => {
    // The session check is not part of the brute-force surface: a blocked
    // sign-in must not make an ordinary page load fail.
    const response = await request(app).get('/api/v1/auth/session');
    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe('UNAUTHENTICATED');
  });
});
