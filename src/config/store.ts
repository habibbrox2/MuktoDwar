/**
 * Configuration store.
 *
 * Loads the configuration from disk, validates it, and writes it back
 * atomically. The store keeps an in-memory copy so that the router sees a
 * consistent snapshot while a request is in flight.
 *
 * Two properties matter here and are covered by tests:
 *  - A failed write never leaves memory ahead of disk. The new document is
 *    persisted first and only then becomes the current value.
 *  - A corrupt document is never silently overwritten on a normal load. The
 *    caller decides whether recovery is allowed (`load({ recover: true })`,
 *    which the gateway uses so an update cannot brick an installation).
 */

import { rename } from 'node:fs/promises';
import { atomicWriteFile, configPath, pathExists, readFileIfExists, restrictToCurrentUser } from './paths.js';
import { ConfigError, defaultConfig, parseConfig } from './schema.js';
import type { GatewayConfig } from './schema.js';

/** Options for {@link ConfigStore.load}. */
export interface LoadOptions {
  /**
   * When true, an unreadable document is quarantined and a default document
   * is written in its place, instead of throwing.
   *
   * The quarantined copy is kept beside the original, so nothing the operator
   * configured is destroyed.
   */
  readonly recover?: boolean;
}

/** A configuration store backed by a JSON file. */
export class ConfigStore {
  private current: GatewayConfig | null = null;
  private recoveryNote: string | null = null;

  /**
   * Load the configuration, creating a default document on first run.
   */
  async load(options: LoadOptions = {}): Promise<GatewayConfig> {
    const raw = await readFileIfExists(configPath());
    if (raw === null) {
      this.current = defaultConfig();
      await this.persist(this.current);
      return this.current;
    }

    try {
      this.current = this.parse(raw);
      return this.current;
    } catch (error) {
      if (options.recover !== true) throw error;
      const quarantined = await this.quarantine();
      this.recoveryNote =
        `The configuration file could not be read (${error instanceof ConfigError ? error.message : 'invalid JSON'}). ` +
        `It has been kept as ${quarantined} and a default configuration was created. ` +
        'Stored API keys were not touched; re-add your providers from the console or import a backup.';
      this.current = defaultConfig();
      await this.persist(this.current);
      return this.current;
    }
  }

  /** Parse and validate a raw document. */
  private parse(raw: string): GatewayConfig {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new ConfigError('The configuration file is not valid JSON.');
    }
    return parseConfig(parsed);
  }

  /** Move the unreadable document aside, returning its new path. */
  private async quarantine(): Promise<string> {
    const source = configPath();
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const target = source.replace(/config\.json$/, `config.corrupt-${stamp}.json`);
    if (await pathExists(source)) {
      await rename(source, target).catch(() => undefined);
      await restrictToCurrentUser(target);
    }
    return target;
  }

  /** A description of the last recovered failure, when there was one. */
  get recovery(): string | null {
    return this.recoveryNote;
  }

  /** The loaded configuration. Throws when the store has not been loaded. */
  get(): GatewayConfig {
    if (!this.current) {
      throw new ConfigError('The configuration has not been loaded.');
    }
    return this.current;
  }

  /**
   * Replace the configuration and persist it.
   *
   * The document is validated and written before it becomes current, so a
   * rejected or failed write leaves the running configuration untouched.
   */
  async update(next: unknown): Promise<GatewayConfig> {
    const validated = parseConfig(next);
    await this.persist(validated);
    this.current = validated;
    return validated;
  }

  /** Apply a change to the current configuration. */
  async mutate(mutator: (config: GatewayConfig) => GatewayConfig | void): Promise<GatewayConfig> {
    const draft = structuredClone(this.get());
    const result = mutator(draft) ?? draft;
    return this.update(result);
  }

  /** Write the configuration to disk atomically. */
  private async persist(config: GatewayConfig): Promise<void> {
    await atomicWriteFile(configPath(), `${JSON.stringify(config, null, 2)}\n`, 0o600);
    await restrictToCurrentUser(configPath());
  }
}
