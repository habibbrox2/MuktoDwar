# MuktoDwar — Feature Gap Analysis

**Date:** 2026-12-27 · **Revision:** `db84da3` · **Version:** 1.1.4

Each row states the requirement, the state found, and the decision taken in this release. "Not shipped" is an explicit decision with a reason, never a silent omission.

## 1. Provider platform

| # | Requirement | State found | Decision |
| --- | --- | --- | --- |
| 1.1 | Provider adapter contract with metadata, auth strategy, model catalogue, capability declarations, normalisation, streaming, health, error classification, retry policy, rate-limit handling | Adapter exists (`src/providers/adapter.ts`) and does normalisation, streaming, error classification and retry hints. **No capability declarations, no per-provider auth strategy, no per-provider health recipe, no parameter policy object** — behaviour is `if (kind === …)` in `Router.profileFor()`. | **Implemented.** `src/providers/registry.ts` holds one immutable descriptor per kind: `auth: 'bearer' \| 'none' \| 'header'`, `capabilities`, `parameterPolicy`, `modelsPath`, `healthRecipe`. `AdapteProfile` is now derived from the descriptor, not from string comparisons. |
| 1.2 | New providers addable without touching the routing engine | Adding a kind requires editing: zod enum, `CATALOG`, `PROVIDER_KINDS`, and possibly `profileFor()`. | **Improved, not eliminated.** Adding a *standard* OpenAI-dialect provider now requires only the enum + catalogue entry + registry descriptor. The router is untouched. Truly dynamic registration is rejected by design (no dynamic code execution). |
| 1.3 | Capability model (chat, stream, models, embeddings, images, vision, audio, reasoning, tools) | Absent; embeddings/images route through the chat allowlist (A3). | **Implemented.** `ModelCapability` + per-model `capabilities[]` (additive config field) + provider-level capability set; candidate selection filters by required capability; `/v1/embeddings` and `/v1/images/generations` return a precise 400/404 instead of an upstream 400. |
| 1.4 | Provider catalogue with descriptions, capabilities, auth requirements, docs links, free-tier info, setup instructions, verification status | Substantial (`catalog.ts`: 20 providers, `freeTerms`, `caveats`, `docsUrl`, `shipStatus`, model `source`). Surfaced at `GET /admin/catalog`. | **Extended** with `capabilities` and `authMode`, and surfaced in the console as a browsable catalogue with a "verification status" badge. Already good; not rebuilt. |
| 1.5 | Provider health & diagnostics (connectivity, auth, model availability, rate limit, latency, streaming validation, error class, last success, cooldown) | `HealthTracker` covers latency EWMA, cooldown, breaker, success/failure counts, last error. `/admin/providers/test-connection` does one `GET /models`. **No auth check, no streaming validation, no consolidated diagnostics, no last-success timestamp.** | **Implemented.** `src/providers/diagnostics.ts` runs per-provider checks with 8 s budgets: `models` (GET /models → auth + reachability), `stream` (optional, 1-token SSE probe, off by default to avoid spending quota), and reports `latencyMs`, `errorClass`, `cooldownRemainingMs`, `lastSuccessAt`, `capabilityMismatch`. Exposed at `GET /admin/diagnostics` and in the console. |

## 2. Routing

| # | Requirement | State found | Decision |
| --- | --- | --- | --- |
| 2.1 | Priority / latency / EWMA / health / breaker / cooldown / rate-limit awareness / retry budget / per-model routing / capability-aware selection / cancellation / streaming failure handling | Hybrid scorer exists with priority, EWMA latency, health, context; breaker and cooldown exist; `maxAttempts` caps retries; cancellation propagated; **`routing.mode` ignored (A1); breaker probe unbounded (A5); capability-blind (A3); stream path ignores `retryable` (A2)** | **Implemented** for every listed item except an explicit "rate-limit aware" *pre-check* (a 429 already opens cooldown, which is the same effect, and a Pre-emptive limiter would need provider-side quota introspection the APIs do not expose — documented). Breaker now half-opens with a bounded single probe. |
| 2.2 | Transparent routing explanations | `RoutingError.attempts[]` only appears on total failure. | **Implemented.** Every response records an `X-MuktoDwar-Route` header (`provider/model/key/attempts/score/why`) and `GET /admin/routing/explain?model=` returns the full ranked candidate list with per-signal contributions. No prompt content is involved. |
| 2.3 | No infinite retries, no hidden fallback, paid never eligible | Enforced. | **Preserved and now regression-tested** (assert non-free models are never candidates, even when they are the only model). |
| 2.4 | Auto model selection and pinning | `mukto-auto/free` pseudo-model exists. | **Preserved**; selection is now capability-aware when a request needs embeddings/images. |

## 3. Console and observability

| # | Requirement | State found | Decision |
| --- | --- | --- | --- |
| 3.1 | API playground with model select, system/user messages, streaming toggle, temperature, request preview, response viewer, latency, token usage, error diagnostics, copy as cURL / JavaScript / PHP | Playground exists (`src/ui/app.js:469-605`) with model select, streaming, temperature, latency, JS + cURL snippets. **No PHP snippet, no system-message field, no token usage display, and it relies on the leaked gateway token (S2).** | **Implemented.** PHP snippet added, system message added, provider-reported usage and estimated tokens displayed separately, and the request now goes through `POST /admin/playground/chat` which injects the gateway token server-side. The token is never present in the page. |
| 3.2 | Usage analytics (local only): requests, success ratio, provider/model usage, latency, routing decisions, error categories, streaming stats, estimated vs reported tokens | **Entirely absent.** | **Implemented.** `src/observability/metrics.ts` + `GET /admin/analytics` + console panel. Bounded memory (fixed-size counters and a 200-entry routing ring), no prompt/response retention, estimated and provider-reported tokens counted separately and labelled. |
| 3.3 | Diagnostics view | Only a single connection test per provider. | **Implemented.** Console panel driven by `/admin/diagnostics`. |
| 3.4 | Configuration import/export with sanitisation, validation, migration, recovery, versioned schema, atomic writes | Absent (only `GET /admin/config`). | **Implemented** (`src/config/transfer.ts`, `/admin/config/export`, `/admin/config/import` with `dryRun`). Export strips secret ids and ciphertext and states `secretsExcluded: true`. Import validates with zod, reconciles providers, keeps existing keys, and is atomic. **Schema migration is not shipped** — see §6. |
| 3.5 | Light/dark themes, responsive, accessible, empty/loading/error states, toasts, keyboard nav | Dark-only (`src/ui/styles.css`), symbol nav with aria roles, toasts, confirm dialog, reduced-motion handling. **No light theme, no analytics/diagnostics views, limited empty states.** | **Improved**: theme toggle (dark default, respects `prefers-color-scheme`), two new views, explicit empty/loading/error states on the new panels, documented design system (`docs/design/DESIGN_SYSTEM.md`). Not a wholesale redesign — no framework added. |

## 4. API compatibility

| Client | State | Decision |
| --- | --- | --- |
| OpenAI Python/JS SDK (chat) | Works: `/v1/chat/completions` + `/v1/models` + bearer auth. | **Verified by test** with the real request/response shape; no SDK binary installed (documented). |
| OpenAI SDK streaming | Works; SSE frames forwarded verbatim. | Preserved; `[DONE]` now exactly once. |
| cURL / PHP / JavaScript | Works. | Documented with runnable examples in `docs/connect-a-client.md`. |
| OpenCode | Works via custom OpenAI-compatible base URL. | Documented. |
| Cline / Continue / Aider | Work via OpenAI-compatible base URL + token. | Documented; **not** end-to-end tested in this environment. |
| Claude Code via a compatible adapter | Only through an explicitly configured adapter; MuktoDwar does not speak the Anthropic Messages API. | **Documented as unsupported natively**; the recommended path is an adapter. No claim of native support. |
| LiteLLM clients / LangChain | Work as OpenAI-compatible clients. | Documented. |
| `/v1/completions`, `/v1/moderations`, `/v1/models/{id}` | Absent. | **Not shipped** (see `ARCHITECTURE_REVIEW.md` §5): cannot be verified here, and a shallow stub would be a false compatibility claim. Status codes are honest 404s. |

## 5. Desktop, installer, release

| # | Requirement | State | Decision |
| --- | --- | --- | --- |
| 5.1 | EXE installer, MSI, portable ZIP | Inno Setup EXE + WiX MSI built and smoke-tested in CI (`windows-test-build.yml`). **No portable ZIP.** | EXE/MSI preserved. Portable ZIP **not shipped**: the SEA executable needs `ui/`, `assets/`, `scripts/dpapi.ps1` beside it, and packaging that tree as a ZIP is a new distribution contract that cannot be install-tested on Linux in this session. Documented as a limitation with the exact remaining work. |
| 5.2 | System tray, native notifications, startup behaviour | App-mode browser window, single-instance guard, `--rotate-admin-token`, `--show-admin-token`. | Preserved. Tray/notifications **require a native shell** (Tauri); documented as out of scope with rationale. |
| 5.3 | Automatic updates with SemVer + SHA-256 + Authenticode + confirmation + recovery | Implemented and fail-closed: empty publisher pin blocks unsigned auto-install. | **Preserved unchanged** — it is the strongest subsystem in the repository. Signing secrets are not available in this session, so releases remain honestly marked `NotSigned` / `automaticInstallationAllowed: false`. |

## 6. Explicitly deferred (with reasons)

| Item | Why deferred |
| --- | --- |
| Config schema v2 + migration engine | Needs a tested migration against a real installation; cannot be exercised on Linux. Mitigated instead by a tolerant loader that quarantines invalid files and falls back per-field. |
| Portable ZIP | New distribution contract; cannot be install-tested here. |
| Native tray / notifications | Requires a native shell (Tauri). Rejected alternative, documented. |
| `/v1/completions`, `/v1/moderations` | Cannot be verified; a stub would be a false compatibility claim. |
| Rate-limit *pre-emption* (predicting provider quota before the call) | No provider exposes remaining quota on a free tier; the 429-driven cooldown is the honest equivalent. |
| Real end-to-end tests against live free providers | Would consume third-party quota and make CI non-deterministic. All provider calls are mocked. |
