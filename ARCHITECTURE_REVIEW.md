# MuktoDwar — Architecture Review

**Date:** 2026-12-27 · **Revision:** `db84da3` · **Version:** 1.1.4

## 1. Current architecture (as found)

```
┌──────────────────────────────────────────────────────────────────────┐
│ Windows host, single process, Node ≥22 (or SEA .exe)                 │
│                                                                      │
│  src/index.ts ─ bootstrap ──────────────────────────────────────┐    │
│    • state dir, single-instance lock, crash loop                │    │
│    • DPAPI driver discovery (PowerShell + scripts/dpapi.ps1)    │    │
│    • SecretStore load, token bootstrap, default providers       │    │
│    • assertLoopbackBind()                                       │    │
│    • buildApp() → listen(127.0.0.1:8787)                        │    │
│    • opens Edge/Chrome --app window                             │    │
│                                                                 ▼    │
│  src/app.ts ─ assembly ─────────────────────────────────────────┐    │
│    • Fastify: bodyLimit, requestTimeout, trustProxy:false        │    │
│    • Host-header guard (421 on non-loopback)                      │    │
│    • @fastify/cookie, @fastify/static (/ui, /brand, /fonts)       │    │
│    • registerPublicRoutes()  registerAdminRoutes()                 │    │
│                 │                     │                            │    │
│                 ▼                     ▼                            │    │
│  src/api/routes.ts            src/api/admin.ts                     │    │
│   /health /v1/models           /admin/session /settings /catalog   │    │
│   /v1/chat/completions         /admin/providers*  /routing /gateway│    │
│   /v1/embeddings /images       /admin/status /tokens/* /update-check│    │
│   /v1/responses                                                    │    │
│                 │                                                  │    │
│                 ▼                                                  │    │
│  src/providers/router.ts ─ Router ─────────────────────────────┐   │
│    candidates(): enabled ∧ free ∧ (key present ∨ anonymous)    │   │
│    score(): priority + EWMA latency + health + context          │   │
│    complete/stream/embed/imageGenerate/responseCreate (5 loops)  │   │
│                 │                                               │   │
│                 ▼                                               │   │
│  src/providers/adapter.ts ─ OpenAiCompatibleAdapter ───────────┐│   │
│    profile (baseUrl, bearer, extra headers) → fetch()           ││   │
│                                                                 ▼▼   │
│  src/security/*  auth (tokens, sessions) · dpapi · secret-store      │
│                  localhost (bind + Host + origin) · redact           │
│  src/config/*    schema (zod v1) · store (atomic) · paths (ACL)      │
│  src/update/*    releases → installer-core → installer (pinned)      │
└──────────────────────────────────────────────────────────────────────┘
Providers (all OpenAI-compatible): gemini, groq, mistral, sambanova,
openrouter, kilo, opencode, opencodego, zenmux, requesty, bazaarlink,
anyapi, poolside, cline, zhipu, siliconflow, ollama, lmstudio, cloudflare,
custom.
```

**Data at rest** — `%LOCALAPPDATA%\LocalAIGateway\`:

| File | Contents | Protection |
| --- | --- | --- |
| `config.json` | providers, allowlist, routing, gateway settings | `0o600` + `icacls` user-only; **no secrets** |
| `secrets.json` | secret index: id, kind, label, DPAPI ciphertext | same; values are CurrentUser DPAPI blobs |
| `admin-token-rotated` | marker consumed by the default-token endpoint | — (endpoint removed in this release) |

## 2. Assessment against the eight Phase-0 guarantees

| Guarantee | Verdict | Comment |
| --- | --- | --- |
| Local-first | **Holds** | All state under `%LOCALAPPDATA%`, no cloud dependency in the request path. |
| Windows-first | **Holds** | DPAPI is mandatory and the process refuses to start elsewhere (`src/index.ts:38-44`); this is deliberate, not accidental. It does make Linux CI unable to run `test/dpapi.test.ts`. |
| Free-only by construction | **Holds** | One choke point (`Router.candidates`), plus admin-time validation that refuses a model whose `free` flag is false. |
| OpenAI-compatible | **Mostly** | Chat, models, embeddings, images, responses. Missing `/v1/completions`, `/v1/models/{id}`, `/v1/moderations`; `usage` is not normalised; `tool_calls` deltas are forwarded verbatim (fine). |
| Secure by default | **Weakened** | The invariants are strong, but three credential-exposure paths (C-1, H-1, H-2) undermine them in the default install. |
| Lightweight | **Holds** | 5 runtime deps, 122 packages, single process, no bundler, no framework in the UI. |
| Modular | **Partially** | Provider *facts* are data (`catalog.ts`), but provider *behaviour* is `if (kind === 'groq')` branches inside `profileFor()` and a 20-way zod enum; adding a capability means editing the router, the response types and five failover loops. |
| No mandatory cloud | **Holds** | The only outbound calls are to providers the administrator enabled, plus an optional read-only GitHub release check (`src/update/releases.ts`) which fails closed. |

## 3. Structural weaknesses

### 3.1 The provider extension seam is data-only
`CatalogProvider` describes a provider's *existence* but not its *behaviour*: no capability set, no auth strategy enum, no health-check recipe, no parameter policy. Behaviour is encoded as string comparisons in `Router.profileFor()` (`src/providers/router.ts:110-140`) and type-level special cases in `types.ts`. Consequently:

- Adding a provider that cannot stream, or that supports embeddings but not images, requires editing the router.
- `/v1/embeddings` and `/v1/images/generations` will happily route to a chat-only model (A3).

**Decision:** introduce a capability declaration on both sides of the seam — `ProviderCapabilities` on the catalogue entry and a `capabilities: string[]` field on each allowlisted model — and make candidate selection capability-aware. No new dependency, no dynamic code loading, no plugin sandbox (see §5).

### 3.2 Routing logic is duplicated five times
`complete`, `stream`, `embed`, `imageGenerate`, `responseCreate` (`src/providers/router.ts:404-688`) each own a copy of the failover loop. The copies have drifted: only `complete` honours `ProviderError.retryable`; none of them record a structured routing decision, so the administrator cannot see *why* a provider was chosen.

**Decision:** one generic private executor (`runWithFailover<T>(method, request, options)`) driven by a per-call descriptor, returning the attempt trace. Public methods become 3–5 line wrappers. This removes ~200 lines and makes the behaviour identical across surfaces by construction.

### 3.3 Configuration that does not do anything
`routing.mode` is stored, displayed and writable, and never read (A1). `gateway.streamIdleTimeoutMs` is dead (A4). Per-key `cooldownMs`/`failureThreshold` are dead (A4). Each is a promise the system does not keep.

**Decision:** either implement or remove. `mode` becomes a real scoring policy (`hybrid` | `priority` | `latency`); `streamIdleTimeoutMs` is enforced with a per-chunk timer; per-key cooldown overrides are honoured by `HealthTracker` and fall back to the global value.

### 3.4 Observability is a log line per request
There is no in-process metric of any kind. `snapshot()` from `HealthTracker` is the only structured signal, and it is per key, not per request. The admin console therefore cannot answer "how many requests failed in the last hour, and why".

**Decision:** a bounded, content-free metrics module (`src/observability/metrics.ts`): counters by outcome/provider/model/error class, latency sums and counts (no per-request samples retained), routing-decision ring buffer, streaming counters, estimated vs provider-reported token totals tracked **separately and labelled**. Exposed at `GET /admin/analytics`. No prompt or response text is ever retained.

### 3.5 Boot sequence is a single 320-line function
`main()` in `src/index.ts` mixes logging setup, lock files, browser launching, token bootstrap, crash recovery and the listen call, uses `any` casts, and monkey-patches stdio. The crash loop re-enters it and re-binds the port (A9).

**Decision:** extract a `Runtime` seam: `createRuntime()` (logging, lock, state dir), `bootGateway()` (one-shot, throws on failure), and a supervisor that does **not** re-run anything that already succeeded. Keep the file as the composition root.

## 4. Proposed architecture (this release)

```
                       ┌───────────────────────────────────────────┐
   OpenAI clients ───► │ /v1/*  ← capability-aware request shaping │
   (SDK, curl, IDE)    │ /health                                   │
                       └───────────────┬───────────────────────────┘
                                       │
  admin console ───► /admin/* ─────────┤  (session cookie | bearer)
  (same origin)      /admin/analytics  │
                     /admin/diagnostics│
                     /admin/config/*   │
                     /admin/playground │  ← token-injecting proxy
                                       ▼
                        ┌──────────────────────────────┐
                        │ metrics ← every outcome      │
                        │ rate limiter ← every request │
                        └──────────┬───────────────────┘
                                   ▼
                     ┌────────────────────────────────────┐
                     │ Router                             │
                     │  candidates(request, capability)   │
                     │   • enabled ∧ free ∧ capability ∧│
                     │     key present ∨ anonymous        │
                     │  score(mode, priority, EWMA, health│
                     │  runWithFailover(descriptor)       │
                     │   → { result, candidate, trace }   │
                     └──────────┬─────────────────────────┘
                                ▼
             ┌────────────────────────────────────────────┐
             │ ProviderRegistry (static, code-only)       │
             │  kind → { descriptor, auth, capabilities } │
             │  descriptor → AdapterProfile               │
             └──────────┬─────────────────────────────────┘
                        ▼
             OpenAiCompatibleAdapter → assertSafeOutboundUrl() → fetch
```

New modules (all first-party, zero new dependencies):

| Module | Responsibility |
| --- | --- |
| `src/providers/capabilities.ts` | `ModelCapability` union, `ProviderCapabilities`, request→required-capability mapping |
| `src/providers/registry.ts` | kind → descriptor (auth strategy, capabilities, parameter policy, health recipe); replaces the `if (kind === …)` chains |
| `src/observability/metrics.ts` | bounded counters, latency accumulation, routing trace ring buffer, analytics snapshot |
| `src/providers/diagnostics.ts` | connectivity/auth/model-visibility checks with strict timeouts and zero prompt tokens spent |
| `src/security/safe-url.ts` | outbound URL policy (scheme, userinfo, link-local/metadata, private-range rules) |
| `src/security/rate-limit.ts` | token bucket per class with `Retry-After` and lockout |
| `src/config/transfer.ts` | sanitised export + validated, atomic import with dry-run |

## 5. Rejected alternatives (and why)

| Alternative | Why rejected |
| --- | --- |
| Migrate the desktop shell to **Tauri** | Would replace a 0-dependency Node process with a Rust toolchain + WebView2 build, add ~10 MB and a second language to the release pipeline, and change the installer contracts that the existing smoke tests cover. The current shell already achieves the goal (a window in app mode, one process, 40 MB RSS). Documented as a *reference* only (`docs/research/REFERENCE_REPOSITORY_ANALYSIS.md`). |
| Adopt **LiteLLM** as a dependency | Python runtime, ~150 transitive packages, its own proxy semantics and a licence that requires review (GitHub reports `NOASSERTION`). Wholesale replacement of the request path; incompatible with "lightweight, 5 deps". Patterns only. |
| Dynamic plugin loading (`import()` of user-supplied modules) | The project's own rule — "do not execute untrusted provider code dynamically". A static registry gives the same extensibility for providers that speak the OpenAI dialect, with no code execution risk. |
| Full **config schema v2 with migration framework** | Real value, but the risk/benefit is poor for this release: every existing `config.json` would need a migration path tested on a real installation, which cannot be exercised on Linux CI. Instead: the loader becomes *tolerant and forward-compatible* (unknown keys dropped, per-field fallback to defaults, corrupt file quarantined rather than fatal), which removes the "future bump bricks installs" failure mode without changing the version. |
| Adding `/v1/completions` | Legacy surface; forwarding it faithfully requires prompt-to-chat translation and cannot be verified against a real client in this environment. Documented as unsupported rather than faked. |
| Tauri-style native tray/notifications | Needs a native shell; the current window is a browser app-mode window. Documented as a limitation, not silently claimed. |

## 6. Compatibility analysis

| Concern | Impact |
| --- | --- |
| `config.json` | **Unchanged version, additive only.** New optional fields (`models[].capabilities`, `routing.mode` now meaningful, `gateway.*` untouched). Unknown fields are dropped rather than rejected. An old file loads without migration. |
| `secrets.json` | **Unchanged.** No re-encryption, no re-keying. |
| `/v1` API | **Unchanged and additive.** Existing request/response shapes preserved; `[DONE]` is now emitted exactly once; rate limiting introduces 429s that did not exist (documented, with generous defaults). |
| `/admin` API | **Breaking, deliberate:** `GET /admin/default-token` and `GET /admin/gateway-token` are removed (security). New endpoints added. The console is updated in the same commit set. |
| Installer / upgrade | Config and secrets live outside the install directory and are untouched by install, upgrade and uninstall. Unchanged. |
| Node/runtime | No change: Node ≥22.12, Windows-only, SEA optional. |
