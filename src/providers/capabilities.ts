/**
 * Capability declarations.
 *
 * An OpenAI-compatible provider is not automatically a chat provider *and* an
 * embedding provider *and* an image provider. Before this module existed the
 * gateway treated every allowlisted free model as a valid candidate for every
 * route, so an embedding request could be forwarded to a chat-only model and
 * come back as an upstream 400.
 *
 * The rule here is deliberately conservative and backwards compatible:
 *
 *  - A model that declares `capabilities` is filtered strictly: a request that
 *    needs a capability the model does not have never reaches it.
 *  - A model that declares nothing is left unrestricted, because an existing
 *    configuration predates this field and the operator's allowlist is the
 *    authority. Nothing that works today stops working.
 *
 * Provider-level capabilities are published as metadata (catalogue, console,
 * diagnostics) so an operator can see what a provider is expected to support.
 */

import type { ProviderKind } from '../config/schema.js';
import type { ModelEntry } from '../config/schema.js';

/** A capability a model may hold. */
export type ModelCapability =
  | 'chat'
  | 'stream'
  | 'embeddings'
  | 'images'
  | 'vision'
  | 'audio'
  | 'reasoning'
  | 'tools'
  | 'json-mode';

/** Every capability, in display order. */
export const MODEL_CAPABILITIES: readonly ModelCapability[] = Object.freeze([
  'chat',
  'stream',
  'embeddings',
  'images',
  'vision',
  'audio',
  'reasoning',
  'tools',
  'json-mode',
]);

/** The capability a route requires of a candidate model. */
export type RouteRequirement = 'chat' | 'embeddings' | 'images';

/** Capabilities every useful chat model has by default. */
export const DEFAULT_CHAT_CAPABILITIES: readonly ModelCapability[] = Object.freeze(['chat', 'stream']);

/**
 * What each provider kind is documented to support.
 *
 * Used for metadata and for diagnostics hints, never to exclude a model the
 * operator allowlisted without declaring capabilities.
 */
export const PROVIDER_CAPABILITIES: Record<ProviderKind, readonly ModelCapability[]> = Object.freeze({
  gemini: Object.freeze<ModelCapability[]>(['chat', 'stream', 'embeddings', 'vision', 'audio', 'tools', 'json-mode', 'reasoning']),
  groq: Object.freeze<ModelCapability[]>(['chat', 'stream', 'tools', 'json-mode', 'reasoning']),
  mistral: Object.freeze<ModelCapability[]>(['chat', 'stream', 'embeddings', 'tools', 'json-mode']),
  sambanova: Object.freeze<ModelCapability[]>(['chat', 'stream', 'tools', 'reasoning']),
  openrouter: Object.freeze<ModelCapability[]>(['chat', 'stream', 'tools', 'json-mode', 'vision', 'reasoning']),
  kilo: Object.freeze<ModelCapability[]>(['chat', 'stream', 'tools']),
  opencode: Object.freeze<ModelCapability[]>(['chat', 'stream', 'tools']),
  opencodego: Object.freeze<ModelCapability[]>(['chat', 'stream', 'tools']),
  zenmux: Object.freeze<ModelCapability[]>(['chat', 'stream']),
  requesty: Object.freeze<ModelCapability[]>(['chat', 'stream', 'tools']),
  bazaarlink: Object.freeze<ModelCapability[]>(['chat', 'stream']),
  anyapi: Object.freeze<ModelCapability[]>(['chat', 'stream']),
  poolside: Object.freeze<ModelCapability[]>(['chat', 'stream']),
  cline: Object.freeze<ModelCapability[]>(['chat', 'stream', 'tools']),
  zhipu: Object.freeze<ModelCapability[]>(['chat', 'stream', 'tools', 'reasoning']),
  siliconflow: Object.freeze<ModelCapability[]>(['chat', 'stream', 'embeddings', 'images', 'tools']),
  ollama: Object.freeze<ModelCapability[]>(['chat', 'stream', 'embeddings', 'vision', 'tools']),
  lmstudio: Object.freeze<ModelCapability[]>(['chat', 'stream', 'embeddings']),
  cloudflare: Object.freeze<ModelCapability[]>(['chat', 'stream', 'embeddings', 'tools']),
  custom: Object.freeze<ModelCapability[]>(['chat', 'stream', 'embeddings', 'images', 'tools', 'json-mode']),
});

/** What the caller is asking for. */
export interface CapabilityRequirement {
  /** The capability a candidate must hold, or null when unconstrained. */
  readonly capability: RouteRequirement;
  /** Human-readable route name used in errors. */
  readonly route: string;
}

/** The declared capabilities of a model, or null when it declares none. */
export function declaredCapabilities(entry: Pick<ModelEntry, 'capabilities'>): readonly ModelCapability[] | null {
  const declared = entry.capabilities;
  if (!declared || declared.length === 0) return null;
  return declared;
}

/**
 * True when a model can serve a route.
 *
 * An undeclared model is always eligible: the allowlist is the authority and
 * no existing configuration may silently lose a model.
 */
export function modelSupports(
  entry: Pick<ModelEntry, 'capabilities'>,
  requirement: RouteRequirement,
): boolean {
  const declared = declaredCapabilities(entry);
  if (declared === null) return true;
  return declared.includes(requirement);
}

/** The capabilities shown for a model in the console. */
export function capabilitiesForDisplay(
  kind: ProviderKind,
  entry: Pick<ModelEntry, 'capabilities'>,
): readonly ModelCapability[] {
  return declaredCapabilities(entry) ?? PROVIDER_CAPABILITIES[kind] ?? MODEL_CAPABILITIES;
}

/** A one-line explanation of why a capability filter rejected a model. */
export function capabilityMismatchReason(
  entry: Pick<ModelEntry, 'id' | 'capabilities'>,
  requirement: RouteRequirement,
): string {
  const declared = declaredCapabilities(entry) ?? [];
  return `Model "${entry.id}" does not declare the "${requirement}" capability (declared: ${declared.join(', ') || 'none'}).`;
}
