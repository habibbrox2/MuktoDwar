/**
 * The Anthropic Messages surface.
 *
 * Claude Code speaks `POST /v1/messages`. These tests pin the translation in
 * both directions, the streaming event sequence, and the two invariants that
 * matter most: a Claude model id can never become a paid route, and a tool
 * round-trip survives the translation intact.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';
import { createTestContext } from './helpers.js';
import {
  anthropicErrorBody,
  mapRequestedModel,
  messagesRequestSchema,
  parseToolArguments,
  stopReasonFor,
  toAnthropicResponse,
  toChatRequest,
  toOpenAiToolChoice,
} from '../src/api/anthropic.js';
import { parseOpenAiChunk } from '../src/api/anthropic-sse.js';
import { parseConfig } from '../src/config/schema.js';
import type { ProviderConfig, ProviderKeyConfig } from '../src/config/schema.js';

const GATEWAY_TOKEN = 'anthropic-gateway-token';

function key(id: string, secretId: string): ProviderKeyConfig {
  return { id, secretId, enabled: true, priority: 100, failureThreshold: 3, cooldownMs: 60_000 };
}

function provider(overrides: Partial<ProviderConfig> & { id: string }): ProviderConfig {
  const id = overrides.id;
  return {
    kind: 'groq',
    label: id,
    enabled: true,
    anonymous: false,
    priority: 100,
    baseUrl: `https://${id}.example.test/v1`,
    models: [{ id: 'model-a', free: true, verified: true, capabilities: ['chat', 'stream', 'tools'] }],
    keys: [key('key-1', `${id}-secret`)],
    ...overrides,
  };
}

const config = parseConfig({
  version: 1,
  routing: { defaultModel: 'model-a' },
  providers: [provider({ id: 'p1' })],
});

function completion(content = 'hello', toolCalls?: unknown[]): string {
  return JSON.stringify({
    id: 'chatcmpl-x',
    object: 'chat.completion',
    created: 1,
    model: 'model-a',
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content,
          ...(toolCalls === undefined ? {} : { tool_calls: toolCalls }),
        },
        finish_reason: toolCalls === undefined ? 'stop' : 'tool_calls',
      },
    ],
    usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
  });
}

/** Build an SSE body the way a provider would send it. */
function sse(chunks: unknown[]): Readable {
  const body = chunks
    .map((chunk) => `data: ${typeof chunk === 'string' ? chunk : JSON.stringify(chunk)}\n\n`)
    .join('');
  return Readable.from([Buffer.from(body, 'utf8')]);
}

function delta(payload: Record<string, unknown>): unknown {
  return { id: 'chatcmpl-x', object: 'chat.completion.chunk', choices: [{ index: 0, delta: payload }] };
}

describe('request translation', () => {
  it('maps a Claude model id to the gateway default instead of rejecting it', () => {
    expect(mapRequestedModel('claude-sonnet-4-5-20250929', config)).toBe('');
    expect(mapRequestedModel('', config)).toBe('');
  });

  it('passes an allowlisted model id through untouched', () => {
    expect(mapRequestedModel('model-a', config)).toBe('model-a');
    expect(mapRequestedModel('MODEL_A', config)).toBe('model-a');
  });

  it('does not map a model that cannot serve the route', () => {
    const embeddingOnly = parseConfig({
      version: 1,
      providers: [
        provider({
          id: 'p1',
          models: [{ id: 'embed-1', free: true, verified: true, capabilities: ['embeddings'] }],
        }),
      ],
    });
    expect(mapRequestedModel('embed-1', embeddingOnly, 'chat')).toBe('');
  });

  it('turns a system string and a user message into chat messages', () => {
    const chat = toChatRequest(
      {
        model: 'claude-x',
        system: 'be brief',
        messages: [{ role: 'user', content: 'hello' }],
      },
      config,
    );
    expect(chat.messages[0]).toEqual({ role: 'system', content: 'be brief' });
    expect(chat.messages[1]).toEqual({ role: 'user', content: 'hello' });
    expect(chat.model).toBe('');
  });

  it('joins a system block array', () => {
    const chat = toChatRequest(
      {
        model: 'claude-x',
        system: [{ type: 'text', text: 'first' }, { type: 'text', text: 'second' }],
        messages: [{ role: 'user', content: 'hi' }],
      },
      config,
    );
    expect(chat.messages[0]).toEqual({ role: 'system', content: 'first\n\nsecond' });
  });

  it('converts tools and tool_choice', () => {
    const chat = toChatRequest(
      {
        model: 'claude-x',
        max_tokens: 256,
        stop_sequences: ['STOP'],
        tools: [
          {
            name: 'read_file',
            description: 'Read a file',
            input_schema: { type: 'object', properties: { path: { type: 'string' } } },
          },
        ],
        tool_choice: { type: 'tool', name: 'read_file' },
        messages: [{ role: 'user', content: 'read it' }],
      },
      config,
    );
    const tools = chat.tools as Array<{ type: string; function: { name: string; parameters: unknown } }>;
    expect(tools[0]?.function.name).toBe('read_file');
    expect(tools[0]?.function.parameters).toMatchObject({ type: 'object' });
    expect(chat.tool_choice).toEqual({ type: 'function', function: { name: 'read_file' } });
    expect(chat.max_tokens).toBe(256);
    expect(chat.stop).toEqual(['STOP']);
  });

  it('maps every tool_choice variant', () => {
    expect(toOpenAiToolChoice({ type: 'auto' })).toBe('auto');
    expect(toOpenAiToolChoice({ type: 'any' })).toBe('required');
    expect(toOpenAiToolChoice({ type: 'none' })).toBe('none');
    expect(toOpenAiToolChoice({ type: 'tool', name: 'x' })).toEqual({ type: 'function', function: { name: 'x' } });
  });

  it('turns an assistant tool_use block back into tool_calls', () => {
    const chat = toChatRequest(
      {
        model: 'claude-x',
        messages: [
          { role: 'user', content: 'read a.txt' },
          {
            role: 'assistant',
            content: [
              { type: 'text', text: 'Reading it.' },
              { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: 'a.txt' } },
            ],
          },
        ],
      },
      config,
    );
    const assistant = chat.messages[1] as { role: string; content: string; tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }> };
    expect(assistant.role).toBe('assistant');
    expect(assistant.content).toBe('Reading it.');
    expect(assistant.tool_calls?.[0]?.id).toBe('toolu_1');
    expect(JSON.parse(assistant.tool_calls?.[0]?.function.arguments ?? '{}')).toEqual({ path: 'a.txt' });
  });

  it('turns a tool_result block into a tool message before the user text', () => {
    const chat = toChatRequest(
      {
        model: 'claude-x',
        messages: [
          { role: 'user', content: 'read a.txt' },
          { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'read_file', input: {} }] },
          {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: 'file body' }] },
              { type: 'text', text: 'now summarise it' },
            ],
          },
        ],
      },
      config,
    );
    const tool = chat.messages[2] as { role: string; tool_call_id: string; content: string };
    expect(tool).toEqual({ role: 'tool', tool_call_id: 'toolu_1', content: 'file body' });
    expect(chat.messages[3]).toEqual({ role: 'user', content: 'now summarise it' });
  });

  it('drops a thinking block instead of failing the turn', () => {
    const chat = toChatRequest(
      {
        model: 'claude-x',
        messages: [
          {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'internal' },
              { type: 'text', text: 'answer' },
            ],
          },
        ],
      },
      config,
    );
    expect(chat.messages).toEqual([{ role: 'assistant', content: 'answer' }]);
  });

  it('sends an image block as a data URL', () => {
    const chat = toChatRequest(
      {
        model: 'claude-x',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'what is this' },
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
            ],
          },
        ],
      },
      config,
    );
    const content = chat.messages[0]?.content as Array<Record<string, unknown>>;
    expect(content[1]).toEqual({ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } });
  });

  it('rejects a body without messages', () => {
    expect(messagesRequestSchema.safeParse({ model: 'claude-x', messages: [] }).success).toBe(false);
    expect(messagesRequestSchema.safeParse({ messages: [{ role: 'user', content: 'hi' }] }).success).toBe(false);
  });
});

describe('response translation', () => {
  it('returns text, stop_reason and usage', () => {
    const message = toAnthropicResponse(JSON.parse(completion('hello there')), 'model-a', 9);
    expect(message.type).toBe('message');
    expect(message.role).toBe('assistant');
    expect(message.model).toBe('model-a');
    expect(message.content).toEqual([{ type: 'text', text: 'hello there' }]);
    expect(message.stop_reason).toBe('end_turn');
    expect(message.usage).toEqual({ input_tokens: 12, output_tokens: 5 });
    expect(message.id.startsWith('msg_')).toBe(true);
  });

  it('returns tool_use blocks and a tool_use stop reason', () => {
    const message = toAnthropicResponse(
      JSON.parse(
        completion(null as unknown as string, [
          { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } },
        ]),
      ),
      'model-a',
      9,
    );
    expect(message.content).toEqual([
      { type: 'tool_use', id: 'call_1', name: 'read_file', input: { path: 'a.txt' } },
    ]);
    expect(message.stop_reason).toBe('tool_use');
  });

  it('keeps a malformed argument string instead of losing it', () => {
    expect(parseToolArguments('{not json')).toEqual({ _raw: '{not json' });
    expect(parseToolArguments('')).toEqual({});
    expect(parseToolArguments(undefined)).toEqual({});
  });

  it('always returns at least one content block', () => {
    const message = toAnthropicResponse({ choices: [{ message: { content: null }, finish_reason: 'stop' }] }, 'm', 1);
    expect(message.content).toEqual([{ type: 'text', text: '' }]);
  });

  it('maps finish reasons onto Anthropic stop reasons', () => {
    expect(stopReasonFor('stop', false)).toBe('end_turn');
    expect(stopReasonFor('length', false)).toBe('max_tokens');
    expect(stopReasonFor('content_filter', false)).toBe('refusal');
    expect(stopReasonFor('tool_calls', true)).toBe('tool_use');
    expect(stopReasonFor(undefined, false)).toBe('end_turn');
  });

  it('shapes errors the Anthropic way', () => {
    const { statusCode, body } = anthropicErrorBody(
      Object.assign(new Error('No free model.'), { code: 'no_candidate', statusCode: 404, attempts: [] }),
    );
    expect(statusCode).toBe(404);
    expect(body).toMatchObject({ type: 'error', error: { type: 'not_found_error', message: 'No free model.' } });
  });
});

describe('stream parsing', () => {
  it('reads text, finish reason and tool call fragments', () => {
    expect(parseOpenAiChunk(JSON.stringify(delta({ content: 'hi' })))).toEqual({ content: 'hi' });
    expect(
      parseOpenAiChunk(
        JSON.stringify({
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'read_file', arguments: '{"pa' } }] },
            },
          ],
        }),
      ),
    ).toEqual({ toolCalls: [{ index: 0, id: 'call_1', name: 'read_file', arguments: '{"pa' }] });
    expect(parseOpenAiChunk('not json')).toBeNull();
    expect(parseOpenAiChunk(JSON.stringify({ choices: [{ delta: {} }] }))).toBeNull();
  });
});

describe('POST /v1/messages', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function setup(responseBody: string | Readable, init: { status?: number } = {}): Promise<{
    ctx: Awaited<ReturnType<typeof createTestContext>>;
  }> {
    const ctx = await createTestContext();
    await ctx.configStore.update({
      version: 1,
      routing: { defaultModel: 'model-a' },
      providers: [provider({ id: 'p1' })],
    });
    await ctx.secrets.set('p1-secret', 'provider-key', 'key-for-p1');
    await ctx.secrets.set('gw-token', 'gateway-token', GATEWAY_TOKEN);
    vi.stubGlobal('fetch', async () =>
      typeof responseBody === 'string'
        ? new Response(responseBody, { status: init.status ?? 200 })
        : new Response(responseBody as unknown as ReadableStream, { status: init.status ?? 200 }),
    );
    return { ctx };
  }

  it('requires a gateway token, as a bearer token or x-api-key', async () => {
    const { ctx } = await setup(completion());
    const missing = await ctx.app.app.inject({
      method: 'POST',
      url: '/v1/messages',
      payload: { model: 'claude-x', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(missing.statusCode).toBe(401);
    expect(missing.json()).toMatchObject({ type: 'error', error: { type: 'authentication_error' } });

    const withHeader = await ctx.app.app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: { 'x-api-key': GATEWAY_TOKEN },
      payload: { model: 'claude-x', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(withHeader.statusCode).toBe(200);
  });

  it('serves a Claude model name from the free allowlist', async () => {
    const { ctx } = await setup(completion('hello there'));
    const response = await ctx.app.app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: { authorization: `Bearer ${GATEWAY_TOKEN}` },
      payload: { model: 'claude-sonnet-4-5-20250929', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['x-muktodwar-route']).toBe('p1/model-a');
    const body = response.json() as {
      type: string;
      model: string;
      content: Array<{ type: string; text: string }>;
      stop_reason: string;
      usage: { input_tokens: number; output_tokens: number };
    };
    expect(body.type).toBe('message');
    expect(body.model).toBe('model-a');
    expect(body.content).toEqual([{ type: 'text', text: 'hello there' }]);
    expect(body.stop_reason).toBe('end_turn');
    expect(body.usage.output_tokens).toBe(5);
  });

  it('forwards the tool definitions it was given', async () => {
    const { ctx } = await setup(completion('ok'));
    let sentBody: Record<string, unknown> = {};
    vi.stubGlobal('fetch', async (_url: string, init: { body?: string }) => {
      sentBody = JSON.parse(init.body ?? '{}') as Record<string, unknown>;
      return new Response(completion('ok'), { status: 200 });
    });

    await ctx.app.app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: { authorization: `Bearer ${GATEWAY_TOKEN}` },
      payload: {
        model: 'claude-x',
        max_tokens: 32,
        tools: [{ name: 'read_file', input_schema: { type: 'object', properties: {} } }],
        messages: [{ role: 'user', content: 'go' }],
      },
    });

    const tools = sentBody.tools as Array<{ function: { name: string } }>;
    expect(tools[0]?.function.name).toBe('read_file');
    expect(sentBody.max_tokens).toBe(32);
  });

  it('refuses to route when no free model can serve the request', async () => {
    const ctx = await createTestContext();
    await ctx.configStore.update({ version: 1, routing: { defaultModel: 'model-a' }, providers: [] });
    await ctx.secrets.set('gw-token', 'gateway-token', GATEWAY_TOKEN);

    const response = await ctx.app.app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: { authorization: `Bearer ${GATEWAY_TOKEN}` },
      payload: { model: 'claude-x', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ type: 'error', error: { type: 'not_found_error' } });
  });

  it('validates the body', async () => {
    const { ctx } = await setup(completion());
    const response = await ctx.app.app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: { authorization: `Bearer ${GATEWAY_TOKEN}` },
      payload: { model: 'claude-x', messages: [] },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ type: 'error', error: { type: 'invalid_request_error' } });
  });

  it('streams Anthropic events in order, with one message_stop', async () => {
    const body = sse([
      delta({ role: 'assistant' }),
      delta({ content: 'Hel' }),
      delta({ content: 'lo' }),
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      '[DONE]',
    ]);
    const { ctx } = await setup(body);

    const response = await ctx.app.app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: { authorization: `Bearer ${GATEWAY_TOKEN}` },
      payload: { model: 'claude-x', stream: true, messages: [{ role: 'user', content: 'hi' }] },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/event-stream');
    const text = response.body;

    const events = [...text.matchAll(/^event: (\w+)$/gm)].map((match) => match[1]);
    expect(events[0]).toBe('message_start');
    expect(events).toContain('content_block_start');
    expect(events).toContain('content_block_delta');
    expect(events).toContain('content_block_stop');
    expect(events.at(-2)).toBe('message_delta');
    expect(events.at(-1)).toBe('message_stop');
    expect(events.filter((event) => event === 'message_stop')).toHaveLength(1);

    expect(text).toContain('"text":"Hel"');
    expect(text).toContain('"text":"lo"');
    expect(text).toContain('"stop_reason":"end_turn"');
    expect(text).toContain('"model":"model-a"');
  });

  it('emits one complete tool_use block for a streamed tool call', async () => {
    const body = sse([
      delta({
        tool_calls: [{ index: 0, id: 'call_9', function: { name: 'read_file', arguments: '{"path":' } }],
      }),
      delta({ tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' } }] }),
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      '[DONE]',
    ]);
    const { ctx } = await setup(body);

    const response = await ctx.app.app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: { authorization: `Bearer ${GATEWAY_TOKEN}` },
      payload: { model: 'claude-x', stream: true, messages: [{ role: 'user', content: 'go' }] },
    });

    const text = response.body;
    expect(text).toContain('"type":"tool_use"');
    expect(text).toContain('"name":"read_file"');
    expect(text).toContain('"id":"call_9"');
    // The fragments must be rejoined into one JSON object.
    expect(text).toContain('"partial_json":"{\\"path\\":\\"a.txt\\"}"');
    expect(text).toContain('"stop_reason":"tool_use"');
  });

  it('strips cache breakpoints a provider cannot honour, and admits it in a header', async () => {
    const ctx = await createTestContext();
    await ctx.configStore.update({
      version: 1,
      routing: { defaultModel: 'model-a' },
      providers: [provider({ id: 'p1' })],
    });
    await ctx.secrets.set('p1-secret', 'provider-key', 'key-for-p1');
    await ctx.secrets.set('gw-token', 'gateway-token', GATEWAY_TOKEN);
    await ctx.secrets.set('admin-token', 'admin-token', 'analytics-admin-token');

    const sent: string[] = [];
    vi.stubGlobal('fetch', async (_url: string | URL, init?: RequestInit) => {
      sent.push(String(init?.body ?? ''));
      return new Response(completion('ok'));
    });

    const response = await ctx.app.app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: { authorization: `Bearer ${GATEWAY_TOKEN}` },
      payload: {
        model: 'claude-x',
        max_tokens: 64,
        system: [{ type: 'text', text: 'project rules', cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: 'hi' }],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['x-muktodwar-cache-control']).toBe('dropped');

    const body = JSON.parse(sent[0] ?? '{}') as { messages: Array<{ role: string; content: unknown }> };
    expect(JSON.stringify(body)).not.toContain('cache_control');
    // The marker-only block collapses back to a plain string, which is the
    // exact shape that was sent before cache markers were translated at all.
    expect(body.messages[0]).toEqual({ role: 'system', content: 'project rules' });

    const analytics = await ctx.app.app.inject({
      method: 'GET',
      url: '/admin/analytics',
      headers: { authorization: 'Bearer analytics-admin-token' },
    });
    const tokens = (analytics.json() as { tokens: { droppedCacheMarkers: number } }).tokens;
    expect(tokens.droppedCacheMarkers).toBe(1);
  });

  it('reports an upstream failure as an Anthropic error, not a broken stream', async () => {
    const { ctx } = await setup('boom', { status: 500 });
    const response = await ctx.app.app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: { authorization: `Bearer ${GATEWAY_TOKEN}` },
      payload: { model: 'claude-x', stream: true, messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(response.statusCode).toBeGreaterThanOrEqual(500);
    expect(response.json()).toMatchObject({ type: 'error' });
  });
});

describe('POST /v1/messages/count_tokens', () => {
  it('estimates without calling a provider', async () => {
    const ctx = await createTestContext();
    await ctx.secrets.set('gw-token', 'gateway-token', GATEWAY_TOKEN);
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);

    const response = await ctx.app.app.inject({
      method: 'POST',
      url: '/v1/messages/count_tokens',
      headers: { 'x-api-key': GATEWAY_TOKEN },
      payload: { model: 'claude-x', messages: [{ role: 'user', content: 'abcdefgh' }] },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['x-muktodwar-estimate']).toBe('character-count');
    const body = response.json() as { input_tokens: number };
    expect(body.input_tokens).toBeGreaterThan(0);
    expect(fetcher).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
