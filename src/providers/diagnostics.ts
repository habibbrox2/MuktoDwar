/**
 * Provider diagnostics.
 *
 * Answers the operator's actual question — "is this provider working, and if
 * not, why?" — without spending the quota it is diagnosing.
 *
 * Design constraints:
 *  - **No prompt tokens are consumed.** The only call is a model listing
 *    (`GET {base}/models`), which free tiers do not meter against generation
 *    quota.
 *  - **No credential is ever returned.** The key is decrypted to make the
 *    call and is never placed in the report, the logs or the error text.
 *  - **Every check is bounded.** One request per provider, one timeout, and
 *    no retries: a diagnostic run must not itself become the load.
 *  - **Output is compact and structured.** Counts, classes and one line of
 *    detail per provider, not a dump of the upstream response.
 */

import type { GatewayConfig, ProviderConfig } from '../config/schema.js';
import type { SecretStore } from '../security/secret-store.js';
import type { HealthTracker } from './health.js';
import { baseUrlFor, descriptorFor } from './registry.js';
import { assertSafeOutboundUrl, UnsafeUrlError } from '../security/safe-url.js';
import { redactString } from '../security/redact.js';

/** The verdict for one provider. */
export type DiagnosticStatus = 'ok' | 'degraded' | 'failed' | 'disabled' | 'skipped';

/** One probe result. */
export interface DiagnosticCheck {
  readonly ok: boolean;
  /** One short line of detail, already redacted. */
  readonly detail: string | null;
}

/** The report for one provider. */
export interface ProviderDiagnostic {
  readonly providerId: string;
  readonly providerLabel: string;
  readonly kind: string;
  readonly status: DiagnosticStatus;
  readonly checks: {
    readonly urlPolicy: DiagnosticCheck;
    readonly credential: DiagnosticCheck;
    readonly connectivity: DiagnosticCheck;
    readonly models: DiagnosticCheck;
  };
  readonly modelCount: number | null;
  readonly latencyMs: number | null;
  readonly errorClass: string | null;
  readonly detail: string | null;
  readonly cooldownRemainingMs: number;
  readonly circuitOpen: boolean;
  readonly lastSuccessAt: string | null;
  readonly lastError: string | null;
  readonly capabilities: readonly string[];
}

/** The whole run. */
export interface DiagnosticsReport {
  readonly generatedAt: string;
  readonly durationMs: number;
  readonly providers: readonly ProviderDiagnostic[];
  readonly summary: {
    readonly ok: number;
    readonly degraded: number;
    readonly failed: number;
    readonly disabled: number;
  };
}

/** Options for a diagnostics run. */
export interface DiagnosticsOptions {
  readonly config: GatewayConfig;
  readonly secrets: SecretStore;
  readonly health: HealthTracker;
  /** Injected so tests never touch the network. */
  readonly fetcher?: typeof fetch;
  /** Per-provider timeout. */
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

/** Longest upstream detail that is kept. */
const MAX_DETAIL = 200;

/** Default per-provider budget. */
const DEFAULT_TIMEOUT_MS = 8_000;

/** Trim and redact an upstream message. */
function cleanDetail(value: string | null): string | null {
  if (!value) return null;
  return redactString(value.replace(/\s+/g, ' ').trim()).slice(0, MAX_DETAIL);
}

/** Classify an HTTP status into a short, stable error class. */
function classifyStatus(status: number): string {
  if (status === 401 || status === 403) return 'auth_rejected';
  if (status === 404) return 'models_endpoint_missing';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'upstream_error';
  return 'http_error';
}

/** Extract the useful part of an error body. */
function describeBody(text: string): string | null {
  try {
    const parsed = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
    if (typeof parsed.error === 'string') return parsed.error;
    if (parsed.error && typeof parsed.error === 'object' && typeof parsed.error.message === 'string') {
      return parsed.error.message;
    }
    if (typeof parsed.message === 'string') return parsed.message;
  } catch {
    // Not JSON; fall through to the raw text.
  }
  return text;
}

/** Pull model ids out of the shapes providers actually return. */
function extractModelIds(parsed: unknown): string[] {
  const asRecord = parsed as { data?: unknown; models?: unknown } | null;
  const list = Array.isArray(asRecord?.data)
    ? asRecord.data
    : Array.isArray(asRecord?.models)
      ? asRecord.models
      : Array.isArray(parsed)
        ? parsed
        : [];
  const ids: string[] = [];
  for (const entry of list) {
    if (typeof entry === 'string') ids.push(entry);
    else if (entry && typeof entry === 'object') {
      const id = (entry as { id?: unknown; name?: unknown }).id ?? (entry as { name?: unknown }).name;
      if (typeof id === 'string') ids.push(id);
    }
  }
  return ids;
}

/** Read at most 8 KB of a response body. */
async function readBounded(response: Response): Promise<string> {
  const text = await response.text().catch(() => '');
  return text.slice(0, 8 * 1024);
}

/** Run one provider's checks. */
async function diagnoseProvider(
  provider: ProviderConfig,
  options: DiagnosticsOptions,
  now: number,
): Promise<ProviderDiagnostic> {
  const descriptor = descriptorFor(provider.kind);
  const fetcher = options.fetcher ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  let url: URL | null = null;
  let urlCheck: DiagnosticCheck;
  const rawUrl = `${baseUrlFor(provider)}${descriptor.modelsPath}`;
  try {
    url = assertSafeOutboundUrl(rawUrl, descriptor.outboundPolicy);
    urlCheck = { ok: true, detail: null };
  } catch (error) {
    urlCheck = {
      ok: false,
      detail: error instanceof UnsafeUrlError ? error.message : 'The provider URL was rejected.',
    };
  }

  // The credential is resolved even for a disabled provider so the report can
  // say "you have no key" rather than "unknown".
  const enabledKeys = provider.keys.filter((key) => key.enabled);
  let apiKey: string | undefined;
  let credentialCheck: DiagnosticCheck;
  if (descriptor.auth === 'none' || provider.anonymous) {
    credentialCheck = { ok: true, detail: 'This provider is called without a credential.' };
  } else if (enabledKeys.length === 0) {
    credentialCheck = { ok: false, detail: 'No enabled API key is configured.' };
  } else {
    const firstKey = enabledKeys[0];
    try {
      const resolved = firstKey ? await options.secrets.get(firstKey.secretId) : null;
      if (resolved) {
        apiKey = resolved;
        credentialCheck = { ok: true, detail: `${enabledKeys.length} enabled key(s).` };
      } else {
        credentialCheck = { ok: false, detail: 'The stored key could not be decrypted.' };
      }
    } catch {
      credentialCheck = { ok: false, detail: 'The stored key could not be decrypted.' };
    }
  }

  const keyId = enabledKeys[0]?.id ?? 'anonymous';
  const state = options.health.state(provider.id, keyId);
  const cooldownRemainingMs = Math.max(0, state.cooldownUntil - now);
  const circuitOpen = state.breakerOpenUntil > now;

  if (!provider.enabled) {
    return {
      providerId: provider.id,
      providerLabel: provider.label,
      kind: provider.kind,
      status: 'disabled',
      checks: {
        urlPolicy: urlCheck,
        credential: credentialCheck,
        connectivity: { ok: false, detail: 'The provider is disabled, so no request was made.' },
        models: { ok: false, detail: null },
      },
      modelCount: provider.models.length,
      latencyMs: null,
      errorClass: null,
      detail: null,
      cooldownRemainingMs,
      circuitOpen,
      lastSuccessAt: state.lastSuccessAt > 0 ? new Date(state.lastSuccessAt).toISOString() : null,
      lastError: state.lastError ?? null,
      capabilities: descriptor.capabilities,
    };
  }

  const base = {
    providerId: provider.id,
    providerLabel: provider.label,
    kind: provider.kind,
    cooldownRemainingMs,
    circuitOpen,
    lastSuccessAt: state.lastSuccessAt > 0 ? new Date(state.lastSuccessAt).toISOString() : null,
    lastError: state.lastError ?? null,
    capabilities: descriptor.capabilities,
    modelCount: provider.models.length,
  };

  if (!url) {
    return {
      ...base,
      status: 'failed',
      checks: {
        urlPolicy: urlCheck,
        credential: credentialCheck,
        connectivity: { ok: false, detail: 'Skipped: the URL is not allowed.' },
        models: { ok: false, detail: null },
      },
      latencyMs: null,
      errorClass: 'unsafe_url',
      detail: urlCheck.detail,
    };
  }

  if (credentialCheck.ok === false && descriptor.auth === 'bearer' && !provider.anonymous) {
    return {
      ...base,
      status: 'failed',
      checks: {
        urlPolicy: urlCheck,
        credential: credentialCheck,
        connectivity: { ok: false, detail: 'Skipped: no usable credential.' },
        models: { ok: false, detail: null },
      },
      latencyMs: null,
      errorClass: 'missing_credential',
      detail: credentialCheck.detail,
    };
  }

  const startedAt = now;
  const headers: Record<string, string> = { accept: 'application/json' };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;

  try {
    const response = await fetcher(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    });
    const latencyMs = Math.max(0, (options.now ?? Date.now)() - startedAt);
    const bodyText = await readBounded(response);

    if (!response.ok) {
      const errorClass = classifyStatus(response.status);
      const detail = cleanDetail(describeBody(bodyText) ?? `HTTP ${response.status}`);
      return {
        ...base,
        status: errorClass === 'rate_limited' ? 'degraded' : 'failed',
        checks: {
          urlPolicy: urlCheck,
          credential: errorClass === 'auth_rejected' ? { ok: false, detail } : credentialCheck,
          connectivity: { ok: true, detail: `HTTP ${response.status} in ${latencyMs} ms.` },
          models: { ok: false, detail },
        },
        latencyMs,
        errorClass,
        detail,
      };
    }

    let parsed: unknown = null;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      parsed = null;
    }
    const ids = extractModelIds(parsed);
    const allowlisted = new Set(provider.models.map((model) => model.id.toLowerCase()));
    const visible = ids.filter((id) => allowlisted.has(id.toLowerCase())).length;

    return {
      ...base,
      status: 'ok',
      checks: {
        urlPolicy: urlCheck,
        credential: credentialCheck,
        connectivity: { ok: true, detail: `HTTP ${response.status} in ${latencyMs} ms.` },
        models: {
          ok: true,
          detail:
            ids.length === 0
              ? 'The provider returned no model list.'
              : `${ids.length} model(s) listed, ${visible} of the allowlist are visible.`,
        },
      },
      latencyMs,
      errorClass: null,
      detail: null,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'The request failed.';
    // The key is never part of this message because it travels in a header,
    // but redact anyway: a provider may echo a key fragment.
    const detail = cleanDetail(message);
    return {
      ...base,
      status: 'failed',
      checks: {
        urlPolicy: urlCheck,
        credential: credentialCheck,
        connectivity: { ok: false, detail },
        models: { ok: false, detail: null },
      },
      latencyMs: null,
      errorClass: 'unreachable',
      detail,
    };
  }
}

/** Run diagnostics for every configured provider. */
export async function runDiagnostics(options: DiagnosticsOptions): Promise<DiagnosticsReport> {
  const startedAt = options.now?.() ?? Date.now();
  const now = options.now?.() ?? Date.now();

  const providers = await Promise.all(
    options.config.providers.map((provider) => diagnoseProvider(provider, options, now)),
  );

  const summary = { ok: 0, degraded: 0, failed: 0, disabled: 0 };
  for (const provider of providers) {
    if (provider.status === 'ok') summary.ok += 1;
    else if (provider.status === 'degraded') summary.degraded += 1;
    else if (provider.status === 'failed') summary.failed += 1;
    else summary.disabled += 1;
  }

  return {
    generatedAt: new Date(now).toISOString(),
    durationMs: Math.max(0, (options.now?.() ?? Date.now()) - startedAt),
    providers,
    summary,
  };
}
