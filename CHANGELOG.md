# Changelog

All notable changes to MuktoDwar are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Upgrade notes live in [`docs/upgrade.md`](docs/upgrade.md).

## [1.4.0] — 2026-12-27

Token accounting that distinguishes measured from guessed, and prompt-cache
markers that reach the one provider able to honour them.

### Added

- **Cache-aware token accounting.** `prompt_tokens_details.cached_tokens` and
  `cache_write_tokens` are read wherever a provider reports them, on both the
  OpenAI and Anthropic surfaces, and surfaced in `/admin/analytics` as
  `tokens.cached.read` / `.write`. An Anthropic client now also sees
  `cache_read_input_tokens` / `cache_creation_input_tokens` in `usage`.
- **Measured versus estimated turns are counted separately.**
  `tokens.reportedRequests` and `tokens.estimatedRequests` say how many turns had
  provider-measured tokens and how many had to be estimated from character
  counts. Estimated tokens are never added to reported ones.
- **`stream_options: {include_usage: true}`** is accepted from clients and sent
  automatically to providers documented to support it (Requesty), so a streamed
  turn can be accounted from real usage rather than an estimate.
- **`cache_control` passthrough on `/v1/messages`.** Prompt-cache breakpoints
  from Claude Code are preserved and forwarded to the provider documented to
  honour them inside an OpenAI-shaped body (OpenRouter). Every other provider
  receives a request that is byte-identical to one that never carried markers.
  The response says which happened: `x-muktodwar-cache-control: forwarded` or
  `dropped`. Requires no configuration.
- **`tokens.droppedCacheMarkers`** in analytics: the count of breakpoints the
  serving provider could not honour, which is the honest explanation for a
  cached-looking session that still costs full price.
- Analytics cards for measured turns, cached prompt tokens and dropped cache
  markers, with a note on the panel saying that the gateway cannot create cache
  hits a provider does not offer.
- `docs/providers.md` now carries a per-provider prompt-caching table.

### Changed

- **Upstream request bodies are byte-stable.** A request that carries no cache
  markers serializes to exactly the bytes it did in 1.3.0, and a marker-bearing
  request is collapsed back to that same shape before it leaves. A prompt cache
  is keyed on the exact prefix, so an accidental reshape would have made every
  request a cold read. A golden-string regression test now fails if that shape
  changes.
- Parameter policy gained `supportsStreamUsage` and `supportsCacheControl`. Both
  default to **off**; sending either field to a provider that does not know it
  can reject the whole request, so support is opt-in per provider rather than
  assumed.

### Not changed

- The gateway still cannot add prompt caching a provider does not implement, and
  still cannot forward Anthropic `thinking` blocks upstream — those blocks are
  signed, so dropping them and saying so remains the correct behaviour.

## [1.3.0] — 2026-12-27

Coding harnesses, and the protocol one of them actually speaks.

### Added

- **`POST /v1/messages` — the Anthropic Messages API.** Claude Code and the
  Anthropic SDKs cannot talk to an OpenAI-compatible endpoint; they speak
  Anthropic's protocol. The gateway now serves it and translates both ways onto
  the same router, free allowlist, health tracker and analytics, so a coding
  agent runs on the free models the operator allowed rather than on a paid one.
  - `system` as a string or a block array;
  - `text`, `image`, `tool_use` and `tool_result` blocks;
  - `tools` / `tool_choice` (`auto`, `any`, `tool`, `none`);
  - `stop_sequences`, `max_tokens`, `temperature`, `top_p`, `top_k`;
  - `stop_reason` in `end_turn` / `max_tokens` / `tool_use` / `refusal`;
  - streaming translated into `message_start`…`message_stop` with exactly one
    `message_stop` and the same backpressure and idle-timeout guarantees as the
    OpenAI stream.
- **`POST /v1/messages/count_tokens`** — a character-based estimate that never
  calls a provider, labelled with `x-muktodwar-estimate: character-count`.
- **`x-api-key` authentication** on every `/v1` route, because the Anthropic
  ecosystem sends that header instead of `Authorization: Bearer`. Same token,
  same constant-time comparison, and the rate limiter buckets on it too.
- **A Harnesses tab in the console.** One card each for Claude Code (PowerShell
  and bash), Codex CLI and any OpenAI-compatible client, generated with the
  real port and a placeholder token that only **Reveal token** replaces.
- `docs/harnesses.md` — setup, the translation table, what is deliberately lost,
  and the failure modes an agent loop actually produces.

### Notes on the translation

- A model id that is not on the free allowlist — every id Claude Code sends — is
  mapped to the router's default choice. That mapping cannot widen the
  allowlist: the router still refuses anything not explicitly marked free.
- `thinking`, `redacted_thinking`, `document` blocks and prompt-cache markers
  are dropped rather than rejected, so a session keeps running.
- A tool call is delivered as one complete `tool_use` block instead of streamed
  `input_json_delta` fragments. Reassembling partial JSON on the client is a
  class of bug worth more than the milliseconds it saves.
- Codex needs `wire_api = "chat"`: the gateway's `/v1/responses` is
  non-streaming, so the Responses wire protocol would stall a harness.

## [1.2.0] — 2026-12-27

A security and architecture release. The gateway's guarantees are unchanged —
loopback-only, Windows DPAPI, free-only by construction, OpenAI-compatible —
and three paths that undermined them are closed.

### Security

- **Removed `GET /admin/default-token`.** It returned the plaintext
  administrator token to any local caller, with no authentication, until the
  first rotation. Any process on the machine could take over the gateway.
  First-run bootstrapping now uses
  `%LOCALAPPDATA%\LocalAIGateway\first-run-token.txt`, which is restricted to
  the current user and deleted by the first successful sign-in.
- **Removed `GET /admin/gateway-token`.** It handed the gateway token to the
  browser. The console no longer needs it: the playground runs server-side
  through the admin session, and copyable snippets use a placeholder.
  An explicit, authenticated, `no-store` `GET /admin/tokens/gateway/reveal`
  exists for the operator's own copy-out.
- **Rate limiting** on `/v1/*` and `/admin/*`, with `Retry-After` and
  OpenAI-shaped `429` bodies. The token exchange has its own bucket and an
  exponential lockout, so the admin token can no longer be guessed without
  bound.
- **Constant-time admin token comparison** in the session exchange, matching
  every other credential check.
- **Outbound URL policy (SSRF).** Provider URLs must be `http`/`https`, carry
  no credentials or fragment, and must not resolve to an unspecified,
  link-local or cloud-metadata address. Private ranges are allowed only for
  Ollama, LM Studio and an explicitly self-hosted custom endpoint. A public
  endpoint must use `https`.
- **Rotating the admin token now revokes every live session** instead of
  leaving earlier sessions valid for up to twelve hours.
- **Fixed: removing a provider key deleted the wrong secret.** The lookup ran
  against the already-filtered array, so the ciphertext was orphaned on disk
  forever.
- **The log file is redacted, buffered and size-capped.** It previously
  recorded the first-run admin token in plaintext, appended synchronously from
  inside `process.stdout.write`, and grew without limit.
- **Security headers** on the console: strict CSP, `nosniff`,
  `frame-ancestors 'none'`, `no-referrer`, COOP/CORP.
- **`npm run check:secrets`** scans the working tree for credential shapes and
  fails the build; CI now also runs `npm audit` on shipped dependencies.

### Added

- `routing.mode` now actually changes the ranking: `priority` orders by the
  priority number, `latency` by measured response time, `hybrid` by the
  configured weights. In 1.1.x the setting was stored, displayed and ignored.
- Capability declarations. A model may declare `chat`, `stream`, `embeddings`,
  `images`, `vision`, `audio`, `reasoning`, `tools`, `json-mode`. A request
  that needs a capability a model lacks no longer reaches it, so an embedding
  request is no longer forwarded to a chat-only model. A model that declares
  nothing stays eligible, so existing allowlists are unaffected.
- Provider registry (`src/providers/registry.ts`): one immutable descriptor per
  provider kind holds the auth strategy, capability set, parameter policy,
  extra headers and outbound network policy. The router no longer names any
  provider.
- Routing transparency: `X-MuktoDwar-Route` on every served response, and
  `GET /admin/routing/explain?model=&route=` returns every candidate with its
  score signals and every rejected candidate with a reason.
- Local analytics: `GET /admin/analytics`, `POST /admin/analytics/reset` and a
  console panel. Counts, durations, provider/model identifiers and error
  classes only — no prompt or response content. Estimated and
  provider-reported token totals are kept and displayed separately.
- Provider diagnostics: `GET /admin/diagnostics` and a console panel. One
  bounded model listing per provider, no prompt tokens spent, no credential
  returned.
- Configuration export and import: `GET /admin/config/export`,
  `POST /admin/config/import` (with `dryRun`). The export carries no key
  material and no secret ids; the import never introduces or destroys a key.
- Circuit-breaker probes are now single-flight, so a half-open breaker admits
  exactly one request instead of every request in flight.
- `gateway.streamIdleTimeoutMs` is enforced: a silent upstream closes the
  stream with a diagnostic frame instead of hanging the connection.
- Per-key `failureThreshold` and `cooldownMs` are honoured. When the global
  and per-key policies disagree, the more conservative one wins.
- Console: Analytics and Diagnostics panels, light/dark theme toggle, a system
  message and temperature field in the playground, and explicit empty,
  loading and error states.

### Changed

- One failover executor serves chat, streaming, embeddings, images and the
  Responses API. The five duplicated loops had drifted apart; behaviour is now
  identical across surfaces by construction.
- `ConfigStore.update()` persists before it changes the in-memory
  configuration, so a failed write cannot leave memory ahead of disk.
- `ConfigStore.load({ recover: true })` quarantines an unreadable
  `config.json` beside the original and starts from defaults instead of
  leaving the installation unable to boot.
- The console shows a first-run hint pointing at the token file instead of
  logging in silently.
- Startup retries at most three times and only before the port is bound,
  instead of re-entering `main()` and fighting for port 8787.

### Removed

- `GET /admin/default-token` and `GET /admin/gateway-token` (see Security).
  See [`docs/upgrade.md`](docs/upgrade.md) for the one manual step.

### Known limitations

- Unsigned builds cannot auto-install updates. The publisher pin is empty in
  the checked-in tree and the release manifest reports
  `authenticode: NotSigned` honestly.
- Two moderate `npm audit` advisories remain in `glob`/`minimatch`, reached
  through `@fastify/static`; no fixed version is available without a breaking
  upgrade. They are a denial-of-service shape in glob-pattern parsing, reachable
  only by a local caller passing a hostile pattern to a static route.
- `/v1/completions`, `/v1/moderations` and `/v1/models/{id}` are not
  implemented. A stub would be a false compatibility claim.
- No portable ZIP, no native tray icon and no native notifications — see
  `FEATURE_GAP_ANALYSIS.md` §6 for the reasoning.

### Verification of this release

| Check | Result |
| --- | --- |
| `npx tsc --noEmit` | clean |
| `npm test` on `windows-latest` (CI [52084002344](https://github.com/habibbrox2/MuktoDwar/actions/runs/52084002344)) | **267 passed** |
| `npm test` on Linux | 258 passed, 9 failed — `dpapi.test.ts` only, which needs real Windows DPAPI |
| `npm run build` | succeeds |
| `npm run check:secrets` | clean |
| `npm run version:check` | 1.2.0 consistent across package, executable, installers and docs |
| Windows packaging smoke test (CI [52084002488](https://github.com/habibbrox2/MuktoDwar/actions/runs/52084002488)) | pass — install, upgrade from 1.1.3 preserving the DPAPI token, MSI install/repair/uninstall, and the one-time token file removed on sign-in |
| manual smoke on a booted build | console + CSP headers, `/health`, `/v1/models`, `/admin/{status,analytics,diagnostics,routing/explain,config/export,tokens/gateway/reveal}`, `/admin/playground/chat`, and an honest `502` with `attempts` from `/v1/chat/completions` |

No release artifact was published from this work: the release workflow is
tag-gated, and no tag was created.

## [1.1.4] — 2026-10-22

Previous release. See the GitHub release notes for its history.
