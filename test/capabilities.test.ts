/**
 * Capability, routing-mode and circuit-breaker probe tests.
 *
 * These cover the behaviour that v1.1.4 promised but did not implement:
 *  - `routing.mode` now changes the ranking;
 *  - a model that declares capabilities cannot serve a route it does not
 *    have, while an undeclared model stays eligible (no regression);
 *  - a half-open breaker admits exactly one probe.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Router, RoutingError } from '../src/providers/router.js';
import { HealthTracker } from '../src/providers/health.js';
import { SecretStore } from '../src/security/secret-store.js';
import { parseConfig } from '../src/config/schema.js';
import type { GatewayConfig, ModelEntry, ProviderConfig, ProviderKeyConfig } from '../src/config/schema.js';
import type { ChatCompletionRequest } from '../src/providers/types.js';
import {
  capabilitiesForDisplay,
  declaredCapabilities,
  modelSupports,
  PROVIDER_CAPABILITIES,
} from '../src/providers/capabilities.js';
import { descriptorFor, profileForProvider } from '../src/providers/registry.js';
import { FakeDpapiDriver, useTempStateDir } from './helpers.js';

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

function configWith(providers: ProviderConfig[], routing: Record<string, unknown> = {}): GatewayConfig {
  return parseConfig({
    version: 1,
    routing: { defaultModel: 'model-a', maxAttempts: 3, ...routing },
    providers,
  });
}

function chatRequest(model: string, extra: Partial<ChatCompletionRequest> = {}): ChatCompletionRequest {
  return { model, messages: [{ role: 'user', content: 'hi' }], ...extra };
}

function completionBody(): string {
  return JSON.stringify({
    id: 'chatcmpl-test',
    object: 'chat.completion',
    created: 1,
    model: 'model-a',
    choices: [{ index: 0, message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }],
  });
}

async function makeRouter(config: GatewayConfig, health = new HealthTracker()): Promise<Router> {
  const secrets = new SecretStore(new FakeDpapiDriver());
  await secrets.load();
  for (const providerConfig of config.providers) {
    for (const providerKey of providerConfig.keys) {
      await secrets.set(providerKey.secretId, 'provider-key', `key-for-${providerKey.secretId}`);
    }
  }
  return new Router({ config, secrets, health });
}

const callOptions = { signal: new AbortController().signal, timeoutMs: 5_000 };

describe('capability declarations', () => {
  const chatOnly: ModelEntry = { id: 'chat-only', free: true, verified: true, capabilities: ['chat', 'stream'] };
  const embedder: ModelEntry = {
    id: 'embed-only',
    free: true,
    verified: true,
    capabilities: ['embeddings'],
  };
  const undeclared: ModelEntry = { id: 'undeclared', free: true, verified: true };

  it('treats an undeclared model as eligible for every route', () => {
    expect(modelSupports(undeclared, 'chat')).toBe(true);
    expect(modelSupports(undeclared, 'embeddings')).toBe(true);
    expect(modelSupports(undeclared, 'images')).toBe(true);
    expect(declaredCapabilities(undeclared)).toBeNull();
  });

  it('filters a declared model strictly', () => {
    expect(modelSupports(chatOnly, 'chat')).toBe(true);
    expect(modelSupports(chatOnly, 'embeddings')).toBe(false);
    expect(modelSupports(chatOnly, 'images')).toBe(false);
    expect(modelSupports(embedder, 'embeddings')).toBe(true);
    expect(modelSupports(embedder, 'chat')).toBe(false);
  });

  it('shows the provider capability set when a model declares nothing', () => {
    expect(capabilitiesForDisplay('gemini', undeclared)).toEqual(PROVIDER_CAPABILITIES.gemini);
    expect(capabilitiesForDisplay('gemini', chatOnly)).toEqual(['chat', 'stream']);
  });

  it('refuses to send an embedding request to a chat-only model', async () => {
    const config = configWith([provider({ id: 'p1', models: [chatOnly] })]);
    const router = await makeRouter(config);
    await expect(router.embed({ input: 'hello' }, callOptions)).rejects.toMatchObject({
      code: 'no_candidate',
    });
  });

  it('keeps an undeclared model eligible, so no existing allowlist regresses', async () => {
    const config = configWith([provider({ id: 'p1', models: [undeclared] })]);
    const router = await makeRouter(config);
    const candidates = await router.candidates('undeclared');
    expect(candidates).toHaveLength(1);
  });

  it('explains which models were skipped and why', async () => {
    const config = configWith([provider({ id: 'p1', models: [chatOnly] })]);
    const router = await makeRouter(config);
    const explanation = await router.explain('chat-only', 'images');
    expect(explanation.candidates).toHaveLength(0);
    expect(explanation.rejected[0]?.reason).toContain('does not declare the "images" capability');
  });
});

describe('provider registry', () => {
  it('derives parameter policy and headers from the kind, not from the router', () => {
    expect(descriptorFor('groq').parameters.supportsMultipleChoices).toBe(false);
    expect(descriptorFor('sambanova').parameters.supportsPenalties).toBe(false);
    expect(descriptorFor('openrouter').extraHeaders['HTTP-Referer']).toBe('http://localhost:8787');
    expect(descriptorFor('bazaarlink').extraHeaders['X-Free-Fallback']).toBe('false');
    expect(descriptorFor('groq').auth).toBe('bearer');
    expect(descriptorFor('ollama').auth).toBe('none');
  });

  it('applies the local outbound policy only to providers that document a local endpoint', () => {
    expect(descriptorFor('ollama').outboundPolicy.allowLoopback).toBe(true);
    expect(descriptorFor('lmstudio').outboundPolicy.allowLoopback).toBe(true);
    expect(descriptorFor('gemini').outboundPolicy.allowLoopback).toBe(false);
    expect(descriptorFor('custom').outboundPolicy.allowPrivateNetwork).toBe(true);
  });

  it('normalises a base URL override to a single trailing slash', () => {
    const profile = profileForProvider(provider({ id: 'p1', baseUrl: 'https://example.test/v1///' }));
    expect(profile.baseUrl).toBe('https://example.test/v1/');
  });

  it('does not send a bearer header for an anonymous provider', () => {
    const profile = profileForProvider(provider({ id: 'p1', anonymous: true }));
    expect(profile.useBearer).toBe(false);
  });
});

describe('routing mode', () => {
  beforeEach(async () => {
    await useTempStateDir();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function twoProviders(): ProviderConfig[] {
    return [
      provider({ id: 'preferred', priority: 10, baseUrl: 'https://preferred.example.test/v1' }),
      provider({ id: 'slow', priority: 900, baseUrl: 'https://slow.example.test/v1' }),
    ];
  }

  it('priority mode ranks by the priority number alone', async () => {
    const config = configWith(twoProviders(), { mode: 'priority' });
    const router = await makeRouter(config);
    const candidates = await router.candidates('model-a');
    expect(candidates[0]?.provider.id).toBe('preferred');
  });

  it('latency mode prefers the faster measured key', async () => {
    const config = configWith(twoProviders(), { mode: 'latency' });
    const health = new HealthTracker();
    // Make the low-priority provider measurably faster.
    health.recordSuccess('slow', 'key-1', 120);
    health.recordSuccess('preferred', 'key-1', 4_800);
    const router = await makeRouter(config, health);
    const candidates = await router.candidates('model-a');
    expect(candidates[0]?.provider.id).toBe('slow');
  });

  it('hybrid mode uses the configured weights', async () => {
    const config = configWith(twoProviders(), { mode: 'hybrid', weights: { priority: 10, latency: 0, health: 0 } });
    const router = await makeRouter(config);
    const candidates = await router.candidates('model-a');
    expect(candidates[0]?.provider.id).toBe('preferred');
  });

  it('explains the mode and the winning signals', async () => {
    const config = configWith(twoProviders(), { mode: 'priority' });
    const router = await makeRouter(config);
    const explanation = await router.explain('model-a');
    expect(explanation.mode).toBe('priority');
    expect(explanation.resolvedModel).toBe('model-a');
    expect(explanation.candidates.length).toBeGreaterThan(0);
    expect(explanation.candidates[0]?.signals.priority).toBeGreaterThan(0);
  });
});

describe('circuit breaker probe', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('admits exactly one probe once the open period has elapsed', async () => {
    const health = new HealthTracker({
      failureThreshold: 1,
      cooldownMs: 1,
      breakerThreshold: 1,
      breakerOpenMs: 1,
    });
    const config = configWith([provider({ id: 'p1' })]);
    const router = await makeRouter(config, health);

    vi.stubGlobal('fetch', async () => new Response('boom', { status: 500 }));
    await expect(router.complete(chatRequest('model-a'), callOptions)).rejects.toBeInstanceOf(RoutingError);

    const state = health.state('p1', 'key-1');
    expect(state.breakerOpenUntil).toBeGreaterThan(0);

    // Wait for the open period, then claim the probe twice.
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(health.beginProbe('p1', 'key-1')).toBe(true);
    expect(health.beginProbe('p1', 'key-1'), 'only one probe may run at a time').toBe(false);
  });

  it('records the last success time for diagnostics', async () => {
    const health = new HealthTracker();
    const config = configWith([provider({ id: 'p1' })]);
    const router = await makeRouter(config, health);
    vi.stubGlobal('fetch', async () => new Response(completionBody(), { status: 200 }));

    await router.complete(chatRequest('model-a'), callOptions);
    expect(health.state('p1', 'key-1').lastSuccessAt).toBeGreaterThan(0);
  });
});
