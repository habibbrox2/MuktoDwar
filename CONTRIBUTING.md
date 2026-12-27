# Contributing to MuktoDwar

Thanks for looking. This is a small, deliberately narrow project: a **local**
OpenAI-compatible gateway for **free** model tiers on **Windows**. Contributions
that respect those four words are welcome.

## Before you start

Open an issue for anything larger than a typo or a one-line fix. A pull request
that changes routing, the configuration schema or the admin API needs agreement
on the approach first — the compatibility notes below are not negotiable after
the fact.

## Setup

```powershell
git clone https://github.com/habibbrox2/MuktoDwar.git
cd MuktoDwar
npm ci
npm run verify        # typecheck, secret scan, tests, build, version check
npm run dev           # tsx watch on 127.0.0.1:8787
```

Node 22.12 or newer, on Windows. Linux and macOS run everything except
`dpapi.test.ts`, which needs the real PowerShell codec.

## The commands

| Command | What it does |
| --- | --- |
| `npm run dev` | watch mode, no build step |
| `npm test` | vitest, once |
| `npm run test:watch` | vitest, watching |
| `npm run lint` | `tsc --noEmit` with the project's strict settings |
| `npm run check:secrets` | fails on a credential shape in the working tree |
| `npm run build` | `tsc -p tsconfig.build.json` → `dist/` |
| `npm run verify` | all of the above, plus the version check — what CI runs |
| `npm run audit` | `npm audit` on shipped dependencies |

`npm run verify` must be green before you open a pull request. If a test fails
only because you are not on Windows, say so in the pull request; CI runs the
DPAPI suite on `windows-latest`.

## Ground rules

These are load-bearing, not stylistic preferences. A pull request that weakens
one will be declined regardless of how well it is written.

1. **Loopback only.** The gateway binds `127.0.0.1` and rejects a non-loopback
   `Host`. There is no "expose to LAN" option and there will not be one.
2. **Free only, by construction.** A model is usable only with an explicit
   `free: true`. Never infer, default or derive it. Never add a paid provider as
   a silent fallback. When in doubt, leave the model out.
3. **No plaintext credentials, ever.** Keys go through DPAPI. No fallback path,
   no "if PowerShell is missing then …". Anything user-supplied that could be a
   credential is registered with `registerSecretValue()` before it can be
   logged.
4. **No telemetry.** No analytics, no crash reporting, no "anonymous usage
   statistics", no remote logging. The gateway talks to provider APIs and
   nothing else.
5. **No breaking change without a version and a note.** The OpenAI surface,
   `config.json` compatibility and the admin API are contracts. A breaking
   change needs a major version, an entry in `CHANGELOG.md` and a section in
   `docs/upgrade.md`.
6. **Do not fabricate.** No test that asserts nothing, no placeholder release, no
   "should work" in a document. If a capability is not implemented, say so in
   the docs and return an honest error.

## Code style

TypeScript with the strictest settings the compiler offers, including
`noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` and
`erasableSyntaxOnly`. That means:

- Index into an array and you get `T | undefined`. Handle it.
- An optional property is not the same as `undefined` — `{ a?: string }` cannot
  be assigned `{ a: undefined }`.
- No `enum`, no parameter properties, no namespaces: the source must stay
  erasable for Node's type stripping.

Beyond the compiler:

- Prefer a named type to a long inline one.
- A comment explains *why*. The code already says what.
- No new runtime dependency without a paragraph in `docs/architecture.md` under
  *Rejected approaches* explaining what it replaces.
- Keep `src/` free of top-level side effects so a test can import a module
  without starting a server.

## Tests

- **Offline only.** Stub `fetch` with `vi.stubGlobal`. A test that reaches the
  network is a test that fails on a plane and spends someone's quota.
- **No real credits.** Ever.
- **Integration tests** go through `createTestContext()` in `test/helpers.ts`,
  which builds a real app with a temporary state directory and a fake DPAPI
  driver. Use `app.inject()` — no port, no race.
- **Name the behaviour**, not the function: *"refuses a paid model"* beats
  *"test addModel 2"*.
- A bug fix gets a test that fails before it and passes after. That is the whole
  point of the regression suite.

## Commits and pull requests

- Branch from `main`, one topic per branch.
- Conventional-commit subjects: `fix(router): …`, `feat(admin): …`,
  `docs: …`, `test: …`, `chore: …`.
- The body says what was wrong and what is now true. Link the issue.
- A pull request that changes behaviour updates the docs in the same pull
  request: `README.md`, `CHANGELOG.md`, and the relevant file under `docs/`.
- Do not force-push a branch someone is reviewing. Do not rewrite published
  history.

## Security reports

Do not open a public issue. See [`SECURITY.md`](SECURITY.md).

## Licence

By contributing you agree that your contribution is licensed under the
repository's licence (see `LICENSE`).
