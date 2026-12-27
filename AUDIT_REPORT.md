# MuktoDwar — Repository Audit Report

**Audit date:** 2026-12-27
**Audited revision:** `db84da3` (`main`, merge of PR #3)
**Audited version:** 1.1.4
**Method:** read-only static analysis of the full working tree, `npm ci`, `tsc --noEmit`, `vitest run`, and inspection of `.github/workflows`, installers and release metadata. No source file was modified during this phase.

---

## 1. Repository shape

| Area | Files | Lines | Notes |
| --- | --- | ---: | --- |
| Gateway core (`src/*.ts`) | 4 | 911 | `index.ts` boot, `app.ts` assembly, `version.ts`, `module-dir.ts` |
| Provider layer (`src/providers`) | 7 | 2 456 | adapter, catalog, router, health, types, free-models, generated snapshot |
| HTTP API (`src/api`) | 2 | 1 185 | public OpenAI surface + admin API |
| Security (`src/security`) | 5 | 1 203 | auth, DPAPI, localhost, redact, secret store |
| Config (`src/config`) | 3 | 426 | schema, store, paths |
| Update (`src/update`) | 4 | 316 | release metadata, installer verification, publisher pin |
| Admin UI (`src/ui`) | 3 | 3 262 | hand-written HTML/CSS/JS, no build step |
| Tests (`test`) | 14 | 2 472 | 180 tests, 13 files |
| Scripts / installers / site | 15 + 3 | ~2 100 | SEA build, Inno Setup, WiX, Pages site |

Total first-party TypeScript: **~9 100 lines**. Dependency footprint: **5 runtime dependencies** (`fastify`, `@fastify/cookie`, `@fastify/static`, `zod`, `@types/node`), 122 packages installed. This is an unusually small and disciplined dependency graph for an AI gateway and is the project's single biggest structural asset (see `ARCHITECTURE_REVIEW.md`).

## 2. Baseline verification

| Check | Command | Result |
| --- | --- | --- |
| Typecheck | `npx tsc -p tsconfig.json --noEmit` | **PASS** (strict, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `erasableSyntaxOnly`) |
| Tests | `npx vitest run` | **171 passed / 9 failed** — all 9 failures are in `test/dpapi.test.ts` and are Windows-only (`findPowerShell()` returns `null` on Linux, so the driver reports `DPAPI_SPAWN_FAILED`). CI runs `windows-latest`, where these pass. Reported honestly rather than skipped. |
| Build | `npm run build` | PASS (not re-run in this phase; `tsc` identical) |
| Lint | — | **NO LINTER CONFIGURED.** `package.json` has no `lint` script and no ESLint/Biome config exists. |
| Dependency audit | — | **NOT IN CI.** `npm audit` is never run by `.github/workflows/ci.yml`. |

## 3. Findings

Severity scale: **C** critical, **H** high, **M** medium, **L** low. IDs are referenced by `SECURITY_AUDIT.md` and `IMPLEMENTATION_ROADMAP.md`.

### 3.1 Security

| ID | Sev | Finding | Evidence |
| --- | --- | --- | --- |
| S1 | **C** | `GET /admin/default-token` returns the **plaintext administrator token** to any caller that can reach loopback, with **no authentication**. The only mitigation is a marker file written after a rotation, so a default install is wide open for the entire first session. The admin token is the root credential for every other admin endpoint. | `src/api/admin.ts:247-266`; consumed by `src/ui/app.js:150-160` |
| S2 | **H** | `GET /admin/gateway-token` returns the **plaintext gateway token** to the browser, and the UI keeps it in a JS variable to call `/v1` from the playground. This directly contradicts the project's own guarantee that gateway tokens never appear in frontend code. Any XSS or third-party script in the console extracts the root API credential. | `src/api/admin.ts:230-245`; `src/ui/app.js:304-310, 352, 474, 521` |
| S3 | **H** | The admin token comparison in the token→session exchange is a **non-constant-time `!==`**, bypassing the `safeEqual()` helper the rest of the codebase uses. | `src/api/admin.ts:146` vs `src/security/auth.ts:42-51` |
| S4 | **H** | **No rate limiting anywhere.** `/admin/session` accepts unlimited token guesses; `/v1/*` accepts unlimited calls, so a local process (or a malicious page inside the app-mode window) can burn every provider's free quota in seconds and leave the operator rate-limited for the rest of the day. | `src/app.ts` (no limiter registered); `src/api/admin.ts:113-160` |
| S5 | **H** | **Unvalidated outbound URLs (SSRF surface).** `baseUrl` is only checked with `z.string().url()`, and `/admin/providers/test-connection` fetches a URL taken from the request body. Nothing blocks `http://169.254.169.254/…`, `file:`-adjacent schemes, or URLs with embedded credentials. | `src/config/schema.ts:96`; `src/api/admin.ts:169-215`; `src/providers/adapter.ts:340-400` |
| S6 | **M** | The gateway **persists the admin token in a plaintext log file**. `main()` monkey-patches `process.stdout.write` to append to `%LOCALAPPDATA%\MuktoDwar\logs\*.log`, and the first-run token is printed through that same stream. No redaction, no ACL hardening, no rotation. | `src/index.ts:169-181` (patch), `src/index.ts:74-82` (token print) |
| S7 | **M** | Removing a key from a provider deletes the **wrong** secret (an empty id), orphaning the real ciphertext: the array is filtered *before* the secret id is looked up, so the lookup always misses. | `src/api/admin.ts:438-443` |
| S8 | **M** | **No Content-Security-Policy or security headers** on the admin shell, which is a single-origin HTML document that executes inline script. | `src/app.ts:120-135` (static registration, no `onSend` header hook) |
| S9 | **L** | The 4xx error handler reflects `error.message` to the client; internal Fastify errors can therefore surface internal detail. | `src/app.ts:198-222` |
| S10 | **L** | `isSameOriginRequest()` returns `true` when the `Origin` header is absent, so the same-origin check only constrains browsers. This is defensible (CLI clients legitimately omit `Origin`) but should be explicit and paired with the session cookie's `SameSite=Strict`. | `src/security/localhost.ts:87-93` |

### 3.2 Architecture and correctness

| ID | Sev | Finding | Evidence |
| --- | --- | --- | --- |
| A1 | **H** | `routing.mode` (`hybrid` \| `priority` \| `latency`) is validated, persisted, exposed in the UI and writable via `PUT /admin/routing`, but **the router never reads it**. `Router.score()` ignores the mode entirely, so an administrator who selects "priority" still gets weighted hybrid scoring. A documented control that does nothing is worse than a missing one. | `src/config/schema.ts:126-129`; `src/providers/router.ts:352-378`; `src/api/admin.ts:283-330` |
| A2 | **H** | **Five near-identical failover loops** (`complete`, `stream`, `embed`, `imageGenerate`, `responseCreate`) each re-implement candidate iteration, health recording, secret-failure grouping and attempt bookkeeping — ~260 duplicated lines, with real behavioural drift between them (the `complete` path honours `retryable`, `stream` does not). | `src/providers/router.ts:404-688` |
| A3 | **M** | **Capability blindness.** `/v1/embeddings` and `/v1/images/generations` route through the *chat* model allowlist. A free chat model is a valid candidate for an embedding request, so the gateway forwards an embedding body to a chat model and returns the upstream 400. | `src/api/routes.ts:144-186, 250-300`; `src/providers/types.ts:150-180` |
| A4 | **M** | Dead configuration: `gateway.streamIdleTimeoutMs` is never enforced (`void config;` is the only use), and the per-key `cooldownMs` / `failureThreshold` in `providerKeySchema` are never read — `HealthTracker` uses its constructor options, which come from the *global* `routing` block once at boot. | `src/api/routes.ts:457`; `src/config/schema.ts:63-72`; `src/index.ts:120-127` |
| A5 | **M** | The circuit breaker never sets `probing`, so `isProbeEligible()` returns true on **every** call once the open period elapses. There is no half-open limit: a storm of requests all probe simultaneously, defeating the breaker's purpose. | `src/providers/health.ts:131-135, 196-215` |
| A6 | **M** | `ConfigStore.update()` assigns the in-memory config **before** the atomic write, so a failed persist leaves process state ahead of disk. | `src/config/store.ts:46-51` |
| A7 | **M** | **No schema migration path.** `version` is `z.literal(1)` and any other value throws `ConfigError` at load, after which `main()` retries five times and exits. A future schema bump would brick every existing installation instead of migrating it. | `src/config/schema.ts:145-176`; `src/config/store.ts:27-34` |
| A8 | **M** | A `Router` instance is constructed **per request** (`currentRouter()` calls `new Router(...)` on every `/admin` and `/v1` call), and `availableModels()` re-walks every provider and model on each call including inside `resolveRequestedModel()`. | `src/app.ts:102-108`; `src/providers/router.ts:200-215, 262-268` |
| A9 | **M** | Crash recovery re-enters `main()`, which re-registers signal handlers, rewrites the lock file and re-opens the same port. A crash after `listen()` therefore produces a five-iteration port-in-use loop instead of one clean failure. | `src/index.ts:290-320` |
| A10 | **L** | Duplicated `data.unshift(...)` block and duplicated sort comment in `/v1/models`, left from an unresolved edit. | `src/api/routes.ts:128-155` |
| A11 | **L** | `registerConfiguredSecrets()` is exported but never called; secret registration happens inline in `index.ts`. | `src/api/routes.ts:500-506` |
| A12 | **L** | `StreamingCompletion` appends `data: [DONE]` unconditionally, so providers that already sent the sentinel produce a second one (harmless for OpenAI SDKs, but noise for strict parsers). | `src/api/routes.ts:432-437` |

### 3.3 Performance

| ID | Sev | Finding | Evidence |
| --- | --- | --- | --- |
| P1 | **H** | Every byte written to stdout/stderr triggers a **synchronous** `appendFileSync`, plus a full `info` log line per request. On Windows this serialises the event loop on disk I/O for every log line, including per-request access logs. | `src/index.ts:177-178`; `src/app.ts:150-161` |
| P2 | **M** | Log files are created per calendar day but never pruned or size-capped, in a directory the application writes forever. | `src/index.ts:174` |
| P3 | No caching of `availableModels()`; recomputed on `/health`, `/v1/models`, every routing decision and every `/admin/status`. | `src/providers/router.ts:200-215` |
| P4 | Secret decryption spawns a PowerShell child process per cache miss (`cacheTtlMs` 5 min, max 64 entries). Batched API exists but the router uses the single-key path. | `src/security/secret-store.ts:183-246`; `src/providers/router.ts:380-402` |

### 3.4 Test coverage

Present: 180 tests across 13 files — localhost guard, auth primitives, config schema, catalog invariants, redaction, secret store, DPAPI codec, router scoring/failover, public API via `app.inject()` (32 tests), installer verification, update metadata, brand assets, self-hosted fonts.

Gaps (see `FEATURE_GAP_ANALYSIS.md` for the full matrix):
- No test asserts that the admin token is **not** obtainable without authentication (S1 would have been caught).
- No test asserts a request is rate-limited (no limiter exists).
- No test for outbound URL policy, config import/export, analytics, diagnostics.
- No UI tests of any kind; no installer test in the `verify` gate (installer smoke tests live in a separate workflow).

### 3.5 Release and CI

| ID | Sev | Finding | Evidence |
| --- | --- | --- | --- |
| R1 | **M** | CI has **no lint step** and **no dependency vulnerability scan**, despite `SECURITY.md` describing a hardened pipeline. | `.github/workflows/ci.yml:10-28` |
| R2 | **M** | The release workflow publishes a GitHub Release only for `refs/tags/v*`; `workflow_dispatch` produces artifacts with no release, and nothing in the repository creates or pushes the tag. The release path therefore depends on an undocumented manual `git tag` + `git push --tags` step. | `.github/workflows/release.yml:3-7, 165-176` |
| R3 | **L** | Unsigned build path is correct and honest (`authenticode: NotSigned`, `automaticInstallationAllowed=false`), and `src/update/trusted-publisher.ts` ships an **empty** pin list, so an unsigned build can never auto-install. This is the right fail-closed default and must be preserved. | `src/update/trusted-publisher.ts:7-9`; `src/update/installer.ts:14-18` |
| R4 | **L** | `README.md` (20 KB) documents 1.1.x behaviour and has no upgrade-troubleshooting section; `CHANGELOG.md` **does not exist**; `CONTRIBUTING.md` **does not exist**; there is no `docs/architecture.md`, `docs/api.md`, `docs/troubleshooting.md` or provider-authoring guide. | repository root, `docs/` |
| R5 | Pages workflow is correctly scoped to a **synthetic** preview (`site/dashboard-preview.html` + Playwright screenshots) and contains no live data or credentials. This satisfies the "Pages must never host the gateway" constraint and needs no change. | `.github/workflows/pages.yml:36-52` |

## 4. What is already good (and must not regress)

1. **Loopback-only binding is enforced twice** — at config validation (`z.literal('127.0.0.1')`) and at boot (`assertLoopbackBind`), plus a `Host`-header guard against DNS rebinding (`src/app.ts:138-148`).
2. **Free-only by construction is a single choke point** — `if (!entry.free) continue;` in `Router.candidates()` (`src/providers/router.ts:296`) is the only place a model becomes routable. There is no code path that selects a non-free model, and no automatic paid fallback.
3. **Bounded failover** — `maxAttempts` (1–5) caps attempts; no infinite retries.
4. **DPAPI fail-closed** — `SecretStore.set()` never degrades to plaintext (`src/security/secret-store.ts:143-152`), and batch/single decryption both raise typed errors that never carry key material.
5. **Atomic writes** with `fsync` before `rename` (`src/config/paths.ts:59-89`).
6. **Redaction layer** applied to request summaries and structured error logs (`src/security/redact.ts`).
7. **Streaming is genuinely streamed** — the reply is hijacked and upstream SSE frames are forwarded line-by-line with backpressure via `waitForDrain` (`src/api/routes.ts:390-460`).
8. **Updater trust model** is one of the strongest parts of the codebase: pinned GitHub asset URLs, manifest schema/tag/size/hash checks, host allowlist after redirect, SHA-256 + exact size, Authenticode thumbprint pin, and an explicitly empty build-time pin so unsigned builds cannot auto-install.

## 5. Summary

The project is in materially better shape than a typical 1.x Windows utility: the security *invariants* (loopback, DPAPI, free-only, bounded retries, updater trust) are real and enforced, and the dependency graph is tiny. The weaknesses cluster in three places:

1. **Credential exposure to the browser and to any local caller** (S1, S2, S6) — the admin/gateway tokens leak through three separate paths that all bypass the otherwise careful secret store.
2. **Missing abuse controls** (S4) and **missing outbound URL policy** (S5).
3. **Configuration and routing surface that lies** — `routing.mode` does nothing (A1), `streamIdleTimeoutMs` does nothing (A4), per-key cooldown does nothing (A4), and capability-blind routing sends embeddings to chat models (A3).

Everything above is addressed in `IMPLEMENTATION_ROADMAP.md`; the security subset is detailed in `SECURITY_AUDIT.md`.
