/**
 * Configuration export and import.
 *
 * An operator needs a backup they can keep in a repository or paste into a
 * new machine. Two rules make that safe:
 *
 *  - **Export never contains a credential.** Key material lives only as DPAPI
 *    ciphertext in `secrets.json`, and even the internal secret ids are
 *    stripped so the export cannot be used to probe the secret store.
 *  - **Import never destroys a key.** An imported provider keeps the API keys
 *    the machine already has. A provider that does not exist locally is added
 *    with no keys, so the operator is asked to supply them rather than
 *    silently inheriting a broken route.
 */

import { z } from 'zod';
import { parseConfig } from './schema.js';
import type { GatewayConfig, ProviderConfig } from './schema.js';

/** The marker written into an exported document. */
export const EXPORT_SCHEMA = 'muktodwar-config';

/** Exported document version. */
export const EXPORT_VERSION = 1;

/** A sanitised provider record. */
export interface ExportedProvider {
  readonly id: string;
  readonly kind: ProviderConfig['kind'];
  readonly label: string;
  readonly enabled: boolean;
  readonly priority: number;
  readonly baseUrl: string | null;
  readonly anonymous: boolean;
  readonly notes: string | null;
  readonly models: ProviderConfig['models'];
  /** Whether this machine holds at least one key for the provider. */
  readonly hasStoredCredentials: boolean;
}

/** The sanitised export document. */
export interface ExportedConfig {
  readonly schema: typeof EXPORT_SCHEMA;
  readonly schemaVersion: typeof EXPORT_VERSION;
  readonly exportedAt: string;
  /** Always true, and always spelled out so a reader does not have to guess. */
  readonly secretsExcluded: true;
  readonly gateway: GatewayConfig['gateway'];
  readonly routing: GatewayConfig['routing'];
  readonly providers: readonly ExportedProvider[];
}

/** Build a sanitised export of a configuration. */
export function exportConfig(config: GatewayConfig, now = new Date()): ExportedConfig {
  return {
    schema: EXPORT_SCHEMA,
    schemaVersion: EXPORT_VERSION,
    exportedAt: now.toISOString(),
    secretsExcluded: true,
    gateway: config.gateway,
    routing: config.routing,
    providers: config.providers.map((provider) => ({
      id: provider.id,
      kind: provider.kind,
      label: provider.label,
      enabled: provider.enabled,
      priority: provider.priority,
      baseUrl: provider.baseUrl ?? null,
      anonymous: provider.anonymous,
      notes: provider.notes ?? null,
      models: provider.models,
      hasStoredCredentials: provider.keys.some((key) => key.enabled),
    })),
  };
}

/** A schema for the import payload. Loose by design: extra fields are ignored. */
const importProviderSchema = z.object({
  id: z.string().min(1).max(64),
  kind: z.string().min(1).max(40),
  label: z.string().min(1).max(120).optional(),
  enabled: z.boolean().optional(),
  priority: z.number().int().min(0).max(1000).optional(),
  baseUrl: z.string().max(300).nullable().optional(),
  anonymous: z.boolean().optional(),
  notes: z.string().max(500).nullable().optional(),
  models: z.array(z.unknown()).max(200).optional(),
});

/** The import payload. */
const importDocumentSchema = z.object({
  schema: z.literal(EXPORT_SCHEMA).optional(),
  schemaVersion: z.number().int().optional(),
  gateway: z.record(z.string(), z.unknown()).optional(),
  routing: z.record(z.string(), z.unknown()).optional(),
  providers: z.array(importProviderSchema).max(50),
});

/** What an import changed. */
export interface ImportSummary {
  readonly providersAdded: number;
  readonly providersUpdated: number;
  readonly keysPreserved: number;
  /** Providers whose stored credentials are missing on this machine. */
  readonly needsCredentials: readonly string[];
}

/** Raised when an import document cannot be used. */
export class ConfigImportError extends Error {
  readonly issues: readonly string[];
  constructor(message: string, issues: readonly string[] = []) {
    super(message);
    this.name = 'ConfigImportError';
    this.issues = issues;
  }
}

/** Options for {@link prepareImport}. */
export interface PrepareImportOptions {
  /** True when the secret store still holds this secret id. */
  readonly hasSecret: (secretId: string) => boolean;
  /** Strip providers that are disabled in the import. Default false. */
  readonly keepDisabled?: boolean;
}

/**
 * Validate an import document and merge it into the running configuration.
 *
 * Nothing is written here: the caller persists the returned configuration
 * through {@link ConfigStore.update}, which validates again and writes
 * atomically. A `dryRun` is therefore just "call this and throw the result
 * away".
 *
 * @throws {ConfigImportError} when the document is unusable.
 */
export function prepareImport(
  raw: unknown,
  current: GatewayConfig,
  options: PrepareImportOptions,
): { config: GatewayConfig; summary: ImportSummary } {
  const parsed = importDocumentSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ConfigImportError(
      'The import document is not a MuktoDwar configuration export.',
      parsed.error.issues.map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`),
    );
  }
  const document = parsed.data;

  const existingById = new Map(current.providers.map((provider) => [provider.id, provider]));
  const merged: ProviderConfig[] = [...current.providers];
  let providersAdded = 0;
  let providersUpdated = 0;
  let keysPreserved = 0;
  const needsCredentials: string[] = [];

  for (const incoming of document.providers) {
    if (options.keepDisabled === false && incoming.enabled === false) continue;

    const existing = existingById.get(incoming.id);
    // Keys always come from this machine. An imported key id would point at
    // a secret that does not exist here.
    const keys = (existing?.keys ?? []).filter((key) => options.hasSecret(key.secretId));
    if (keys.length > 0) keysPreserved += keys.length;
    if (keys.length === 0 && incoming.anonymous !== true) needsCredentials.push(incoming.id);

    const models = Array.isArray(incoming.models) ? incoming.models : (existing?.models ?? []);
    const candidate = {
      id: incoming.id,
      kind: incoming.kind,
      label: incoming.label ?? existing?.label ?? incoming.id,
      enabled: incoming.enabled ?? existing?.enabled ?? false,
      priority: incoming.priority ?? existing?.priority ?? 100,
      ...(incoming.baseUrl ? { baseUrl: incoming.baseUrl } : {}),
      anonymous: incoming.anonymous ?? existing?.anonymous ?? false,
      models,
      keys,
      ...(incoming.notes ? { notes: incoming.notes } : {}),
    };

    const index = merged.findIndex((provider) => provider.id === incoming.id);
    const validated = validateProvider(candidate);
    if (index >= 0) {
      merged[index] = validated;
      providersUpdated += 1;
    } else {
      merged.push(validated);
      providersAdded += 1;
    }
  }

  // Everything is validated together, so an imported document cannot smuggle
  // a paid model or a non-loopback gateway into the configuration.
  const next = parseConfig({
    ...current,
    ...(document.gateway ? { gateway: { ...current.gateway, ...document.gateway } } : {}),
    ...(document.routing ? { routing: { ...current.routing, ...document.routing } } : {}),
    providers: merged,
  });

  return {
    config: next,
    summary: { providersAdded, providersUpdated, keysPreserved, needsCredentials },
  };
}

/** Validate one merged provider record against the full schema. */
function validateProvider(candidate: unknown): ProviderConfig {
  // Round-tripping through the whole document is the cheapest way to reuse
  // every field rule, including the free-only model invariant.
  const probe = parseConfig({ version: 1, providers: [candidate] });
  const provider = probe.providers[0];
  if (!provider) {
    throw new ConfigImportError('A provider in the import document could not be validated.');
  }
  const paid = provider.models.find((model) => !model.free);
  if (paid) {
    throw new ConfigImportError(
      `Provider "${provider.id}" lists model "${paid.id}" without the free flag. Imported models must be marked free.`,
    );
  }
  return provider;
}
