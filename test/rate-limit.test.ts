/**
 * Rate limiter and gateway-level limiting tests.
 *
 * The gateway is loopback-only, but loopback is shared with every other local
 * process. These tests prove that a runaway client is stopped, that the
 * `Retry-After` header is present, and that a rejected credential locks the
 * token exchange instead of allowing unlimited guesses.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestContext } from './helpers.js';
import { DEFAULT_RATE_LIMITS, RateLimiter, clientKeyFor } from '../src/security/rate-limit.js';

const GATEWAY_TOKEN = 'rate-limit-gateway-token';
const ADMIN_TOKEN = 'rate-limit-admin-token';

describe('RateLimiter', () => {
  it('allows a burst up to capacity, then refuses with a retry hint', () => {
    let now = 1_000;
    const limiter = new RateLimiter({ v1: { capacity: 3, refillPerSecond: 1 } }, { now: () => now });

    expect(limiter.take('v1', 'client').allowed).toBe(true);
    expect(limiter.take('v1', 'client').allowed).toBe(true);
    expect(limiter.take('v1', 'client').allowed).toBe(true);

    const refused = limiter.take('v1', 'client');
    expect(refused.allowed).toBe(false);
    expect(refused.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(refused.remaining).toBe(0);

    // One second later exactly one token is available again.
    now += 1_000;
    expect(limiter.take('v1', 'client').allowed).toBe(true);
  });

  it('keeps buckets separate per class and per client', () => {
    const limiter = new RateLimiter(
      { a: { capacity: 1, refillPerSecond: 0 }, b: { capacity: 1, refillPerSecond: 0 } },
      { now: () => 0 },
    );
    expect(limiter.take('a', 'one').allowed).toBe(true);
    expect(limiter.take('a', 'one').allowed).toBe(false);
    expect(limiter.take('a', 'two').allowed).toBe(true);
    expect(limiter.take('b', 'one').allowed).toBe(true);
  });

  it('locks a bucket after repeated credential failures', () => {
    let now = 0;
    const limiter = new RateLimiter({ session: { capacity: 5, refillPerSecond: 100 } }, { now: () => now });
    expect(limiter.penalise('session', 'attacker')).toBe(0);
    expect(limiter.penalise('session', 'attacker')).toBe(0);
    const lockSeconds = limiter.penalise('session', 'attacker');
    expect(lockSeconds).toBeGreaterThan(0);
    expect(limiter.take('session', 'attacker').allowed).toBe(false);
    now += lockSeconds * 1000;
    expect(limiter.take('session', 'attacker').allowed).toBe(true);
  });

  it('bounds the number of tracked buckets', () => {
    const limiter = new RateLimiter({ v1: { capacity: 1, refillPerSecond: 0 } }, { maxBuckets: 4, now: () => 0 });
    for (let index = 0; index < 50; index += 1) limiter.take('v1', `client-${index}`);
    expect(limiter.snapshot().trackedClients).toBeLessThanOrEqual(4);
  });

  it('falls back to the default rule for an unknown class', () => {
    const limiter = new RateLimiter(DEFAULT_RATE_LIMITS, { now: () => 0 });
    expect(limiter.take('not-a-class', 'client').allowed).toBe(true);
  });

  it('derives a stable client key without exposing the credential', () => {
    const a = clientKeyFor('127.0.0.1', 'secret-token-value');
    const b = clientKeyFor('127.0.0.1', 'secret-token-value');
    const c = clientKeyFor('127.0.0.1', 'another-token');
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).not.toContain('secret-token-value');
  });
});

describe('gateway rate limiting', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  beforeEach(async () => {
    // Nothing to reset between cases; each case builds its own app.
  });

  it('answers 429 with Retry-After once the /v1 bucket is empty', async () => {
    const ctx = await createTestContext();
    await ctx.configStore.update({ version: 1, providers: [] });
    await ctx.secrets.set('gw-token', 'gateway-token', GATEWAY_TOKEN);
    const capacity = DEFAULT_RATE_LIMITS.v1?.capacity ?? 20;

    let refused: Awaited<ReturnType<typeof ctx.app.app.inject>> | null = null;
    for (let attempt = 0; attempt < capacity + 2; attempt += 1) {
      const response = await ctx.app.app.inject({
        method: 'GET',
        url: '/v1/models',
        headers: { authorization: `Bearer ${GATEWAY_TOKEN}` },
      });
      if (response.statusCode === 429) {
        refused = response;
        break;
      }
    }

    expect(refused, 'the /v1 surface must be rate limited').not.toBeNull();
    expect(refused?.headers['retry-after']).toBeDefined();
    const payload = refused?.json() as { error: { type: string } };
    expect(payload.error.type).toBe('rate_limit_error');
  });

  it('does not rate limit /health, which clients need before they can authenticate', async () => {
    const ctx = await createTestContext();
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const response = await ctx.app.app.inject({ method: 'GET', url: '/health' });
      expect(response.statusCode).toBe(200);
    }
  });

  it('advertises the remaining budget on a successful call', async () => {
    const ctx = await createTestContext();
    await ctx.secrets.set('gw-token', 'gateway-token', GATEWAY_TOKEN);
    const response = await ctx.app.app.inject({
      method: 'GET',
      url: '/v1/models',
      headers: { authorization: `Bearer ${GATEWAY_TOKEN}` },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['x-ratelimit-limit']).toBeDefined();
    expect(response.headers['x-ratelimit-remaining']).toBeDefined();
  });

  it('locks the session exchange instead of allowing unlimited guesses', async () => {
    const ctx = await createTestContext();
    await ctx.secrets.set('admin-token', 'admin-token', ADMIN_TOKEN);
    let locked = false;
    for (let attempt = 0; attempt < 15; attempt += 1) {
      const response = await ctx.app.app.inject({
        method: 'POST',
        url: '/admin/session',
        headers: { host: '127.0.0.1:8787', origin: 'http://127.0.0.1:8787' },
        payload: { token: `wrong-${attempt}` },
      });
      if (response.statusCode === 429) {
        locked = true;
        break;
      }
    }
    expect(locked).toBe(true);
  });
});
