# MuktoDwar

![MuktoDwar — Your Local Gateway to AI](assets/brand/muktodwar-github-banner.png)

**MuktoDwar** (মুক্তদ্বার, *free gate*) is a lightweight, secure, **local-only** AI gateway for Windows. It exposes an **OpenAI-compatible API** on `127.0.0.1:8787` and routes requests across multiple **explicitly allowlisted free** AI providers and multiple API keys per provider.

**Free-only by construction.** There is no code path that can route to a model you have not allowlisted, and no code path that can fall back to a paid model.

**Live site (GitHub Pages):** https://habibbrox2.github.io/MuktoDwar/

## How it works

MuktoDwar is a local-only Node.js gateway that exposes an OpenAI-compatible API on `127.0.0.1:8787`. It routes requests across multiple explicitly allowlisted free providers and keys, with hybrid routing (priority, latency, health). Secrets are stored encrypted with Windows DPAPI. The admin dashboard is served from the same process.

## Usage

1. Install and verify: `npm ci && npm run verify`
2. Start: `npm start` (opens the dashboard automatically).
3. On first run, the administrator token is printed once in the console and written to a one-time file (`%LOCALAPPDATA%\LocalAIGateway\first-run-token.txt`, current-user only) that is deleted the moment you sign in. Use it to sign in.
4. Add providers (Kilo and OpenCode are enabled by default; Cloudflare requires your account ID + API token).
5. Allowlist free models, configure routing, and test via the API Playground.
6. Rotate gateway/admin tokens from the Tokens page when needed.

## Brand assets

MuktoDwar uses the **Open Gateway** identity: a neon open door with connected routing nodes, on a dark navy canvas. See the complete [brand guide](docs/brand/muktodwar-brand-guide.md).

| Asset | Intended use |
|---|---|
| [`muktodwar-logo-dark.svg`](assets/brand/muktodwar-logo-dark.svg) | README, dark navbars, and splash screens |
| [`muktodwar-logo-light.svg`](assets/brand/muktodwar-logo-light.svg) | Light surfaces |
| [`muktodwar-mark.svg`](assets/brand/muktodwar-mark.svg) | Compact UI, app, and tray contexts |
| [`muktodwar.ico`](assets/brand/muktodwar.ico) | Windows application icon |
| [`muktodwar-favicon.svg`](assets/brand/muktodwar-favicon.svg) | Browser favicon |
| [`muktodwar-github-banner.png`](assets/brand/muktodwar-github-banner.png) | GitHub repository/social preview |

Regenerate binary derivatives after changing the master generator:

```powershell
npm run brand:build
```

---

## What it does

- 🖥️ **Local only** — binds to `127.0.0.1` and refuses to start on any other address. No cloud account, no external hosting, no telemetry, no auto-updates. The admin console self-hosts its fonts, so the UI makes no outbound request either.
- 🔌 **OpenAI-compatible** — works unchanged with the official OpenAI SDKs, OpenCode, PHP, JavaScript, and anything that speaks `POST /v1/chat/completions`.
- 🔀 **Hybrid router** — combines your priority order, measured latency (EWMA), provider health, cooldown and circuit breaking.
- 🆓 **Free-only** — every model must be **explicitly allowlisted** and marked free by you; a provider that needs no key is called anonymously, and there is no paid fallback.
- 🔐 **Windows DPAPI secret storage** — API keys encrypted at rest with `CurrentUser` scope, **never** plaintext, fail-closed on any error.
- 📡 **Streaming** — SSE with backpressure, streamed straight through without buffering the upstream response.
- 🧰 **Runs coding harnesses** — Claude Code speaks the Anthropic Messages API, which the gateway serves at `POST /v1/messages` and translates onto the free allowlist; Codex CLI, OpenCode, Cline and Continue use the OpenAI surface. The console's **Harnesses** tab generates each setup with your port and token. See [docs/harnesses.md](docs/harnesses.md).
- 🧭 **Transparent routing** — `X-MuktoDwar-Route` on every response, and `GET /admin/routing/explain` lists every candidate with its score and every rejected one with the reason.
- 📊 **Local analytics** — requests, outcomes, latency and routing decisions, with estimated and provider-reported tokens kept apart, cached prompt tokens where a provider reports them, and a count of cache breakpoints the serving provider could not honour. No prompt or response text is retained.
- 🩺 **Provider diagnostics** — one bounded model listing per provider: URL policy, credential, reachability, model visibility. Spends no prompt tokens.
- 🎨 **Themeable console** — dark and light, keyboard reachable, reduced-motion aware, no remote assets.
- 🧪 **Tested** — 319 tests: unit, integration, security, routing, streaming, configuration, analytics, transfer, redaction. Provider calls are stubbed; no test spends a real credit.

---

## Requirements

- **Windows 10/11** (DPAPI is Windows-only)
- **Node.js ≥ 22.12** (developed and verified on Node 26)
- PowerShell 5.1 (ships with Windows; used only for DPAPI)
- At least one API key from a provider in [docs/providers.md](docs/providers.md), **or** a local Ollama / LM Studio install

---

## Install and run

```powershell
npm ci             # reproducible install from package-lock.json
npm run verify     # typecheck + tests + build
npm run sync:models # refresh the free-model catalogue from models.dev
npm start          # serves on http://127.0.0.1:8787
```

For development with hot reload:

```powershell
npm run dev
```

### First run

On first run the gateway creates `%LOCALAPPDATA%\LocalAIGateway\` containing:

| File | Contents |
|---|---|
| `config.json` | providers, model allowlist, routing — ACL'd to your account |
| `secrets.json` | **DPAPI-encrypted** API keys and tokens — never plaintext |

It generates a **gateway token** and an **admin token**. The admin token is printed to the console **once, at creation** — copy it now. It is never printed again on restart and never written to disk in plaintext.

```powershell
# If you lose the admin token later, recover it deliberately:
node dist/index.js --show-admin-token

# Replace it — the new token is printed once, the old one stops working.
# The same rotation is available in the dashboard (Tokens section).
node dist/index.js --rotate-admin-token
```

---

## Configure a provider

Everything is done in the admin UI, or by calling the admin API directly.

```
GET  /admin/catalog          # what the gateway knows about each provider
POST /admin/providers        # add a provider
POST /admin/providers/:id/models   # allowlist a model
PUT  /admin/routing          # priority weights, max attempts, default model
POST /admin/tokens/gateway/rotate   # rotate the client token
POST /admin/tokens/admin/rotate     # replace the admin token (shown once)
POST /admin/session          # exchange admin token for a session cookie
DELETE /admin/session        # sign out
```

Example — add Groq and allowlist a free model:

```powershell
$admin = @{ authorization = "Bearer <ADMIN_TOKEN>" }

Invoke-RestMethod -Method Post -Uri http://127.0.0.1:8787/admin/session -Headers $admin

Invoke-RestMethod -Method Post -Uri http://127.0.0.1:8787/admin/providers `
  -Headers $admin -ContentType 'application/json' -Body (@{
    id = 'groq'; kind = 'groq'; label = 'Groq'; enabled = $true; priority = 10
  } | ConvertTo-Json)

# Save your API key — it is encrypted with DPAPI immediately.
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:8787/admin/providers/groq/models `
  -Headers $admin -ContentType 'application/json' -Body (@{
    id = 'llama-3.3-70b-versatile'; free = $true; verified = $true
  } | ConvertTo-Json)
```

> **Free status is your assertion.** See [docs/providers.md](docs/providers.md) for what has been verified from official documentation and what has not.

---

## Client configuration

Point any OpenAI-compatible client at the gateway:

| Setting | Value |
|---|---|
| **Base URL** | `http://127.0.0.1:8787/v1` |
| **API key** | your **gateway token** (any non-empty string works for some clients; only your real token is accepted) |
| **Model** | `mukto-auto/free` |

`mukto-auto/free` is the gateway's own model id: it means *any free model
you have allowlisted*. Configure it once and the client keeps working
when you allowlist a new model or add a provider - the gateway resolves
it at request time and tells you in the reply which model actually
served the request. The pinned ids are in `GET /v1/models` if you prefer
one.

The dashboard's **Tokens** tab has a **Copy client config** button that
copies the whole configuration — endpoint, token and alias — as JSON,
as an OpenCode `opencode.json` fragment, as a Continue `config.yaml` or
as an environment variable.

> **[docs/connect-a-client.md](docs/connect-a-client.md)** is the full guide:
> step by step setup, a recipe for every client (OpenAI SDK, OpenCode,
> Continue, Cline, Aider, LiteLLM, LangChain, PHP, PowerShell), how to keep
> the token out of your code, and what every error means.

### Claude Code

Claude Code speaks the Anthropic Messages API. The gateway serves it at
`POST /v1/messages` and translates it onto your free allowlist:

```powershell
$env:ANTHROPIC_BASE_URL = "http://127.0.0.1:8787"    # no /v1 — Claude Code adds it
$env:ANTHROPIC_AUTH_TOKEN = "<your-gateway-token>"
claude
```

Model names Claude Code sends are mapped to your default free model, and tool
use round-trips. Prompt caching and extended thinking are dropped. Everything
about harnesses — Codex CLI, OpenCode, Cline, Continue — is in
[docs/harnesses.md](docs/harnesses.md).

### OpenAI SDK (JavaScript / TypeScript)

```js
import OpenAI from 'openai';

const client = new OpenAI({
  baseURL: 'http://127.0.0.1:8787/v1',
  apiKey: process.env.GATEWAY_TOKEN,
});

const completion = await client.chat.completions.create({
  model: 'llama-3.3-70b-versatile',
  messages: [{ role: 'user', content: 'Hello!' }],
});
console.log(completion.choices[0].message.content);

// Streaming
const stream = await client.chat.completions.create({
  model: 'llama-3.3-70b-versatile',
  messages: [{ role: 'user', content: 'Hello!' }],
  stream: true,
});
for await (const chunk of stream) {
  process.stdout.write(chunk.choices[0]?.delta?.content ?? '');
}
```

### OpenAI SDK (Python)

```python
from openai import OpenAI
import os

client = OpenAI(
    base_url="http://127.0.0.1:8787/v1",
    api_key=os.environ["GATEWAY_TOKEN"],
)

resp = client.chat.completions.create(
    model="llama-3.3-70b-versatile",
    messages=[{"role": "user", "content": "Hello!"}],
)
print(resp.choices[0].message.content)
```

### PHP

```php
<?php
$ch = curl_init('http://127.0.0.1:8787/v1/chat/completions');
curl_setopt_array($ch, [
    CURLOPT_POST           => true,
    CURLOPT_RETURNTRANSFER => true,
    CURLOPT_HTTPHEADER     => [
        'Content-Type: application/json',
        'Authorization: Bearer ' . getenv('GATEWAY_TOKEN'),
    ],
    CURLOPT_POSTFIELDS => json_encode([
        'model'    => 'llama-3.3-70b-versatile',
        'messages' => [['role' => 'user', 'content' => 'Hello!']],
        'stream'   => false,
    ]),
]);
echo json_decode(curl_exec($ch), true)['choices'][0]['message']['content'];
```

### curl

```powershell
curl http://127.0.0.1:8787/v1/chat/completions `
  -H "Content-Type: application/json" `
  -H "Authorization: Bearer $env:GATEWAY_TOKEN" `
  -d '{\"model\":\"llama-3.3-70b-versatile\",\"messages\":[{\"role\":\"user\",\"content\":\"Hello!\"}]}'
```

### OpenCode

Set the provider to an **OpenAI-compatible** endpoint with base URL `http://127.0.0.1:8787/v1` and your gateway token, then pick any model returned by `GET /v1/models`.

---

## Endpoints

| Method | Path | Auth | Purpose |
|---|---|---|---|
| `GET` | `/health` | none | liveness, counts, no secrets |
| `GET` | `/v1/models` | gateway token | allowlisted **free** models |
| `POST` | `/v1/chat/completions` | gateway token | completions, `stream: true` for SSE |
| `POST` | `/v1/embeddings` | gateway token | embeddings |
| `POST` | `/v1/images/generations` | gateway token | image generation |
| `POST` | `/v1/responses` | gateway token | Responses API (non-streaming) |
| `POST` | `/v1/messages` | gateway token or `x-api-key` | Anthropic Messages API — Claude Code |
| `POST` | `/v1/messages/count_tokens` | gateway token or `x-api-key` | token estimate, no provider call |
| `GET` | `/` | none | administration UI |
| `POST` | `/admin/session` | admin token | exchange for a session cookie |
| `GET` | `/admin/status` | admin token or session | providers, models, health, version |
| `PATCH` | `/admin/settings` | admin token or session | gateway and routing settings |
| `GET` | `/admin/routing/explain` | admin token or session | why a request would go where |
| `GET` | `/admin/analytics` | admin token or session | local counters and routing decisions |
| `GET` | `/admin/diagnostics` | admin token or session | provider health, no prompt tokens |
| `GET` | `/admin/config/export` | admin token or session | sanitised configuration, no secrets |
| `POST` | `/admin/config/import` | admin token or session | merge an export, `dryRun` supported |
| `GET` | `/admin/tokens/gateway/reveal` | admin token or session | gateway token, `no-store` |
| `*` | `/admin/*` | admin token or session | configuration and key management |

`/v1/*` and `/admin/*` are rate limited per client (20-request burst on `/v1`,
refilling one per second) with `Retry-After` and `X-RateLimit-*` headers. The
full reference is [docs/api.md](docs/api.md).

Errors are OpenAI-shaped throughout:

```json
{ "error": { "message": "...", "type": "invalid_request_error", "code": "invalid_request" } }
```

A request for a model that is not allowlisted returns **404 `no_candidate`** *before* any upstream call is made.

---

## Commands

```powershell
npm run dev           # tsx watch, hot reload
npm run build         # tsc -p tsconfig.build.json  → dist/
npm start             # node dist/index.js
npm run lint          # tsc --noEmit, strictest settings
npm run check:secrets # fails on a credential shape in the working tree
npm test              # vitest run  (319 tests, 22 files)
npm run test:watch    # vitest watch
npm run audit         # npm audit on shipped dependencies

# point a coding harness at the gateway (see docs/harnesses.md)
mukto-dwar.exe --harness claude-code
mukto-dwar.exe --harness claude-code --launch
npm run verify        # lint + secret scan + test + build + version check
```

`npm run verify` is what CI runs. Test evidence, from this repository:

| Environment | Result |
|---|---|
| `windows-latest` CI, every pull request | the full suite — `npm run verify` plus the shipped-dependency audit |
| Linux, Node 22 (development container) | 22 files, **310 passed**, 9 failed — all of them `dpapi.test.ts`, which needs real Windows DPAPI |

| Suite | Covers |
|---|---|
| `dpapi` | round trip, corruption, missing PowerShell, timeout, malformed output, no secret in errors |
| `secret-store` | no plaintext on disk, fail-closed, cache TTL/invalidation, batching |
| `security`, `admin-security` | loopback guard, Host header, origin, bearer, sessions, CSP, no credential-bearing route, lockout, session revocation |
| `redact`, `observability` | credential patterns, registered values, nested structures, redacted + rotated log sink, metrics carry no content |
| `router`, `capabilities` | free-only enforcement, routing modes, failover, cooldown, breaker probe, capability filter, upstream paths |
| `api` | health, models, chat, SSE, embeddings, images, responses, 421 guard, admin auth |
| `safe-url`, `rate-limit` | SSRF policy, token buckets, penalty lockout |
| `config`, `config-transfer` | validation, defaults, corruption recovery, atomicity, sanitised export, merging import |
| `diagnostics`, `catalog`, `installer`, `update`, `trusted-publisher`, `brand-assets` | provider probes, verification dates, installers, signed-update pinning, icon set |

---

## How free-only is enforced

1. `providerConfigSchema` requires `free` and `verified` as **explicit booleans** — nothing is inferred.
2. Providers default to **`enabled: false`**.
3. `Router.candidates()` has a single choke point: `if (!entry.free) continue;` — a non-free model never becomes a candidate.
4. `GET /v1/models` only returns free, allowlisted models.
5. `maxAttempts` (default 3, max 5) hard-bounds upstream attempts per request.
6. BazaarLink requests send `X-Free-Fallback: false`, so a quota overage **cannot** silently switch to paid.
7. There is no paid provider, no billing integration, and no code that fetches a paid model.

---

## Architecture

```
src/
├── index.ts              boot: logging, single-instance lock, config, secrets, listen
├── app.ts                Fastify assembly, guards, rate limit, security headers, error shape
├── api/
│   ├── routes.ts         /health, /v1/* — one failover executor for every surface
│   ├── admin.ts          /admin/* sessions, providers, analytics, diagnostics, transfer
│   └── sse.ts            hijacked, drain-aware SSE writer with an idle timeout
├── config/
│   ├── schema.ts         zod schema — validation is the security boundary
│   ├── store.ts          load, persist-before-assign, corrupt-file recovery
│   ├── transfer.ts       sanitised export, merging import
│   └── paths.ts          %LOCALAPPDATA% layout, atomic writes, icacls ACL
├── providers/
│   ├── registry.ts       one immutable descriptor per provider kind
│   ├── catalog.ts        verified facts: free models, sources, verification date
│   ├── capabilities.ts   which model may serve which route
│   ├── adapter.ts        request shaping, outbound URL policy, one attempt
│   ├── router.ts         candidates → score → failover, explain()
│   ├── health.ts         EWMA latency, cooldown, circuit breaker, single-flight probe
│   └── diagnostics.ts    one bounded request per provider
├── security/
│   ├── dpapi.ts          PowerShell DPAPI driver (fail-closed)
│   ├── secret-store.ts   encrypted persistence + bounded cache
│   ├── localhost.ts      bind guard, Host check, origin check
│   ├── auth.ts           tokens, sessions, constant-time compare
│   ├── safe-url.ts       outbound policy (SSRF)
│   ├── rate-limit.ts     token buckets and penalty lockout
│   └── redact.ts         log redaction (patterns + registered values)
├── observability/        metrics (counters, no content), redacted rotating log sink
├── update/               release check, installer, publisher pin (fail-closed)
└── ui/                   console: vanilla HTML/CSS/JS, no build step, no remote assets
```

Design notes:

- **Provider differences are data.** Auth strategy, capability set, parameter
  policy, extra headers and the outbound network policy live in one frozen
  descriptor per provider kind. The router never branches on provider name.
- **The router is the only place that picks a provider**, and it is the only
  place that decides a model is eligible — the free-only choke point.
- **One failover executor.** Chat, streaming, embeddings, images and responses
  share it, so their behaviour cannot drift apart again.
- **The secret store sits behind `DpapiDriver`**, so a native implementation can
  replace the PowerShell one without touching the rest of the gateway.

[`docs/architecture.md`](docs/architecture.md) has the request lifecycle, the
security boundaries and the approaches that were considered and rejected.
[`docs/design/DESIGN_SYSTEM.md`](docs/design/DESIGN_SYSTEM.md) covers the
console's visual contract.

---

## Troubleshooting

[`docs/troubleshooting.md`](docs/troubleshooting.md) is the full guide — start
with the console's **Diagnostics** panel, which checks every provider's URL
policy, credential, reachability and model visibility in one run. The four you
are most likely to meet:

| Symptom | Cause |
| --- | --- |
| `421` — not addressed to the loopback interface | the `Host` header is not loopback; this is the DNS-rebinding control. Use `http://127.0.0.1:8787` |
| `401` on `/v1/*` | missing or wrong **gateway** token — it is not the administrator token |
| `404 no_candidate` | not allowlisted, not marked free, or cannot serve that route. Ask `GET /admin/routing/explain` |
| `429` with `Retry-After` | a local rate limit, or a provider's own limit putting that key into cooldown |

`POWERSHELL_NOT_FOUND` / `DPAPI_SPAWN_FAILED` means secret storage is
unavailable; the gateway fails closed rather than falling back to plaintext.

---

## Security

Read [SECURITY.md](SECURITY.md) — threat model, DPAPI design, cache lifecycle,
failure behaviour, and what 1.2.0 changed. Quick version:

- loopback bind, a non-loopback `Host` is rejected with `421`;
- API keys encrypted at rest with DPAPI `CurrentUser`, fail-closed, no plaintext
  path;
- constant-time token comparison, and a session exchange with a lockout;
- **no route returns a credential** except an authenticated, `no-store`
  `GET /admin/tokens/gateway/reveal`;
- redacted, rotated log file; no secret registrable into a log;
- rate limiting on `/v1/*` and `/admin/*`;
- an outbound URL policy that refuses metadata, link-local and (by default)
  private destinations;
- no telemetry, no cloud account, and no paid fallback.

## Provider status

See [docs/providers.md](docs/providers.md) for the full verification matrix with official sources and the 2026-10-21 verification date. Adding a provider, and the bar a model must clear to be labelled free, is documented in [docs/provider-development.md](docs/provider-development.md).

**Verified free (no card):** Gemini, Groq, SambaNova, Kilo, OpenCode, Requesty · **Local:** Ollama, LM Studio · **Ships disabled (status unverified):** BazaarLink, Zhipu, AnyAPI, Poolside, Mistral, OpenRouter, Cline, SiliconFlow · **Rejected:** Cerebras, GitHub Models, HuggingFace, DeepSeek, Together, Fireworks, AIML, and others with no qualifying free tier.

---

## Limitations and known issues

- **Windows only.** DPAPI and the PowerShell codec are Windows-specific.
- **No audio, moderation, legacy-completions or batch endpoints.** They are not
  implemented and they return an honest `404` naming the surface, rather than a
  stub that looks like a working answer. Streaming (`stream: true`) is supported
  for chat completions; `/v1/responses` is non-streaming.
- **Tool calls are passed through** but not translated; provider support varies.
- **The Anthropic surface is a translation, not an impersonation.** Claude Code
  works through `POST /v1/messages`, but the model behind it is a free model you
  allowlisted, prompt caching and extended thinking are dropped, and tool input
  arrives as one complete block rather than streamed `input_json_delta`
  fragments.
- **Unsigned builds cannot auto-install updates.** The publisher pin is empty in
  the checked-in tree, and the release manifest reports `authenticode:
  NotSigned` rather than claiming a signature it does not have.
- **Two moderate `npm audit` advisories** remain in `glob`/`minimatch` via
  `@fastify/static`; no fixed version is available without a breaking upgrade.
  See [`SECURITY.md`](SECURITY.md#known-dependency-advisories).
- **OpenCode free-model streaming is unconfirmed** — verify before relying on SSE through it.
- **Mistral has no pre-allowlisted model** — its Free-mode roster is not published; add ids yourself from your organisation's limits page.
- **No model is pre-allowlisted for AnyAPI or Poolside** — official docs name free models but do not publish their exact API id strings.
- **`verified` means "free on the date recorded beside it"**, never "free forever". Free tiers change; re-read the matrix when you see new `429`s or `404`s.
- **Health state is in-memory** and intentionally resets on restart.
- **Admin UI is a single page** with no history or undo; changes persist immediately. Analytics counters are in-memory and reset on restart.


## Building for Windows

A GitHub Actions workflow (`.github/workflows/release.yml`) builds the
single-file Windows executable and both installers on the `windows-latest`
runner, on every push to `main` and on version tags (`v*`). A push to
`main` leaves the build in the workflow artifacts; a **GitHub release is
published for a tag only**, so the releases list holds the versions and
not a build per commit.

Local build:

```powershell
npm ci
npm run build
npm run build:sea
```

The executable is written to `build/muktodwar.exe`. One script then produces
both installers from that single build:

```powershell
pwsh -File scripts/build-installers.ps1
```

- `build/installer/MuktoDwar-Setup.exe` — Inno Setup installer (end users)
- `build/installer/MuktoDwar.msi` — Windows Installer package (IT / managed deployment)

Both carry the same version, install into `C:\Program Files\MuktoDwar`, add the
same Start Menu and desktop shortcuts, register their own uninstaller in
Add/Remove Programs, and keep your settings and API keys on upgrade and on
uninstall.

Want a build without publishing a release? Run the **Windows Test Build**
workflow (`.github/workflows/windows-test-build.yml`) from the Actions tab. It
uploads the executable and both installers as artifacts that expire in 7 days,
and never creates a Release or a tag.

## Releases

Windows builds are published automatically via GitHub Actions on version
tags. A push to `main` builds the installers too, but keeps them in the
workflow artifacts.

- **Latest release:** https://github.com/habibbrox2/MuktoDwar/releases/latest
- **All releases:** https://github.com/habibbrox2/MuktoDwar/releases

Each release includes:

- `muktodwar.exe` — single-file executable
- `MuktoDwar-Setup.exe` — Inno Setup installer
- `MuktoDwar.msi` — Windows Installer package

Full A-to-Z guide: [docs/deployment/windows-build-release.md](docs/deployment/windows-build-release.md).


## Credits

- **Made in Bangladesh** 🇧🇩
- **Open Source** — [MIT License](LICENSE)
- **Developer:** Hr Habib
- GitHub: https://github.com/habibbrox2

## Documentation

| Document | Contents |
| --- | --- |
| [`docs/api.md`](docs/api.md) | every route, every error, every header |
| [`docs/architecture.md`](docs/architecture.md) | request lifecycle, security boundaries, rejected approaches |
| [`docs/troubleshooting.md`](docs/troubleshooting.md) | symptom → cause → fix |
| [`docs/upgrade.md`](docs/upgrade.md) | upgrading, the 1.2.0 breaking change, recovery, rollback |
| [`docs/harnesses.md`](docs/harnesses.md) | Claude Code, Codex CLI and other harnesses, end to end |
| [`docs/connect-a-client.md`](docs/connect-a-client.md) | OpenAI SDKs, OpenCode, IDE extensions |
| [`docs/providers.md`](docs/providers.md) | the verified free-tier matrix and its sources |
| [`docs/provider-development.md`](docs/provider-development.md) | adding a provider, and the bar for "free" |
| [`docs/design/DESIGN_SYSTEM.md`](docs/design/DESIGN_SYSTEM.md) | the console's visual and accessibility contract |
| [`CHANGELOG.md`](CHANGELOG.md) | what changed, in which version |
| [`SECURITY.md`](SECURITY.md) | threat model and disclosure |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | setup, ground rules, tests |

## Desktop application

MuktoDwar ships as a true Windows desktop application:

- Single-file muktodwar.exe (no console window) with the MuktoDwar brand icon.
- Standalone window via Edge/Chrome app mode (no address bar); closing the window stops the server.
- Inno Setup installer and MSI, both with uninstaller entry in Add/Remove Programs.
- DPAPI-encrypted secrets, local-only binding, free-only routing.
