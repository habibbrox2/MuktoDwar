/**
 * The provider registry.
 *
 * Before this module, provider *facts* lived in `catalog.ts` (data) while
 * provider *behaviour* lived in `Router.profileFor()` as a chain of
 * `if (kind === …)` comparisons. That split meant a new provider could be
 * described but not correctly spoken to without editing the routing engine.
 *
 * The registry closes the seam: one immutable descriptor per provider kind
 * holds everything the transport layer needs — base URL, auth strategy,
 * parameter policy, extra headers, outbound network policy and the
 * capabilities the provider is documented to have.
 *
 * The registry is static and code-only. Nothing is loaded dynamically: the
 * project forbids executing provider-supplied code, and a static table gives
 * the same extensibility for providers that speak the OpenAI dialect.
 */

import type { ProviderConfig, ProviderKind } from '../config/schema.js';
import type { AdapterProfile } from './adapter.js';
import { catalogFor } from './catalog.js';
import { PROVIDER_CAPABILITIES } from './capabilities.js';
import type { ModelCapability } from './capabilities.js';
import {
  LOCAL_PROVIDER_POLICY,
  PUBLIC_ONLY_POLICY,
  SELF_HOSTED_POLICY,
} from '../security/safe-url.js';
import type { OutboundUrlPolicy } from '../security/safe-url.js';

/** How a provider expects its credential. */
export type AuthStrategy = 'bearer' | 'none';

/** The parameter quirks of a provider. */
export interface ParameterPolicy {
  /** Whether `n > 1` may be forwarded. */
  readonly supportsMultipleChoices: boolean;
  /** Whether presence/frequency penalties may be forwarded. */
  readonly supportsPenalties: boolean;
  /**
   * Whether `stream_options: {include_usage: true}` may be sent.
   *
   * Only true where the behaviour is documented. Sending the field to a
   * provider that does not know it can fail the whole request, which is a
   * worse outcome than an estimated token count.
   */
  readonly supportsStreamUsage: boolean;
  /**
   * Whether Anthropic-style `cache_control` markers may be forwarded.
   *
   * True only for providers whose own documentation says they honour the
   * marker inside an OpenAI-shaped request. Everywhere else the marker is
   * dropped — and counted, so the loss is visible rather than silent.
   */
  readonly supportsCacheControl: boolean;
}

/** Everything the transport layer needs to talk to a provider. */
export interface ProviderDescriptor {
  readonly kind: ProviderKind;
  readonly label: string;
  /** Base URL ending in `/`, from the catalogue. */
  readonly baseUrl: string;
  /** Path appended to the base URL for a model listing. */
  readonly modelsPath: string;
  readonly auth: AuthStrategy;
  readonly capabilities: readonly ModelCapability[];
  readonly parameters: ParameterPolicy;
  /** Headers a provider requires for attribution or policy pinning. */
  readonly extraHeaders: Readonly<Record<string, string>>;
  /** What this provider is allowed to reach on the network. */
  readonly outboundPolicy: OutboundUrlPolicy;
  /** Time budget for the upstream connection, before headers arrive. */
  readonly connectTimeoutMs: number;
}

const CONNECT_TIMEOUT_MS = 30_000;

/**
 * The default policy.
 *
 * `supportsStreamUsage` and `supportsCacheControl` default to false on purpose:
 * both add a field to the upstream request, and a provider that does not know
 * the field may reject the request outright. A provider opts in only when its
 * documentation says the field is understood.
 */
const DEFAULT_PARAMETERS: ParameterPolicy = Object.freeze({
  supportsMultipleChoices: true,
  supportsPenalties: true,
  supportsStreamUsage: false,
  supportsCacheControl: false,
});

/** Providers whose parameter handling differs from the OpenAI default. */
const PARAMETER_EXCEPTIONS: Partial<Record<ProviderKind, Partial<ParameterPolicy>>> = {
  // Groq rejects `n > 1` on several models.
  groq: { supportsMultipleChoices: false },
  // SambaNova ignores presence/frequency penalties.
  sambanova: { supportsPenalties: false },
  // The catalogue records that Requesty returns usage only when the final
  // stream chunk is requested (see providers.md).
  requesty: { supportsStreamUsage: true },
  // OpenRouter documents per-message `cache_control` for providers that
  // require it (Anthropic, Alibaba) and reports cache reads in `usage`.
  openrouter: { supportsCacheControl: true },
};

/** Providers that need an attribution header. */
const EXTRA_HEADERS: Partial<Record<ProviderKind, Readonly<Record<string, string>>>> = {
  openrouter: Object.freeze({
    'HTTP-Referer': 'http://localhost:8787',
    'X-Title': 'Local AI Gateway',
  }),
  // BazaarLink can fall back to paid usage when an account holds a balance.
  // Paid fallback is prohibited, so the switch is always pinned off.
  bazaarlink: Object.freeze({ 'X-Free-Fallback': 'false' }),
};

/** Providers whose documented endpoint is on this machine. */
const LOCAL_KINDS: readonly ProviderKind[] = ['ollama', 'lmstudio'];

/** Build the descriptor for a provider kind. */
export function descriptorFor(kind: ProviderKind): ProviderDescriptor {
  const catalog = catalogFor(kind);
  const exception = PARAMETER_EXCEPTIONS[kind] ?? {};
  const outboundPolicy = LOCAL_KINDS.includes(kind)
    ? LOCAL_PROVIDER_POLICY
    : kind === 'custom'
      ? SELF_HOSTED_POLICY
      : PUBLIC_ONLY_POLICY;

  return Object.freeze({
    kind,
    label: catalog.label,
    baseUrl: catalog.baseUrl,
    modelsPath: 'models',
    auth: catalog.requiresKey ? 'bearer' : 'none',
    capabilities: PROVIDER_CAPABILITIES[kind],
    parameters: {
      supportsMultipleChoices: exception.supportsMultipleChoices ?? DEFAULT_PARAMETERS.supportsMultipleChoices,
      supportsPenalties: exception.supportsPenalties ?? DEFAULT_PARAMETERS.supportsPenalties,
      supportsStreamUsage: exception.supportsStreamUsage ?? DEFAULT_PARAMETERS.supportsStreamUsage,
      supportsCacheControl: exception.supportsCacheControl ?? DEFAULT_PARAMETERS.supportsCacheControl,
    },
    extraHeaders: EXTRA_HEADERS[kind] ?? {},
    outboundPolicy,
    connectTimeoutMs: CONNECT_TIMEOUT_MS,
  });
}

/**
 * The base URL a provider will actually be called at.
 *
 * An administrator override wins over the catalogue, and is normalised to end
 * in a single slash so that joining a path never produces `//` or a missing
 * separator.
 */
export function baseUrlFor(provider: ProviderConfig): string {
  const raw = (provider.baseUrl ?? descriptorFor(provider.kind).baseUrl).trim();
  const withoutTrailing = raw.replace(/\/+$/, '');
  return `${withoutTrailing}/`;
}

/**
 * Build the adapter profile for a configured provider.
 *
 * This is the single place that translates configuration into transport
 * behaviour. The router no longer knows any provider by name.
 */
export function profileForProvider(provider: ProviderConfig): AdapterProfile {
  const descriptor = descriptorFor(provider.kind);
  return {
    baseUrl: baseUrlFor(provider),
    useBearer: descriptor.auth === 'bearer' && !provider.anonymous,
    extraHeaders: descriptor.extraHeaders,
    supportsSamplingExtras: descriptor.parameters.supportsMultipleChoices,
    supportsPenalties: descriptor.parameters.supportsPenalties,
    supportsStreamUsage: descriptor.parameters.supportsStreamUsage,
    supportsCacheControl: descriptor.parameters.supportsCacheControl,
    connectTimeoutMs: descriptor.connectTimeoutMs,
    outboundPolicy: descriptor.outboundPolicy,
  };
}

/** The outbound network policy for a configured provider. */
export function outboundPolicyFor(provider: Pick<ProviderConfig, 'kind'>): OutboundUrlPolicy {
  return descriptorFor(provider.kind).outboundPolicy;
}

/**
 * The catalogue view of the registry, used by the admin console.
 *
 * Every field here is safe to publish: it is the same information that is
 * already in `docs/providers.md`.
 */
export function registryView(kind: ProviderKind): {
  kind: ProviderKind;
  auth: AuthStrategy;
  capabilities: readonly ModelCapability[];
  parameters: ParameterPolicy;
  outbound: { allowLoopback: boolean; allowPrivateNetwork: boolean };
  modelsPath: string;
} {
  const descriptor = descriptorFor(kind);
  return {
    kind,
    auth: descriptor.auth,
    capabilities: descriptor.capabilities,
    parameters: descriptor.parameters,
    outbound: {
      allowLoopback: descriptor.outboundPolicy.allowLoopback,
      allowPrivateNetwork: descriptor.outboundPolicy.allowPrivateNetwork,
    },
    modelsPath: descriptor.modelsPath,
  };
}
