# MuktoDwar — Security Audit

**Date:** 2026-12-27 · **Revision:** `db84da3` · **Version:** 1.1.4
**Scope:** gateway binding, authentication, authorisation, secret storage, outbound requests, input validation, resource limits, update integrity, release pipeline.

Threat model: the gateway runs as the interactive user on a Windows workstation. Adversaries are (a) a web page in any browser on the machine, (b) a local process running as a *different* user or at lower integrity (sandboxed app, container, malware), (c) a local process running as the *same* user (out of scope — it can already read DPAPI CurrentUser blobs), (d) a malicious or compromised upstream provider, and (e) a network attacker against the update channel.

---

## 1. Control-by-control assessment

Legend: **OK** enforced · **PARTIAL** present but incomplete · **MISSING** absent.

| # | Required control | State | Evidence / gap |
| --- | --- | --- | --- |
| 1 | Strict localhost binding | **OK** | `z.literal('127.0.0.1')` (`src/config/schema.ts:100-104`) + `assertLoopbackBind()` at boot (`src/index.ts:230`) and in `buildApp()` (`src/app.ts:66`). Any other host throws `LocalhostGuardError`. |
| 2 | DNS-rebinding defence | **OK** | `onRequest` hook rejects non-loopback `Host` with 421 (`src/app.ts:138-148`), `isAllowedHostHeader()` (`src/security/localhost.ts:60-68`). |
| 3 | Gateway API authentication | **OK** | Bearer token, constant-time compare (`assertGatewayToken`, `src/security/auth.ts:142-157`). |
| 4 | Admin authentication | **PARTIAL** | Session cookie + bearer token, both checked (`assertAdminAuth`). But see **C-1**: an unauthenticated endpoint hands out the admin token. |
| 5 | Constant-time credential comparison | **PARTIAL** | `safeEqual()` used everywhere **except** the session exchange, which uses `!==` (`src/api/admin.ts:146`). |
| 6 | Session security | **PARTIAL** | 32-byte opaque id, `httpOnly`, `SameSite=Strict`, 12 h TTL, server-side revocation (`src/security/auth.ts:65-109, 189-197`). Missing: `Secure` is `false` (correct for plain HTTP loopback, must be documented), no absolute session cap beyond TTL, no rotation on privilege change (admin token rotation does not revoke existing sessions — `src/api/admin.ts:629-640`). |
| 7 | CSRF | **PARTIAL** | Same-origin check on every admin route (`guard()`, `src/api/admin.ts:88-110`) plus `SameSite=Strict`. `Origin`-less requests pass by design (`src/security/localhost.ts:87-93`); acceptable for CLI clients, but there is no custom-header requirement to force a preflight. |
| 8 | Input validation | **OK** | Zod schemas on every body (`src/api/routes.ts:20-48`, `src/api/admin.ts:53-105`), unknown routes 404, Fastify `bodyLimit`. |
| 9 | Request size limits | **OK** | `bodyLimit: config.gateway.maxBodyBytes` default 2 MB (`src/app.ts:76`); bounded 8 KB error-body read (`src/providers/adapter.ts:463-476`). |
| 10 | Rate limiting | **MISSING** | No limiter on `/v1/*` or `/admin/session`. See **H-1**. |
| 11 | SSRF protection | **MISSING** | Outbound URL comes from configuration and from the request body of `/admin/providers/test-connection` with only `z.string().url()`. See **H-2**. |
| 12 | Safe URL validation | **MISSING** | As above: no scheme restriction to http/https, no rejection of embedded credentials, no private/link-local/metadata rejection. |
| 13 | Provider endpoint allowlisting | **PARTIAL** | Built-in catalogue pins a base URL per kind; an administrator may override it to anything (`src/providers/router.ts:110-117`). Required for local providers (Ollama, LM Studio) and for self-hosted endpoints, but the override must be validated. |
| 14 | HTTP timeout handling | **OK** | `AbortSignal.timeout` combined with the client's abort signal (`src/providers/adapter.ts:395-400`). Streaming idle timeout is configured but **not enforced** (`src/api/routes.ts:457`). |
| 15 | Credential redaction | **PARTIAL** | `redact.ts` covers request summaries and structured error objects, and known secrets are registered (`src/index.ts:203-207`). Not covered: the plaintext log file, which records the admin token at first run (**M-2**). |
| 16 | DPAPI encryption, CurrentUser | **OK** | `scripts/dpapi.ps1` uses `ProtectedData.Protect(..., DataProtectionScope.CurrentUser)`; `SecretStore` refuses to write without ciphertext (`src/security/secret-store.ts:143-152`). |
| 17 | No plaintext credential storage | **PARTIAL** | Secret store is clean; the first-run admin token is additionally written to a plaintext log (**M-2**). |
| 18 | Secure temporary files | **OK** | Atomic writes use a same-directory temp file, `0o600`, `fsync` then `rename` (`src/config/paths.ts:59-89`); installer staging uses `mkdtemp` + `flags: 'wx', mode: 0o600` (`src/update/installer-core.ts:95-112`). |
| 19 | Dependency vulnerability checks | **MISSING** | No `npm audit` in CI. 5 runtime deps keeps the risk low but the check must exist. |
| 20 | Safe installer behaviour | **OK** | Per-user install, no elevation requirement in the smoke tests, config preserved under `%LOCALAPPDATA%` (`.github/workflows/windows-test-build.yml:66-247`). |
| 21 | Upgrade integrity | **OK** | See §3. SHA-256 + size + Authenticode thumbprint pin, https-only, host-allowlisted redirect target, explicit user confirmation, empty build-time pin blocks auto-install for unsigned builds. |
| 22 | Atomic configuration updates | **PARTIAL** | Writes are atomic; the in-memory assignment happens *before* the write, so a failed write leaves memory ahead of disk (`src/config/store.ts:46-51`). |
| 23 | Unbounded resource consumption | **PARTIAL** | Body/attempt/time bounds exist; log files grow without limit (**M-3**); no cap on concurrent in-flight upstream requests. |
| 24 | Malicious provider responses | **PARTIAL** | JSON shape validation on completions/embeddings/images; stream frames are forwarded verbatim (correct for compatibility) but not size-capped per frame. |
| 25 | Path traversal | **OK** | Static roots are fixed directories registered with `@fastify/static`; no user-controlled path joins. |
| 26 | Injection | **OK** | No SQL, no shell interpolation of user input (PowerShell receives data via env vars and base64 payloads, `src/security/dpapi.ts`); UI builds DOM via `el()`/`textContent` helpers. |

## 2. Confirmed vulnerabilities

### C-1 — Unauthenticated disclosure of the administrator token (critical)

**Endpoint:** `GET /admin/default-token` — `src/api/admin.ts:247-266`
**Consumer:** `src/ui/app.js:150-166` (`loadDefaultToken()`), used for silent first-run auto-login.

The handler has **no `guard()` call**. It returns `{ token }` with the decrypted administrator token whenever the marker file `admin-token-rotated` is absent. Because the token is created on first start and the marker only appears after an explicit rotation, **every fresh install serves its root credential over plain HTTP loopback to any process on the machine**, including another user's browser, a sandboxed app, or a container with host networking.

Impact: full administrative takeover — provider keys can be read by using them, gateway token rotated, providers repointed to an attacker endpoint.

Fix: remove the endpoint. First-run bootstrapping moves to a **file the operating system already protects** (`%LOCALAPPDATA%\LocalAIGateway\first-run-token.txt`, mode `0o600` + `icacls` user-only), consumed once and deleted on the first successful login. See `IMPLEMENTATION_ROADMAP.md` §S1.

### H-1 — No rate limiting (high)

Any local caller can issue unlimited `/v1/chat/completions` requests. Free tiers are quota-metered per account: a runaway script (or a hostile page inside the app-mode window) exhausts the daily allowance and the operator is locked out for the rest of the day. `/admin/session` additionally accepts unlimited token guesses.

Fix: in-memory token-bucket limiter, applied per route class, with `Retry-After` and OpenAI-shaped `rate_limit_error` bodies; stricter bucket + exponential lockout on the session exchange.

### H-2 — Server-side request forgery via provider base URL (high)

`providerConfigSchema.baseUrl` accepts any URL (`src/config/schema.ts:96`), and `POST /admin/providers/test-connection` (`src/api/admin.ts:169-215`) fetches a URL supplied in the request body. Nothing rejects `http://169.254.169.254/latest/meta-data/`, RFC1918 addresses, `.internal` names, non-HTTP schemes, or URLs with embedded userinfo.

Fix: single `assertSafeOutboundUrl()` policy used by both the adapter and the connection test: `http`/`https` only, no credentials, no fragment, hostname must not be a link-local/metadata/unspecified address, private ranges allowed **only** for the local-provider kinds (`ollama`, `lmstudio`) and for `custom` when the administrator explicitly opts in — with the decision surfaced in diagnostics.

### M-1 — Wrong secret deleted when removing a key (medium)

`src/api/admin.ts:438-443` filters `base.keys` first, then looks the removed key up **in the filtered array**, so `secretId` is always `undefined` and `secrets.remove('')` is called. The ciphertext for the removed key stays on disk forever and is never referenced again.

Fix: resolve `secretId` before mutating, then filter, then remove.

### M-2 — Administrator token written to a plaintext log (medium)

`src/index.ts:169-181` redirects `process.stdout` into `%LOCALAPPDATA%\MuktoDwar\logs\muktodwar-YYYY-MM-DD.log` with no redaction and no ACL hardening, and the first-run token is printed through that stream (`src/index.ts:74-82`). This contradicts "never store credentials in plaintext".

Fix: redact the log stream through the existing `redactValue()`/`registerSecretValue()` machinery, restrict the log directory to the current user, and buffer asynchronously (also resolves P1).

### M-3 — Unbounded log growth (medium)

One file per day, never pruned, plus a full `info` access-log line per request. Fix: size cap with single-file rotation and a retention window.

### L-1 — Non-constant-time admin token comparison (low)

`src/api/admin.ts:146` uses `!==`. Timing signal over loopback is small but the codebase already has `safeEqual()`; using it costs nothing.

### L-2 — Admin token rotation does not revoke live sessions (low)

`POST /admin/tokens/admin/rotate` (`src/api/admin.ts:629-640`) replaces the token but every session cookie issued earlier stays valid for up to 12 hours. Fix: clear the session store on rotation.

## 3. Controls that passed review and must be preserved

1. **Updater trust chain** (`src/update/releases.ts`, `installer-core.ts`, `installer.ts`, `trusted-publisher.ts`): exact asset-URL pinning to `github.com/habibbrox2/MuktoDwar/releases/download/<tag>/…`, SemVer parse and monotonic comparison, manifest schema/tag/version cross-checks, final-URL host allowlist after redirects, exact size equality, SHA-256 equality, Authenticode `Valid` + **build-time** thumbprint pin that callers cannot override, `0o600` staging, and an explicitly **empty** pin list in the checked-in tree so an unsigned build refuses auto-install.
2. **Secret store fail-closed semantics**: encryption failure throws, decryption failure throws, no plaintext fallback anywere, cache is bounded and explicitly clearable at shutdown.
3. **Free-only invariant**: `if (!entry.free) continue` is the sole gate for candidate generation, and `POST /admin/providers/:id/models` rejects any model whose `free` flag is not `true`.
4. **Bounded failover**: `maxAttempts` 1–5, no unbounded retry, auth-failed credentials are excluded by secret id so a rejected key is never retried.
5. **Pages/GitHub presence**: the Pages workflow publishes only a synthetic preview and Playwright screenshots — no live gateway, no credentials (`site/dashboard-preview.html`).

## 4. Security regression tests required

Each guarantee below receives an automated test in this release (see `IMPLEMENTATION_ROADMAP.md` §Tests):

| Guarantee | Test |
| --- | --- |
| No unauthenticated path returns an admin or gateway token | `test/admin-security.test.ts` — 401/404 sweep over every `/admin/*` route without credentials |
| Removed endpoints stay removed | same file — asserts `/admin/default-token` and `/admin/gateway-token` are 404 |
| Session exchange is constant-time and rate-limited | `test/admin-security.test.ts` + `test/rate-limit.test.ts` |
| `/v1` is rate-limited with `Retry-After` | `test/rate-limit.test.ts` |
| Outbound URL policy blocks metadata/RFC1918/userinfo/non-HTTP | `test/safe-url.test.ts` |
| Key removal deletes exactly one secret | `test/admin-security.test.ts` |
| Token rotation revokes sessions | `test/admin-security.test.ts` |
| Log redaction never emits a registered secret | `test/log-redaction.test.ts` |
| Config export never contains ciphertext or secret ids | `test/config-transfer.test.ts` |
