/**
 * Public API routes: the OpenAI-compatible surface.
 *
 * These routes are the contract that OpenCode, PHP clients and JavaScript
 * clients program against. They mirror the OpenAI Chat Completions API
 * closely enough that the official SDKs work unchanged.
 *
 * Every handler follows the same shape: authenticate, validate, route, and
 * record one measurement. The measurement never contains prompt or response
 * text — only counts, durations, identifiers and an error class.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { GATEWAY_AUTO_MODEL, Router, RoutingError } from '../providers/router.js';
import { ProviderError } from '../providers/types.js';
import type { ChatCompletionRequest } from '../providers/types.js';
import { countCacheMarkers, noteCacheMarkers } from './cache-accounting.js';
import { SecretStore } from '../security/secret-store.js';
import { assertGatewayToken } from '../security/auth.js';
import type { GatewayConfig } from '../config/schema.js';
import { GATEWAY_VERSION } from '../version.js';
import { registerSecretValue } from '../security/redact.js';
import {
  estimateCompletionTokens,
  estimatePromptTokens,
  MetricsRecorder,
} from '../observability/metrics.js';
import type { OutcomeClass, RouteClass } from '../observability/metrics.js';
import { streamSse } from './sse.js';

/** Schema for the chat completions request body. */
const chatRequestSchema = z.object({
  model: z.string().max(200).optional(),
  messages: z
    .array(
      z.object({
        role: z.enum(['system', 'user', 'assistant', 'tool', 'developer']),
        content: z.unknown().optional(),
        name: z.string().max(120).optional(),
        tool_call_id: z.string().max(120).optional(),
        tool_calls: z.array(z.record(z.string(), z.unknown())).optional(),
      }),
    )
    .min(1, 'At least one message is required.'),
  stream: z.boolean().optional(),
  temperature: z.number().min(0).max(2).optional(),
  top_p: z.number().min(0).max(1).optional(),
  max_tokens: z.number().int().positive().max(1_000_000).optional(),
  max_completion_tokens: z.number().int().positive().max(1_000_000).optional(),
  stop: z.union([z.string().max(200), z.array(z.string().max(200)).max(8)]).optional(),
  presence_penalty: z.number().min(-2).max(2).optional(),
  frequency_penalty: z.number().min(-2).max(2).optional(),
  seed: z.number().int().optional(),
  n: z.number().int().min(1).max(8).optional(),
  tools: z.array(z.record(z.string(), z.unknown())).max(64).optional(),
  tool_choice: z.unknown().optional(),
  response_format: z.record(z.string(), z.unknown()).optional(),
  user: z.string().max(200).optional(),
  // A client may ask for the final usage chunk explicitly. The gateway also
  // sets it for providers whose documentation says the field is understood.
  stream_options: z.object({ include_usage: z.boolean().optional() }).optional(),
});

/** Schema for an embedding request. */
const embedRequestSchema = z.object({
  model: z.string().max(200).optional(),
  input: z.string().max(1_000_000),
});

/** Schema for an image request. */
const imageRequestSchema = z.object({
  prompt: z.string().max(1000),
  size: z.enum(['256x256', '512x512', '1024x1024']).optional(),
  model: z.string().max(100).optional(),
});

/** Schema for a Responses API request. */
const responsesRequestSchema = z.object({
  model: z.string().max(200),
  instructions: z.string().max(4000),
  input: z.string().max(10000),
  temperature: z.number().min(0).max(2).optional(),
  max_tokens: z.number().int().positive().max(1_000_000).optional(),
  stream: z.boolean().optional(),
});

/** Dependencies of the public routes. */
export interface PublicRouteDependencies {
  readonly getConfig: () => GatewayConfig;
  readonly getRouter: () => Router;
  readonly secrets: SecretStore;
  readonly metrics: MetricsRecorder;
}

/** Convert a validation failure into an OpenAI-shaped error body. */
function validationErrorBody(error: z.ZodError): Record<string, unknown> {
  return {
    error: {
      message: error.issues.map((issue) => issue.message).join('; '),
      type: 'invalid_request_error',
      param: error.issues[0]?.path.join('.') ?? null,
      code: 'invalid_request',
    },
  };
}

/** The OpenAI-shaped authentication failure. */
function unauthorizedBody(message: string): Record<string, unknown> {
  return { error: { message, type: 'authentication_error', code: 'invalid_api_key' } };
}

/** Map an outcome onto the error class recorded in the metrics. */
function classifyError(error: unknown): { outcome: OutcomeClass; category: string } {
  if (error instanceof RoutingError) {
    return { outcome: 'routing_error', category: error.code };
  }
  if (error instanceof ProviderError) {
    return {
      outcome: error.rateLimited ? 'rate_limited' : 'provider_error',
      category: error.code ?? (error.authFailure ? 'auth_failure' : 'provider_error'),
    };
  }
  const name = error instanceof Error ? error.name : 'unknown';
  if (name === 'AbortError') return { outcome: 'cancelled', category: 'client_closed' };
  return { outcome: 'internal_error', category: name.slice(0, 40) };
}

/**
 * Extract the provider-reported usage block, when the provider sent one.
 *
 * `prompt_tokens_details.cached_tokens` is the provider's own prompt-cache
 * read count (OpenRouter and Gemini's OpenAI-compatible endpoint both report
 * it). Without reading it, a turn that was billed at the cache rate looks
 * exactly like one that was not, and the operator has no way to tell whether
 * caching is working.
 */
export function reportedUsage(body: unknown): {
  prompt?: number | undefined;
  completion?: number | undefined;
  cached?: number | undefined;
  cacheWrite?: number | undefined;
  reported: boolean;
} {
  if (!body || typeof body !== 'object') return { reported: false };
  const usage = (
    body as {
      usage?: {
        prompt_tokens?: unknown;
        completion_tokens?: unknown;
        prompt_tokens_details?: { cached_tokens?: unknown; cache_write_tokens?: unknown };
      };
    }
  ).usage;
  if (!usage || typeof usage !== 'object') return { reported: false };
  const number = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
  const prompt = number(usage.prompt_tokens);
  const completion = number(usage.completion_tokens);
  const cached = number(usage.prompt_tokens_details?.cached_tokens);
  const cacheWrite = number(usage.prompt_tokens_details?.cache_write_tokens);
  return {
    ...(prompt === undefined ? {} : { prompt }),
    ...(completion === undefined ? {} : { completion }),
    ...(cached === undefined ? {} : { cached }),
    ...(cacheWrite === undefined ? {} : { cacheWrite }),
    // A block that carries no token count is not a measurement; counting it as
    // one would inflate `reportedRequests` and hide the estimation.
    reported: prompt !== undefined || completion !== undefined,
  };
}

/** The text a completion produced, used only to estimate tokens. */
function completionText(body: unknown): string {
  if (!body || typeof body !== 'object') return '';
  const choices = (body as { choices?: unknown }).choices;
  if (!Array.isArray(choices)) return '';
  let text = '';
  for (const choice of choices) {
    const content = (choice as { message?: { content?: unknown } })?.message?.content;
    if (typeof content === 'string') text += content;
  }
  return text;
}

/** Register the public API routes. */
export async function registerPublicRoutes(
  app: FastifyInstance,
  deps: PublicRouteDependencies,
): Promise<void> {
  /**
   * Liveness and readiness.
   *
   * Deliberately unauthenticated: it exposes no secret and no configuration
   * detail, and clients need it before they have a token.
   */
  app.get('/health', async () => {
    const config = deps.getConfig();
    const router = deps.getRouter();
    const models = router.availableModels();
    return {
      status: 'ok',
      version: GATEWAY_VERSION,
      uptimeSeconds: Math.round(process.uptime()),
      providers: config.providers.filter((provider) => provider.enabled).length,
      models: models.length,
    };
  });

  /**
   * List the free models the gateway can serve.
   */
  app.get('/v1/models', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      await assertGatewayToken(request, deps.secrets);
    } catch (error) {
      reply.code(401).send(unauthorizedBody(error instanceof Error ? error.message : 'Unauthorized.'));
      return;
    }

    const router = deps.getRouter();
    const config = deps.getConfig();
    const created = Math.floor(Date.now() / 1000);
    const data = router.availableModels().map((entry) => ({
      id: entry.model.id,
      object: 'model',
      created,
      owned_by: entry.providerId,
      // Expose the free status so clients can assert on it.
      free: true,
      verified: entry.model.verified,
      ...(entry.model.capabilities ? { capabilities: entry.model.capabilities } : {}),
    }));

    // The gateway's own auto model comes first: it is the id a client can
    // be configured with once and keep using when the allowlist changes.
    if (data.length > 0) {
      data.unshift({
        id: GATEWAY_AUTO_MODEL,
        object: 'model',
        created,
        owned_by: 'muktodwar',
        free: true,
        verified: true,
        capabilities: ['chat', 'stream'],
      });
    }

    // The configured default follows the auto model, then the rest
    // alphabetically, so a client's model picker is stable and predictable.
    const defaultModel = config.routing.defaultModel;
    data.sort((a, b) => {
      if (a.id === GATEWAY_AUTO_MODEL) return -1;
      if (b.id === GATEWAY_AUTO_MODEL) return 1;
      if (a.id === defaultModel) return -1;
      if (b.id === defaultModel) return 1;
      return a.id.localeCompare(b.id);
    });

    reply.send({ object: 'list', data });
  });

  /**
   * Create an embedding vector.
   */
  app.post('/v1/embeddings', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      await assertGatewayToken(request, deps.secrets);
    } catch (error) {
      reply.code(401).send(unauthorizedBody(error instanceof Error ? error.message : 'Unauthorized.'));
      return;
    }

    const parsed = embedRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).send(validationErrorBody(parsed.error));
      return;
    }

    const body = parsed.data as { model?: string; input: string };
    const router = deps.getRouter();
    const config = deps.getConfig();
    const requestSignal = request.raw.signal ?? new AbortController().signal;
    const timeoutMs = config.gateway.requestTimeoutMs;
    const startedAt = Date.now();

    try {
      const { result, candidate, trace } = await router.embed(body, { signal: requestSignal, timeoutMs });
      deps.metrics.record({
        route: 'embeddings',
        requestedModel: body.model ?? '',
        resolvedModel: candidate.model.id,
        providerId: candidate.provider.id,
        providerLabel: candidate.provider.label,
        keyId: candidate.keyId,
        stream: false,
        outcome: 'success',
        latencyMs: Date.now() - startedAt,
        attempts: trace.attempts.length + 1,
        decision: trace.decision,
        estimatedPromptTokens: Math.ceil(body.input.length / 4),
        reportedPromptTokens: result.usage.prompt_tokens,
      });

      const payload = {
        object: 'embedding',
        model: result.model,
        created: Math.floor(Date.now() / 1000),
        data: result.data.map((item) => ({
          object: 'embedding',
          embedding: item.embedding,
          index: item.index,
        })),
        usage: result.usage,
      };
      reply.header('x-muktodwar-route', routeHeader(candidate.provider.id, candidate.model.id, trace.attempts.length));
      reply.send(payload);
    } catch (error) {
      recordFailure(deps, 'embeddings', body.model, startedAt, false, error);
      if (reply.sent) return;
      sendError(reply, error);
    }
  });

  /**
   * Chat completions, streaming and non-streaming.
   */
  app.post('/v1/chat/completions', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      await assertGatewayToken(request, deps.secrets);
    } catch (error) {
      reply.code(401).send(unauthorizedBody(error instanceof Error ? error.message : 'Unauthorized.'));
      return;
    }

    const parsed = chatRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).send(validationErrorBody(parsed.error));
      return;
    }

    const body = parsed.data as ChatCompletionRequest;
    const config = deps.getConfig();
    const router = deps.getRouter();
    const streaming = body.stream === true;

    // The client abort signal cancels the upstream request. A real
    // `http.IncomingMessage` always carries one; fall back to an inert
    // signal so the adapter never receives undefined.
    const requestSignal = request.raw.signal ?? new AbortController().signal;
    const timeoutMs = streaming ? config.gateway.streamTimeoutMs : config.gateway.requestTimeoutMs;
    const startedAt = Date.now();
    const promptTokens = estimatePromptTokens(body.messages);
    const cacheMarkers = countCacheMarkers(body.messages);

    try {
      if (streaming) {
        const { result, candidate, trace } = await router.stream(body, { signal: requestSignal, timeoutMs });
        reply.header('x-muktodwar-route', routeHeader(candidate.provider.id, candidate.model.id, trace.attempts.length));
        noteCacheMarkers(deps, candidate.provider.kind, cacheMarkers, reply);
        const outcome = await streamSse(reply, result, {
          signal: requestSignal,
          idleTimeoutMs: config.gateway.streamIdleTimeoutMs,
        });
        const streamed = outcome.usage;
        deps.metrics.record({
          route: 'chat',
          requestedModel: body.model ?? '',
          resolvedModel: candidate.model.id,
          providerId: candidate.provider.id,
          providerLabel: candidate.provider.label,
          keyId: candidate.keyId,
          stream: true,
          outcome: outcome.aborted ? 'cancelled' : outcome.failed ? 'provider_error' : 'success',
          latencyMs: Date.now() - startedAt,
          attempts: trace.attempts.length + 1,
          decision: trace.decision,
          // A provider that measured the turn is believed; the estimate is only
          // used when it did not.
          usageReported: streamed !== undefined,
          ...(streamed?.prompt === undefined ? { estimatedPromptTokens: promptTokens } : { reportedPromptTokens: streamed.prompt }),
          // A stream without a usage block gives no reliable completion count —
          // SSE framing bytes are not text — so nothing is invented here.
          ...(streamed?.completion === undefined ? {} : { reportedCompletionTokens: streamed.completion }),
          ...(streamed?.cached === undefined ? {} : { reportedCachedPromptTokens: streamed.cached }),
          ...(streamed?.cacheWrite === undefined ? {} : { reportedCacheWriteTokens: streamed.cacheWrite }),
          autoRouted: trace.auto,
          ...(outcome.failed ? { errorCategory: 'stream_interrupted' } : {}),
        });
        return;
      }

      const { result, candidate, trace } = await router.complete(body, { signal: requestSignal, timeoutMs });

      // Rewrite the model id to the one actually served, so clients see the
      // upstream model rather than an alias.
      const payload = { ...result.body, model: candidate.model.id };
      noteCacheMarkers(deps, candidate.provider.kind, cacheMarkers, reply);
      const usage = reportedUsage(result.body);
      deps.metrics.record({
        route: 'chat',
        requestedModel: body.model ?? '',
        resolvedModel: candidate.model.id,
        providerId: candidate.provider.id,
        providerLabel: candidate.provider.label,
        keyId: candidate.keyId,
        stream: false,
        outcome: 'success',
        latencyMs: Date.now() - startedAt,
        attempts: trace.attempts.length + 1,
        decision: trace.decision,
        usageReported: usage.reported,
        ...(usage.prompt === undefined
          ? { estimatedPromptTokens: promptTokens }
          : { reportedPromptTokens: usage.prompt }),
        ...(usage.completion === undefined
          ? { estimatedCompletionTokens: estimateCompletionTokens(completionText(result.body)) }
          : { reportedCompletionTokens: usage.completion }),
        ...(usage.cached === undefined ? {} : { reportedCachedPromptTokens: usage.cached }),
        ...(usage.cacheWrite === undefined ? {} : { reportedCacheWriteTokens: usage.cacheWrite }),
        autoRouted: trace.auto,
      });
      reply.header('x-muktodwar-route', routeHeader(candidate.provider.id, candidate.model.id, trace.attempts.length));
      reply.send(payload);
    } catch (error) {
      recordFailure(deps, 'chat', body.model, startedAt, streaming, error);
      if (reply.sent) return;
      sendError(reply, error);
    }
  });

  /**
   * Create an image.
   */
  app.post('/v1/images/generations', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      await assertGatewayToken(request, deps.secrets);
    } catch (error) {
      reply.code(401).send(unauthorizedBody(error instanceof Error ? error.message : 'Unauthorized.'));
      return;
    }

    const parsed = imageRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).send(validationErrorBody(parsed.error));
      return;
    }

    const body = parsed.data as { prompt: string; size?: string; model?: string };
    const router = deps.getRouter();
    const config = deps.getConfig();
    const requestSignal = request.raw.signal ?? new AbortController().signal;
    const timeoutMs = config.gateway.requestTimeoutMs;
    const startedAt = Date.now();

    try {
      const { result, candidate, trace } = await router.imageGenerate(body, {
        signal: requestSignal,
        timeoutMs,
      });
      deps.metrics.record({
        route: 'images',
        requestedModel: body.model ?? '',
        resolvedModel: candidate.model.id,
        providerId: candidate.provider.id,
        providerLabel: candidate.provider.label,
        keyId: candidate.keyId,
        stream: false,
        outcome: 'success',
        latencyMs: Date.now() - startedAt,
        attempts: trace.attempts.length + 1,
        decision: trace.decision,
        estimatedPromptTokens: Math.ceil(body.prompt.length / 4),
      });

      const payload = {
        created: Math.floor(Date.now() / 1000),
        data: [{
          url: result.url,
          b64_json: result.b64_json,
          revised_prompt: result.revised_prompt,
        }],
      };
      reply.header('x-muktodwar-route', routeHeader(candidate.provider.id, candidate.model.id, trace.attempts.length));
      reply.send(payload);
    } catch (error) {
      recordFailure(deps, 'images', body.model, startedAt, false, error);
      if (reply.sent) return;
      sendError(reply, error);
    }
  });

  /**
   * Create a model response with the Responses API.
   */
  app.post('/v1/responses', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      await assertGatewayToken(request, deps.secrets);
    } catch (error) {
      reply.code(401).send(unauthorizedBody(error instanceof Error ? error.message : 'Unauthorized.'));
      return;
    }

    const parsed = responsesRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).send(validationErrorBody(parsed.error));
      return;
    }

    const body = parsed.data as {
      model: string;
      instructions: string;
      input: string;
      temperature?: number;
      max_tokens?: number;
      stream?: boolean;
    };
    const router = deps.getRouter();
    const config = deps.getConfig();
    const requestSignal = request.raw.signal ?? new AbortController().signal;
    const timeoutMs = config.gateway.requestTimeoutMs;
    const startedAt = Date.now();

    try {
      const { result, candidate, trace } = await router.responseCreate(body, {
        signal: requestSignal,
        timeoutMs,
      });
      deps.metrics.record({
        route: 'responses',
        requestedModel: body.model,
        resolvedModel: candidate.model.id,
        providerId: candidate.provider.id,
        providerLabel: candidate.provider.label,
        keyId: candidate.keyId,
        stream: false,
        outcome: 'success',
        latencyMs: Date.now() - startedAt,
        attempts: trace.attempts.length + 1,
        decision: trace.decision,
        estimatedPromptTokens: Math.ceil((body.instructions.length + body.input.length) / 4),
      });
      reply.header('x-muktodwar-route', routeHeader(candidate.provider.id, candidate.model.id, trace.attempts.length));
      reply.send(result);
    } catch (error) {
      recordFailure(deps, 'responses', body.model, startedAt, false, error);
      if (reply.sent) return;
      sendError(reply, error);
    }
  });
}

/** A compact, header-safe description of the route that served a request. */
export function routeHeader(providerId: string, model: string, failedAttempts: number): string {
  const safe = (value: string): string => value.replace(/[^A-Za-z0-9._/-]/g, '_').slice(0, 80);
  return `${safe(providerId)}/${safe(model)};attempts=${failedAttempts + 1}`;
}

/** Record a failed request. */
export function recordFailure(
  deps: PublicRouteDependencies,
  route: RouteClass,
  requestedModel: string | undefined,
  startedAt: number,
  stream: boolean,
  error: unknown,
): void {
  const classification = classifyError(error);
  const attempts = error instanceof RoutingError ? error.attempts : [];
  // Attribute the failure to the last candidate that was actually tried, so
  // the analytics ring answers "where did it go, and why did that fail"
  // instead of staying empty for every failed request. The attempt's free-text
  // reason is deliberately not copied: it is provider text, and the ring is
  // documented as carrying no content.
  const lastAttempt = attempts.at(-1);
  deps.metrics.record({
    route,
    requestedModel: requestedModel ?? '',
    stream,
    outcome: classification.outcome,
    latencyMs: Date.now() - startedAt,
    attempts: attempts.length > 0 ? attempts.length : 1,
    errorCategory: classification.category,
    decision: `${classification.category} after ${attempts.length > 0 ? attempts.length : 1} attempt(s)`,
    ...(lastAttempt
      ? { providerId: lastAttempt.providerId, providerLabel: lastAttempt.providerId, resolvedModel: lastAttempt.model, keyId: lastAttempt.keyId }
      : {}),
  });
}

/** Translate an error into an OpenAI-shaped error response. */
export function sendError(reply: FastifyReply, error: unknown): void {
  if (error instanceof RoutingError) {
    reply.code(error.statusCode).send({
      error: {
        message: error.message,
        type: error.statusCode === 404 ? 'not_found_error' : 'api_error',
        code: error.code,
        ...(error.attempts.length > 0
          ? { attempts: error.attempts.map((a) => ({ ...a, reason: a.reason.slice(0, 200) })) }
          : {}),
      },
    });
    return;
  }
  if (error instanceof ProviderError) {
    const status = error.statusCode && error.statusCode >= 400 && error.statusCode < 600
      ? error.statusCode
      : 502;
    reply.code(status).send({
      error: {
        message: error.message,
        type: error.rateLimited ? 'rate_limit_error' : 'api_error',
        code: error.code ?? 'provider_error',
      },
    });
    return;
  }
  const message = error instanceof Error ? error.message : 'Unexpected error.';
  reply.code(500).send({
    error: { message, type: 'api_error', code: 'internal_error' },
  });
}

/** Register the secret values that must be redacted from logs. */
export function registerConfiguredSecrets(secrets: SecretStore): void {
  for (const record of secrets.list()) {
    void secrets.get(record.id).then((value) => registerSecretValue(value)).catch(() => undefined);
  }
}
