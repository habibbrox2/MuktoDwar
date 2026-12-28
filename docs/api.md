# API reference

The gateway listens on `127.0.0.1:8787` and nowhere else. Every response is
JSON unless stated.

Two credentials are in play and they are not interchangeable:

| Credential | Used by | Header |
| --- | --- | --- |
| **Gateway token** | OpenAI-compatible clients (`/v1/*`) | `Authorization: Bearer <token>`, or `x-api-key: <token>` |
| **Administrator token** | the console and `/admin/*` | `Authorization: Bearer <token>`, or the `muktodwar_session` cookie |

Errors use the OpenAI shape, whatever the surface:

```json
{ "error": { "message": "…", "type": "invalid_request_error", "code": "no_candidate" } }
```

| Status | `type` | Meaning |
| --- | --- | --- |
| 400 | `invalid_request_error` | the request body is not usable |
| 401 | `authentication_error` | missing or wrong credential |
| 403 | `permission_error` | not allowed (paid model, non-loopback origin) |
| 404 | `not_found_error` | no model or provider can serve it |
| 421 | `invalid_request_error` | the `Host` header is not loopback |
| 429 | `rate_limit_error` | local rate limit; see `Retry-After` |
| 502 | `upstream_error` | every attempt failed; see `attempts` |
| 503 | `unavailable` | gateway token not configured |

---

## OpenAI-compatible surface

### `GET /health`

Liveness, no credential required. Used by clients and by `--wait`.

```json
{
  "status": "ok",
  "version": "1.2.0",
  "uptimeMs": 41234,
  "providers": { "configured": 3, "ready": 2 },
  "gatewayTokenConfigured": true
}
```

### `GET /v1/models`

Lists every allowlisted **free** model, plus the synthetic auto-routing entry.

```json
{
  "object": "list",
  "data": [
    { "id": "mukto-auto/free", "object": "model", "owned_by": "muktodwar-auto", "free": true },
    { "id": "llama-3.3-70b-versatile", "object": "model", "owned_by": "groq", "free": true,
      "capabilities": ["chat", "stream", "tools"], "lastVerifiedAt": "2026-10-21" }
  ]
}
```

`mukto-auto/free` is not an upstream model: sending it to any route lets the
router choose. It is listed first, and only when at least one free model is
allowlisted — an empty allowlist returns an empty list rather than an alias that
cannot resolve.

### `POST /v1/chat/completions`

The full OpenAI chat surface the gateway supports: `messages`, `stream`,
`temperature`, `top_p`, `max_tokens`, `stop`, `tools`, `tool_choice`,
`response_format`, `seed`, `presence_penalty`, `frequency_penalty`.

An **empty or absent `model`** resolves to `routing.defaultModel`. When no
default is configured it falls back to `mukto-auto/free`, so a client that sends
nothing still works. Only the alias itself counts as an auto-routing decision in
the analytics.

```bash
curl http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer $GATEWAY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"model":"mukto-auto/free","messages":[{"role":"user","content":"hi"}]}'
```

Response headers:

| Header | Meaning |
| --- | --- |
| `X-MuktoDwar-Route` | `provider-id/model-id` that served the request |
| `X-RateLimit-Limit` / `-Remaining` / `-Reset` | the `/v1` bucket |
| `x-muktodwar-cache-control` | `forwarded` or `dropped` — present only when the request carried `cache_control` markers |

These headers are set on streamed responses too: the stream hijacks the socket,
and the headers already on the reply are written with it rather than lost.

Streaming (`"stream": true`) returns `text/event-stream` with `data:` frames,
`[DONE]` exactly once, `X-Accel-Buffering: no`, and no buffering in the
gateway: a slow reader applies backpressure to the provider.

Parameters a provider cannot honour are dropped rather than forwarded: Groq and
SambaNova reject `n > 1` and penalties, so the registry's parameter policy omits
them per provider. What the client sent is never silently *changed* — only
unsupported keys are removed.

**Measured tokens.** `stream_options: { "include_usage": true }` is accepted and
forwarded. The gateway also sets it itself for providers whose documentation
says the final usage chunk is understood (currently Requesty), so a streamed
turn is billed against measured counts where that is possible. Everywhere else
the stream carries no usage and analytics says the figure was *estimated*.

**Prompt-cache markers.** A `cache_control` marker inside a content part is
forwarded only to a provider documented to honour it inside an OpenAI-shaped
body (currently OpenRouter); for every other provider the marker is stripped
before the request leaves the machine — an unknown field in a content part can
reject the whole request — and the drop is counted in analytics. The gateway
cannot create cache hits a provider does not offer.

### `POST /v1/embeddings`

```json
{ "model": "text-embedding-004", "input": ["first", "second"] }
```

`input` may be a string or an array of strings. Only models that declare
`embeddings` (or declare nothing) are eligible.

### `POST /v1/images/generations`

```json
{ "model": "…", "prompt": "a silver heron", "size": "1024x1024", "n": 1 }
```

### `POST /v1/responses`

The Responses API shape (`input`, `instructions`, `max_output_tokens`, `tools`)
is translated to a chat completion, served, and translated back, including
`input_text`/`output_text` parts.

### Not implemented

`/v1/completions`, `/v1/moderations`, `/v1/models/{id}` and `/v1/audio/*` return
`404` with a message naming the surface. A stub that returns a plausible-looking
empty result would be a false compatibility claim.

---

## Anthropic Messages surface

Claude Code and the Anthropic SDKs speak this protocol instead of OpenAI's. The
gateway translates it onto the same router, allowlist and keys, so a harness
runs on free models rather than on a paid one.

The credential is the same **gateway token**, sent as `x-api-key` or
`Authorization: Bearer`. Errors here are Anthropic-shaped:

```json
{ "type": "error", "error": { "type": "not_found_error", "message": "…" } }
```

### `POST /v1/messages`

```bash
curl http://127.0.0.1:8787/v1/messages \
  -H "x-api-key: $GATEWAY_TOKEN" \
  -H "content-type: application/json" \
  -H "anthropic-version: 2023-06-01" \
  -d '{"model":"claude-sonnet-4-5-20250929","max_tokens":256,
       "system":"be brief",
       "messages":[{"role":"user","content":"hello"}]}'
```

```json
{
  "id": "msg_ec9166fdb1b44e9ba1603eac",
  "type": "message",
  "role": "assistant",
  "model": "llama-3.3-70b-versatile",
  "content": [{ "type": "text", "text": "Hello — how can I help?" }],
  "stop_reason": "end_turn",
  "stop_sequence": null,
  "usage": { "input_tokens": 21, "output_tokens": 7 }
}
```

Accepted request fields: `model`, `messages`, `system` (string or block array),
`max_tokens`, `temperature`, `top_p`, `top_k`, `stop_sequences`, `stream`,
`tools`, `tool_choice`, `metadata`.

**Model names.** An id that is on the free allowlist passes through. Any other
id — which is every id Claude Code sends — becomes the router's default choice.
That mapping can only select a model you allowlisted and marked free; it cannot
widen the allowlist or reach a paid model.

**Blocks.** `text`, `image` (base64 → data URL), `tool_use` (→ assistant
`tool_calls`) and `tool_result` (→ `role: "tool"`) are translated.
`thinking`, `redacted_thinking` and `document` are dropped rather than
rejected, so a session keeps running. See *Prompt caching* below for
`cache_control`.

**Prompt caching.** The Messages surface is where `cache_control` breakpoints
actually arrive, because that is what Claude Code sends. Each marker is
forwarded or stripped according to the serving provider:

| Header | Meaning |
| --- | --- |
| `x-muktodwar-cache-control: forwarded` | the provider documents honouring `cache_control`; the marker was sent |
| `x-muktodwar-cache-control: dropped` | the provider cannot honour it; the marker was removed and counted |
| *(absent)* | the request carried no markers |

Only OpenRouter documents honouring `cache_control` inside an OpenAI-shaped body
today, so a Claude Code session served by Groq, Gemini or a local model will show
`dropped` and a rising **dropped cache markers** figure in analytics. That is
the honest answer: the gateway cannot make a provider cache a prefix it does not
cache. A request that carried no markers is byte-identical to what it was before
this translation existed, which is what keeps a cacheable prefix stable.

When a provider reports cache traffic, it reaches the response: `usage` gains
`cache_read_input_tokens` (served from cache) and `cache_creation_input_tokens`
(written into it), and the same numbers appear in analytics under
`tokens.cached`.

**Streaming.** `"stream": true` emits Anthropic events, in order, with exactly
one `message_stop`:

```
event: message_start
event: ping
event: content_block_start      {"content_block":{"type":"text","text":""}}
event: content_block_delta      {"delta":{"type":"text_delta","text":"Look"}}
event: content_block_stop
event: content_block_start      {"content_block":{"type":"tool_use", …}}
event: content_block_delta      {"delta":{"type":"input_json_delta","partial_json":"{…}"}}
event: content_block_stop
event: message_delta            {"delta":{"stop_reason":"tool_use"}}
event: message_stop
```

A tool call is delivered as one complete `tool_use` block. Text streams token by
token; tool input does not, deliberately.

`stop_reason` is `end_turn`, `max_tokens`, `tool_use` or `refusal`.

### `POST /v1/messages/count_tokens`

Returns `{ "input_tokens": N }` from a character-based estimate, without calling
a provider. The response carries `x-muktodwar-estimate: character-count` so the
figure is never mistaken for a measurement.

### Not implemented

`POST /v1/messages/batches`, the Files API, and streaming `input_json_delta`
fragments. The batch and file surfaces have no meaning for a loopback gateway
that stores nothing.

---

## Administration

All `/admin` routes require the administrator credential. Reads are rate
limited separately from writes; every write also requires a loopback `Origin`
or no `Origin` at all.

### Sessions

| Route | Purpose |
| --- | --- |
| `POST /admin/session` | exchange the admin token for a session cookie |
| `DELETE /admin/session` | sign out |
| `GET /admin/session` | is this session valid, and when does it expire |
| `POST /admin/session/revoke-all` | sign out every session |

`POST /admin/session` takes `{ "token": "…" }` and sets
`muktodwar_session` (`HttpOnly`, `SameSite=Strict`, `Path=/`, 12 h). Failures
are counted: after a few wrong tokens the caller is locked out with `429` and
`Retry-After`.

### State

| Route | Purpose |
| --- | --- |
| `GET /admin/status` | providers, models, secrets metadata, health, version |
| `GET /admin/settings` | gateway + routing settings |
| `PATCH /admin/settings` | update them (`host` is validated as loopback) |
| `GET /admin/tokens/gateway/reveal` | the gateway token, `Cache-Control: no-store` |

### Providers and keys

| Route | Purpose |
| --- | --- |
| `POST /admin/providers` | add a provider |
| `PATCH /admin/providers/:id` | enabled, label, base URL, models |
| `DELETE /admin/providers/:id` | remove it and its stored keys |
| `POST /admin/providers/:id/keys` | add a key (`{ "label", "apiKey" }`) |
| `DELETE /admin/providers/:id/keys/:keyId` | remove exactly that key |
| `POST /admin/providers/:id/keys/:keyId/test` | one model listing with that key |
| `POST /admin/providers/:id/models` | allowlist a model (must be free) |

A key is written through DPAPI before it is acknowledged. It is never returned
by any route — only its label, its id and its health.

### Routing

| Route | Purpose |
| --- | --- |
| `GET /admin/routing/explain?model=&route=` | candidates, scores, rejections |

```json
{
  "requestedModel": "",
  "resolvedModel": "model-a",
  "mode": "hybrid",
  "requirement": "chat",
  "auto": false,
  "candidates": [
    { "providerId": "groq", "providerLabel": "Groq", "model": "llama-3.3-70b-versatile",
      "keyId": "key-1", "score": 5.72, "probe": false,
      "signals": { "priority": 0.99, "latency": 0.5, "health": 0.5, "context": 0.5 } }
  ],
  "rejected": [
    { "providerId": "cerebras", "model": "llama3.1-8b",
      "reason": "The credential is in cooldown until 2026-12-27T09:10:00.000Z." }
  ]
}
```

`signals` are the normalised inputs to the score, not the raw measurements:
`priority` is best at 1, `latency`, `health` and `context` are 0–1 where higher
is better. A candidate with no measurement yet keeps the neutral 0.5, which is
why an unmeasured provider does not look better or worse than a measured one.

This route answers "why did that go there?" without spending a prompt token.

### Analytics

| Route | Purpose |
| --- | --- |
| `GET /admin/analytics` | totals, per-provider, per-model, outcomes, recent decisions |
| `POST /admin/analytics/reset` | clear the counters |

```json
{
  "since": "2026-12-27T08:00:00.000Z",
  "uptimeSeconds": 612,
  "totals": { "requests": 42, "successes": 40, "failures": 2, "successRatio": 0.952,
              "averageLatencyMs": 780, "streamedRequests": 9,
              "cancelledRequests": 0, "autoRoutedRequests": 31 },
  "tokens": { "reported": { "prompt": 1200, "completion": 800, "total": 2000 },
              "estimated": { "prompt": 1310, "completion": 790, "total": 2100 },
              "cached": { "read": 4096, "write": 0 },
              "reportedRequests": 35, "estimatedRequests": 7,
              "droppedCacheMarkers": 12,
              "note": "Reported totals come from the provider usage block…" },
  "routes": { "chat": 40, "embeddings": 2 },
  "outcomes": { "success": 40, "routing_error": 2 },
  "errorCategories": { "all_attempts_failed": 1, "upstream_timeout": 1 },
  "providers": [ { "providerId": "groq", "providerLabel": "Groq", "model": "",
                   "requests": 30, "successes": 30, "failures": 0,
                   "latencySumMs": 18300, "latencyCount": 30,
                   "estimatedPromptTokens": 900, "estimatedCompletionTokens": 610,
                   "reportedPromptTokens": 880, "reportedCompletionTokens": 600 } ],
  "models": [ { "providerId": "groq", "model": "llama-3.3-70b-versatile", "requests": 30 } ],
  "routing": [ { "at": 1798361394000, "requestedModel": "mukto-auto/free",
                 "resolvedModel": "llama-3.3-70b-versatile", "providerId": "groq",
                 "model": "llama-3.3-70b-versatile", "keyId": "key-1",
                 "attempts": 1, "outcome": "success", "latencyMs": 610,
                 "decision": "groq/llama-3.3-70b-versatile via key key-1 scored 5.72 after 1 attempt(s); hybrid scoring over priority, latency, health and context" } ]
}
```

A failed request appears in `routing` too, attributed to the last candidate that
was tried, with `decision` naming the error class — so "why did that fail" is
answerable here and not only from the `502` body. The provider's free-text error
message is **not** copied into analytics.

The figures are held in memory, bounded (the last 50 decisions, at most 40
distinct error classes), and contain **no prompt or response text**. Estimated
and reported tokens are never summed together.

- `tokens.reported` — summed from provider `usage` blocks.
- `tokens.estimated` — derived from character counts, never mixed with the above.
- `tokens.cached.read` / `.write` — prompt tokens a provider reported as served
  from, or written into, its own prompt cache. Zero when no provider reported any.
- `tokens.reportedRequests` / `.estimatedRequests` — how many successful turns
  had measured tokens versus guessed ones (failures and cancellations are not
  classified either way). A high estimated share means the route is
  going to providers that do not return usage, or that the stream ended before
  the usage chunk arrived.
- `tokens.droppedCacheMarkers` — client cache breakpoints the serving provider
  could not honour. Non-zero means caching is off for that route, by the
  provider's limitation rather than the gateway's choice.

### Diagnostics

`GET /admin/diagnostics` makes at most one model-listing request per provider —
no prompt tokens — and returns per-provider verdicts.

```json
{
  "generatedAt": "2026-12-27T08:49:54.547Z",
  "durationMs": 31,
  "summary": { "ok": 1, "degraded": 1, "failed": 0, "disabled": 1 },
  "providers": [
    { "providerId": "groq", "providerLabel": "Groq", "kind": "groq",
      "status": "ok", "latencyMs": 210, "errorClass": null,
      "circuitOpen": false, "cooldownRemainingMs": 0,
      "lastSuccessAt": 1798361394000, "lastError": null,
      "capabilities": ["chat", "stream", "tools", "json-mode", "reasoning"],
      "modelCount": 4,
      "checks": {
        "urlPolicy":    { "ok": true, "detail": null },
        "credential":   { "ok": true, "detail": "1 enabled key(s)." },
        "connectivity": { "ok": true, "detail": "HTTP 200 in 210 ms." },
        "models":       { "ok": true, "detail": "17 model(s) listed; 4 of the allowlist are visible." }
      },
      "detail": "ready" }
  ]
}
```

`status` is one of `ok`, `degraded`, `failed`, `disabled`, `skipped`. A missing
credential fails without any request being made; an unreachable host fails with
`errorClass: unreachable` and the resolver's own message in `detail`.

### Configuration transfer

| Route | Purpose |
| --- | --- |
| `GET /admin/config/export` | sanitised document, safe to commit |
| `POST /admin/config/import` | merge; `{ "dryRun": true }` previews |

The export contains `schema`, `schemaVersion`, `exportedAt`,
`secretsExcluded: true`, gateway and routing settings, and per provider its
kind, label, enabled flag, base URL, model list and whether credentials exist —
never a key, a secret id or a ciphertext.

Import merges rather than replaces. It refuses paid models and a non-loopback
host, never introduces a key this machine does not hold, and never deletes one
it does.

### Playground

`POST /admin/playground/chat` runs a chat completion server-side through the
router, using the admin session — no gateway token, and no credential in the
browser.

```json
{ "model": "", "messages": [{"role":"user","content":"hi"}],
  "system": "be brief", "temperature": 0.4, "stream": false }
```

The response echoes the resolved provider and model, the attempt count and the
latency so the console can show a round-trip readout.
