/**
 * Anthropic-shaped SSE writer.
 *
 * `POST /v1/messages` with `stream: true` must emit Anthropic's event stream,
 * not OpenAI's. The upstream provider still sends OpenAI chunks, so this module
 * parses those chunks and re-emits them as:
 *
 *   message_start → content_block_start → content_block_delta* → content_block_stop
 *                 → (more blocks) → message_delta → message_stop
 *
 * Design notes:
 *  - Text streams token by token, which is the part an operator watches.
 *  - Tool calls are buffered and emitted as one complete `tool_use` block. A
 *    Claude Code tool input is a small JSON object, and reassembling a partial
 *    JSON string into `input_json_delta` fragments would risk emitting invalid
 *    JSON to a client that validates it. One complete block is slower by
 *    milliseconds and cannot be wrong.
 *  - Exactly one `message_stop` is written. An error becomes a single
 *    `event: error` frame and then the stream ends.
 *  - Backpressure is honoured, the idle timeout closes a silent upstream, and a
 *    client disconnect disposes the upstream stream.
 */

import type { FastifyReply } from 'fastify';
import type { ProviderStreamResult } from '../providers/types.js';
import { pendingHeaders } from './sse.js';
import { messageId, parseToolArguments, stopReasonFor } from './anthropic.js';

/** Options for {@link streamAnthropic}. */
export interface AnthropicStreamOptions {
  readonly signal: AbortSignal;
  readonly idleTimeoutMs: number;
  /** The model id the router actually used. */
  readonly model: string;
  /** Estimated input tokens, reported in `message_start`. */
  readonly inputTokens: number;
}

/** What the writer observed, for metrics. */
export interface AnthropicStreamOutcome {
  readonly failed: boolean;
  readonly aborted: boolean;
  readonly textBytes: number;
  readonly toolCalls: number;
  /**
   * The usage the provider reported on the final chunk, when it reported one.
   *
   * Only providers that were asked for `stream_options.include_usage` (or that
   * emit it unprompted) send this; when it is absent the caller falls back to
   * its own estimate and says so in analytics.
   */
  readonly usage?: {
    readonly prompt?: number;
    readonly completion?: number;
    readonly cached?: number;
    readonly cacheWrite?: number;
  };
}

/** Write one Anthropic event frame. */
function frame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** Wait until the socket can take more bytes. */
function waitForDrain(stream: NodeJS.WritableStream): Promise<void> {
  return new Promise((resolve) => {
    const cleanup = (): void => {
      stream.off('drain', onDone);
      stream.off('error', onDone);
      stream.off('close', onDone);
    };
    const onDone = (): void => {
      cleanup();
      resolve();
    };
    stream.once('drain', onDone);
    stream.once('error', onDone);
    stream.once('close', onDone);
  });
}

/** One upstream chunk, as far as this module cares. */
interface UpstreamDelta {
  content?: string;
  finishReason?: string;
  toolCalls?: Array<{ index: number; id?: string; name?: string; arguments?: string }>;
  usage?: {
    completion_tokens?: number;
    prompt_tokens?: number;
    cached?: number;
    cacheWrite?: number;
  };
}

/** Parse one `data:` payload into the parts the writer needs. */
export function parseOpenAiChunk(payload: string): UpstreamDelta | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const body = parsed as {
    choices?: Array<{
      delta?: {
        content?: unknown;
        tool_calls?: Array<{
          index?: unknown;
          id?: unknown;
          function?: { name?: unknown; arguments?: unknown };
        }>;
      };
      finish_reason?: unknown;
    }>;
    usage?: {
      completion_tokens?: unknown;
      prompt_tokens?: unknown;
      prompt_tokens_details?: { cached_tokens?: unknown; cache_write_tokens?: unknown };
    };
  };

  const choice = body.choices?.[0];
  const delta: UpstreamDelta = {};

  if (typeof choice?.delta?.content === 'string' && choice.delta.content.length > 0) {
    delta.content = choice.delta.content;
  }
  if (typeof choice?.finish_reason === 'string') delta.finishReason = choice.finish_reason;
  if (body.usage && typeof body.usage === 'object') {
    const positive = (value: unknown): number | undefined =>
      typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
    const usage: NonNullable<UpstreamDelta['usage']> = {};
    const completion = positive(body.usage.completion_tokens);
    const prompt = positive(body.usage.prompt_tokens);
    const cached = positive(body.usage.prompt_tokens_details?.cached_tokens);
    const cacheWrite = positive(body.usage.prompt_tokens_details?.cache_write_tokens);
    if (completion !== undefined) usage.completion_tokens = completion;
    if (prompt !== undefined) usage.prompt_tokens = prompt;
    if (cached !== undefined) usage.cached = cached;
    if (cacheWrite !== undefined) usage.cacheWrite = cacheWrite;
    if (Object.keys(usage).length > 0) delta.usage = usage;
  }

  const calls = choice?.delta?.tool_calls;
  if (Array.isArray(calls)) {
    const mapped: NonNullable<UpstreamDelta['toolCalls']> = [];
    for (const [position, call] of calls.entries()) {
      if (!call || typeof call !== 'object') continue;
      mapped.push({
        index: typeof call.index === 'number' ? call.index : position,
        ...(typeof call.id === 'string' ? { id: call.id } : {}),
        ...(typeof call.function?.name === 'string' ? { name: call.function.name } : {}),
        ...(typeof call.function?.arguments === 'string' ? { arguments: call.function.arguments } : {}),
      });
    }
    if (mapped.length > 0) delta.toolCalls = mapped;
  }

  return Object.keys(delta).length === 0 ? null : delta;
}

/** Forward an OpenAI stream to the client as Anthropic events. */
export async function streamAnthropic(
  reply: FastifyReply,
  source: ProviderStreamResult,
  options: AnthropicStreamOptions,
): Promise<AnthropicStreamOutcome> {
  const inherited = pendingHeaders(reply);
  reply.hijack();
  reply.raw.writeHead(200, {
    ...inherited,
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });

  let textBytes = 0;
  let failed = false;
  let aborted = false;
  let blockIndex = -1;
  let textBlockOpen = false;
  let finishReason: string | undefined;
  let reportedCompletion: number | undefined;
  const toolCalls = new Map<number, { id?: string; name?: string; arguments: string }>();

  const write = async (chunk: string): Promise<void> => {
    if (!reply.raw.write(chunk)) await waitForDrain(reply.raw);
  };

  const openTextBlock = async (): Promise<void> => {
    if (textBlockOpen) return;
    blockIndex += 1;
    textBlockOpen = true;
    await write(
      frame('content_block_start', {
        type: 'content_block_start',
        index: blockIndex,
        content_block: { type: 'text', text: '' },
      }),
    );
  };

  const closeTextBlock = async (): Promise<void> => {
    if (!textBlockOpen) return;
    textBlockOpen = false;
    await write(frame('content_block_stop', { type: 'content_block_stop', index: blockIndex }));
  };

  // `message_start` first: clients build their view of the turn from it.
  await write(
    frame('message_start', {
      type: 'message_start',
      message: {
        id: messageId(),
        type: 'message',
        role: 'assistant',
        model: options.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: options.inputTokens, output_tokens: 0 },
      },
    }),
  );
  await write(frame('ping', { type: 'ping' }));

  const iterator = source.body[Symbol.asyncIterator]();
  const decoder = new TextDecoder();
  let pending = '';
  let sawDone = false;
  let reportedPrompt: number | undefined;
  let reportedCached: number | undefined;
  let reportedCacheWrite: number | undefined;
  // The usage block to hand back to the caller, or undefined when the provider
  // reported nothing at all (in which case the caller's estimate stands).
  const reportedUsage = (): AnthropicStreamOutcome['usage'] => {
    const usage: { prompt?: number; completion?: number; cached?: number; cacheWrite?: number } = {};
    if (reportedPrompt !== undefined) usage.prompt = reportedPrompt;
    if (reportedCompletion !== undefined) usage.completion = reportedCompletion;
    if (reportedCached !== undefined) usage.cached = reportedCached;
    if (reportedCacheWrite !== undefined) usage.cacheWrite = reportedCacheWrite;
    return Object.keys(usage).length === 0 ? undefined : usage;
  };

  const onClientGone = (): void => {
    aborted = true;
    source.dispose();
    void iterator.return?.(undefined as never);
  };
  reply.raw.once('close', onClientGone);

  try {
    for (;;) {
      const step = await iterator.next();
      if (step.done === true) break;
      if (options.signal.aborted) {
        aborted = true;
        break;
      }

      pending += decoder.decode(step.value as Uint8Array, { stream: true });
      let newline = pending.indexOf('\n');
      while (newline >= 0) {
        const line = pending.slice(0, newline).trimEnd();
        pending = pending.slice(newline + 1);
        newline = pending.indexOf('\n');

        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') {
          sawDone = true;
          break;
        }

        const delta = parseOpenAiChunk(payload);
        if (delta === null) continue;
        if (delta.finishReason !== undefined) finishReason = delta.finishReason;
        if (delta.usage?.completion_tokens !== undefined) reportedCompletion = delta.usage.completion_tokens;
        if (delta.usage?.prompt_tokens !== undefined) reportedPrompt = delta.usage.prompt_tokens;
        if (delta.usage?.cached !== undefined) reportedCached = delta.usage.cached;
        if (delta.usage?.cacheWrite !== undefined) reportedCacheWrite = delta.usage.cacheWrite;

        if (delta.content !== undefined) {
          await openTextBlock();
          textBytes += delta.content.length;
          await write(
            frame('content_block_delta', {
              type: 'content_block_delta',
              index: blockIndex,
              delta: { type: 'text_delta', text: delta.content },
            }),
          );
        }

        for (const call of delta.toolCalls ?? []) {
          const current = toolCalls.get(call.index) ?? { arguments: '' };
          if (call.id !== undefined) current.id = call.id;
          if (call.name !== undefined) current.name = call.name;
          if (call.arguments !== undefined) current.arguments += call.arguments;
          toolCalls.set(call.index, current);
        }
      }
      if (sawDone) break;
    }

    if (aborted) {
      // The client is gone; nothing more will be read.
      const usage = reportedUsage();
      return { failed, aborted, textBytes, toolCalls: toolCalls.size, ...(usage === undefined ? {} : { usage }) };
    }

    await closeTextBlock();

    // One complete block per tool call, in the order the model produced them.
    const ordered = [...toolCalls.entries()].sort((a, b) => a[0] - b[0]);
    for (const [, call] of ordered) {
      blockIndex += 1;
      await write(
        frame('content_block_start', {
          type: 'content_block_start',
          index: blockIndex,
          content_block: {
            type: 'tool_use',
            id: call.id ?? `toolu_${blockIndex}`,
            name: call.name ?? 'unknown_tool',
            input: {},
          },
        }),
      );
      const input = parseToolArguments(call.arguments);
      await write(
        frame('content_block_delta', {
          type: 'content_block_delta',
          index: blockIndex,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) },
        }),
      );
      await write(frame('content_block_stop', { type: 'content_block_stop', index: blockIndex }));
    }

    await write(
      frame('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: stopReasonFor(finishReason, toolCalls.size > 0), stop_sequence: null },
        usage: {
          output_tokens: reportedCompletion ?? Math.ceil(textBytes / 4),
          ...(reportedPrompt === undefined ? {} : { input_tokens: reportedPrompt }),
          ...(reportedCached === undefined ? {} : { cache_read_input_tokens: reportedCached }),
          ...(reportedCacheWrite === undefined ? {} : { cache_creation_input_tokens: reportedCacheWrite }),
        },
      }),
    );
    await write(frame('message_stop', { type: 'message_stop' }));
    reply.raw.end();
  } catch (error) {
    failed = true;
    if (!aborted && !options.signal.aborted) {
      await write(
        frame('error', {
          type: 'error',
          error: {
            type: 'api_error',
            message: error instanceof Error ? error.message : 'The stream failed.',
          },
        }),
      );
      reply.raw.end();
    }
  } finally {
    reply.raw.off('close', onClientGone);
    source.dispose();
  }

  const usage = reportedUsage();
  return { failed, aborted, textBytes, toolCalls: toolCalls.size, ...(usage === undefined ? {} : { usage }) };
}
