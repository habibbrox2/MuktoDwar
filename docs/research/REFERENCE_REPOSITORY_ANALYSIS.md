# Reference Repository Analysis

**Date:** 2026-12-27 · **Method:** GitHub REST API (`/repos`, `/readme`) and published documentation. **No repository was cloned, installed or added as a dependency.** Every entry below was read for engineering patterns only.

Evaluated against MuktoDwar's Phase-0 constraints: local-first, Windows-first, free-only, OpenAI-compatible, secure by default, lightweight, modular, no mandatory cloud.

---

## 1. Summary table

| Repository | Language | Stars | License (as reported) | Relevant architecture | Potential feature for MuktoDwar | Integration decision | Risk |
| --- | --- | ---: | --- | --- | --- | --- | --- |
| [`Alishahryar1/free-claude-code`](https://github.com/Alishahryar1/free-claude-code) | Python | 82.3k | AGPL-3.0 (README badge); API reports `NOASSERTION` | Harness↔provider routing matrix; 12 client "harnesses" mapped onto many free providers; provider selection layer separate from protocol translation | Harness/provider decoupling; free-provider onboarding UX | **Reference only.** AGPL is incompatible with this project's distribution model, and a Python runtime contradicts "lightweight, 5 deps" | Copyleft contamination if any code were copied; `NOASSERTION` metadata means the actual terms need a human review |
| [`deepseek-ai/deepseek-harness`](https://github.com/deepseek-ai/deepseek-harness) | TypeScript | 300.9k | MIT | "Everything is a plugin" on Cordis; local web UI on `127.0.0.1:3080`; developer preview with explicit breaking-change warning | Plugin *interface* discipline; localhost-first web console; honest preview labelling | **Reference only.** MIT permits reuse, but Cordis' composability model is a wholesale architectural replacement | Rapid-iteration preview: API churn; adopting it would make MuktoDwar's core depend on a moving target |
| [`rtk-ai/rtk`](https://github.com/rtk-ai/rtk) | Rust | 91.3k | Apache-2.0 **+ BUSL-1.1** | Single-binary CLI proxy that compresses command output before an agent sees it; 60–90 % token reduction | Output-reduction discipline for diagnostics; compact structured logging | **Pattern adopted** (compact diagnostics output, structured logs). **No code.** BUSL is not an open-source licence for commercial use | Copyleft-incompatible (BUSL) for any code reuse |
| [`tauri-apps/tauri`](https://github.com/tauri-apps/tauri) | Rust | 114.3k | MIT **or** Apache-2.0 | Rust core + system WebView; tiny binaries; signed updater with minisign | Desktop shell, updater trust model, window lifecycle | **Evaluated, rejected** as a migration (see `ARCHITECTURE_REVIEW.md` §5). Updater *ideas* already independently implemented and stronger for this use case (Authenticode + SHA-256 + pinned thumbprint) | Adds a Rust toolchain, a second language and a second installer path to a project whose whole advantage is a single Node process |
| [`BerriAI/litellm`](https://github.com/BerriAI/litellm) | Python | 66.2k | `NOASSERTION` (MIT core + separate enterprise terms) | 100+ provider adapters behind one OpenAI-shaped API; fallbacks, load balancing, cost tracking, guardrails, budgets | Provider adapter normalisation; fallback semantics; per-key budget accounting | **Pattern adopted** (capability-typed adapters, bounded fallbacks, token accounting). **Not adopted as a dependency** | Python runtime, very large dependency tree, licence needs review, and its proxy mode is a cloud service — the opposite of local-first |
| [`topics/agent-harness`](https://github.com/topics/agent-harness) | — | — | — | A topic index, not a repository. Useful as a survey of how agent harnesses expose a provider layer | Interface naming conventions | **Survey only** | None (no code) |
| [`kalil0321/reverse-api-engineer`](https://github.com/kalil0321/reverse-api-engineer) | Python | 13.4k | MIT | Generates a typed API client from observed website traffic; works with external coding agents | Documentation-generation technique | **Not adopted.** MuktoDwar consumes *documented, authorised* OpenAI-compatible APIs only | Would require defeating access controls — explicitly prohibited by the project brief and by provider terms |
| [`morluto/rea`](https://github.com/morluto/rea) | TypeScript | 512.0k | MIT | Reverse-engineering toolkit spanning app behaviour down to native binaries | Methodology reading only | **Not adopted.** No reverse-engineering is performed or needed by MuktoDwar | Legal/ToS exposure; the project's free-tier facts come from official docs instead |
| [`pacocartones/free-llm-api-hub`](https://github.com/pacocartones/free-llm-api-hub) | JavaScript | 226 | MIT | Continuously verified dataset of free LLM APIs: "every entry dated, sourced to the provider's own docs, and machine-readable", with `data/providers.json` and a `verify.yml` CI job; explicit "what we could not confirm is marked" | **Provenance model for the free-model catalogue**: dated entries, doc-sourced, machine-readable, unconfirmed items explicitly flagged | **Pattern adopted** (and already partially present via `catalog.ts` + `models-dev.generated.ts` and `CATALOG_VERIFIED_ON`). Dataset itself **not vendored** — licensing is fine (MIT) but a third-party dataset would become a trust dependency; the existing snapshot generator is retained | Stale data if the dataset rots; upstream could change format |
| [`ccch1mneyyy/dsh-Go`](https://github.com/ccch1mneyyy/dsh-Go) | Dart | 80.7k | AGPL-3.0 | Mobile client that runs an agent locally and can remotely drive a desktop | Remote-control UX | **Not adopted.** Remote access directly contradicts the loopback-only guarantee | AGPL; and exposing the gateway remotely is prohibited by Phase 0 |
| [`mvanhorn/last30days-skill`](https://github.com/mvanhorn/last30days-skill) | Python | 87.9k | MIT | Agent *skill* that researches topics across many social sources | Agent-skill packaging | **Not adopted.** Out of scope; would introduce third-party data collection, which the project forbids | Telemetry/external collection risk |

## 2. Patterns actually taken from this research

Only the following were translated into code, and each was re-implemented from first principles in TypeScript with no upstream code:

1. **Dated, sourced provenance for every free-model claim** (free-llm-api-hub). MuktoDwar already had `CATALOG_VERIFIED_ON` and per-model `source`; this release adds `lastVerifiedAt` and `status` per model, and surfaces "verification status" in the console rather than implying a perpetual guarantee.
2. **Compact, structured diagnostic output** (rtk). The new diagnostics and analytics endpoints return fixed-shape, machine-readable JSON with no duplicated fields and no prompt content; the console renders counts and classes rather than raw logs.
3. **Capability-typed provider adapters with bounded fallbacks** (litellm). Implemented as `src/providers/registry.ts` + `src/providers/capabilities.ts` + a single `runWithFailover()` executor, keeping MuktoDwar's existing "5 dependencies, no proxy server" shape.
4. **Localhost-first console with an explicit preview posture** (deepseek-harness). Reinforced: the console binds to `127.0.0.1` only, and the GitHub Pages site remains a synthetic preview with no live data.
5. **Desktop-shell evaluation, not migration** (tauri). Recorded as a rejected alternative with an explicit cost/benefit statement instead of a silent omission.

## 3. Explicitly rejected

| Source pattern | Why rejected |
| --- | --- |
| Reverse-engineering provider endpoints (reverse-api-engineer, rea) | Requires bypassing access controls or violating provider terms. MuktoDwar's free-tier facts come exclusively from official documentation. |
| Remote/mobile control plane (dsh-Go) | Would break the loopback-only guarantee, which is the project's primary security invariant. |
| Third-party agent skill/data collection (last30days-skill) | Introduces external data collection; the project forbids telemetry. |
| Wholesale gateway replacement (litellm proxy) | Contradicts "lightweight, local-first, free-only"; licence review required. |
| Native desktop migration (tauri) | Cost outweighs benefit for a single-process Node gateway; documented in `ARCHITECTURE_REVIEW.md` §5. |
| Copying AGPL/BUSL source (free-claude-code, dsh-Go, rtk) | Licence incompatibility with this project's distribution. |

## 4. Attribution

No third-party source code, dataset or generated table from any of these repositories is included in this release. Where a pattern influenced a design decision, the influence is described above. Existing attributions in the repository (fonts under `assets/fonts/LICENSE.txt`, brand assets) are unchanged.
