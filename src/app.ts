/**
 * Application assembly.
 *
 * Builds the Fastify instance, registers the security hooks, and mounts the
 * public API, the admin API and the static admin UI.
 */

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import { ConfigStore } from './config/store.js';
import type { GatewayConfig } from './config/schema.js';
import { HealthTracker } from './providers/health.js';
import { Router } from './providers/router.js';
import { SecretStore } from './security/secret-store.js';
import { AdminSessionStore } from './security/auth.js';
import { assertLoopbackBind, isAllowedHostHeader } from './security/localhost.js';
import { registerPublicRoutes } from './api/routes.js';
import { registerAnthropicRoutes } from './api/anthropic.js';
import { registerAdminRoutes } from './api/admin.js';
import { redactRequestSummary, redactValue } from './security/redact.js';
import { moduleDirectory } from './module-dir.js';
import { MetricsRecorder } from './observability/metrics.js';
import { RateLimiter } from './security/rate-limit.js';
import { clientKeyFor } from './security/rate-limit.js';
import { extractBearerToken } from './security/auth.js';

/** Everything the application needs, injected so tests can substitute it. */
export interface AppDependencies {
  readonly configStore: ConfigStore;
  readonly secrets: SecretStore;
  readonly health: HealthTracker;
  readonly sessions: AdminSessionStore;
  /** Usage metrics. Created on demand so existing callers stay valid. */
  readonly metrics?: MetricsRecorder;
  /** Shared rate limiter. Created on demand so existing callers stay valid. */
  readonly rateLimiter?: RateLimiter;
  /** Injected clock, for deterministic diagnostics in tests. */
  readonly now?: () => number;
  /** Injected transport, so a test never reaches the network. */
  readonly diagnosticsFetcher?: typeof fetch;
}

/** The assembled application. */
export interface GatewayApp {
  readonly app: FastifyInstance;
  readonly router: Router;
  readonly config: () => GatewayConfig;
  readonly health: HealthTracker;
  readonly sessions: AdminSessionStore;
  readonly metrics: MetricsRecorder;
  readonly rateLimiter: RateLimiter;
}

/** Locate the static UI directory. */
function findUiDir(): string | null {
  const here = moduleDirectory();
  const candidates = [
    resolve(here, '..', 'ui'),
    resolve(here, '..', '..', 'src', 'ui'),
    resolve(process.cwd(), 'src', 'ui'),
    resolve(process.cwd(), 'ui'),
    resolve(dirname(process.execPath), 'ui'),
    resolve(dirname(process.execPath), 'src', 'ui'),
    resolve(dirname(process.execPath), '..', 'ui'),
  ];
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'index.html'))) return candidate;
  }
  return null;
}

/**
 * Build the gateway application.
 *
 * The listener is not started here; the caller decides when and where to
 * bind, after the localhost guard has run.
 */
export async function buildApp(deps: AppDependencies): Promise<GatewayApp> {
  const config = deps.configStore.get();

  // Fail closed if the configuration does not guarantee a loopback bind.
  assertLoopbackBind(config.gateway.host);

  const app = Fastify({
    logger: {
      level: process.env.LOG_LEVEL ?? 'info',
      // Never let a secret reach the log stream.
      serializers: {
        req: (request: { method: string; url: string }) =>
          redactRequestSummary({ method: request.method, url: request.url }),
      },
    },
    // Bounded request size. A larger body is rejected by Fastify itself.
    bodyLimit: config.gateway.maxBodyBytes,
    // The gateway is local-only; do not advertise the server version.
    trustProxy: false,
    // Bound the time a request may occupy a connection.
    requestTimeout: config.gateway.requestTimeoutMs,
    connectionTimeout: 30_000,
    keepAliveTimeout: 15_000,
  });

  const health = deps.health;
  const sessions = deps.sessions;
  const metrics = deps.metrics ?? new MetricsRecorder();
  const rateLimiter = deps.rateLimiter ?? new RateLimiter();

  const router = new Router({
    config: deps.configStore.get(),
    secrets: deps.secrets,
    health,
  });

  /** Rebuild the router after a configuration change. */
  const currentRouter = (): Router => {
    const latest = deps.configStore.get();
    // The router reads its configuration through the store, so a new router
    // is only needed when the provider set changes shape. Creating it per
    // call is cheap and guarantees consistency.
    return new Router({ config: latest, secrets: deps.secrets, health });
  };

  // Cookies carry the admin session; the static plugin serves the admin UI.
  await app.register(fastifyCookie);
  const uiDir = findUiDir() ?? resolve(process.cwd(), 'src', 'ui');
  const brandDir = [resolve(process.cwd(), 'assets', 'brand'), resolve(dirname(process.execPath), 'assets', 'brand'), resolve(dirname(process.execPath), '..', 'assets', 'brand')].find((d) => existsSync(join(d, 'muktodwar-mark.svg'))) ?? resolve(process.cwd(), 'assets', 'brand');
  await app.register(fastifyStatic, {
    root: uiDir,
    prefix: '/ui/',
    index: false,
  });
  await app.register(fastifyStatic, {
    root: brandDir,
    prefix: '/brand/',
    index: false,
    decorateReply: false,
  });

  // The admin console's fonts are self-hosted WOFF2 files, served from the
  // same origin so the UI never needs to reach a remote font provider.
  const fontDir = [resolve(process.cwd(), 'assets', 'fonts'), resolve(dirname(process.execPath), 'assets', 'fonts'), resolve(dirname(process.execPath), '..', 'assets', 'fonts')].find((d) => existsSync(join(d, 'inter.woff2'))) ?? resolve(process.cwd(), 'assets', 'fonts');
  await app.register(fastifyStatic, {
    root: fontDir,
    prefix: '/fonts/',
    index: false,
    decorateReply: false,
  });

  // The admin shell is read once at startup and served from memory.
  const shell = await readFile(join(uiDir, 'index.html'), 'utf8').catch(() => null);

  /**
   * Reject requests whose Host header is not loopback.
   *
   * This blocks DNS rebinding, where a remote page resolves an
   * attacker-controlled hostname to 127.0.0.1 and then talks to the gateway
   * as if it were a trusted local origin.
   */
  app.addHook('onRequest', async (request, reply) => {
    if (!isAllowedHostHeader(request.headers.host)) {
      reply.code(421).send({
        error: { message: 'The gateway only accepts requests addressed to the loopback interface.', type: 'misdirected_request' },
      });
    }
  });

  /**
   * Rate limit every metered route.
   *
   * The gateway is loopback-only, but loopback is shared with every other
   * local process. Without a cap, one runaway client exhausts the free tier
   * of every configured provider for the rest of the day.
   *
   * The token exchange is exempt here because its handler owns a stricter,
   * lockout-aware bucket.
   */
  app.addHook('onRequest', async (request, reply) => {
    const url = request.url;
    if (url === '/admin/session') return;

    let rateClass: string | null = null;
    if (url.startsWith('/v1/')) rateClass = 'v1';
    else if (url.startsWith('/admin/')) {
      rateClass = request.method === 'GET' ? 'admin-read' : 'admin-write';
    }
    if (rateClass === null) return;

    // Bucket per credential when one is presented, so a runaway client cannot
    // spend another client's budget. `x-api-key` is included because the
    // Anthropic surface authenticates with it.
    const presented =
      extractBearerToken(request.headers.authorization) ??
      (typeof request.headers['x-api-key'] === 'string' ? request.headers['x-api-key'] : null);
    const decision = rateLimiter.take(rateClass, clientKeyFor(request.ip, presented));
    if (decision.allowed) {
      reply.header('x-ratelimit-limit', String(decision.limit));
      reply.header('x-ratelimit-remaining', String(decision.remaining));
      return;
    }

    reply
      .code(429)
      .header('retry-after', String(decision.retryAfterSeconds))
      .header('x-ratelimit-limit', String(decision.limit))
      .header('x-ratelimit-remaining', '0')
      .send({
        error: {
          message: `The gateway rate limit was reached. Retry in ${decision.retryAfterSeconds} second(s).`,
          type: 'rate_limit_error',
          code: 'rate_limited',
        },
      });
  });

  /**
   * Security headers for everything the gateway serves.
   *
   * The console executes first-party module script from the same origin and
   * nothing else, so a strict policy costs nothing and removes a whole class
   * of injection risk.
   */
  app.addHook('onSend', async (request, reply, payload) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('x-frame-options', 'DENY');
    reply.header('cross-origin-opener-policy', 'same-origin');
    reply.header('cross-origin-resource-policy', 'same-origin');
    if (request.url === '/' || request.url.startsWith('/ui/')) {
      reply.header(
        'content-security-policy',
        [
          "default-src 'self'",
          "script-src 'self'",
          "style-src 'self' 'unsafe-inline'",
          "img-src 'self' data:",
          "font-src 'self'",
          "connect-src 'self'",
          "form-action 'none'",
          "frame-ancestors 'none'",
          "base-uri 'none'",
          "object-src 'none'",
        ].join('; '),
      );
    }
    return payload;
  });

  /**
   * Redact anything that reaches the log.
   */
  app.addHook('onResponse', async (request, reply) => {
    request.log.info(
      redactValue({
        ...redactRequestSummary({
          method: request.method,
          url: request.url,
          statusCode: reply.statusCode,
          durationMs: reply.elapsedTime,
        }),
      }),
    );
  });

  await registerPublicRoutes(app, {
    getConfig: () => deps.configStore.get(),
    getRouter: currentRouter,
    secrets: deps.secrets,
    metrics,
  });

  // The Anthropic-compatible surface. Claude Code and the Anthropic SDKs speak
  // `POST /v1/messages`; translating it here is what lets those tools run on
  // the free models this gateway is allowed to use. It is registered after the
  // public routes so the two surfaces share the same auth, rate limit, router
  // and metrics.
  await registerAnthropicRoutes(app, {
    getConfig: () => deps.configStore.get(),
    getRouter: currentRouter,
    secrets: deps.secrets,
    metrics,
  });

  await registerAdminRoutes(app, {
    getConfig: () => deps.configStore.get(),
    updateConfig: (next) => deps.configStore.update(next),
    secrets: deps.secrets,
    sessions,
    getRouter: currentRouter,
    metrics,
    rateLimiter,
    ...(deps.now === undefined ? {} : { now: deps.now }),
    ...(deps.diagnosticsFetcher === undefined ? {} : { diagnosticsFetcher: deps.diagnosticsFetcher }),
  });

  // Serve the admin UI shell from the same origin as the API.
  if (shell !== null) {
    app.get('/', async (_request, reply) => {
      reply.type('text/html; charset=utf-8');
      return reply.send(shell);
    });
  }

  app.setNotFoundHandler(async (request, reply) => {
    if (request.url.startsWith('/v1/') || request.url.startsWith('/admin/')) {
      reply.code(404).send({
        error: { message: 'Not found.', type: 'invalid_request_error', code: 'unknown_route' },
      });
      return;
    }
    reply.code(404).send({ error: { message: 'Not found.' } });
  });

  app.setErrorHandler(async (error: unknown, request, reply) => {
    const candidate = error as { statusCode?: number; message?: string };
    const statusCode = candidate.statusCode && candidate.statusCode >= 400 ? candidate.statusCode : 500;
    request.log.error(
      redactValue({ err: error, statusCode, url: request.url }),
    );
    if (reply.sent) return;
    reply.code(statusCode).send({
      error: {
        message:
          statusCode >= 500
            ? 'The gateway encountered an internal error.'
            : (candidate.message ?? 'The request was rejected.'),
        type: statusCode >= 500 ? 'api_error' : 'invalid_request_error',
      },
    });
  });

  return {
    app,
    router,
    config: () => deps.configStore.get(),
    health,
    sessions,
    metrics,
    rateLimiter,
  };
}
