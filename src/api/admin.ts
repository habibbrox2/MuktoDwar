/**
 * Administrative API routes.
 *
 * These endpoints mutate configuration, so they require administrator
 * authentication and a same-origin check. Provider keys are write-only:
 * a key can be set or replaced, but its value is never returned.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  ADMIN_SESSION_COOKIE,
  AdminSessionStore,
  assertAdminAuth,
  clearAdminSessionCookie,
  safeEqual,
  setAdminSessionCookie,
} from '../security/auth.js';
import { SecretStore } from '../security/secret-store.js';
import { Router } from '../providers/router.js';
import type { GatewayConfig, ProviderConfig } from '../config/schema.js';
import { modelEntrySchema, providerConfigSchema } from '../config/schema.js';
import { PROVIDER_KINDS, catalogFor } from '../providers/catalog.js';
import { registryView } from '../providers/registry.js';
import { isSameOriginRequest } from '../security/localhost.js';
import { adminTokenRotatedPath, firstRunTokenPath } from '../config/paths.js';
import { pathExists } from '../config/paths.js';
import { rmSync, writeFileSync } from 'node:fs';
import { deriveSecretId, generateToken } from '../security/auth.js';
import { GATEWAY_VERSION } from '../version.js';
import { sendError } from './routes.js';
import { registerSecretValue } from '../security/redact.js';
import type { MetricsRecorder } from '../observability/metrics.js';
import type { RateLimiter } from '../security/rate-limit.js';
import { runDiagnostics } from '../providers/diagnostics.js';
import { exportConfig, prepareImport, ConfigImportError } from '../config/transfer.js';
import type { RouteRequirement } from '../providers/capabilities.js';
import { routeHeader } from './routes.js';
import { streamSse } from './sse.js';

/** Dependencies of the admin routes. */
export interface AdminRouteDependencies {
  readonly getConfig: () => GatewayConfig;
  readonly updateConfig: (next: unknown) => Promise<GatewayConfig>;
  readonly secrets: SecretStore;
  readonly sessions: AdminSessionStore;
  readonly getRouter: () => Router;
  /** Local usage metrics, exposed at GET /admin/analytics. */
  readonly metrics: MetricsRecorder;
  /** Shared limiter, so the token exchange is bounded. */
  readonly rateLimiter: RateLimiter;
  /** Injected clock, so diagnostics are deterministic in tests. */
  readonly now?: () => number;
  /** Injected transport, so diagnostics never touch the network in tests. */
  readonly diagnosticsFetcher?: typeof fetch;
}

/** How many remote model ids are sent to the console in one response. */
const MAX_REMOTE_MODELS = 200;

/**
 * Describe an upstream failure in one line.
 *
 * The upstream's own message is the useful part: it says what is actually
 * wrong, whether that is a missing key, a wrong path or a rejected
 * account.
 */
function describeUpstreamFailure(status: number, body: string): string {
  let message = '';
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string }; message?: string };
    message = parsed?.error?.message ?? parsed?.message ?? '';
  } catch {
    message = '';
  }
  if (!message) message = body.replace(/\s+/g, ' ').trim().slice(0, 200);
  return message
    ? `HTTP ${status}: ${message.slice(0, 300)}`
    : `HTTP ${status}`;
}

/** Schema for the provider create/update payload. */
const providerPayloadSchema = providerConfigSchema.partial({
  id: true,
}).extend({
  /** A new API key. It is encrypted immediately and never returned. */
  apiKey: z.string().min(1).max(500).optional(),
  /** Remove this key by id. */
  removeKeyId: z.string().max(64).optional(),
});

/** Schema for a routing update. */
const routingPayloadSchema = z.object({
  mode: z.enum(['hybrid', 'priority', 'latency']).optional(),
  defaultModel: z.string().max(200).optional(),
  maxAttempts: z.number().int().min(1).max(5).optional(),
  cooldownMs: z.number().int().min(1_000).max(3_600_000).optional(),
  circuitBreaker: z
    .object({
      failureThreshold: z.number().int().min(1).max(100).optional(),
      openMs: z.number().int().min(1_000).max(3_600_000).optional(),
    })
    .optional(),
  weights: z
    .object({
      priority: z.number().min(0).max(10).optional(),
      latency: z.number().min(0).max(10).optional(),
      health: z.number().min(0).max(10).optional(),
    })
    .optional(),
});

/** Register the administrative routes. */
export async function registerAdminRoutes(
  app: FastifyInstance,
  deps: AdminRouteDependencies,
): Promise<void> {
  /** Reject cross-origin mutations before anything else runs. */
  const guard = async (request: FastifyRequest, reply: FastifyReply): Promise<boolean> => {
    if (!isSameOriginRequest({ origin: request.headers.origin, host: request.headers.host })) {
      reply.code(403).send({
        error: { message: 'Cross-origin requests are not allowed.', type: 'forbidden' },
      });
      return false;
    }
    try {
      await assertAdminAuth(request, deps.secrets, deps.sessions);
    } catch (error) {
      reply.code(error instanceof Error && 'statusCode' in error ? Number(error.statusCode) : 401).send({
        error: {
          message: error instanceof Error ? error.message : 'Unauthorized.',
          type: 'authentication_error',
        },
      });
      return false;
    }
    return true;
  };

  /**
   * Exchange the admin token for a session cookie.
   *
   * This is the only endpoint that accepts the admin token in a body. The
   * token is never stored in browser storage; the browser keeps only an
   * httpOnly cookie.
   */
  app.post('/admin/session', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!isSameOriginRequest({ origin: request.headers.origin, host: request.headers.host })) {
      reply.code(403).send({
        error: { message: 'Cross-origin requests are not allowed.', type: 'forbidden' },
      });
      return;
    }

    // Bound the guessing surface before the comparison runs. The bucket is
    // shared by every local caller, and a failure locks it for progressively
    // longer periods.
    const clientKey = request.ip ?? 'loopback';
    const admission = deps.rateLimiter.take('session', clientKey);
    if (!admission.allowed) {
      reply
        .code(429)
        .header('retry-after', String(admission.retryAfterSeconds))
        .send({
          error: {
            message: `Too many authentication attempts. Try again in ${admission.retryAfterSeconds} second(s).`,
            type: 'rate_limit_error',
          },
        });
      return;
    }

    const body = request.body as { token?: unknown } | undefined;
    const token = typeof body?.token === 'string' ? body.token : '';
    const adminRecords = deps.secrets.list().filter((record) => record.kind === 'admin-token');
    const first = adminRecords[0];
    const expected = first ? await deps.secrets.get(first.id).catch(() => null) : null;
    // Constant-time comparison, matching every other credential check.
    if (!first || !token || !expected || !safeEqual(expected, token)) {
      const lockout = deps.rateLimiter.penalise('session', clientKey);
      reply.code(401).header('retry-after', String(Math.max(1, lockout))).send({
        error: { message: 'The admin token is not valid.', type: 'authentication_error' },
      });
      return;
    }
    deps.rateLimiter.forgive('session', clientKey);

    const sessionId = deps.sessions.issue();
    setAdminSessionCookie(reply, sessionId, false);

    // The one-time first-run file has served its purpose. Deleting it here
    // means a credential left on disk cannot outlive its first use.
    try {
      if (await pathExists(firstRunTokenPath())) rmSync(firstRunTokenPath(), { force: true });
    } catch {
      // Best effort: the file is already restricted to this user.
    }

    reply.send({ ok: true });
  });

  /** End the admin session. */
  app.delete('/admin/session', async (request: FastifyRequest, reply: FastifyReply) => {
    deps.sessions.revoke(request.cookies[ADMIN_SESSION_COOKIE]);
    clearAdminSessionCookie(reply);
    reply.send({ ok: true });
  });

  /**
   * Test a provider connection and list its remote models.
   *
   * The catalogue knows where each provider publishes its model list. A
   * custom endpoint override always derives the list from the base URL,
   * because the administrator has pointed the gateway somewhere else.
   */
  app.post('/admin/providers/test-connection', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(await guard(request, reply))) return;
    const body = (request.body ?? {}) as { kind?: string; baseUrl?: string; apiKey?: string };
    const kind = body.kind;
    const catalog = kind ? catalogFor(kind as never) : null;
    const override = (body.baseUrl ?? '').trim();
    const base = override || catalog?.baseUrl || '';
    if (!base) {
      reply.code(400).send({ error: { message: 'No base URL available for this provider.', type: 'bad_request' } });
      return;
    }
    const url = !override && catalog?.modelsUrl
      ? catalog.modelsUrl
      : base.replace(/\/+$/, '') + '/models';
    const headers: Record<string, string> = { accept: 'application/json' };
    if (body.apiKey) headers.authorization = `Bearer ${body.apiKey}`;
    try {
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
      const text = await response.text();
      let parsed: unknown = null;
      try { parsed = JSON.parse(text); } catch { /* not JSON */ }
      const ids = Array.isArray((parsed as { data?: unknown[] })?.data)
        ? (parsed as { data: Array<{ id?: string }> }).data.map((m) => m?.id).filter(Boolean)
        : Array.isArray(parsed)
          ? (parsed as Array<{ id?: string }>).map((m) => m?.id).filter(Boolean)
          : [];
      reply.send({
        ok: response.ok,
        status: response.status,
        url,
        modelCount: ids.length,
        // The full list can run to several hundred entries, so only the
        // first ones are sent and the count tells the console how many
        // there are in total.
        models: ids.slice(0, MAX_REMOTE_MODELS),
        total: ids.length,
        // The upstream's own words, so a failure can be explained.
        detail: response.ok ? null : describeUpstreamFailure(response.status, text),
      });
    } catch (error) {
      reply.code(502).send({
        error: { message: error instanceof Error ? error.message : 'Connection failed.', type: 'upstream_error' },
      });
    }
  });

  /** Return security and local-access settings for the admin UI. */
  app.get('/admin/settings', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(await guard(request, reply))) return;
    const config = deps.getConfig();
    reply.send({
      bindHost: config.gateway.host,
      port: config.gateway.port,
      localOnly: true,
      secretCount: deps.secrets.list().length,
      dpapi: 'ok',
    });
  });

  /**
   * The provider catalogue: what the gateway knows about each provider and
   * which models are confirmed free.
   */
  app.get('/admin/catalog', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(await guard(request, reply))) return;
    reply.send({
      providers: PROVIDER_KINDS.map((kind) => {
        const catalog = catalogFor(kind);
        return {
          kind,
          label: catalog.label,
          baseUrl: catalog.baseUrl,
          modelsUrl: catalog.modelsUrl ?? null,
          requiresKey: catalog.requiresKey,
          freeWithoutCard: catalog.freeWithoutCard,
          freeTerms: catalog.freeTerms,
          caveats: catalog.caveats,
          docsUrl: catalog.docsUrl,
          shipStatus: catalog.shipStatus,
          // Transport facts from the registry: auth strategy, documented
          // capabilities, parameter quirks and the network policy applied to
          // this provider's base URL.
          registry: registryView(kind),
          models: catalog.models.map((model) => ({
            id: model.id,
            free: model.free,
            verified: model.verified,
            contextWindow: model.contextWindow ?? null,
            maxOutputTokens: model.maxOutputTokens ?? null,
            source: model.source,
            capabilities: registryView(kind).capabilities,
          })),
        };
      }),
    });
  });

  /** The current configuration, with secrets removed. */
  app.get('/admin/config', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(await guard(request, reply))) return;
    reply.send(sanitiseConfig(deps.getConfig()));
  });

  /** Update the routing settings. */
  app.put('/admin/routing', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(await guard(request, reply))) return;
    const parsed = routingPayloadSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).send({ error: { message: parsed.error.issues.map((i) => i.message).join('; ') } });
      return;
    }
    try {
      const current = deps.getConfig();
      const routing = { ...current.routing };
      if (parsed.data.mode !== undefined) routing.mode = parsed.data.mode;
      if (parsed.data.defaultModel !== undefined) routing.defaultModel = parsed.data.defaultModel;
      if (parsed.data.maxAttempts !== undefined) routing.maxAttempts = parsed.data.maxAttempts;
      if (parsed.data.cooldownMs !== undefined) routing.cooldownMs = parsed.data.cooldownMs;
      const breaker = { ...current.routing.circuitBreaker };
      const weights = { ...current.routing.weights };
      if (parsed.data.circuitBreaker) {
        if (parsed.data.circuitBreaker.failureThreshold !== undefined) {
          breaker.failureThreshold = parsed.data.circuitBreaker.failureThreshold;
        }
        if (parsed.data.circuitBreaker.openMs !== undefined) {
          breaker.openMs = parsed.data.circuitBreaker.openMs;
        }
      }
      if (parsed.data.weights) {
        if (parsed.data.weights.priority !== undefined) weights.priority = parsed.data.weights.priority;
        if (parsed.data.weights.latency !== undefined) weights.latency = parsed.data.weights.latency;
        if (parsed.data.weights.health !== undefined) weights.health = parsed.data.weights.health;
      }
      const next: GatewayConfig = {
        ...current,
        routing: { ...routing, circuitBreaker: breaker, weights },
      };
      reply.send(sanitiseConfig(await deps.updateConfig(next)));
    } catch (error) {
      sendError(reply, error);
    }
  });

  /** Update the gateway settings. */
  app.put('/admin/gateway', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(await guard(request, reply))) return;
    const body = request.body as { port?: number } | undefined;
    const port = body?.port;
    if (port !== undefined && (!Number.isInteger(port) || port < 1024 || port > 65535)) {
      reply.code(400).send({ error: { message: 'The port must be an integer between 1024 and 65535.' } });
      return;
    }
    try {
      const current = deps.getConfig();
      const next: GatewayConfig = {
        ...current,
        gateway: { ...current.gateway, ...(port === undefined ? {} : { port }) },
      };
      reply.send(sanitiseConfig(await deps.updateConfig(next)));
    } catch (error) {
      sendError(reply, error);
    }
  });

  /** Create or update a provider. */
  app.post('/admin/providers', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(await guard(request, reply))) return;
    const parsed = providerPayloadSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).send({
        error: { message: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') },
      });
      return;
    }
    const payload = parsed.data;

    try {
      const current = deps.getConfig();
      const providers = [...current.providers];
      const index = providers.findIndex((provider) => provider.id === payload.id);
      const existing = index >= 0 ? providers[index] : undefined;

      if (!payload.id) {
        reply.code(400).send({ error: { message: 'A provider id is required.' } });
        return;
      }

      // Build the provider record. The API key is handled separately and is
      // never part of the stored configuration.
      const { apiKey, removeKeyId, ...fields } = payload;
      const base: ProviderConfig = {
        ...(existing ?? {
          id: payload.id,
          kind: 'custom',
          label: payload.id,
          enabled: false,
          priority: 100,
          anonymous: false,
          models: [],
          keys: [],
        }),
        ...fields,
        id: payload.id,
      } as ProviderConfig;

      // A provider that requires a key must have at least one key.
      const catalog = catalogFor(base.kind);
      if (base.enabled && catalog.requiresKey && !base.anonymous && base.keys.length === 0) {
        reply.code(400).send({
          error: { message: 'Add an API key before enabling this provider.' },
        });
        return;
      }

      // A base URL that still holds a placeholder cannot work. The most
      // common one is the Cloudflare account id, which only the
      // administrator knows.
      if (base.baseUrl && base.baseUrl.includes('YOUR_ACCOUNT_ID')) {
        reply.code(400).send({
          error: {
            message:
              'The base URL still contains the YOUR_ACCOUNT_ID placeholder. Replace it with the real account id before saving.',
          },
        });
        return;
      }

      // Reject any model that is not explicitly marked free.
      const invalidModel = base.models.find((model) => !model.free);
      if (invalidModel) {
        reply.code(400).send({
          error: { message: `Model "${invalidModel.id}" is not marked as free and cannot be used.` },
        });
        return;
      }

      if (removeKeyId) {
        // Resolve the secret id *before* filtering: looking it up in the
        // already-filtered array always missed, so the ciphertext was never
        // removed and stayed on disk forever.
        const removed = base.keys.find((key) => key.id === removeKeyId);
        base.keys = base.keys.filter((key) => key.id !== removeKeyId);
        if (removed) await deps.secrets.remove(removed.secretId);
      }

      if (apiKey !== undefined) {
        const keyId = `key_${generateToken(6).replace(/[^a-zA-Z0-9]/g, '').slice(0, 8)}`;
        const secretId = deriveSecretId('sk', apiKey);
        await deps.secrets.set(secretId, 'provider-key', apiKey, `${base.label} key`);
        base.keys = [
          ...base.keys,
          {
            id: keyId,
            secretId,
            label: `Key ${base.keys.length + 1}`,
            enabled: true,
            priority: 100,
            failureThreshold: 3,
            cooldownMs: 60_000,
          },
        ];
      }

      if (index >= 0) providers[index] = base;
      else providers.push(base);

      const next: GatewayConfig = { ...current, providers };
      reply.send(sanitiseConfig(await deps.updateConfig(next)));
    } catch (error) {
      sendError(reply, error);
    }
  });

  /** Remove a single API key from a provider. */
  app.delete('/admin/providers/:id/keys/:keyId', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(await guard(request, reply))) return;
    const params = request.params as { id: string; keyId: string };
    try {
      const current = deps.getConfig();
      const provider = current.providers.find((entry) => entry.id === params.id);
      if (!provider) {
        reply.code(404).send({ error: { message: 'No such provider.' } });
        return;
      }
      const key = provider.keys.find((entry) => entry.id === params.keyId);
      if (!key) {
        reply.code(404).send({ error: { message: 'No such key.' } });
        return;
      }
      await deps.secrets.remove(key.secretId);
      const next: GatewayConfig = {
        ...current,
        providers: current.providers.map((entry) =>
          entry.id === params.id
            ? { ...entry, keys: entry.keys.filter((k) => k.id !== params.keyId) }
            : entry,
        ),
      };
      reply.send(sanitiseConfig(await deps.updateConfig(next)));
    } catch (error) {
      sendError(reply, error);
    }
  });

  /** Delete a provider and its stored keys. */
  app.delete('/admin/providers/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(await guard(request, reply))) return;
    const id = (request.params as { id: string }).id;
    try {
      const current = deps.getConfig();
      const provider = current.providers.find((entry) => entry.id === id);
      if (!provider) {
        reply.code(404).send({ error: { message: 'No such provider.' } });
        return;
      }
      for (const key of provider.keys) {
        await deps.secrets.remove(key.secretId);
      }
      const next: GatewayConfig = {
        ...current,
        providers: current.providers.filter((entry) => entry.id !== id),
      };
      reply.send(sanitiseConfig(await deps.updateConfig(next)));
    } catch (error) {
      sendError(reply, error);
    }
  });

  /** Add a model to a provider's allowlist. */
  app.post('/admin/providers/:id/models', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(await guard(request, reply))) return;
    const id = (request.params as { id: string }).id;
    const parsed = modelEntrySchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).send({ error: { message: parsed.error.issues.map((i) => i.message).join('; ') } });
      return;
    }
    if (!parsed.data.free) {
      reply.code(400).send({
        error: { message: 'Only models that are free may be added to the allowlist.' },
      });
      return;
    }
    try {
      const current = deps.getConfig();
      const provider = current.providers.find((entry) => entry.id === id);
      if (!provider) {
        reply.code(404).send({ error: { message: 'No such provider.' } });
        return;
      }
      const models = provider.models.filter((model) => model.id !== parsed.data.id);
      models.push(parsed.data);
      const next: GatewayConfig = {
        ...current,
        providers: current.providers.map((entry) =>
          entry.id === id ? { ...entry, models } : entry,
        ),
      };
      reply.send(sanitiseConfig(await deps.updateConfig(next)));
    } catch (error) {
      sendError(reply, error);
    }
  });

  /** Remove a model from a provider's allowlist. */
  app.delete('/admin/providers/:id/models/:model', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(await guard(request, reply))) return;
    const { id, model } = request.params as { id: string; model: string };
    try {
      const current = deps.getConfig();
      const next: GatewayConfig = {
        ...current,
        providers: current.providers.map((entry) =>
          entry.id === id
            ? { ...entry, models: entry.models.filter((entryModel) => entryModel.id !== model) }
            : entry,
        ),
      };
      reply.send(sanitiseConfig(await deps.updateConfig(next)));
    } catch (error) {
      sendError(reply, error);
    }
  });

  /** Runtime status: provider health, latency and available models. */
  app.get('/admin/status', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(await guard(request, reply))) return;
    const router = deps.getRouter();
    const health = routerHealth(router);
    reply.send({
      health,
      models: router.availableModels().map((entry) => ({
        model: entry.model.id,
        providerId: entry.providerId,
        providerLabel: entry.providerLabel,
        verified: entry.model.verified,
      })),
      secrets: deps.secrets.list().map((record) => ({
        id: record.id,
        kind: record.kind,
        label: record.label ?? null,
        createdAt: record.createdAt,
        // The value is never disclosed.
        value: null,
      })),
    });
  });

  /** Check for a newer release on GitHub. */
  app.get('/admin/update-check', async (request, reply) => {
    if (!(await guard(request, reply))) return;
    const latest = (globalThis as any).__muktodwarLatest ?? null;
    reply.send({ current: GATEWAY_VERSION, latest });
  });

  /** Rotate the gateway token. The new value is returned exactly once. */
  app.post('/admin/tokens/gateway/rotate', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(await guard(request, reply))) return;
    const token = generateToken(32);
    const secretId = deriveSecretId('gwt', token);
    const existing = deps.secrets.list().find((record) => record.kind === 'gateway-token');
    if (existing) await deps.secrets.remove(existing.id);
    await deps.secrets.set(secretId, 'gateway-token', token, 'Gateway token');
    registerSecretValue(token);
    reply.send({ token });
  });

  /** Rotate the admin token. The new value is returned exactly once. */
  app.post('/admin/tokens/admin/rotate', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(await guard(request, reply))) return;
    const token = generateToken(32);
    const secretId = deriveSecretId('adt', token);
    const existing = deps.secrets.list().find((record) => record.kind === 'admin-token');
    if (existing) await deps.secrets.remove(existing.id);
    await deps.secrets.set(secretId, 'admin-token', token, 'Admin token');
    registerSecretValue(token);
    writeFileSync(adminTokenRotatedPath(), new Date().toISOString(), { mode: 0o600 });
    // Force re-authentication everywhere: the old token is dead, so every
    // session issued against it must die with it.
    deps.sessions.revokeAll();
    clearAdminSessionCookie(reply);
    reply.send({ token });
  });

  /**
   * Reveal the gateway token, on an explicit operator action.
   *
   * The console never fetches this on load: the playground runs server-side
   * and needs no token, and client snippets use a placeholder. This endpoint
   * exists so an operator can copy their own credential into a client, and it
   * is protected by the admin session, the same-origin check, the admin
   * read bucket and a `no-store` cache directive.
   */
  app.get('/admin/tokens/gateway/reveal', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(await guard(request, reply))) return;
    reply.header('cache-control', 'no-store');
    const records = deps.secrets.list().filter((record) => record.kind === 'gateway-token');
    const first = records[0];
    if (!first) {
      reply.code(404).send({ error: { message: 'No gateway token exists yet.', type: 'not_found' } });
      return;
    }
    const token = await deps.secrets.get(first.id).catch(() => null);
    if (!token) {
      reply.code(404).send({ error: { message: 'The gateway token could not be read.', type: 'not_found' } });
      return;
    }
    reply.send({ token });
  });

  /**
   * Local usage analytics.
   *
   * Counts, durations and identifiers only. No prompt, response, header or
   * credential is ever retained by the recorder, so this endpoint cannot
   * become a content leak.
   */
  app.get('/admin/analytics', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(await guard(request, reply))) return;
    reply.send({
      ...deps.metrics.snapshot(),
      limits: deps.rateLimiter.snapshot(),
      gatewayVersion: GATEWAY_VERSION,
    });
  });

  /** Clear the analytics counters. */
  app.post('/admin/analytics/reset', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(await guard(request, reply))) return;
    deps.metrics.reset();
    reply.send({ ok: true, analytics: deps.metrics.snapshot() });
  });

  /**
   * Run provider diagnostics.
   *
   * One bounded model listing per enabled provider. No prompt tokens are
   * spent and no credential is returned.
   */
  app.get('/admin/diagnostics', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(await guard(request, reply))) return;
    const report = await runDiagnostics({
      config: deps.getConfig(),
      secrets: deps.secrets,
      health: deps.getRouter().health,
      ...(deps.diagnosticsFetcher === undefined ? {} : { fetcher: deps.diagnosticsFetcher }),
      ...(deps.now === undefined ? {} : { now: deps.now }),
    });
    reply.send(report);
  });

  /**
   * Explain how a model would be routed, without contacting anything.
   *
   * This is the transparency contract: an operator can see every candidate,
   * the signal behind its score, and the reason each rejected candidate was
   * rejected.
   */
  app.get('/admin/routing/explain', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(await guard(request, reply))) return;
    const query = request.query as { model?: string; route?: string };
    const requirement =
      query.route === 'embeddings' || query.route === 'images' ? query.route : 'chat';
    const model = (query.model ?? '').trim();
    try {
      reply.send(await deps.getRouter().explain(model, requirement as RouteRequirement));
    } catch (error) {
      sendError(reply, error);
    }
  });

  /**
   * Export the configuration.
   *
   * The document carries no key material and no secret ids, so it is safe to
   * commit to a private repository or copy to another machine.
   */
  app.get('/admin/config/export', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(await guard(request, reply))) return;
    const document = exportConfig(deps.getConfig());
    reply.header('content-disposition', 'attachment; filename="muktodwar-config.json"');
    reply.send(document);
  });

  /**
   * Import a configuration export.
   *
   * Validation runs first, the running configuration is only replaced once
   * the whole document is accepted, and stored API keys are never touched.
   */
  app.post('/admin/config/import', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(await guard(request, reply))) return;
    const body = request.body as { document?: unknown; dryRun?: boolean } | undefined;
    if (!body || body.document === undefined) {
      reply.code(400).send({ error: { message: 'A "document" field is required.', type: 'bad_request' } });
      return;
    }
    const current = deps.getConfig();
    const knownSecretIds = new Set(deps.secrets.list().map((record) => record.id));
    try {
      const { config, summary } = prepareImport(body.document, current, {
        hasSecret: (secretId) => knownSecretIds.has(secretId),
      });
      if (body.dryRun === true) {
        reply.send({ ok: true, dryRun: true, summary });
        return;
      }
      const saved = await deps.updateConfig(config);
      reply.send({ ok: true, dryRun: false, summary, config: sanitiseConfig(saved) });
    } catch (error) {
      if (error instanceof ConfigImportError) {
        reply.code(400).send({ error: { message: error.message, type: 'invalid_config', issues: error.issues } });
        return;
      }
      sendError(reply, error);
    }
  });

  /**
   * Run a playground request server-side.
   *
   * The console used to fetch the gateway token and call `/v1` from the
   * browser, which put the root API credential in frontend code. This route
   * resolves the same router in-process instead: the token never leaves the
   * server, and the snippet the operator copies contains a placeholder.
   */
  app.post('/admin/playground/chat', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(await guard(request, reply))) return;

    const body = (request.body ?? {}) as {
      model?: unknown;
      stream?: unknown;
      temperature?: unknown;
      system?: unknown;
      messages?: unknown;
    };

    const messages: Array<{ role: 'user' | 'assistant' | 'system'; content: string }> = [];
    if (typeof body.system === 'string' && body.system.trim() !== '') {
      messages.push({ role: 'system', content: body.system.slice(0, 20_000) });
    }
    if (Array.isArray(body.messages)) {
      for (const entry of body.messages.slice(0, 32)) {
        const message = entry as { role?: unknown; content?: unknown };
        if (typeof message.content !== 'string') continue;
        const role = message.role === 'assistant' ? 'assistant' : 'user';
        messages.push({ role, content: message.content.slice(0, 60_000) });
      }
    }
    if (messages.filter((message) => message.role !== 'system').length === 0) {
      reply.code(400).send({ error: { message: 'At least one user message is required.', type: 'bad_request' } });
      return;
    }

    const model = typeof body.model === 'string' ? body.model.slice(0, 200) : '';
    const temperature =
      typeof body.temperature === 'number' && body.temperature >= 0 && body.temperature <= 2
        ? body.temperature
        : undefined;
    const streaming = body.stream === true;
    const config = deps.getConfig();
    const router = deps.getRouter();
    const signal = request.raw.signal ?? new AbortController().signal;
    const timeoutMs = streaming ? config.gateway.streamTimeoutMs : config.gateway.requestTimeoutMs;
    const startedAt = Date.now();
    {
      const chatRequest = {
        // An empty model is the gateway's documented "pick the best free
        // model" case, which the router resolves through the same allowlist.
        model,
        messages,
        ...(temperature === undefined ? {} : { temperature }),
        stream: streaming,
      };

      try {
        if (streaming) {
          const { result, candidate, trace } = await router.stream(chatRequest, { signal, timeoutMs });
          reply.header('x-muktodwar-route', routeHeader(candidate.provider.id, candidate.model.id, trace.attempts.length));
          await streamSse(reply, result, { signal, idleTimeoutMs: config.gateway.streamIdleTimeoutMs });
          return;
        }

        const { result, candidate, trace } = await router.complete(chatRequest, { signal, timeoutMs });
        reply.send({
          ...result.body,
          model: candidate.model.id,
          muktodwar: {
            providerId: candidate.provider.id,
            providerLabel: candidate.provider.label,
            keyId: candidate.keyId,
            attempts: trace.attempts.length + 1,
            latencyMs: Date.now() - startedAt,
            decision: trace.decision,
            eligible: trace.eligible,
          },
        });
      } catch (error) {
        sendError(reply, error);
      }
    }
  });
}

/** Extract the health snapshot from the router. */
function routerHealth(router: Router): unknown {
  const health = (router as unknown as { health?: { snapshot: () => unknown } }).health;
  return health?.snapshot() ?? [];
}

/**
 * Remove secret-adjacent detail from the configuration before sending it.
 *
 * The configuration never contains key material, but the secret ids are
 * internal handles, so they are replaced with opaque labels.
 */
function sanitiseConfig(config: GatewayConfig): unknown {
  return {
    version: config.version,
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
      // Key material is never included. Only non-sensitive metadata is.
      keys: provider.keys.map((key) => ({
        id: key.id,
        label: key.label ?? null,
        enabled: key.enabled,
        priority: key.priority,
        failureThreshold: key.failureThreshold,
        cooldownMs: key.cooldownMs,
        hasValue: true,
      })),
    })),
  };
}
