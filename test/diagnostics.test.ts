/**
 * Provider diagnostics tests.
 *
 * The contract under test: one bounded request per provider, no prompt
 * tokens, no credential in the report, and an honest verdict — including the
 * case where a key exists but the provider rejects it.
 */

import { describe, expect, it, vi } from 'vitest';
import { runDiagnostics } from '../src/providers/diagnostics.js';
import { HealthTracker } from '../src/providers/health.js';
import { SecretStore } from '../src/security/secret-store.js';
import { parseConfig } from '../src/config/schema.js';
import type { GatewayConfig, ProviderConfig } from '../src/config/schema.js';
import { FakeDpapiDriver } from './helpers.js';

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
    keys: [{ id: 'key-1', secretId: `${id}-secret`, enabled: true, priority: 100, failureThreshold: 3, cooldownMs: 60_000 }],
    ...overrides,
  };
}

async function setup(providers: ProviderConfig[]): Promise<{
  config: GatewayConfig;
  secrets: SecretStore;
  health: HealthTracker;
}> {
  const config = parseConfig({ version: 1, providers });
  const secrets = new SecretStore(new FakeDpapiDriver());
  await secrets.load();
  for (const entry of config.providers) {
    for (const key of entry.keys) {
      await secrets.set(key.secretId, 'provider-key', `key-for-${key.secretId}`);
    }
  }
  return { config, secrets, health: new HealthTracker() };
}

describe('runDiagnostics', () => {
  it('reports a healthy provider with its model count', async () => {
    const { config, secrets, health } = await setup([provider({ id: 'p1' })]);
    const fetcher = vi.fn(async () =>
      new Response(JSON.stringify({ data: [{ id: 'model-a' }, { id: 'model-z' }] }), { status: 200 }),
    );

    const report = await runDiagnostics({
      config,
      secrets,
      health,
      fetcher: fetcher as unknown as typeof fetch,
    });

    expect(report.summary.ok).toBe(1);
    expect(report.providers[0]?.status).toBe('ok');
    expect(report.providers[0]?.checks.models.detail).toContain('2 model(s) listed');
    expect(report.providers[0]?.checks.models.detail).toContain('1 of the allowlist are visible');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('classifies a rejected credential without leaking it', async () => {
    const { config, secrets, health } = await setup([provider({ id: 'p1' })]);
    const fetcher = async () =>
      new Response(JSON.stringify({ error: { message: 'Invalid API key provided' } }), { status: 401 });

    const report = await runDiagnostics({ config, secrets, health, fetcher: fetcher as unknown as typeof fetch });
    const entry = report.providers[0];

    expect(entry?.status).toBe('failed');
    expect(entry?.errorClass).toBe('auth_rejected');
    expect(entry?.checks.credential.ok).toBe(false);
    const serialised = JSON.stringify(report);
    expect(serialised).not.toContain('key-for-p1-secret');
  });

  it('flags a rate limited provider as degraded rather than failed', async () => {
    const { config, secrets, health } = await setup([provider({ id: 'p1' })]);
    const fetcher = async () => new Response('{"error":{"message":"slow down"}}', { status: 429 });

    const report = await runDiagnostics({ config, secrets, health, fetcher: fetcher as unknown as typeof fetch });
    expect(report.providers[0]?.status).toBe('degraded');
    expect(report.summary.degraded).toBe(1);
  });

  it('reports a disabled provider without making a request', async () => {
    const { config, secrets, health } = await setup([provider({ id: 'p1', enabled: false })]);
    const fetcher = vi.fn();

    const report = await runDiagnostics({
      config,
      secrets,
      health,
      fetcher: fetcher as unknown as typeof fetch,
    });

    expect(report.providers[0]?.status).toBe('disabled');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('reports a missing credential without calling upstream', async () => {
    const { config, secrets, health } = await setup([provider({ id: 'p1', keys: [] })]);
    const fetcher = vi.fn();

    const report = await runDiagnostics({
      config,
      secrets,
      health,
      fetcher: fetcher as unknown as typeof fetch,
    });

    expect(report.providers[0]?.status).toBe('failed');
    expect(report.providers[0]?.errorClass).toBe('missing_credential');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('rejects a provider URL that is outside the outbound policy', async () => {
    const { config, secrets, health } = await setup([
      provider({ id: 'p1', baseUrl: 'http://169.254.169.254/latest/meta-data' }),
    ]);
    const fetcher = vi.fn();

    const report = await runDiagnostics({
      config,
      secrets,
      health,
      fetcher: fetcher as unknown as typeof fetch,
    });

    expect(report.providers[0]?.status).toBe('failed');
    expect(report.providers[0]?.errorClass).toBe('unsafe_url');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('reports an unreachable provider as failed with a redacted detail', async () => {
    const { config, secrets, health } = await setup([provider({ id: 'p1' })]);
    const fetcher = async () => {
      throw new Error('getaddrinfo ENOTFOUND p1.example.test');
    };

    const report = await runDiagnostics({ config, secrets, health, fetcher: fetcher as unknown as typeof fetch });
    expect(report.providers[0]?.status).toBe('failed');
    expect(report.providers[0]?.errorClass).toBe('unreachable');
    expect(report.providers[0]?.detail).toContain('ENOTFOUND');
  });

  it('reports cooldown and circuit state from the health tracker', async () => {
    const { config, secrets, health } = await setup([provider({ id: 'p1' })]);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      health.recordFailure('p1', 'key-1', { message: 'boom' });
    }
    const fetcher = async () => new Response('{}', { status: 200 });

    const report = await runDiagnostics({ config, secrets, health, fetcher: fetcher as unknown as typeof fetch });
    expect(report.providers[0]?.circuitOpen).toBe(true);
    expect(report.providers[0]?.cooldownRemainingMs).toBeGreaterThan(0);
  });
});
