# MuktoDwar — Implementation Roadmap

**Date:** 2026-12-27 · **Baseline:** `db84da3` / v1.1.4 · **Target:** v1.2.0

Ordered by risk reduction per unit of change. Every stage is independently testable and committed atomically.

## Stage 0 — Safety net

| Step | Detail |
| --- | --- |
| 0.1 | `git fetch origin`; confirm clean tree; keep all uncommitted work untouched. |
| 0.2 | Checkpoint: annotated tag-free branch point recorded in the PR description. |
| 0.3 | Capture baseline: `tsc --noEmit` (pass), `vitest run` (171 pass / 9 Windows-only fails), `npm run build`. |

Exit criteria: baseline recorded, nothing modified, tests reproducible locally.

## Stage 1 — Credential containment (resolves C-1, S2, S3, M-2, L-1, L-2)

| Step | Files | Change |
| --- | --- | --- |
| 1.1 | `src/api/admin.ts` | Delete `GET /admin/default-token` and `GET /admin/gateway-token`. |
| 1.2 | `src/security/bootstrap-token.ts`, `src/config/paths.ts` | First-run token file: `%LOCALAPPDATA%\LocalAIGateway\first-run-token.txt`, `0o600`, `icacls` user-only, deleted on first successful login. |
| 1.3 | `src/index.ts` | Write the bootstrap file when the admin token is created; never print it into the redacted log stream. |
| 1.4 | `src/api/admin.ts` | `safeEqual()` in the session exchange; revoke all sessions on admin token rotation. |
| 1.5 | `src/api/admin.ts` | New `POST /admin/playground/chat`: authenticates with the admin session, injects the gateway token server-side, proxies non-stream and SSE. The console no longer needs any token. |
| 1.6 | `src/observability/logging.ts` | Buffered, size-capped, redacted log sink replacing the `appendFileSync` stdio patch. |

Exit criteria: `test/admin-security.test.ts` proves every `/admin` route rejects unauthenticated callers and that no route returns a token; console login works through the bootstrap file.

## Stage 2 — Abuse and SSRF controls (resolves S4, S5)

| Step | Files | Change |
| --- | --- | --- |
| 2.1 | `src/security/safe-url.ts` | `assertSafeOutboundUrl()`: http/https only, no userinfo, no fragment, reject unspecified/link-local/metadata addresses, private ranges only for `ollama`/`lmstudio`/explicit `custom`. |
| 2.2 | `src/providers/adapter.ts`, `src/api/admin.ts` | Apply the guard before every outbound `fetch`. |
| 2.3 | `src/security/rate-limit.ts` | Token bucket: `v1` (default 60/min burst 20), `admin-mutation` (120/min), `session` (5/min + exponential lockout). OpenAI-shaped 429 with `Retry-After`. |
| 2.4 | `src/app.ts`, `src/api/admin.ts` | Register the limiter; apply the session bucket before the token comparison. |
| 2.5 | `src/app.ts` | Security headers on the shell: CSP (`default-src 'self'`), `X-Content-Type-Options`, `Referrer-Policy`, `Cross-Origin-Opener-Policy`. |

Exit criteria: `test/safe-url.test.ts`, `test/rate-limit.test.ts` pass; `npm run verify` green.

## Stage 3 — Provider platform and routing (resolves A1, A2, A3, A4, A5)

| Step | Files | Change |
| --- | --- | --- |
| 3.1 | `src/providers/capabilities.ts` | `ModelCapability`, `ProviderCapabilities`, required-capability mapping for each route. |
| 3.2 | `src/providers/registry.ts` | kind → descriptor (`auth`, `capabilities`, `parameterPolicy`, `modelsPath`, `healthRecipe`); `profileFor()` moves here. |
| 3.3 | `src/config/schema.ts` | Additive: `models[].capabilities`, `models[].status`, `models[].lastVerifiedAt`; per-key overrides now honoured. |
| 3.4 | `src/providers/router.ts` | Single `runWithFailover()` executor + capability filtering + real `mode` policy + per-candidate explanation. ~200 lines removed. |
| 3.5 | `src/providers/health.ts` | Bounded single probe (`probing` flag), `lastSuccessAt`, per-key override support. |
| 3.6 | `src/api/routes.ts` | Capability-aware `embeddings`/`images`; enforce `streamIdleTimeoutMs`; emit `[DONE]` once; `X-MuktoDwar-Route` header. |

Exit criteria: existing router/api tests still pass; new capability, mode and probe tests pass.

## Stage 4 — Observability, diagnostics, configuration management

| Step | Files | Change |
| --- | --- | --- |
| 4.1 | `src/observability/metrics.ts` | Bounded counters, latency accumulation, routing ring buffer, token accounting (estimated vs reported). |
| 4.2 | `src/api/routes.ts`, `src/api/admin.ts` | Record every outcome; `GET /admin/analytics`; `GET /admin/routing/explain`. |
| 4.3 | `src/providers/diagnostics.ts`, `GET /admin/diagnostics` | Reachability, auth, model visibility, latency, cooldown, last success. |
| 4.4 | `src/config/transfer.ts`, `GET /admin/config/export`, `POST /admin/config/import` | Sanitised export, validated atomic import with `dryRun`. |
| 4.5 | `src/config/store.ts` | Persist **then** assign; tolerant loader with quarantine of an unreadable file. |

## Stage 5 — Console upgrade

| Step | Change |
| --- | --- |
| 5.1 | Login screen replaces silent auto-login; first-run instructions point at the bootstrap file. |
| 5.2 | Analytics panel (totals, success ratio, per-provider/model table, error classes, streaming stats, token accounting with the estimated/reported distinction). |
| 5.3 | Diagnostics panel with per-provider check results. |
| 5.4 | Playground: system message, PHP snippet, usage display, runs through the admin proxy (no token in the page). |
| 5.5 | Theme toggle + `docs/design/DESIGN_SYSTEM.md`; explicit empty/loading/error states. |

## Stage 6 — Tests

`test/admin-security.test.ts`, `test/rate-limit.test.ts`, `test/safe-url.test.ts`, `test/capabilities.test.ts`, `test/metrics.test.ts`, `test/diagnostics.test.ts`, `test/config-transfer.test.ts`, `test/log-redaction.test.ts`, plus additions to `test/router.test.ts` (mode policies, breaker probe bound, capability filtering) and `test/api.test.ts` (route header, single `[DONE]`, 429 shape).

## Stage 7 — Documentation

`README.md`, `CHANGELOG.md`, `SECURITY.md`, `CONTRIBUTING.md`, `docs/api.md`, `docs/architecture.md`, `docs/provider-development.md`, `docs/troubleshooting.md`, `docs/upgrade.md`, `docs/design/DESIGN_SYSTEM.md`, `docs/research/REFERENCE_REPOSITORY_ANALYSIS.md`.

## Stage 8 — Release

1. Bump to **1.2.0** (`npm run sync:version`).
2. `npm run verify` (typecheck + tests + build + version check) → must be green.
3. Push branch, open PR, wait for CI.
4. Merge with the repository's permitted strategy (squash-free merge commit to preserve atomic commits).
5. Tag `v1.2.0` on the merge commit; the existing `release.yml` builds EXE + MSI and publishes the release.
6. Verify assets, `SHA256SUMS.txt` matches the downloaded bytes, manifest honesty (`authenticode: NotSigned`, `automaticInstallationAllowed: false` when no signing secret exists).

## Risk register

| Risk | Mitigation |
| --- | --- |
| Removing the two token endpoints breaks the shipped console | Console updated in the same commit set; login path re-tested; documented in `CHANGELOG.md` and `docs/upgrade.md`. |
| Rate limiting surprises an existing client | Defaults are generous (60 req/min for `/v1`), configurable, and the 429 carries `Retry-After` and an OpenAI-shaped body. |
| Capability filtering hides models an operator expects | A model with **no** declared capabilities is treated as `chat` (the current behaviour), so existing configs keep working. Filtering only applies when a request needs a non-chat capability and the model explicitly lacks it. |
| Schema changes corrupt a config | All new fields are optional with defaults; the loader drops unknown keys; writes stay atomic; export/import is available for backup. |
| Windows-only tests cannot run in this sandbox | DPAPI tests stay unchanged and run in CI on `windows-latest`; everything else is platform-neutral. Results are reported exactly as observed. |
| Signing secrets unavailable | Release ships honestly unsigned; auto-install stays disabled by the empty publisher pin. Reported as a blocker, never faked. |
