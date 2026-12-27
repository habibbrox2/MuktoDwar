/**
 * Configuration export and import tests.
 *
 * The export is a document an operator may commit or copy to another
 * machine, so it must never carry key material or an internal secret id. The
 * import must never destroy a key the machine already holds.
 */

import { describe, expect, it } from 'vitest';
import { ConfigImportError, EXPORT_SCHEMA, exportConfig, prepareImport } from '../src/config/transfer.js';
import { parseConfig } from '../src/config/schema.js';
import type { GatewayConfig } from '../src/config/schema.js';

function config(): GatewayConfig {
  return parseConfig({
    version: 1,
    routing: { defaultModel: 'model-a' },
    providers: [
      {
        id: 'p1',
        kind: 'groq',
        label: 'Provider one',
        enabled: true,
        priority: 10,
        baseUrl: 'https://p1.example.test/v1',
        models: [{ id: 'model-a', free: true, verified: true, contextWindow: 8_000 }],
        keys: [
          { id: 'key-1', secretId: 'secret-aaa', enabled: true, priority: 100, failureThreshold: 3, cooldownMs: 60_000 },
          { id: 'key-2', secretId: 'secret-bbb', enabled: true, priority: 100, failureThreshold: 3, cooldownMs: 60_000 },
        ],
      },
      {
        id: 'ollama',
        kind: 'ollama',
        label: 'Ollama',
        enabled: false,
        anonymous: true,
        models: [],
        keys: [],
      },
    ],
  });
}

describe('exportConfig', () => {
  it('produces a self-describing, sanitised document', () => {
    const document = exportConfig(config(), new Date('2026-12-27T00:00:00.000Z'));
    expect(document.schema).toBe(EXPORT_SCHEMA);
    expect(document.schemaVersion).toBe(1);
    expect(document.secretsExcluded).toBe(true);
    expect(document.exportedAt).toBe('2026-12-27T00:00:00.000Z');
    expect(document.providers).toHaveLength(2);
    expect(document.providers[0]?.hasStoredCredentials).toBe(true);
    expect(document.providers[1]?.hasStoredCredentials).toBe(false);
  });

  it('contains no secret id and no ciphertext', () => {
    const serialised = JSON.stringify(exportConfig(config()));
    expect(serialised).not.toContain('secret-aaa');
    expect(serialised).not.toContain('secret-bbb');
    expect(serialised).not.toContain('ciphertext');
    expect(serialised).not.toContain('keys');
  });

  it('round-trips through prepareImport without losing the allowlist', () => {
    const current = config();
    const document = exportConfig(current);
    const { config: imported } = prepareImport(document, current, { hasSecret: () => true });
    expect(imported.providers[0]?.models.map((model) => model.id)).toEqual(['model-a']);
    expect(imported.routing.defaultModel).toBe('model-a');
  });
});

describe('prepareImport', () => {
  it('rejects a document that is not an export', () => {
    expect(() => prepareImport({ nope: true }, config(), { hasSecret: () => true })).toThrow(ConfigImportError);
    expect(() => prepareImport(null, config(), { hasSecret: () => true })).toThrow(ConfigImportError);
  });

  it('never introduces a key this machine does not hold', () => {
    const current = config();
    const document = exportConfig(current);
    const { config: imported, summary } = prepareImport(document, current, { hasSecret: () => false });
    expect(imported.providers[0]?.keys).toEqual([]);
    expect(summary.needsCredentials).toContain('p1');
    expect(summary.keysPreserved).toBe(0);
  });

  it('keeps the keys that do exist and drops the ones that do not', () => {
    const current = config();
    const document = exportConfig(current);
    const { config: imported, summary } = prepareImport(document, current, {
      hasSecret: (secretId) => secretId === 'secret-aaa',
    });
    expect(imported.providers[0]?.keys.map((key) => key.secretId)).toEqual(['secret-aaa']);
    expect(summary.keysPreserved).toBe(1);
  });

  it('refuses a paid model, because free-only is invariant', () => {
    const current = config();
    const document = {
      schema: EXPORT_SCHEMA,
      schemaVersion: 1,
      providers: [
        {
          id: 'p1',
          kind: 'groq',
          models: [{ id: 'gpt-4o', free: false, verified: false }],
        },
      ],
    };
    expect(() => prepareImport(document, current, { hasSecret: () => true })).toThrow(ConfigImportError);
  });

  it('refuses a gateway override that would leave loopback', () => {
    const current = config();
    const document = {
      schema: EXPORT_SCHEMA,
      schemaVersion: 1,
      gateway: { host: '0.0.0.0' },
      providers: [],
    };
    expect(() => prepareImport(document, current, { hasSecret: () => true })).toThrow();
  });

  it('adds a provider that does not exist locally', () => {
    const current = config();
    const document = {
      schema: EXPORT_SCHEMA,
      schemaVersion: 1,
      providers: [{ id: 'fresh', kind: 'gemini', label: 'Gemini', models: [] }],
    };
    const { config: imported, summary } = prepareImport(document, current, { hasSecret: () => false });
    expect(summary.providersAdded).toBe(1);
    expect(imported.providers.map((provider) => provider.id)).toContain('fresh');
  });
});

describe('config import endpoint', () => {
  it('accepts a dry run and reports the summary without changing anything', async () => {
    const { createTestContext } = await import('./helpers.js');
    const ctx = await createTestContext();
    await ctx.secrets.set('admin-token', 'admin-token', 'import-admin-token');
    const before = ctx.configStore.get();

    const response = await ctx.app.app.inject({
      method: 'POST',
      url: '/admin/config/import',
      headers: { authorization: 'Bearer import-admin-token' },
      payload: {
        dryRun: true,
        document: { schema: EXPORT_SCHEMA, schemaVersion: 1, providers: [{ id: 'new', kind: 'groq', models: [] }] },
      },
    });

    expect(response.statusCode).toBe(200);
    const payload = response.json() as { dryRun: boolean; summary: { providersAdded: number } };
    expect(payload.dryRun).toBe(true);
    expect(payload.summary.providersAdded).toBe(1);
    expect(ctx.configStore.get().providers).toEqual(before.providers);
  });

  it('rejects an import without an admin session', async () => {
    const { createTestContext } = await import('./helpers.js');
    const ctx = await createTestContext();
    const response = await ctx.app.app.inject({
      method: 'POST',
      url: '/admin/config/import',
      payload: { document: { schema: EXPORT_SCHEMA, providers: [] } },
    });
    expect(response.statusCode).toBe(401);
  });
});
