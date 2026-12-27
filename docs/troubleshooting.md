# Troubleshooting

Each entry states the symptom, the cause, and the fix. Start with the console's
**Diagnostics** panel: it checks every provider's URL policy, credential,
reachability and model visibility in one run, and it never spends prompt
tokens.

## Starting up

### `Refusing to start: the gateway may only bind to 127.0.0.1`

The configuration asks for a non-loopback bind address. This is a deliberate
fail-closed check: the gateway must never be reachable from the network.

```powershell
# Inspect the host setting
notepad "$env:LOCALAPPDATA\LocalAIGateway\config.json"
```

Set `gateway.host` back to `"127.0.0.1"` and start again. Any other value —
`0.0.0.0`, `localhost`, a LAN address — is rejected at load time.

### `421 The gateway only accepts requests addressed to the loopback interface`

The request arrived with a `Host` header that is not loopback. This blocks DNS
rebinding, where a remote page resolves an attacker domain to `127.0.0.1` and
then talks to the gateway as if it were a trusted local origin.

Use `http://127.0.0.1:8787` or `http://localhost:8787` in your client. A reverse
proxy in front of the gateway is not supported, by design.

### The gateway exits immediately and the console window closes

Run it from a terminal to see the message:

```powershell
& "$env:LOCALAPPDATA\MuktoDwar\logs\muktodwar-$(Get-Date -Format yyyy-MM-dd).log" | Select-Object -Last 40
```

or start the executable from `cmd.exe`. The two common causes are another
instance already running (the single-instance guard opens the dashboard and
exits) and a missing `scripts/dpapi.ps1` beside the executable.

### `POWERSHELL_NOT_FOUND` or `DPAPI_SPAWN_FAILED`

Secret storage requires Windows PowerShell and `scripts/dpapi.ps1`.

```powershell
where.exe powershell.exe
Test-Path "$env:LOCALAPPDATA\..\Programs\MuktoDwar\scripts\dpapi.ps1"
```

The gateway refuses to run without them: it has no plaintext fallback and it
will not pretend to protect a key it cannot encrypt.

## Signing in

### I lost the administrator token

```powershell
mukto-dwar.exe --show-admin-token     # print the current token
mukto-dwar.exe --rotate-admin-token   # replace it; the old one stops working
```

Rotating also revokes every live console session.

### The console says "First run?" and I cannot find the token

The token is printed once in the console window when it is created, and a
one-time copy is written to:

```
%LOCALAPPDATA%\LocalAIGateway\first-run-token.txt
```

That file is restricted to your Windows user and is deleted the moment you sign
in successfully. If it is gone, the token was already used — recover it with
`--show-admin-token`.

### `Too many authentication attempts. Try again in N second(s).`

The token exchange is deliberately locked out after repeated failures. Wait for
the stated period. If you were guessing because you lost the token, use
`--show-admin-token` instead of retrying.

## Requests

### `401` on `/v1/*`

The `Authorization: Bearer <token>` header is missing or wrong. The gateway
token is distinct from the administrator token. Reveal it in **Settings →
Reveal**.

### `429` with `Retry-After`

A rate limit was reached. Defaults are generous for interactive use:

| Surface | Burst | Refill |
| --- | --- | --- |
| `/v1/*` | 20 | 1 per second |
| `/admin` reads | 60 | 2 per second |
| `/admin` writes | 30 | 1 per 2 seconds |

A batch job that exceeds this should pace itself. The limiter protects the
free-tier quota you share with every other local client.

Provider-side rate limits are different: they arrive as `429` from the provider,
put that provider's key into cooldown, and show up in **Diagnostics** with
`errorClass: rate_limited`.

### `404 no_candidate` for a model

Three causes, in order of likelihood:

1. **The model is not allowlisted.** Add it under **Providers → Models**.
2. **The model is not marked free.** The gateway never routes to a model without
   an explicit free flag; this is the free-only invariant.
3. **The model cannot serve this route.** An embedding request needs a model
   that declares `embeddings`. Models with no declaration are unrestricted; a
   model that declares only `chat` is skipped, and
   `GET /admin/routing/explain?model=…&route=embeddings` names it.

### `502 all_attempts_failed`

Every candidate failed within `routing.maxAttempts`. The response's `attempts`
array names each provider, key and reason. The same information appears in the
console's **Analytics → Recent routing decisions**.

Fix the first reported cause: a rejected key (`auth_failure`), a cooldown, or an
upstream outage. Nothing falls back to a paid model — there is no such path.

### Streaming arrives late, or all at once

The gateway forwards upstream frames line by line and honours backpressure. If
the whole response arrives together, the *provider* is buffering, or a proxy
between you and it is. Check that the client sends `"stream": true` and reads
the response incrementally. A provider that sends nothing for
`gateway.streamIdleTimeoutMs` (default 120 s) is closed with a diagnostic frame
rather than left hanging.

### A provider keeps returning `429`

Its key is in cooldown. Check **Diagnostics** for the remaining cooldown, and
**Analytics** for the error class. Two options: wait for the provider's own
quota window to reset, or add a second key (or a second provider) so the router
has somewhere else to go.

## Console

### The Analytics panel is empty

Counters are per process and reset on restart. Make a request first — the
playground counts.

### The Diagnostics panel says "unsafe_url"

The provider's base URL breaks the outbound policy: it is not `http`/`https`,
contains credentials, or points at a metadata, link-local or private address
that the provider kind is not allowed to reach. Fix the URL, or use **Custom
endpoint** for a self-hosted service.

### The console refuses to load with a CSP error

The console is served with a strict Content-Security-Policy and loads only
first-party module script. A browser extension that injects script into local
pages will trip it; disable the extension for `127.0.0.1:8787`.

## Recovering a damaged configuration

See [`upgrade.md`](upgrade.md#recovering-from-a-damaged-configuration). A broken
`config.json` is quarantined, not deleted, and the gateway starts from defaults
with your API keys intact.
