/**
 * Prompt-cache breakpoints: counting them, and saying what happened to them.
 *
 * Anthropic clients mark a breakpoint with `cache_control` on a content block.
 * Only a provider that documents honouring that marker inside an OpenAI-shaped
 * body can use it. For every other provider the adapter strips it — an unknown
 * field inside a content part can reject the whole request — and this module
 * makes that loss visible instead of silent.
 *
 * The distinction the code refuses to blur: *the gateway* cannot create a cache
 * hit. It can forward a breakpoint to a provider that has a cache, and it can
 * report what the provider measured. Nothing more.
 */

import type { ProviderKind } from '../config/schema.js';
import { descriptorFor } from '../providers/registry.js';
import type { ChatCompletionRequest } from '../providers/types.js';

/** What happened to the markers on one request. */
export type CacheMarkerOutcome = 'forwarded' | 'dropped' | 'none';

/** The header that reports the outcome to the client. */
export const CACHE_MARKER_HEADER = 'x-muktodwar-cache-control';

/**
 * Count cache breakpoints in a message list.
 *
 * Only content-part arrays can carry a marker; a string message cannot.
 */
export function countCacheMarkers(messages: ChatCompletionRequest['messages']): number {
  let count = 0;
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part && typeof part === 'object' && (part as { cache_control?: unknown }).cache_control !== undefined) {
        count += 1;
      }
    }
  }
  return count;
}

/**
 * Report what happened to the client's cache breakpoints.
 *
 * Two different truths get two different headers, and only the truthful
 * "dropped" case reaches analytics: a provider that honours `cache_control`
 * needs no accounting for it, while a provider that silently ignores it would
 * otherwise leave the operator wondering why a long session still costs full
 * price.
 */
export function noteCacheMarkers(
  deps: { readonly metrics: { recordDroppedCacheMarkers(count: number): void } },
  kind: ProviderKind,
  markers: number,
  reply: { header(name: string, value: string): unknown },
): CacheMarkerOutcome {
  if (markers === 0) return 'none';
  if (descriptorFor(kind).parameters.supportsCacheControl) {
    reply.header(CACHE_MARKER_HEADER, 'forwarded');
    return 'forwarded';
  }
  deps.metrics.recordDroppedCacheMarkers(markers);
  reply.header(CACHE_MARKER_HEADER, 'dropped');
  return 'dropped';
}
