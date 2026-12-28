/**
 * Prompt-cache and token-accounting contracts.
 *
 * Three things are being protected here, in order of importance:
 *
 * 1. **Byte-stable prefixes.** A prompt cache is keyed on the exact prefix the
 *    provider sees. If the gateway reshapes a body — reorders keys, collapses a
 *    string into a parts array, drops a field — every request is a cache miss.
 *    The golden test below fails the moment the serialized body changes.
 * 2. **Opt-in only.** Sending `cache_control` or `stream_options` to a provider
 *    that does not know the field can reject the whole request, so both are off
 *    unless a provider is documented to accept them.
 * 3. **Honest accounting.** Measured and estimated token counts are kept apart,
 *    and a cache marker that had to be dropped is counted rather than quietly
 *    discarded.
 */

import { describe, expect, it } from 'vitest';
import { buildUpstreamBody, stripCacheControl, type AdapterProfile } from '../src/providers/adapter.js';
import type { ChatCompletionRequest } from '../src/providers/types.js';
import { descriptorFor, profileForProvider } from '../src/providers/registry.js';
import { MetricsRecorder } from '../src/observability/metrics.js';
import { usageFromLine } from '../src/api/sse.js';
import { reportedUsage } from '../src/api/routes.js';
import { countCacheMarkers, noteCacheMarkers, systemContent, toChatRequest } from '../src/api/anthropic.js';
import { parseOpenAiChunk } from '../src/api/anthropic-sse.js';
import { defaultConfig } from '../src/config/schema.js';

const plainProfile: AdapterProfile = {
  baseUrl: 'https://api.example.com/v1/',
  useBearer: true,
  supportsSamplingExtras: true,
  supportsPenalties: true,
  connectTimeoutMs: 20_000,
};

/** A request shaped like a real multi-turn session with a long fixed prefix. */
function sessionRequest(extra: Partial<ChatCompletionRequest> = {}): ChatCompletionRequest {
  return {
    model: 'test-model',
    messages: [
      { role: 'system', content: 'You are a careful assistant.\nFollow the project rules.' },
      { role: 'user', content: 'What does the build script do?' },
      { role: 'assistant', content: 'It compiles the sources.' },
      { role: 'user', content: 'And the test script?' },
    ],
    temperature: 0.2,
    max_tokens: 512,
    ...extra,
  };
}

describe('upstream body prefix stability', () => {
  it('serializes a representative request to exactly the bytes it always did', () => {
    // Golden value, not a recomputed one: this is the regression alarm. If a
    // future change reorders keys or reshapes content, this string changes and
    // the test fails — which is the only way to notice that every cached
    // prefix just became a cold read.
    const body = buildUpstreamBody(sessionRequest(), plainProfile);
    expect(JSON.stringify(body)).toBe(
      '{"model":"test-model","messages":[{"role":"system","content":"You are a careful assistant.\\nFollow the project rules."},{"role":"user","content":"What does the build script do?"},{"role":"assistant","content":"It compiles the sources."},{"role":"user","content":"And the test script?"}],"stream":false,"temperature":0.2,"max_tokens":512}',
    );
  });

  it('produces identical bytes whether or not markers were present and stripped', () => {
    const withMarkers: ChatCompletionRequest = sessionRequest({
      messages: [
        {
          role: 'system',
          content: [
            { type: 'text', text: 'You are a careful assistant.\nFollow the project rules.', cache_control: { type: 'ephemeral' } },
          ],
        },
        { role: 'user', content: 'What does the build script do?' },
        { role: 'assistant', content: 'It compiles the sources.' },
        { role: 'user', content: 'And the test script?' },
      ],
    });
    const stripped = buildUpstreamBody(withMarkers, plainProfile);
    expect(JSON.stringify(stripped)).toBe(JSON.stringify(buildUpstreamBody(sessionRequest(), plainProfile)));
  });

  it('leaves the same request untouched when the profile forwards markers', () => {
    const withMarkers: ChatCompletionRequest = sessionRequest({
      messages: [{ role: 'system', content: [{ type: 'text', text: 'rules', cache_control: { type: 'ephemeral' } }] }],
    });
    const body = buildUpstreamBody(withMarkers, { ...plainProfile, supportsCacheControl: true });
    expect(body.messages).toBe(withMarkers.messages);
  });
});

describe('stripCacheControl', () => {
  it('collapses a marker-only text array back to a plain string', () => {
    const result = stripCacheControl([
      { role: 'user', content: [{ type: 'text', text: 'a', cache_control: { type: 'ephemeral' } }, { type: 'text', text: 'b' }] },
    ]);
    expect(result.removed).toBe(1);
    expect(result.messages[0]).toEqual({ role: 'user', content: 'a\nb' });
  });

  it('keeps the parts array when images are present', () => {
    const result = stripCacheControl([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'look', cache_control: { type: 'ephemeral' } },
          { type: 'image_url', image_url: { url: 'https://example.com/cat.png' } },
        ],
      },
    ]);
    expect(result.removed).toBe(1);
    expect(result.messages[0]?.content).toEqual([
      { type: 'text', text: 'look' },
      { type: 'image_url', image_url: { url: 'https://example.com/cat.png' } },
    ]);
  });

  it('is a no-op for messages with no markers', () => {
    const messages: ChatCompletionRequest['messages'] = [{ role: 'user', content: 'hello' }];
    const result = stripCacheControl(messages);
    expect(result.removed).toBe(0);
    expect(result.messages).toBe(messages);
  });

  it('does not mutate the input messages', () => {
    const messages: ChatCompletionRequest['messages'] = [
      { role: 'user', content: [{ type: 'text', text: 'x', cache_control: { type: 'ephemeral' } }] },
    ];
    stripCacheControl(messages);
    expect((messages[0]?.content as Array<Record<string, unknown>>)[0]).toHaveProperty('cache_control');
  });
});

describe('parameter policy', () => {
  it('keeps both opt-in switches off by default', () => {
    for (const kind of ['groq', 'gemini', 'mistral', 'nvidia-nim'] as const) {
      if (kind === 'nvidia-nim') continue; // not a shipped kind yet
      const policy = descriptorFor(kind).parameters;
      expect(policy.supportsCacheControl).toBe(false);
      expect(policy.supportsStreamUsage).toBe(false);
    }
  });

  it('enables cache_control only for the provider that documents it', () => {
    expect(descriptorFor('openrouter').parameters.supportsCacheControl).toBe(true);
    expect(descriptorFor('requesty').parameters.supportsCacheControl).toBe(false);
    expect(descriptorFor('requesty').parameters.supportsStreamUsage).toBe(true);
  });

  it('carries the policy into the adapter profile', () => {
    const profile = profileForProvider({
      id: 'openrouter',
      kind: 'openrouter',
      label: 'OpenRouter',
      baseUrl: 'https://openrouter.ai/api/v1/',
      requiresKey: true,
      enabled: true,
    } as never);
    expect(profile.supportsCacheControl).toBe(true);
  });
});

describe('stream_options', () => {
  it('is not sent to a provider that does not support it', () => {
    const body = buildUpstreamBody(sessionRequest({ stream: true }), plainProfile);
    expect(body.stream_options).toBeUndefined();
  });

  it('is sent when the provider profile supports it', () => {
    const body = buildUpstreamBody(sessionRequest({ stream: true }), { ...plainProfile, supportsStreamUsage: true });
    expect(body.stream_options).toEqual({ include_usage: true });
  });

  it('is sent when the client asked for it explicitly, even on an unsupported provider', () => {
    const body = buildUpstreamBody(sessionRequest({ stream: true, stream_options: { include_usage: true } }), plainProfile);
    expect(body.stream_options).toEqual({ include_usage: true });
  });

  it('honours an explicit false even on a provider that supports it', () => {
    const body = buildUpstreamBody(
      sessionRequest({ stream: true, stream_options: { include_usage: false } }),
      { ...plainProfile, supportsStreamUsage: true },
    );
    expect(body.stream_options).toBeUndefined();
  });

  it('is never sent on a non-streaming request', () => {
    const body = buildUpstreamBody(sessionRequest({ stream: false, stream_options: { include_usage: true } }), plainProfile);
    expect(body.stream_options).toBeUndefined();
  });
});

describe('usageFromLine', () => {
  it('reads prompt, completion and cache figures', () => {
    const line = `data: ${JSON.stringify({
      choices: [],
      usage: {
        prompt_tokens: 1200,
        completion_tokens: 34,
        prompt_tokens_details: { cached_tokens: 1024, cache_write_tokens: 0 },
      },
    })}`;
    expect(usageFromLine(line)).toEqual({ prompt: 1200, completion: 34, cached: 1024, cacheWrite: 0 });
  });

  it('ignores a chunk with no usage', () => {
    expect(usageFromLine(`data: ${JSON.stringify({ choices: [{ delta: { content: 'hi' } }] })}`)).toBeNull();
  });

  it('rejects non-numeric and negative figures rather than coercing them', () => {
    const line = `data: ${JSON.stringify({
      usage: { prompt_tokens: 'lots', completion_tokens: -3, prompt_tokens_details: { cached_tokens: null } },
    })}`;
    expect(usageFromLine(line)).toBeNull();
  });

  it('ignores malformed JSON and non-object payloads', () => {
    expect(usageFromLine('data: {not json')).toBeNull();
    expect(usageFromLine('data: "a string"')).toBeNull();
    expect(usageFromLine('data: [DONE]')).toBeNull();
  });

  it('never leaks message text into the usage record', () => {
    const line = `data: ${JSON.stringify({
      choices: [{ delta: { content: 'SECRET-PROMPT-TEXT' } }],
      usage: { prompt_tokens: 3 },
    })}`;
    expect(JSON.stringify(usageFromLine(line))).not.toContain('SECRET');
  });
});

describe('reportedUsage', () => {
  it('marks a response with a usage block as reported', () => {
    const usage = reportedUsage({ usage: { prompt_tokens: 10, completion_tokens: 5 } });
    expect(usage).toMatchObject({ prompt: 10, completion: 5, reported: true });
  });

  it('reads cache details when the provider sent them', () => {
    const usage = reportedUsage({
      usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 80, cache_write_tokens: 10 } },
    });
    expect(usage).toMatchObject({ cached: 80, cacheWrite: 10 });
  });

  it('marks a response without usage as unreported, not as zero', () => {
    expect(reportedUsage({ choices: [] })).toEqual({ reported: false });
    expect(reportedUsage({ usage: {} })).toEqual({ reported: false });
  });
});

describe('Anthropic cache markers', () => {
  const config = defaultConfig();

  it('keeps a plain string system prompt a plain string', () => {
    expect(systemContent('be brief')).toEqual({ content: 'be brief', markers: 0 });
  });

  it('joins multi-block system prompts without markers into one string', () => {
    expect(systemContent([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }])).toEqual({
      content: 'a\n\nb',
      markers: 0,
    });
  });

  it('preserves blocks when a breakpoint is present', () => {
    const result = systemContent([
      { type: 'text', text: 'a', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'b' },
    ]);
    expect(result.markers).toBe(1);
    expect(Array.isArray(result.content)).toBe(true);
  });

  it('counts markers on translated messages', () => {
    const request = toChatRequest(
      {
        model: 'claude-sonnet-4-5',
        max_tokens: 100,
        messages: [
          {
            role: 'user',
            content: [{ type: 'text', text: 'hello', cache_control: { type: 'ephemeral' } }],
          },
        ],
      } as never,
      config,
    );
    expect(countCacheMarkers(request)).toBe(1);
  });

  it('keeps a marker that shares a message with an image', () => {
    const request = toChatRequest(
      {
        model: 'claude-sonnet-4-5',
        max_tokens: 100,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'what is this', cache_control: { type: 'ephemeral' } },
              {
                type: 'image',
                source: { type: 'base64', media_type: 'image/png', data: 'AAAA' },
              },
            ],
          },
        ],
      } as never,
      config,
    );
    expect(countCacheMarkers(request)).toBe(1);
  });

  it('reports a drop for a provider that cannot honour markers', () => {
    const metrics = new MetricsRecorder();
    const headers: Record<string, string> = {};
    const outcome = noteCacheMarkers({ metrics }, 'groq', 2, {
      header: (name: string, value: string) => {
        headers[name] = value;
      },
    } as never);
    expect(outcome).toBe('dropped');
    expect(headers['x-muktodwar-cache-control']).toBe('dropped');
    expect(metrics.snapshot().tokens.droppedCacheMarkers).toBe(2);
  });

  it('reports forwarding without counting a drop', () => {
    const metrics = new MetricsRecorder();
    const headers: Record<string, string> = {};
    const outcome = noteCacheMarkers({ metrics }, 'openrouter', 1, {
      header: (name: string, value: string) => {
        headers[name] = value;
      },
    } as never);
    expect(outcome).toBe('forwarded');
    expect(headers['x-muktodwar-cache-control']).toBe('forwarded');
    expect(metrics.snapshot().tokens.droppedCacheMarkers).toBe(0);
  });

  it('does nothing when the request carried no markers', () => {
    const metrics = new MetricsRecorder();
    const header = (): void => {
      throw new Error('no header expected');
    };
    expect(noteCacheMarkers({ metrics }, 'groq', 0, { header } as never)).toBe('none');
  });

  it('reads cache usage from an OpenAI stream chunk', () => {
    const delta = parseOpenAiChunk(
      JSON.stringify({
        choices: [],
        usage: { prompt_tokens: 900, completion_tokens: 12, prompt_tokens_details: { cached_tokens: 850 } },
      }),
    );
    expect(delta?.usage).toEqual({ prompt_tokens: 900, completion_tokens: 12, cached: 850 });
  });
});

describe('analytics accounting', () => {
  it('keeps measured and estimated tokens in separate totals', () => {
    const metrics = new MetricsRecorder();
    metrics.record({
      route: 'chat',
      requestedModel: 'a',
      resolvedModel: 'a',
      providerId: 'groq',
      providerLabel: 'Groq',
      stream: false,
      outcome: 'success',
      latencyMs: 10,
      attempts: 1,
      usageReported: true,
      reportedPromptTokens: 100,
      reportedCompletionTokens: 20,
      reportedCachedPromptTokens: 80,
    });
    metrics.record({
      route: 'chat',
      requestedModel: 'b',
      resolvedModel: 'b',
      providerId: 'groq',
      providerLabel: 'Groq',
      stream: true,
      outcome: 'success',
      latencyMs: 10,
      attempts: 1,
      usageReported: false,
      estimatedPromptTokens: 40,
      estimatedCompletionTokens: 8,
    });
    const tokens = metrics.snapshot().tokens;
    expect(tokens.reported).toMatchObject({ prompt: 100, completion: 20, total: 120 });
    expect(tokens.estimated).toMatchObject({ prompt: 40, completion: 8, total: 48 });
    expect(tokens.cached).toEqual({ read: 80, write: 0 });
    expect(tokens.reportedRequests).toBe(1);
    expect(tokens.estimatedRequests).toBe(1);
  });

  it('does not classify a failed turn as estimated', () => {
    const metrics = new MetricsRecorder();
    metrics.record({
      route: 'chat',
      requestedModel: 'm',
      resolvedModel: 'm',
      providerId: 'groq',
      providerLabel: 'Groq',
      stream: true,
      outcome: 'provider_error',
      latencyMs: 5,
      attempts: 2,
      usageReported: false,
      estimatedPromptTokens: 10,
    });
    const tokens = metrics.snapshot().tokens;
    expect(tokens.estimatedRequests).toBe(0);
    expect(tokens.reportedRequests).toBe(0);
  });

  it('exposes the token contract as structure, not free text', () => {
    // Assert the shape, not substrings: the snapshot names its own fields and
    // the routing record deliberately carries model ids and error classes.
    const metrics = new MetricsRecorder();
    metrics.record({
      route: 'chat',
      requestedModel: 'm',
      resolvedModel: 'm',
      providerId: 'groq',
      providerLabel: 'Groq',
      stream: false,
      outcome: 'success',
      latencyMs: 1,
      attempts: 1,
    });
    const tokens = metrics.snapshot().tokens;
    expect(Object.keys(tokens).sort()).toEqual([
      'cached',
      'droppedCacheMarkers',
      'estimated',
      'estimatedRequests',
      'note',
      'reported',
      'reportedRequests',
    ]);
    expect(Object.keys(tokens.reported).sort()).toEqual(['completion', 'prompt', 'total']);
    expect(Object.keys(tokens.cached).sort()).toEqual(['read', 'write']);
  });
});
