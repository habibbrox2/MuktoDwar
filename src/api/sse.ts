/**
 * Server-Sent Events passthrough.
 *
 * Both the public `/v1/chat/completions` route and the admin playground need
 * to forward an upstream SSE stream to a browser without buffering it. This
 * is the single implementation of that behaviour, so the two surfaces cannot
 * drift apart.
 *
 * What it guarantees:
 *  - The reply is hijacked before the first byte, so Fastify never tries to
 *    serialise a body of its own.
 *  - Complete lines are forwarded as they arrive; a partial frame is held
 *    until its newline arrives.
 *  - Backpressure is respected: a slow client pauses the upstream read
 *    instead of growing an in-memory queue.
 *  - An idle stream is closed with a diagnostic frame rather than hanging a
 *    connection forever (`streamIdleTimeoutMs`).
 *  - `data: [DONE]` is written exactly once, whether or not the provider
 *    sent its own sentinel.
 *  - A client disconnect disposes the upstream stream immediately.
 */

import type { FastifyReply } from 'fastify';
import type { ProviderStreamResult } from '../providers/types.js';

/** Options for {@link streamSse}. */
export interface SseOptions {
  /** The client's abort signal. */
  readonly signal: AbortSignal;
  /** Maximum silence before the stream is closed, in milliseconds. */
  readonly idleTimeoutMs: number;
}

/** Token accounting a stream carried, when the provider sent one. */
export interface StreamUsage {
  readonly prompt?: number | undefined;
  readonly completion?: number | undefined;
  readonly cached?: number | undefined;
  readonly cacheWrite?: number | undefined;
}

/** What the passthrough observed, for metrics. */
export interface SseOutcome {
  readonly chunks: number;
  readonly bytes: number;
  /** True when an error frame was written instead of a normal completion. */
  readonly failed: boolean;
  /** True when the stream ended because the client went away. */
  readonly aborted: boolean;
  /**
   * The provider's `usage` block, when the stream carried one.
   *
   * Providers that support `stream_options.include_usage` send it in a final
   * chunk; some send it unobtrusively in the last content chunk. Both are
   * captured, so a streamed turn reports measured tokens whenever the provider
   * measured them.
   */
  readonly usage?: StreamUsage | undefined;
}

/**
 * Read a `usage` block out of one `data:` line.
 *
 * Deliberately narrow: it reads numbers and drops everything else, so nothing
 * a provider puts in a chunk can reach the log or the metrics snapshot as text.
 */
export function usageFromLine(line: string): StreamUsage | null {
  if (!line.includes('"usage"')) return null;
  const start = line.indexOf('data:');
  if (start < 0) return null;
  const payload = line.slice(start + 5).trim();
  if (payload.length === 0 || payload === '[DONE]') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const usage = (parsed as { usage?: unknown }).usage;
  if (!usage || typeof usage !== 'object') return null;
  const raw = usage as {
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
    prompt_tokens_details?: { cached_tokens?: unknown; cache_write_tokens?: unknown };
  };
  const trim = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
  const prompt = trim(raw.prompt_tokens);
  const completion = trim(raw.completion_tokens);
  const cached = trim(raw.prompt_tokens_details?.cached_tokens);
  const cacheWrite = trim(raw.prompt_tokens_details?.cache_write_tokens);
  const result: StreamUsage = {
    ...(prompt === undefined ? {} : { prompt }),
    ...(completion === undefined ? {} : { completion }),
    ...(cached === undefined ? {} : { cached }),
    ...(cacheWrite === undefined ? {} : { cacheWrite }),
  };
  return Object.keys(result).length === 0 ? null : result;
}

/** The sentinel OpenAI clients stop at. */
const DONE_FRAME = 'data: [DONE]\n\n';

/** Resolve when the stream reports it can take more data. */
function waitForDrain(stream: NodeJS.WritableStream): Promise<void> {
  return new Promise((resolve) => {
    const cleanup = (): void => {
      stream.off('drain', onDrain);
      stream.off('error', onError);
      stream.off('close', onError);
    };
    const onDrain = (): void => {
      cleanup();
      resolve();
    };
    const onError = (): void => {
      cleanup();
      resolve();
    };
    stream.once('drain', onDrain);
    stream.once('error', onError);
    stream.once('close', onError);
  });
}

/**
 * Wrap one iterator step so a silent upstream cannot hold the connection.
 */
function withIdleTimeout<T>(
  iterator: AsyncIterator<T>,
  idleTimeoutMs: number,
): Promise<{ done: boolean; value?: T; timedOut: boolean }> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<{ done: boolean; timedOut: boolean }>((resolve) => {
    timer = setTimeout(() => resolve({ done: true, timedOut: true }), idleTimeoutMs);
    timer.unref?.();
  });
  const step = iterator.next().then((result) => ({
    done: result.done === true,
    ...(result.done === true ? {} : { value: result.value as T }),
    timedOut: false,
  }));
  return Promise.race([step, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * Headers Fastify was given before the stream hijacked the socket.
 *
 * `reply.hijack()` plus `reply.raw.writeHead()` bypasses Fastify's own header
 * writing, so anything set with `reply.header()` — the served route, the cache
 * accounting — would otherwise be silently dropped exactly on the streaming
 * path, which is the path a coding harness uses.
 */
export function pendingHeaders(reply: FastifyReply): Record<string, string | number | string[]> {
  const headers: Record<string, string | number | string[]> = {};
  for (const [name, value] of Object.entries(reply.getHeaders())) {
    if (value !== undefined) headers[name] = value;
  }
  return headers;
}

/** Forward an upstream SSE stream to the client. */
export async function streamSse(
  reply: FastifyReply,
  source: ProviderStreamResult,
  options: SseOptions,
): Promise<SseOutcome> {
  // Hijack before writing, so Fastify hands over the raw socket and does
  // not try to serialise a reply body of its own.
  const inherited = pendingHeaders(reply);
  reply.hijack();
  reply.raw.writeHead(200, {
    ...inherited,
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    // Tell nginx-style proxies not to buffer the stream.
    'x-accel-buffering': 'no',
  });

  const write = (chunk: string): boolean => reply.raw.write(chunk);

  const decoder = new TextDecoder();
  let pending = '';
  let chunks = 0;
  let bytes = 0;
  let sawDone = false;
  let failed = false;
  let aborted = false;
  let usage: StreamUsage | undefined;

  const iterator = source.body[Symbol.asyncIterator]();

  const onClientGone = (): void => {
    aborted = true;
    source.dispose();
    void iterator.return?.(undefined as never);
  };
  reply.raw.once('close', onClientGone);

  try {
    for (;;) {
      const step = await withIdleTimeout(iterator, options.idleTimeoutMs);
      if (step.timedOut) {
        failed = true;
        write(
          `data: ${JSON.stringify({
            error: {
              message: `The provider sent nothing for ${options.idleTimeoutMs}ms, so the stream was closed.`,
              type: 'upstream_timeout',
            },
          })}\n\n`,
        );
        break;
      }
      if (step.done) break;
      if (options.signal.aborted) {
        aborted = true;
        break;
      }

      chunks += 1;
      const decoded = decoder.decode(step.value as Uint8Array, { stream: true });
      bytes += decoded.length;
      pending += decoded;

      // Forward complete lines as they arrive, without waiting for the
      // upstream response to finish.
      const boundary = pending.lastIndexOf('\n');
      if (boundary >= 0) {
        const chunk = pending.slice(0, boundary + 1);
        pending = pending.slice(boundary + 1);
        if (chunk.includes('data: [DONE]')) sawDone = true;
        // Read usage before forwarding, so the metric reflects what the client
        // was told rather than what the gateway hoped.
        for (const line of chunk.split('\n')) {
          const found = usageFromLine(line);
          if (found !== null) usage = { ...usage, ...found };
        }
        if (!write(chunk)) await waitForDrain(reply.raw);
      }
    }

    if (pending.length > 0 && !aborted && !options.signal.aborted) {
      if (pending.includes('data: [DONE]')) sawDone = true;
      write(pending);
    }

    if (!aborted && !options.signal.aborted && !sawDone) {
      write(DONE_FRAME);
    }
    reply.raw.end();
  } catch (error) {
    failed = true;
    if (!aborted && !options.signal.aborted) {
      const message = error instanceof Error ? error.message : 'The stream failed.';
      write(`data: ${JSON.stringify({ error: { message, type: 'upstream_error' } })}\n\n`);
      if (!sawDone) write(DONE_FRAME);
    }
    reply.raw.end();
  } finally {
    reply.raw.off('close', onClientGone);
    source.dispose();
  }

  return { chunks, bytes, failed, aborted, ...(usage === undefined ? {} : { usage }) };
}
