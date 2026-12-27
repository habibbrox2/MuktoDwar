# Adding a provider

A provider is one descriptor plus, when its HTTP dialect is not OpenAI's, one
adapter function. Nothing in the router needs to change.

This document also states the bar a provider must clear to be listed as free,
because "free" is the promise the whole repository makes.

## The bar for "free"

A model may enter the catalogue only when **all** of these hold:

1. **The provider documents a no-card free tier.** A trial that requires a
   payment method does not qualify, even if it does not charge.
2. **You verified it yourself, and recorded the date.** `CATALOG_VERIFIED_ON`
   in `src/providers/catalog.ts` is the date every entry was last checked
   against the provider's own pricing page.
3. **The free status is per model, not per account.** "Free tier with $5 of
   credit" means the models it covers are not free, they are prepaid.
4. **Nothing about the entry is inferred.** If the pricing page is ambiguous,
   the model is left out. An omission is recoverable; a wrong "free" label
   spends a user's money.

The gateway cannot verify a model's price at request time, and it does not try.
It relies on the `free: true` flag, which is set by hand and visible in
`config.json` and in the console. This is why the flag is never derived,
guessed, defaulted or inherited — and why a roadmap item to add "automatic free
detection" is not on the roadmap.

## 1. The descriptor

Add an entry to `PROVIDER_DESCRIPTORS` in `src/providers/registry.ts`:

```ts
groq: Object.freeze({
  kind: 'groq',
  label: 'Groq',
  auth: 'bearer',                    // 'bearer' | 'none' | 'query-param'
  capabilities: ['chat', 'stream', 'tools', 'json-mode'],
  parameters: {
    supportsMultipleChoices: false,  // omit `n` when false
    supportsPenalties: false,        // omit presence/frequency penalties
    supportsSeed: true,
    supportsResponseFormat: true,
    supportsTools: true,
    supportsStop: true,
  },
  extraHeaders: {},                  // e.g. {'HTTP-Referer': '…'} for OpenRouter
  outboundPolicy: PUBLIC_ONLY_POLICY,
  dialect: 'openai',
}),
```

Every field is required. `outboundPolicy` is not optional on purpose: adding a
provider must be a deliberate decision about which network destinations are
acceptable.

### Choosing `outboundPolicy`

| Constant | Allows | Use for |
| --- | --- | --- |
| `PUBLIC_ONLY_POLICY` | public hosts, https only | every hosted API |
| `LOCAL_PROVIDER_POLICY` | the above, plus loopback and `http` to loopback | Ollama, LM Studio |
| `SELF_HOSTED_POLICY` | the above, plus private ranges | a custom endpoint on your own network |

No policy ever allows a link-local, metadata, unspecified or multicast address.
That check runs before a single byte leaves the process, in
`assertSafeOutboundUrl`.

## 2. The adapter, when the dialect is not OpenAI's

`dialect: 'openai'` means "pass the request through, mapping only what the
parameter policy omits". Gemini's OpenAI-compatible endpoint and a custom
endpoint both qualify.

For a genuinely different shape (a different path, a different body, a
different response envelope), add a function in `src/providers/adapter.ts` and
name it in the descriptor. Two rules:

- **Translate, never reinterpret.** A client's `max_tokens` becomes the
  provider's field; it does not become a truncation strategy.
- **Map failures to an `ErrorClass`**, not to a message. `auth_failure`,
  `rate_limited`, `upstream_timeout`, `context_overflow`, `invalid_request`,
  `provider_unavailable`. The class drives retry, cooldown and the analytics
  panel.

## 3. The catalogue entry

In `src/providers/catalog.ts`:

```ts
{
  provider: 'groq',
  modelId: 'llama-3.3-70b-versatile',
  label: 'Llama 3.3 70B',
  free: true,
  capabilities: ['chat', 'stream', 'tools'],
  contextWindow: 131_072,
  verifiedOn: CATALOG_VERIFIED_ON,
  sourceUrl: 'https://console.groq.com/docs/models',
}
```

`sourceUrl` is mandatory. A catalogue entry without a source is a claim without
evidence, and `catalog.test.ts` fails on it.

## 4. Tests

A provider addition needs:

| Test | Asserts |
| --- | --- |
| `registry.test.ts` | the descriptor is frozen, complete, and its policy is intentional |
| `capabilities.test.ts` | the capability set matches what the provider documents |
| `api.test.ts` | one translated request and one translated failure through `fetch` stub |
| `catalog.test.ts` | `free: true`, a `sourceUrl`, and the verification date |

No test may reach the network. `vi.stubGlobal('fetch', …)` and assert on the URL,
the headers and the body the adapter produced — that is the only way to see what
would have been sent, and it costs nothing.

## 5. Checklist

- [ ] descriptor with every field set, including `outboundPolicy`
- [ ] adapter if `dialect !== 'openai'`, with error-class mapping
- [ ] catalogue entries with `sourceUrl` and today's `CATALOG_VERIFIED_ON`
- [ ] tests, all offline
- [ ] `docs/providers.md` row: free tier, no card, key URL
- [ ] `npm run verify` green

## Removing or demoting a provider

Demote first, delete later. Set `enabled: false` in the descriptor's default
config, and move its catalogue entries to `status: 'deprecated'` with a note.
Users with the provider configured keep working; new users do not pick it up.
Deleting a provider kind is a breaking change for any `config.json` that names
it — the loader will reject the document, which is the correct, loud outcome,
but it deserves a major version and a migration note.
