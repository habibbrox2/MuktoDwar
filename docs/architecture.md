# Architecture

MuktoDwar is a **local** OpenAI-compatible gateway for free-tier models. It
runs as a single Windows process on `127.0.0.1:8787`, holds provider keys
encrypted with DPAPI, and routes each request to a model that has been
explicitly marked free.

The design is shaped by one question: *what can this process guarantee when it
is the only thing between a local tool and someone else's API?* Four
guarantees, and how the code enforces each:

| Guarantee | Enforced by | Test |
| --- | --- | --- |
| Never reachable off the machine | `assertLoopbackBind`, Host guard, loopback-only CORS | `security.test.ts`, `admin-security.test.ts` |
| Never uses a paid model | explicit `free` flag on every model, capability + free filter at candidate time | `router.test.ts` |
| Never stores a key in plaintext | DPAPI `CurrentUser` scope, no fallback path | `secret-store.test.ts`, `dpapi.test.ts` |
| Never leaks a credential | redacted log sink, no credential-bearing route, placeholder snippets | `observability.test.ts`, `admin-security.test.ts` |

## Process layout

```
                       ┌──────────────────────────────────────────┐
  browser  ──────────► │  Fastify (127.0.0.1:8787)                │
  (console)            │                                          │
                       │  onRequest: Host guard ─► rate limit ─►  │
                       │             credential check             │
  CLI / SDK ─────────► │                                          │
  (OpenAI format)      │  /v1/*            /admin/*               │
                       │     │                │                   │
                       │     ▼                ▼                   │
                       │  Router ────────► AdminService           │
                       │     │                │                   │
                       │     ├── Health       ├── ConfigStore     │
                       │     ├── Metrics      └── SecretStore     │
                       │     └── Adapter                        │
                       └─────┼──────────────────────────────────┘
                             │ https (assertSafeOutboundUrl)
                             ▼
                   provider APIs (free tiers only)
```

```
src/
  index.ts            boot: logging, lock, config, secrets, listen, window
  app.ts              Fastify assembly: guards, hooks, headers, error shape
  api/
    routes.ts         /health, /v1/* — one failover executor
    admin.ts          /admin/* — sessions, providers, analytics, diagnostics
    sse.ts            hijacked, drain-aware SSE writer
  providers/
    types.ts          ChatCompletionRequest/Response, errors, ErrorClass
    registry.ts       immutable descriptor per provider kind
    adapter.ts        request translation, outbound policy, one attempt
    router.ts         candidates → score → failover → explain
    health.ts         per-key health, cooldown, circuit breaker, probe
    capabilities.ts   which model may serve which route
    catalog.ts        curated free models with a verification date
    diagnostics.ts    one bounded request per provider
  config/
    schema.ts         zod schema, defaults, parse/validate
    store.ts          load, persist-before-assign, corrupt recovery
    transfer.ts       sanitised export, merging import
    paths.ts          %LOCALAPPDATA% layout
  security/
    auth.ts           token compare, session store, guards
    secret-store.ts   DPAPI-backed key/value store
    dpapi.ts          PowerShell codec bridge (CurrentUser)
    safe-url.ts       outbound policy (SSRF)
    rate-limit.ts     token buckets, penalty buckets
    redact.ts         value + pattern redaction
  observability/
    metrics.ts        counters, ring buffer, no content
    logging.ts        redacted, buffered, rotated file sink
  ui/                 console: index.html, app.js, styles.css
  update/             release check, installer, publisher pin
```

## Request lifecycle

1. **Host guard** — `onRequest` rejects a non-loopback `Host` with `421`, which
   is what stops DNS rebinding.
2. **Rate limit** — a token bucket per surface and client. Empty bucket → `429`
   with `Retry-After` and an OpenAI-shaped body.
3. **Credential** — `Authorization: Bearer` compared in constant time, or a
   session cookie for `/admin`.
4. **Parse** — zod validates the body; unknown fields are dropped, invalid ones
   are a `400`.
5. **Candidates** — `Router.candidates(model, route)`:
   - provider enabled, key enabled and present;
   - model in the allowlist **and** `free === true`;
   - model declares the route's capability (or declares nothing);
   - key not in cooldown, breaker not open.
6. **Score** — by `routing.mode`: `priority`, `latency`, or `hybrid` weights.
7. **Attempt** — `adapter.ts` asserts the outbound URL policy, builds the
   request for that provider's dialect, sends it, maps the failure to an
   `ErrorClass`.
8. **Record** — `health.ts` (success/failure, latency, breaker), `metrics.ts`
   (counters, no content), and `X-MuktoDwar-Route` on the way out.
9. **Failover** — on a retryable class, the next candidate, up to
   `routing.maxAttempts`. A non-retryable class (bad request, unsupported
   capability) stops immediately: retrying a malformed request just burns quota
   elsewhere.

Streaming shares steps 1–7 and then hands the socket to `sse.ts`, which writes
with `socket.write` honouring the returned `false` drain signal, one `[DONE]` at
the end, and a diagnostic frame if upstream goes silent past
`streamIdleTimeoutMs`.

## Why one executor

In 1.1.x each surface (chat, stream, embeddings, images, responses) had its own
copy of the failover loop. They had drifted: only chat honoured the attempt cap,
only stream recorded health, only images respected `enabled`. `routes.ts` now
has a single `executeWithFailover` and each surface supplies a translate-in /
translate-out pair. Behaviour is identical across surfaces *because there is
only one implementation*.

## Provider registry, not provider `if`s

`registry.ts` exports one frozen descriptor per provider kind:

```ts
{
  kind: 'groq',
  label: 'Groq',
  auth: 'bearer',
  capabilities: ['chat', 'stream', 'tools', 'json-mode'],
  parameters: { supportsMultipleChoices: false, supportsPenalties: false, … },
  extraHeaders: {},
  outboundPolicy: PUBLIC_ONLY_POLICY,
  dialect: 'openai',
}
```

The router never asks "is this Groq?" — it asks the descriptor. Adding a
provider is a descriptor plus, if the dialect differs, an adapter function.

## Secrets

`secrets.json` holds a map of `id → base64 ciphertext`. Encryption is DPAPI
`CurrentUser` via a PowerShell codec (`scripts/dpapi.ps1`), invoked once per
batch. There is no KDF, no passphrase and no plaintext fallback: if PowerShell
is missing the gateway refuses to start rather than silently storing a key in
the clear.

A key is registered with `registerSecretValue()` before it is ever printed or
logged, so even a developer's accidental `console.log` writes `[REDACTED]`.
`LogFileSink` applies value redaction and pattern redaction
(`sk-…`, `Bearer …`, `ghp_…`) before anything reaches disk.

## Configuration

`config.json`, `version: 1`, zod-validated. `ConfigStore.update()` writes and
renames *before* assigning to memory, so a failed write cannot leave the process
believing something it did not persist. `load({ recover: true })` moves an
unreadable file to `config.corrupt-<stamp>.json` and starts from defaults.

Schema changes so far have all been additive and optional. There is no
migration framework, deliberately: `version: 1` plus a tolerant loader covers
additive change, and a migration framework would be a second source of truth for
a file a user may hand-edit. A breaking change would introduce `version: 2`
with an explicit, tested migration — the loader is the only place that needs to
know.

## Observability

Two sinks, one rule: **no content, ever**.

- `metrics.ts` keeps counters (requests, outcomes, latency, provider/model
  identifiers, error classes) and a 50-entry routing ring. Token usage is kept
  as two separate totals — provider-reported and character-estimated — because
  summing an estimate with a measurement produces a number that is neither.
  Prompt-cache traffic (`tokens.cached.read` / `.write`) is only ever the
  provider's own figure, and `tokens.droppedCacheMarkers` counts the client
  breakpoints the serving provider could not honour, so "why is caching not
  saving anything" has an answer in the snapshot rather than in a guess.
- `logging.ts` keeps a redacted, buffered, size-capped file log beside an
  unredacted terminal stream. The terminal is for the operator watching it; the
  file is for the bug report they will paste into an issue.

## Testing strategy

- **Unit** — pure modules: registry, capabilities, safe-url, rate-limit,
  metrics, health, redaction.
- **Integration** — `createTestContext()` builds a real Fastify app, a real
  `ConfigStore` in a temp directory and a `SecretStore` over a fake DPAPI
  driver, then drives it with `inject()`. Provider calls are stubbed with
  `vi.stubGlobal('fetch', …)`. No test reaches the network and no test spends a
  real credit.
- **Platform** — `dpapi.test.ts` exercises the real PowerShell codec and is
  expected to fail off Windows; CI runs it on `windows-latest`.

## Rejected approaches

| Approach | Why not |
| --- | --- |
| LiteLLM as a dependency | a Python service to install and supervise would replace this repository's reason to exist |
| Tauri or Electron shell | tens of megabytes and a second toolchain for a window that `--app=` already gives us |
| SQLite for configuration | `config.json` is inspectable and hand-editable; the point of a local tool |
| Dynamic `import()` plugin loading | an in-process code-execution path, for a plugin surface nobody asked for |
| A stub for unimplemented OpenAI routes | returning a plausible-looking empty result is a false compatibility claim |
