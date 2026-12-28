# Running a coding harness through MuktoDwar

A **harness** is a coding agent that drives a model: Claude Code, Codex CLI,
OpenCode, Cline, Roo Code, Continue. Each of them can be pointed at this
gateway and will then run on the free models you have allowlisted.

Two protocols have to be spoken, and the gateway speaks both:

| Harness | Protocol | Endpoint |
| --- | --- | --- |
| Claude Code, Anthropic SDKs | Anthropic **Messages API** | `POST /v1/messages` |
| Codex CLI (`wire_api = "chat"`), OpenCode, Cline, Continue, Aider, OpenAI SDKs | OpenAI **Chat Completions** | `POST /v1/chat/completions` |

Both surfaces authenticate with the same **gateway token**, are limited by the
same rate limiter, and route through the same allowlist, health tracker and
analytics. There is no second configuration to keep in sync.

---

## From the runtime application

The installed application can generate — and, for three of the harnesses,
start — the setup itself. Start the gateway first, then:

```powershell
mukto-dwar.exe --harness                        # list the harnesses
mukto-dwar.exe --harness claude-code            # print the setup
mukto-dwar.exe --harness claude-code --launch   # print it and start `claude`
mukto-dwar.exe --harness codex --launch         # print it and start `codex`
mukto-dwar.exe --harness claude-code --show-token
```

What it does, and deliberately does not do:

- It prints a PowerShell block **and** the POSIX equivalent, with the port from
  your current configuration.
- **The token is masked** (`gw-t…3456`) unless you pass `--show-token`. The
  masked form is useless to an attacker reading over a shoulder or in a
  screenshot; the real value is only printed when you ask for it.
- `--launch` sets the environment for the child process and starts the command.
  It **refuses to launch when the gateway is not answering** on its port: a
  harness pointed at a dead port fails with a timeout, which teaches nobody
  anything.
- It never edits your harness configuration files. Codex's `config.toml` is
  printed for you to save; the application does not write into your home
  directory.

The console's **Harnesses** tab shows the same setups, with the token behind a
**Reveal** button.

---

## The honest summary first

Understand what you are getting before you spend an hour configuring it.

- **The model is not Claude.** `claude-sonnet-4-5-…` is a name Claude Code
  sends; the gateway maps it to your default free model. A free 70B-class model
  is competent at tool use and much weaker than Claude at long, subtle
  refactors. Expect it to be useful, not equivalent.
- **Free tiers are small.** An agent loop makes many calls per task. A harness
  can exhaust a daily free quota in a handful of turns. This is the single most
  common surprise; watch the **Analytics** panel while you work.
- **Prompt caching and extended thinking do not exist here.** The gateway keeps
  no cross-request state, so Claude Code's cache markers are dropped rather than
  silently pretented. Long sessions therefore cost more tokens than they would
  against Anthropic.
- **Tool use works**, including `tool_use` / `tool_result` round-trips and
  streaming. A harness that needs a capability the chosen model does not
  declare will get a clear `404` naming the reason.

---

## Claude Code

Claude Code reads its endpoint and credential from the environment.

### PowerShell

```powershell
$env:ANTHROPIC_BASE_URL = "http://127.0.0.1:8787"
$env:ANTHROPIC_AUTH_TOKEN = "<your-gateway-token>"   # Settings → Reveal
claude
```

### bash / zsh

```bash
export ANTHROPIC_BASE_URL="http://127.0.0.1:8787"
export ANTHROPIC_AUTH_TOKEN="<your-gateway-token>"
claude
```

Notes:

- **No `/v1` on the base URL.** Claude Code appends `/v1/messages` itself.
  Setting `http://127.0.0.1:8787/v1` produces `/v1/v1/messages` and a `404`.
- **`ANTHROPIC_AUTH_TOKEN`** is sent as `Authorization: Bearer`. If your version
  uses `ANTHROPIC_API_KEY` instead, that works too: the gateway accepts both
  `Authorization: Bearer` and `x-api-key`.
- **`ANTHROPIC_MODEL`** (optional) pins one allowlisted model id, e.g.
  `mukto-auto/free`. Leave it unset and every turn is routed by the gateway —
  which keeps working when you add or remove a model.
- To make it permanent for your Windows user rather than one shell:

  ```powershell
  [Environment]::SetEnvironmentVariable('ANTHROPIC_BASE_URL', 'http://127.0.0.1:8787', 'User')
  [Environment]::SetEnvironmentVariable('ANTHROPIC_AUTH_TOKEN', '<your-gateway-token>', 'User')
  ```

  A permanent variable is a credential at rest in your user environment. If that
  is not acceptable on the machine, use the per-session form.

### What gets translated

| Claude Code sends | The gateway sends upstream | Comes back as |
| --- | --- | --- |
| `system` string or block array | a `system` message | — |
| `text` blocks | message content | `text` block |
| `image` blocks | `image_url` data URL | — |
| `tool_use` blocks | assistant `tool_calls` | `tool_use` block |
| `tool_result` blocks | `role: "tool"` messages | — |
| `tools[].input_schema` | OpenAI function `parameters` | — |
| `tool_choice: any / tool / none` | `required` / named function / `none` | — |
| `thinking`, `document` blocks | dropped | — |
| prompt-cache markers | dropped | — |
| `stop_sequences`, `max_tokens`, `temperature`, `top_p` | the same fields | `stop_reason` |

Streaming is translated into Anthropic's event sequence — `message_start`,
`content_block_start`, `content_block_delta`, `content_block_stop`,
`message_delta`, `message_stop` — with exactly one `message_stop`. A tool call
arrives as one complete `tool_use` block rather than a stream of
`input_json_delta` fragments, because reassembling partial JSON is a class of
bug that costs more than the milliseconds it saves.

`POST /v1/messages/count_tokens` answers from a character-based estimate and
labels itself with `x-muktodwar-estimate: character-count`. It never calls a
provider.

### Verifying it

```powershell
curl.exe -s -H "x-api-key: <your-gateway-token>" -H "content-type: application/json" `
  -d '{\"model\":\"claude-sonnet-4-5-20250929\",\"max_tokens\":64,\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}]}' `
  http://127.0.0.1:8787/v1/messages
```

A working gateway answers with `"type":"message"`, `"model":"<the free model>"`,
a `content` block and a `stop_reason`. If the model id in the reply is the one
you requested rather than a free model id, something is very wrong — that would
mean a paid route, which the router has no path to.

---

## Codex CLI

Codex reads a provider table from `%USERPROFILE%\.codex\config.toml`.

```toml
model = "mukto-auto/free"
model_provider = "muktodwar"

[model_providers.muktodwar]
name = "MuktoDwar"
base_url = "http://127.0.0.1:8787/v1"
env_key = "MUKTODWAR_TOKEN"
wire_api = "chat"
```

Then, in the shell that launches Codex:

```powershell
$env:MUKTODWAR_TOKEN = "<your-gateway-token>"
codex
```

The load-bearing line is **`wire_api = "chat"`**. Codex defaults to the OpenAI
*Responses* API for the built-in provider; this gateway serves
`/v1/responses` without streaming, so a Responses-wire harness would wait for a
complete body instead of streaming. `chat` uses `/v1/chat/completions`, which
streams properly, including tool calls.

`env_key` names an environment variable, so the token is never written into the
config file.

---

## OpenCode, Cline, Roo Code, Continue, Aider

All of these speak the OpenAI API. Set three values:

| Setting | Value |
| --- | --- |
| Base URL | `http://127.0.0.1:8787/v1` |
| API key | your gateway token |
| Model | `mukto-auto/free` |

`docs/connect-a-client.md` has a copy-paste block for each, and the console's
**Harnesses** tab generates them with your real port and token.

---

## Why `mukto-auto/free`

Every harness above is configured with the gateway's own alias rather than an
upstream model id. The alias means "any free model you have allowlisted":

- configure a client once, and adding a model, a key or a provider never breaks
  it;
- the router picks by priority, latency and health, and fails over to another
  free candidate when one is rate-limited;
- the response's `X-MuktoDwar-Route` header (and the **Analytics** panel) tells
  you which model actually served the turn.

A harness that validates model ids against a list will accept any id from
`GET /v1/models`, which always includes the alias first.

---

## Watching the cost of an agent loop

An agent makes 5–50 calls per task. Two panels exist for exactly this:

- **Analytics** — requests, token totals (estimated and provider-reported, kept
  apart), cached prompt tokens where a provider reports them, dropped cache
  markers, and the last 50 routing decisions with their outcome. A Claude Code
  session on a provider without prompt caching shows the markers being dropped;
  that count is the honest cost explanation, not a gateway fault.
- **Diagnostics** — one bounded model listing per provider, so you can see which
  providers are still reachable without spending a prompt token.

There is no paid fallback anywhere in the routing path. When every free
candidate fails you get `502` with the attempts listed, not a charge.

---

## Troubleshooting

| Symptom | Cause |
| --- | --- |
| `404` on `/v1/v1/messages` | the base URL includes `/v1`; remove it |
| `401 authentication_error` | token missing, wrong, or from a different rotation |
| `429` with `Retry-After` | the gateway's own `/v1` limit — a harness retry loop can hit it; the **Analytics** panel shows whether the limit or the provider refused |
| `404 no_candidate` naming a capability | the chosen model declares no support for that route; add a model that does |
| Streaming stops mid-answer | the provider went silent past `gateway.streamIdleTimeoutMs`; the stream closes with a diagnostic frame rather than hanging |
| Model answers as if it forgot earlier turns | the free model's context window is smaller than the session; check the model's `contextWindow` |
| Codex hangs before answering | `wire_api` is `responses`; set it to `chat` |

---

## Security notes

- The token in a shell variable is a credential. Prefer the per-session form
  over a permanent user environment variable on a shared machine.
- A harness can read anything the model can reach through its tools. That is
  between you and the harness; the gateway only controls which **model** runs
  and which **provider** is called.
- The gateway remains loopback-only. A harness on another machine cannot reach
  it, and there is no option to make that possible.
