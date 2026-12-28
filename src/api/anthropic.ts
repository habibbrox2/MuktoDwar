/**
 * The Anthropic Messages surface.
 *
 * Claude Code — and anything else written against the Anthropic SDK — speaks
 * `POST /v1/messages`, not OpenAI's chat completions. This module translates
 * both directions so those tools can be pointed at the gateway and run on the
 * free models it is allowed to use.
 *
 * What is translated:
 *  - `system` (string or block array) → a `system` message;
 *  - `messages` with `text`, `image`, `tool_use` and `tool_result` blocks;
 *  - `tools` / `tool_choice` → OpenAI function tools;
 *  - `stop_sequences`, `temperature`, `top_p`, `max_tokens`;
 *  - the response back to `content` blocks with `stop_reason`;
 *  - the stream, into Anthropic's `message_start` / `content_block_*` /
 *    `message_delta` / `message_stop` events.
 *
 * What is deliberately *not* translated, and is therefore honest to say out
 * loud: prompt caching markers are dropped (the gateway keeps no cross-request
 * state), extended `thinking` blocks are dropped, and `metadata` is ignored.
 * The models are free-tier chat models; they are not Claude, and the gateway
 * does not pretend otherwise.
 *
 * Model names: Claude Code sends its own ids (`claude-sonnet-4-5-…`). A name
 * that is not on the free allowlist is mapped to the gateway's default routing,
 * exactly as an empty OpenAI `model` would be. That keeps the free-only
 * guarantee intact — the mapping can only ever select a model the operator
 * allowlisted and marked free.
 */

import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Router, RoutingError } from '../providers/router.js';
import type { ChatCompletionRequest } from '../providers/types.js';
import type { SecretStore } from '../security/secret-store.js';
import { assertGatewayToken } from '../security/auth.js';
import type { GatewayConfig } from '../config/schema.js';
import { estimateCompletionTokens, estimatePromptTokens, MetricsRecorder } from '../observability/metrics.js';
import type { RouteClass } from '../observability/metrics.js';
import { streamAnthropic } from './anthropic-sse.js';
import { recordFailure, reportedUsage } from './routes.js';
import { countCacheMarkers as countMarkersIn, noteCacheMarkers } from './cache-accounting.js';

/** The API version header Anthropic clients send. Accepted, not required. */
export const ANTHROPIC_VERSION = '2023-06-01';

/** Dependencies of the Messages surface. */
export interface AnthropicRouteDependencies {
  readonly getConfig: () => GatewayConfig;
  readonly getRouter: () => Router;
  readonly secrets: SecretStore;
  readonly metrics: MetricsRecorder;
}

/* ------------------------------------------------------------------ *
 * Request shapes
 * ------------------------------------------------------------------ */

/**
 * The prompt-cache breakpoint marker.
 *
 * Anthropic clients place this on a content block to ask the provider to cache
 * everything up to that point. The gateway accepts it, then either forwards it
 * (to a provider that documents honouring it) or strips it and says so — it
 * never pretends caching happened.
 */
const cacheControl = z.object({
  type: z.literal('ephemeral'),
  ttl: z.string().max(20).optional(),
});

const textBlock = z.object({
  type: z.literal('text'),
  text: z.string(),
  cache_control: cacheControl.optional(),
});

const toolUseBlock = z.object({
  type: z.literal('tool_use'),
  id: z.string().max(200),
  name: z.string().max(200),
  input: z.unknown(),
});

const toolResultBlock = z.object({
  type: z.literal('tool_result'),
  tool_use_id: z.string().max(200),
  content: z.unknown().optional(),
  is_error: z.boolean().optional(),
});

const imageBlock = z.object({
  type: z.literal('image'),
  source: z.object({
    type: z.literal('base64'),
    media_type: z.string().max(100),
    data: z.string().max(20_000_000),
  }),
});

const contentBlock = z.union([textBlock, toolUseBlock, toolResultBlock, imageBlock]);

/**
 * A content block the gateway does not translate.
 *
 * `thinking`, `redacted_thinking` and `document` blocks arrive from Claude
 * Code in some configurations. Accepting and dropping them keeps a session
 * running; rejecting them would fail the whole turn over a block the model
 * never sees anyway.
 */
const passthroughBlock = z.object({ type: z.string().max(100) }).passthrough();

const messageSchema = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.union([z.string(), z.array(z.union([contentBlock, passthroughBlock]))]),
});

/** Schema for `POST /v1/messages`. */
export const messagesRequestSchema = z
  .object({
    model: z.string().max(200),
    messages: z.array(messageSchema).min(1, 'At least one message is required.'),
    system: z.union([z.string(), z.array(z.union([textBlock, passthroughBlock]))]).optional(),
    max_tokens: z.number().int().positive().max(1_000_000).optional(),
    temperature: z.number().min(0).max(1).optional(),
    top_p: z.number().min(0).max(1).optional(),
    top_k: z.number().int().optional(),
    stop_sequences: z.array(z.string().max(200)).max(8).optional(),
    stream: z.boolean().optional(),
    tools: z
      .array(
        z.object({
          name: z.string().max(200),
          description: z.string().max(20_000).optional(),
          input_schema: z.union([z.record(z.string(), z.unknown()), z.null()]).optional(),
        }),
      )
      .max(64)
      .optional(),
    tool_choice: z
      .object({
        type: z.enum(['auto', 'any', 'tool', 'none']),
        name: z.string().max(200).optional(),
      })
      .optional(),
    metadata: z.unknown().optional(),
  })
  .passthrough();

export type MessagesRequest = z.infer<typeof messagesRequestSchema>;

/* ------------------------------------------------------------------ *
 * Translation: Anthropic → OpenAI
 * ------------------------------------------------------------------ */

/**
 * Flatten an Anthropic `system` field.
 *
 * A plain string stays a plain string, which keeps the upstream body — and
 * therefore the cacheable prefix — byte-identical to what it was before
 * `cache_control` support existed. When the client placed a cache breakpoint on
 * a block, the blocks are preserved as content parts carrying the marker, so a
 * provider that honours it receives it and a provider that does not can have it
 * stripped by the adapter.
 */
export function systemContent(system: MessagesRequest['system']): {
  content: string | Array<Record<string, unknown>>;
  markers: number;
} {
  if (system === undefined) return { content: '', markers: 0 };
  if (typeof system === 'string') return { content: system, markers: 0 };

  let markers = 0;
  const blocks = system.filter((block) => typeof block.text === 'string' && block.text.length > 0);
  const decorated = blocks.filter((block) => (block as { cache_control?: unknown }).cache_control !== undefined);
  if (decorated.length === 0) {
    return {
      content: blocks.map((block) => (block as { text: string }).text).join('\n\n'),
      markers: 0,
    };
  }
  const parts = blocks.map((block) => {
    const marker = (block as { cache_control?: unknown }).cache_control;
    if (marker !== undefined) markers += 1;
    return {
      type: 'text',
      text: (block as { text: string }).text,
      ...(marker === undefined ? {} : { cache_control: marker }),
    };
  });
  return { content: parts, markers };
}

/** Render a `tool_result` content field as text for the OpenAI `tool` role. */
function toolResultText(content: unknown): string {
  if (content === undefined || content === null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => (block && typeof block === 'object' && typeof (block as { text?: unknown }).text === 'string'
        ? (block as { text: string }).text
        : ''))
      .filter((text) => text.length > 0)
      .join('\n');
  }
  return JSON.stringify(content);
}

/**
 * Choose the model to ask the router for.
 *
 * An allowlisted id passes through untouched. Anything else — which is every
 * id Claude Code sends — becomes the empty string, the router's "pick the
 * default free model" case. The router still refuses to route to a model that
 * is not allowlisted and free, so this mapping cannot widen the allowlist.
 */
export function mapRequestedModel(
  requested: string,
  config: GatewayConfig,
  requirement: 'chat' = 'chat',
): string {
  const wanted = requested.trim().toLowerCase().replace(/_/g, '-');
  if (wanted.length === 0) return '';
  for (const provider of config.providers) {
    for (const model of provider.models) {
      const id = model.id.trim().toLowerCase().replace(/_/g, '-');
      if (id !== wanted) continue;
      // A model that exists but cannot serve this route is not a match; let
      // the router explain that rather than silently using it.
      if (model.capabilities && model.capabilities.length > 0 && !model.capabilities.includes(requirement)) {
        continue;
      }
      return model.id;
    }
  }
  return '';
}

/** Convert an Anthropic request into a chat completion request. */
export function toChatRequest(body: MessagesRequest, config: GatewayConfig): ChatCompletionRequest {
  const messages: ChatCompletionRequest['messages'] = [];

  const system = systemContent(body.system);
  if (typeof system.content === 'string') {
    if (system.content.length > 0) messages.push({ role: 'system', content: system.content });
  } else if (system.content.length > 0) {
    messages.push({ role: 'system', content: system.content });
  }

  for (const message of body.messages) {
    if (typeof message.content === 'string') {
      messages.push({ role: message.role, content: message.content });
      continue;
    }

    const textParts: string[] = [];
    const textPartsWithMarkers: Array<Record<string, unknown>> = [];
    const imageParts: Array<Record<string, unknown>> = [];
    const toolCalls: Array<Record<string, unknown>> = [];
    const toolResults: Array<{ id: string; text: string }> = [];

    for (const block of message.content) {
      switch (block.type) {
        case 'text': {
          const blockText = (block as { text?: unknown }).text;
          if (typeof blockText === 'string' && blockText.length > 0) {
            textParts.push(blockText);
            const marker = (block as { cache_control?: unknown }).cache_control;
            textPartsWithMarkers.push({
              type: 'text',
              text: blockText,
              ...(marker === undefined ? {} : { cache_control: marker }),
            });
          }
          break;
        }
        case 'image': {
          // The passthrough member of the union keeps `type` wide, so the
          // source is read defensively rather than trusted from inference.
          const source = (block as { source?: { media_type?: unknown; data?: unknown } }).source;
          if (typeof source?.data === 'string' && source.data.length > 0) {
            const mediaType = typeof source.media_type === 'string' ? source.media_type : 'image/png';
            imageParts.push({
              type: 'image_url',
              image_url: { url: `data:${mediaType};base64,${source.data}` },
            });
          }
          break;
        }
        case 'tool_use':
          toolCalls.push({
            id: block.id,
            type: 'function',
            function: {
              name: block.name,
              arguments: JSON.stringify(block.input ?? {}),
            },
          });
          break;
        case 'tool_result': {
          const result = block as { tool_use_id?: unknown; content?: unknown };
          if (typeof result.tool_use_id === 'string') {
            toolResults.push({ id: result.tool_use_id, text: toolResultText(result.content) });
          }
          break;
        }
        default:
          // `thinking`, `document` and anything else the gateway cannot send
          // upstream is dropped rather than forwarded as garbage.
          break;
      }
    }

    // Claude Code puts tool results in a user message. OpenAI expects one
    // `tool` message per result, before any further user text.
    for (const result of toolResults) {
      messages.push({ role: 'tool', tool_call_id: result.id, content: result.text });
    }

    if (message.role === 'assistant') {
      const content = textParts.join('\n');
      const decorated = textPartsWithMarkers.some((part) => part.cache_control !== undefined);
      messages.push({
        role: 'assistant',
        ...(content.length > 0
          ? { content: decorated ? textPartsWithMarkers : content }
          : { content: null }),
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      });
      continue;
    }

    if (imageParts.length > 0) {
      // The text stays one part in the undecorated case, byte-identical to what
      // this translation produced before markers existed; only a decorated
      // request needs the parts kept apart.
      const decorated = textPartsWithMarkers.some((part) => part.cache_control !== undefined);
      messages.push({
        role: 'user',
        content: [
          ...(textParts.length === 0
            ? []
            : decorated
              ? textPartsWithMarkers
              : [{ type: 'text', text: textParts.join('\n') }]),
          ...imageParts,
        ],
      });
      continue;
    }

    if (textPartsWithMarkers.length > 0) {
      const decorated = textPartsWithMarkers.some((part) => part.cache_control !== undefined);
      messages.push({
        role: 'user',
        content: decorated ? textPartsWithMarkers : textPartsWithMarkers.map((part) => String(part.text)).join('\n'),
      });
    }
  }

  // A request that ends in nothing but tool results already produced its
  // messages above; an entirely empty conversation is a client bug the router
  // should report rather than the gateway inventing a prompt.
  if (messages.length === 0) {
    messages.push({ role: 'user', content: '' });
  }

  return {
    model: mapRequestedModel(body.model, config),
    messages,
    ...(body.max_tokens === undefined ? {} : { max_tokens: body.max_tokens }),
    ...(body.temperature === undefined ? {} : { temperature: body.temperature }),
    ...(body.top_p === undefined ? {} : { top_p: body.top_p }),
    ...(body.stop_sequences === undefined || body.stop_sequences.length === 0
      ? {}
      : { stop: body.stop_sequences }),
    ...(body.tools === undefined || body.tools.length === 0
      ? {}
      : {
          tools: body.tools.map((tool) => ({
            type: 'function',
            function: {
              name: tool.name,
              ...(tool.description === undefined ? {} : { description: tool.description }),
              parameters: tool.input_schema ?? { type: 'object', properties: {} },
            },
          })),
        }),
    ...(body.tool_choice === undefined ? {} : { tool_choice: toOpenAiToolChoice(body.tool_choice) }),
  } as ChatCompletionRequest;
}

/**
 * Count the prompt-cache breakpoints a translated request carries.
 *
 * Kept as a thin wrapper over the shared helper so the Anthropic surface and
 * the OpenAI surface can never disagree about what a marker is.
 */
export function countCacheMarkers(request: ChatCompletionRequest): number {
  return countMarkersIn(request.messages);
}

/** Translate Anthropic's `tool_choice` into OpenAI's. */
export function toOpenAiToolChoice(choice: NonNullable<MessagesRequest['tool_choice']>): unknown {
  switch (choice.type) {
    case 'auto':
      return 'auto';
    case 'any':
      return 'required';
    case 'none':
      return 'none';
    case 'tool':
      return choice.name === undefined ? 'auto' : { type: 'function', function: { name: choice.name } };
  }
}

/* ------------------------------------------------------------------ *
 * Translation: OpenAI → Anthropic
 * ------------------------------------------------------------------ */

/** Map an OpenAI finish reason onto an Anthropic stop reason. */
export function stopReasonFor(finishReason: unknown, hasToolUse: boolean): string {
  if (hasToolUse) return 'tool_use';
  switch (finishReason) {
    case 'length':
      return 'max_tokens';
    case 'content_filter':
      return 'refusal';
    case 'tool_calls':
    case 'function_call':
      return 'tool_use';
    case 'stop':
      return 'end_turn';
    default:
      return 'end_turn';
  }
}

/** One Anthropic content block. */
export type AnthropicContentBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown };

/** The Anthropic message body the gateway returns. */
export interface AnthropicMessage {
  id: string;
  type: 'message';
  role: 'assistant';
  model: string;
  content: AnthropicContentBlock[];
  stop_reason: string | null;
  stop_sequence: string | null;
  usage: {
    input_tokens: number;
    output_tokens: number;
    /** Prompt tokens the provider served from its cache (billed cheaper). */
    cache_read_input_tokens?: number;
    /** Prompt tokens the provider wrote into its cache this turn. */
    cache_creation_input_tokens?: number;
  };
}

/**
 * A stable, Anthropic-shaped message id.
 *
 * The provider's own `chatcmpl-…` id is kept in the response header and in the
 * analytics record; this id exists only because clients expect the `msg_`
 * prefix.
 */
export function messageId(): string {
  return `msg_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
}

/** Parse `tool_calls[].function.arguments`, tolerating malformed JSON. */
export function parseToolArguments(raw: unknown): unknown {
  if (typeof raw !== 'string' || raw.trim().length === 0) return {};
  try {
    return JSON.parse(raw);
  } catch {
    // Claude Code will echo this back as `input`; an object is required, so a
    // malformed argument string becomes a `{ _raw: … }` marker rather than
    // losing the model's output.
    return { _raw: raw };
  }
}

/** Convert a chat completion into an Anthropic message. */
export function toAnthropicResponse(
  completion: unknown,
  servedModel: string,
  inputTokens: number,
): AnthropicMessage {
  const body = (completion ?? {}) as {
    choices?: Array<{
      message?: { content?: unknown; tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }> };
      finish_reason?: unknown;
    }>;
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
    };
  };

  const choice = body.choices?.[0];
  const content: AnthropicContentBlock[] = [];

  const text = typeof choice?.message?.content === 'string' ? choice.message.content : '';
  if (text.length > 0) content.push({ type: 'text', text });

  const toolCalls = choice?.message?.tool_calls ?? [];
  for (const call of toolCalls) {
    content.push({
      type: 'tool_use',
      id: call.id ?? `toolu_${randomUUID().replace(/-/g, '').slice(0, 20)}`,
      name: call.function?.name ?? 'unknown_tool',
      input: parseToolArguments(call.function?.arguments),
    });
  }

  // Anthropic always returns at least one block; an empty assistant turn is
  // legal, and an empty text block is the least surprising way to say so.
  if (content.length === 0) content.push({ type: 'text', text: '' });

  const outputTokens =
    typeof body.usage?.completion_tokens === 'number'
      ? body.usage.completion_tokens
      : estimateCompletionTokens(text);

  return {
    id: messageId(),
    type: 'message',
    role: 'assistant',
    model: servedModel,
    content,
    stop_reason: stopReasonFor(choice?.finish_reason, toolCalls.length > 0),
    stop_sequence: null,
    usage: {
      input_tokens: typeof body.usage?.prompt_tokens === 'number' ? body.usage.prompt_tokens : inputTokens,
      output_tokens: outputTokens,
      ...(typeof body.usage?.prompt_tokens_details?.cached_tokens === 'number'
        ? { cache_read_input_tokens: body.usage.prompt_tokens_details.cached_tokens }
        : {}),
      ...(typeof body.usage?.prompt_tokens_details?.cache_write_tokens === 'number'
        ? { cache_creation_input_tokens: body.usage.prompt_tokens_details.cache_write_tokens }
        : {}),
    },
  };
}

// The OpenAI surface uses the same accounting; both re-export one
// implementation so a marker is never counted by two different rules.
export { noteCacheMarkers } from './cache-accounting.js';
export type { CacheMarkerOutcome } from './cache-accounting.js';

/* ------------------------------------------------------------------ *
 * Errors
 * ------------------------------------------------------------------ */

/** Convert anything thrown into an Anthropic-shaped error body. */
export function anthropicErrorBody(error: unknown): { statusCode: number; body: Record<string, unknown> } {
  const routing = error as Partial<RoutingError> | undefined;
  if (routing && typeof routing.code === 'string' && typeof routing.statusCode === 'number') {
    const type =
      routing.statusCode === 404
        ? 'not_found_error'
        : routing.statusCode === 429
          ? 'rate_limit_error'
          : routing.statusCode === 401
            ? 'authentication_error'
            : 'invalid_request_error';
    return {
      statusCode: routing.statusCode,
      body: {
        type: 'error',
        error: {
          type,
          message: routing.message ?? 'The request could not be routed.',
          ...(Array.isArray(routing.attempts) && routing.attempts.length > 0
            ? { attempts: routing.attempts.map((attempt) => ({ ...attempt, reason: attempt.reason.slice(0, 200) })) }
            : {}),
        },
      },
    };
  }
  const message = error instanceof Error ? error.message : 'The request failed.';
  return { statusCode: 502, body: { type: 'error', error: { type: 'api_error', message } } };
}

/* ------------------------------------------------------------------ *
 * Routes
 * ------------------------------------------------------------------ */

/** Register `/v1/messages` and `/v1/messages/count_tokens`. */
export async function registerAnthropicRoutes(
  app: FastifyInstance,
  deps: AnthropicRouteDependencies,
): Promise<void> {
  /**
   * Create a message.
   *
   * `stream: true` is the path Claude Code uses. Both paths share the same
   * translation, so a streaming and a non-streaming turn cannot disagree about
   * what the model said.
   */
  app.post('/v1/messages', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      await assertGatewayToken(request, deps.secrets);
    } catch (error) {
      const code = (error as { statusCode?: number }).statusCode ?? 401;
      reply.code(code).send({
        type: 'error',
        error: {
          type: code === 503 ? 'overloaded_error' : 'authentication_error',
          message: error instanceof Error ? error.message : 'Unauthorized.',
        },
      });
      return;
    }

    const parsed = messagesRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).send({
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: parsed.error.issues.map((issue) => issue.message).join('; '),
        },
      });
      return;
    }

    const body = parsed.data;
    const config = deps.getConfig();
    const chatRequest = toChatRequest(body, config);
    const cacheMarkers = countCacheMarkers(chatRequest);
    const router = deps.getRouter();
    const streaming = body.stream === true;
    const requestSignal = request.raw.signal ?? new AbortController().signal;
    const timeoutMs = streaming ? config.gateway.streamTimeoutMs : config.gateway.requestTimeoutMs;
    const startedAt = Date.now();
    const inputTokens = estimatePromptTokens(chatRequest.messages);
    const route: RouteClass = 'chat';

    try {
      if (streaming) {
        const { result, candidate, trace } = await router.stream(chatRequest, {
          signal: requestSignal,
          timeoutMs,
        });
        reply.header('x-muktodwar-route', `${candidate.provider.id}/${candidate.model.id}`);
        reply.header('x-muktodwar-attempts', String(trace.attempts.length + 1));
        noteCacheMarkers(deps, candidate.provider.kind, cacheMarkers, reply);
        const outcome = await streamAnthropic(reply, result, {
          signal: requestSignal,
          idleTimeoutMs: config.gateway.streamIdleTimeoutMs,
          model: candidate.model.id,
          inputTokens,
        });
        const streamed = outcome.usage;
        deps.metrics.record({
          route,
          requestedModel: body.model,
          resolvedModel: candidate.model.id,
          providerId: candidate.provider.id,
          providerLabel: candidate.provider.label,
          keyId: candidate.keyId,
          stream: true,
          outcome: outcome.aborted ? 'cancelled' : outcome.failed ? 'provider_error' : 'success',
          latencyMs: Date.now() - startedAt,
          attempts: trace.attempts.length + 1,
          decision: trace.decision,
          usageReported: streamed !== undefined,
          ...(streamed?.prompt === undefined
            ? { estimatedPromptTokens: inputTokens }
            : { reportedPromptTokens: streamed.prompt }),
          ...(streamed?.completion === undefined
            ? { estimatedCompletionTokens: Math.ceil(outcome.textBytes / 4) }
            : { reportedCompletionTokens: streamed.completion }),
          ...(streamed?.cached === undefined ? {} : { reportedCachedPromptTokens: streamed.cached }),
          ...(streamed?.cacheWrite === undefined ? {} : { reportedCacheWriteTokens: streamed.cacheWrite }),
          autoRouted: trace.auto,
          ...(outcome.failed ? { errorCategory: 'stream_interrupted' } : {}),
        });
        return;
      }

      const { result, candidate, trace } = await router.complete(chatRequest, {
        signal: requestSignal,
        timeoutMs,
      });
      const message = toAnthropicResponse(result.body, candidate.model.id, inputTokens);
      reply.header('x-muktodwar-route', `${candidate.provider.id}/${candidate.model.id}`);
      reply.header('x-muktodwar-attempts', String(trace.attempts.length + 1));
      noteCacheMarkers(deps, candidate.provider.kind, cacheMarkers, reply);
      const usage = reportedUsage(result.body);
      deps.metrics.record({
        route,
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
        usageReported: usage.reported,
        ...(usage.prompt === undefined ? { estimatedPromptTokens: inputTokens } : { reportedPromptTokens: usage.prompt }),
        ...(usage.completion === undefined
          ? { estimatedCompletionTokens: message.usage.output_tokens }
          : { reportedCompletionTokens: usage.completion }),
        ...(usage.cached === undefined ? {} : { reportedCachedPromptTokens: usage.cached }),
        ...(usage.cacheWrite === undefined ? {} : { reportedCacheWriteTokens: usage.cacheWrite }),
        autoRouted: trace.auto,
      });
      reply.send(message);
    } catch (error) {
      // The same recorder the OpenAI surface uses, so a failed turn is
      // classified and attributed to its last attempt identically whichever
      // protocol the client spoke.
      recordFailure(deps, route, body.model, startedAt, streaming, error);
      if (reply.sent) return;
      const { statusCode, body: payload } = anthropicErrorBody(error);
      reply.code(statusCode).send(payload);
    }
  });

  /**
   * Count the tokens in a request without calling a provider.
   *
   * Claude Code uses this to gauge how much of the window a turn will take.
   * The gateway returns its own character-based estimate and says so, rather
   * than presenting an estimate as a measurement.
   */
  app.post('/v1/messages/count_tokens', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      await assertGatewayToken(request, deps.secrets);
    } catch (error) {
      const code = (error as { statusCode?: number }).statusCode ?? 401;
      reply.code(code).send({
        type: 'error',
        error: { type: 'authentication_error', message: error instanceof Error ? error.message : 'Unauthorized.' },
      });
      return;
    }

    const parsed = messagesRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).send({
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: parsed.error.issues.map((issue) => issue.message).join('; '),
        },
      });
      return;
    }

    const chatRequest = toChatRequest(parsed.data, deps.getConfig());
    const inputTokens = estimatePromptTokens(chatRequest.messages);
    reply.header('x-muktodwar-estimate', 'character-count');
    reply.send({ input_tokens: inputTokens });
  });
}
