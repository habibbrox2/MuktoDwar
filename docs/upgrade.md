# Upgrading MuktoDwar

## Your data is not part of the installation

Everything the gateway knows lives outside the install directory, under
`%LOCALAPPDATA%\LocalAIGateway\`:

| File | Contents |
| --- | --- |
| `config.json` | providers, model allowlist, routing and gateway settings |
| `secrets.json` | DPAPI-encrypted API keys, gateway token, admin token |
| `first-run-token.txt` | one-time administrator token handoff (deleted on first sign-in) |

Installing, upgrading and uninstalling never touch these files. An upgrade
replaces the program, not your configuration.

## Upgrading from 1.3.0 to 1.4.0

Nothing manual. Install over the existing build and sign in as before;
configuration, keys and the free allowlist are untouched.

Two things behave differently, and neither needs action:

- **Analytics gained fields.** `tokens.cached`, `tokens.reportedRequests`,
  `tokens.estimatedRequests` and `tokens.droppedCacheMarkers` are new. Existing
  counters start from zero — analytics are in-memory and always have been.
- **`/v1/messages` now reports what happened to cache breakpoints.** A Claude
  Code session served by anything other than OpenRouter will show
  `x-muktodwar-cache-control: dropped`, and the drop count will climb. That is
  the provider's limitation being made visible, not a regression: 1.3.0 dropped
  the markers silently.

Requests without cache markers serialize to exactly the same upstream bytes as
before, so nothing about an existing session's upstream behaviour changes.

## Upgrading from 1.1.x to 1.2.0

1. **Quit the gateway** (close the console window, or stop the process). The
   single-instance guard will otherwise keep using the old build.
2. **Install 1.2.0** over the existing install — run `MuktoDwar-Setup.exe` (or
   the MSI). No uninstall is needed.
3. **Sign in with your existing administrator token.** Your configuration and
   keys are unchanged.

### The one manual step

Two endpoints were removed because they exposed credentials:

- `GET /admin/default-token`
- `GET /admin/gateway-token`

The console no longer fetches either. If you bookmarked or scripted them,
remove the reference. To copy your own credentials:

- **Administrator token** — printed once at creation. Recover it deliberately
  with `mukto-dwar.exe --show-admin-token`, or replace it with
  `mukto-dwar.exe --rotate-admin-token`. Rotating also signs out every session.
- **Gateway token** — open the console, go to **Settings**, and press
  **Reveal** next to the token field.

Nothing else about your configuration changes. `config.json` remains schema
version 1: the new model fields (`capabilities`, `status`, `lastVerifiedAt`)
are optional, and a document written by 1.1.x loads without migration.

### Behaviour changes worth knowing

- **Rate limits now exist.** `/v1` allows a 20-request burst and refills one
  token per second; `/admin` reads allow 60 per minute. A client that exceeds
  this receives `429` with `Retry-After`. This protects your free-tier quota
  from a runaway script; if you have a legitimate high-volume local client,
  see `docs/troubleshooting.md` for how to work within it.
- **`routing.mode` now does something.** If you selected `priority` or
  `latency` in 1.1.x and saw no difference, you will now see the ranking you
  asked for. `hybrid` (the default) behaves as before.
- **A model that declares capabilities is filtered.** New model entries added
  from the console may declare capabilities; a request that needs `embeddings`
  will not be sent to a model that declares only `chat`. Entries with no
  declaration are unaffected.
- **The playground is server-side.** It no longer needs a gateway token, and
  the snippets it generates contain a placeholder until you reveal your token.

## Recovering from a damaged configuration

If `config.json` becomes unreadable (a truncated write, a hand edit, a disk
error), 1.2.0 does not refuse to start:

1. The broken file is moved aside as
   `config.corrupt-<timestamp>.json` in the same directory.
2. A default configuration is written.
3. The console shows the recovery notice, and the console window prints it.

Your API keys are untouched — they live in `secrets.json` and are still
DPAPI-encrypted. Re-add your providers in the console, or restore a backup:

```powershell
# Export a sanitised copy at any time (never contains key material):
curl.exe -H "Authorization: Bearer $env:MUKTODWAR_ADMIN_TOKEN" `
  http://127.0.0.1:8787/admin/config/export -o muktodwar-config.json
```

Then use **Settings → Import configuration** in the console, or:

```powershell
curl.exe -X POST -H "Authorization: Bearer $env:MUKTODWAR_ADMIN_TOKEN" `
  -H "Content-Type: application/json" `
  --data '@import.json' http://127.0.0.1:8787/admin/config/import
```

An import never introduces a key this machine does not hold, and never deletes
one it does. Providers whose keys are missing are listed in the response so you
know exactly what to add.

## Rolling back

Install the previous release from the
[releases page](https://github.com/habibbrox2/MuktoDwar/releases). A 1.2.0
`config.json` is readable by 1.1.x: every field 1.2.0 adds is optional, and the
older build drops the ones it does not know. Take a copy of
`%LOCALAPPDATA%\LocalAIGateway\` first if you want to be certain.
