/**
 * Metrics, analytics endpoint and log-redaction tests.
 *
 * The analytics contract has two halves and both are asserted here:
 *  - it reports useful figures for an operator;
 *  - it retains no prompt or response content, and it never mixes an
 *    estimated token count with a provider-reported one.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  estimateCompletionTokens,
  estimatePromptTokens,
  MetricsRecorder,
} from '../src/observability/metrics.js';
import { LogFileSink } from '../src/observability/logging.js';
import { clearSecretValues, registerSecretValue, redactString } from '../src/security/redact.js';
import { createTestContext } from './helpers.js';
import type { ProviderConfig, ProviderKeyConfig } from '../src/config/schema.js';

const GATEWAY_TOKEN = 'metrics-gateway-token';
const ADMIN_TOKEN = 'metrics-admin-token';

function key(id: string, secretId: string): ProviderKeyConfig {
  return { id, secretId, enabled: true, priority: 100, failureThreshold: 3, cooldownMs: 60_000 };
}

function provider(overrides: Partial<ProviderConfig> & { id: string }): ProviderConfig {
  const id = overrides.id;
  return {
    kind: 'groq',
    label: id,
    enabled: true,
    anonymous: false,
    priority: 100,
    baseUrl: `https://${id}.example.test/v1`,
    models: [{ id: 'model-a', free: true, verified: true }],
    keys: [key('key-1', `${id}-secret`)],
    ...overrides,
  };
}

function completionBody(content = 'hello there'): string {
  return JSON.stringify({
    id: 'chatcmpl-test',
    object: 'chat.completion',
    created: 1,
    model: 'model-a',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
  });
}

describe('MetricsRecorder', () => {
  it('starts empty and reports a zeroed snapshot', () => {
    const metrics = new MetricsRecorder();
    expect(metrics.empty).toBe(true);
    const snapshot = metrics.snapshot();
    expect(snapshot.totals.requests).toBe(0);
    expect(snapshot.totals.successRatio).toBe(0);
    expect(snapshot.providers).toEqual([]);
  });

  it('counts successes, failures and latency', () => {
    const metrics = new MetricsRecorder();
    metrics.record({
      route: 'chat',
      requestedModel: 'mukto-auto/free',
      resolvedModel: 'model-a',
      providerId: 'p1',
      providerLabel: 'Provider one',
      keyId: 'key-1',
      stream: false,
      outcome: 'success',
      latencyMs: 100,
      attempts: 1,
    });
    metrics.record({
      route: 'chat',
      requestedModel: 'model-a',
      stream: true,
      outcome: 'provider_error',
      latencyMs: 300,
      attempts: 2,
      errorCategory: 'upstream_timeout',
    });

    const snapshot = metrics.snapshot();
    expect(snapshot.totals.requests).toBe(2);
    expect(snapshot.totals.successes).toBe(1);
    expect(snapshot.totals.failures).toBe(1);
    expect(snapshot.totals.averageLatencyMs).toBe(200);
    expect(snapshot.totals.streamedRequests).toBe(1);
    expect(snapshot.errorCategories.upstream_timeout).toBe(1);
    expect(snapshot.outcomes.success).toBe(1);
    expect(snapshot.routes.chat).toBe(2);
    expect(snapshot.providers[0]?.providerId).toBe('p1');
  });

  it('keeps estimated and reported tokens in separate totals', () => {
    const metrics = new MetricsRecorder();
    metrics.record({
      route: 'chat',
      requestedModel: 'model-a',
      resolvedModel: 'model-a',
      providerId: 'p1',
      stream: false,
      outcome: 'success',
      latencyMs: 10,
      attempts: 1,
      estimatedPromptTokens: 40,
      estimatedCompletionTokens: 10,
      reportedPromptTokens: 11,
      reportedCompletionTokens: 7,
    });

    const { tokens } = metrics.snapshot();
    expect(tokens.reported.total).toBe(18);
    expect(tokens.estimated.total).toBe(50);
    // The note is part of the contract: the console shows it verbatim.
    expect(tokens.note).toContain('Estimated totals are derived from character counts');
  });

  it('retains no prompt or response text', () => {
    const metrics = new MetricsRecorder();
    metrics.record({
      route: 'chat',
      requestedModel: 'model-a',
      resolvedModel: 'model-a',
      providerId: 'p1',
      stream: false,
      outcome: 'success',
      latencyMs: 10,
      attempts: 1,
    });
    const snapshot = metrics.snapshot();
    const serialised = JSON.stringify(snapshot);

    // No field of the snapshot may carry conversation content or headers.
    for (const forbidden of ['messages', 'choices', 'authorization', 'completion_text']) {
      expect(serialised).not.toContain(forbidden);
    }

    // The only token figures retained are counters, not text.
    const tokenKeys = Object.keys(snapshot.tokens.reported).sort();
    expect(tokenKeys).toEqual(['completion', 'prompt', 'total']);
    const totalsKeys = Object.keys(snapshot.totals).sort();
    expect(totalsKeys).toEqual([
      'autoRoutedRequests',
      'averageLatencyMs',
      'cancelledRequests',
      'failures',
      'requests',
      'streamedRequests',
      'successRatio',
      'successes',
    ]);
  });

  it('bounds the routing ring and caps distinct error classes', () => {
    const metrics = new MetricsRecorder();
    for (let index = 0; index < 300; index += 1) {
      metrics.record({
        route: 'chat',
        requestedModel: `req-${index}`,
        resolvedModel: 'model-a',
        providerId: 'p1',
        stream: false,
        outcome: 'success',
        latencyMs: 5,
        attempts: 1,
      });
    }
    expect(metrics.snapshot().routing.length).toBeLessThanOrEqual(50);

    for (let index = 0; index < 100; index += 1) {
      metrics.record({
        route: 'chat',
        requestedModel: 'model-a',
        stream: false,
        outcome: 'provider_error',
        latencyMs: 5,
        attempts: 1,
        errorCategory: `class-${index}`,
      });
    }
    const classes = Object.keys(metrics.snapshot().errorCategories);
    expect(classes.length).toBeLessThanOrEqual(41);
    expect(classes).toContain('other');
  });

  it('resets cleanly', () => {
    const metrics = new MetricsRecorder();
    metrics.record({
      route: 'chat',
      requestedModel: 'a',
      stream: false,
      outcome: 'success',
      latencyMs: 1,
      attempts: 1,
    });
    metrics.reset();
    expect(metrics.snapshot().totals.requests).toBe(0);
  });

  it('estimates tokens from message contents', () => {
    expect(estimatePromptTokens([{ content: 'abcd' }, { content: 'abcdefgh' }])).toBe(3);
    expect(estimatePromptTokens([{ content: null }])).toBe(0);
    expect(estimateCompletionTokens('abcdefgh')).toBe(2);
    expect(estimateCompletionTokens(undefined)).toBe(0);
  });
});

describe('analytics endpoint', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('requires an admin session', async () => {
    const ctx = await createTestContext();
    const response = await ctx.app.app.inject({ method: 'GET', url: '/admin/analytics' });
    expect(response.statusCode).toBe(401);
  });

  it('reports a completed request with its route decision', async () => {
    const ctx = await createTestContext();
    await ctx.configStore.update({
      version: 1,
      routing: { defaultModel: 'model-a' },
      providers: [provider({ id: 'p1' })],
    });
    await ctx.secrets.set('p1-secret', 'provider-key', 'key-for-p1-secret');
    await ctx.secrets.set('gw-token', 'gateway-token', GATEWAY_TOKEN);
    await ctx.secrets.set('admin-token', 'admin-token', ADMIN_TOKEN);
    vi.stubGlobal('fetch', async () => new Response(completionBody(), { status: 200 }));

    const chat = await ctx.app.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${GATEWAY_TOKEN}` },
      payload: { model: 'model-a', messages: [{ role: 'user', content: 'hello' }] },
    });
    expect(chat.statusCode).toBe(200);
    expect(chat.headers['x-muktodwar-route']).toContain('p1/model-a');

    const analytics = await ctx.app.app.inject({
      method: 'GET',
      url: '/admin/analytics',
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    expect(analytics.statusCode).toBe(200);
    const payload = analytics.json() as {
      totals: { requests: number; successes: number };
      tokens: { reported: { total: number } };
      routing: Array<{ providerId: string; decision: string }>;
      limits: { rules: Record<string, unknown> };
    };
    expect(payload.totals.requests).toBe(1);
    expect(payload.totals.successes).toBe(1);
    expect(payload.tokens.reported.total).toBe(18);
    expect(payload.routing[0]?.providerId).toBe('p1');
    expect(payload.routing[0]?.decision).toContain('scored');
    expect(payload.limits.rules.v1).toBeDefined();
  });

  it('records a routing failure with its error class', async () => {
    const ctx = await createTestContext();
    await ctx.configStore.update({ version: 1, routing: { defaultModel: 'model-a' }, providers: [] });
    await ctx.secrets.set('gw-token', 'gateway-token', GATEWAY_TOKEN);
    await ctx.secrets.set('admin-token', 'admin-token', ADMIN_TOKEN);

    const chat = await ctx.app.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${GATEWAY_TOKEN}` },
      payload: { model: 'model-a', messages: [{ role: 'user', content: 'hello' }] },
    });
    expect(chat.statusCode).toBe(404);

    const analytics = await ctx.app.app.inject({
      method: 'GET',
      url: '/admin/analytics',
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    const payload = analytics.json() as { errorCategories: Record<string, number>; totals: { failures: number } };
    expect(payload.totals.failures).toBe(1);
    expect(payload.errorCategories.no_candidate).toBe(1);
  });

  it('attributes a failed request to the last candidate that was tried', async () => {
    const ctx = await createTestContext();
    await ctx.configStore.update({
      version: 1,
      routing: { defaultModel: 'model-a' },
      providers: [provider({ id: 'p1' })],
    });
    await ctx.secrets.set('p1-secret', 'provider-key', 'key-for-p1-secret');
    await ctx.secrets.set('gw-token', 'gateway-token', GATEWAY_TOKEN);
    await ctx.secrets.set('admin-token', 'admin-token', ADMIN_TOKEN);
    vi.stubGlobal('fetch', async () => {
      throw new Error('getaddrinfo ENOTFOUND p1.example.test');
    });

    const chat = await ctx.app.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${GATEWAY_TOKEN}` },
      payload: { model: 'model-a', messages: [{ role: 'user', content: 'hello' }] },
    });
    expect(chat.statusCode).toBe(502);

    const analytics = await ctx.app.app.inject({
      method: 'GET',
      url: '/admin/analytics',
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    const payload = analytics.json() as {
      routing: Array<{ providerId: string; decision: string; outcome: string }>;
      providers: Array<{ providerId: string; failures: number }>;
    };

    // The ring must show where the request went, not stay empty.
    expect(payload.routing).toHaveLength(1);
    expect(payload.routing[0]?.providerId).toBe('p1');
    expect(payload.routing[0]?.outcome).toBe('routing_error');
    expect(payload.routing[0]?.decision).toBe('all_attempts_failed after 1 attempt(s)');
    expect(payload.providers[0]?.failures).toBe(1);

    // The provider's free-text reason must not be copied into analytics.
    const serialised = JSON.stringify(payload);
    expect(serialised).not.toContain('ENOTFOUND');
  });

  it('counts an empty model as auto-routed only when the alias chose it', async () => {
    const ctx = await createTestContext();
    await ctx.configStore.update({
      version: 1,
      routing: { defaultModel: 'model-a' },
      providers: [provider({ id: 'p1' })],
    });
    await ctx.secrets.set('p1-secret', 'provider-key', 'key-for-p1-secret');
    await ctx.secrets.set('gw-token', 'gateway-token', GATEWAY_TOKEN);
    await ctx.secrets.set('admin-token', 'admin-token', ADMIN_TOKEN);
    vi.stubGlobal('fetch', async () => new Response(completionBody(), { status: 200 }));

    // With a default configured, an empty model resolves to that default and
    // is not an auto-routing decision.
    await ctx.app.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${GATEWAY_TOKEN}` },
      payload: { model: '', messages: [{ role: 'user', content: 'hello' }] },
    });
    let analytics = await ctx.app.app.inject({
      method: 'GET',
      url: '/admin/analytics',
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    expect((analytics.json() as { totals: { autoRoutedRequests: number } }).totals.autoRoutedRequests).toBe(0);

    // The alias itself is an auto-routing decision.
    await ctx.app.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${GATEWAY_TOKEN}` },
      payload: { model: 'mukto-auto/free', messages: [{ role: 'user', content: 'hello' }] },
    });
    analytics = await ctx.app.app.inject({
      method: 'GET',
      url: '/admin/analytics',
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    expect((analytics.json() as { totals: { autoRoutedRequests: number } }).totals.autoRoutedRequests).toBe(1);
  });

  it('can be reset by the administrator', async () => {
    const ctx = await createTestContext();
    await ctx.secrets.set('admin-token', 'admin-token', ADMIN_TOKEN);
    const response = await ctx.app.app.inject({
      method: 'POST',
      url: '/admin/analytics/reset',
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ ok: true });
  });
});

describe('LogFileSink', () => {
  const directories: string[] = [];

  beforeEach(() => {
    clearSecretValues();
  });

  afterEach(async () => {
    clearSecretValues();
    await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function makeSink(options: { maxBytes?: number; maxFiles?: number } = {}): Promise<{
    sink: LogFileSink;
    directory: string;
  }> {
    const directory = await mkdtemp(join(tmpdir(), 'muktodwar-log-'));
    directories.push(directory);
    const sink = new LogFileSink({ directory, ...options, flushIntervalMs: 5 });
    await sink.open();
    return { sink, directory };
  }

  it('never writes a registered secret to disk', async () => {
    const secret = 'sk-live-abcdefghijklmnopqrstuvwxyz012345';
    registerSecretValue(secret);
    const { sink, directory } = await makeSink();

    sink.write(`administrator token: ${secret}\n`);
    sink.write('ordinary line\n');
    await sink.close();

    const files = await readdir(directory);
    expect(files.length).toBe(1);
    const contents = await readFile(join(directory, files[0] ?? ''), 'utf8');
    expect(contents).not.toContain(secret);
    expect(contents).toContain('[REDACTED]');
    expect(contents).toContain('ordinary line');
  });

  it('redacts a credential by pattern even when it was never registered', async () => {
    const { sink, directory } = await makeSink();
    sink.write('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghij\n');
    await sink.close();
    const files = await readdir(directory);
    const contents = await readFile(join(directory, files[0] ?? ''), 'utf8');
    expect(contents).not.toContain('eyJhbGciOiJIUzI1NiJ9');
  });

  it('rotates instead of growing without bound', async () => {
    const { sink, directory } = await makeSink({ maxBytes: 200, maxFiles: 2 });
    for (let index = 0; index < 40; index += 1) {
      sink.write(`line ${index} ${'x'.repeat(30)}\n`);
      await sink.flush();
    }
    await sink.close();

    const files = await readdir(directory);
    // At most the active file plus `maxFiles` rotations.
    expect(files.length).toBeLessThanOrEqual(3);
    for (const file of files) {
      const contents = await readFile(join(directory, file), 'utf8');
      expect(contents.length).toBeLessThan(600);
    }
  });

  it('drops writes silently after close', async () => {
    const { sink, directory } = await makeSink();
    await sink.close();
    expect(() => sink.write('after close\n')).not.toThrow();
    const files = await readdir(directory);
    expect(files.length).toBe(0);
  });

  it('is idempotent under redactString', () => {
    registerSecretValue('super-secret-value');
    expect(redactString('x super-secret-value y')).toBe('x [REDACTED] y');
    expect(redactString('nothing to hide')).toBe('nothing to hide');
  });
});
