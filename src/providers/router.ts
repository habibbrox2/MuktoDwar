/**
 * Hybrid router.
 *
 * The router picks a provider for a request. It combines four signals:
 *  - Administrator priority: an explicit, ordered preference.
 *  - Measured latency: an EWMA of real response times.
 *  - Health: the success ratio and recent failure streak of a key.
 *  - Availability: cooldown and circuit-breaker state.
 *
 * Three rules constrain everything the router does:
 *  1. Only models the administrator allowlisted *and* marked free are ever
 *     candidates. There is no code path that selects a non-free model.
 *  2. The number of attempts is bounded. A request tries at most
 *     `maxAttempts` candidates and then fails.
 *  3. A candidate must be able to serve the route it is being asked for. A
 *     model that declares capabilities is filtered strictly; a model that
 *     declares none keeps the previous permissive behaviour.
 *
 * Every route goes through one executor. Before this, each of the five
 * request shapes carried its own copy of the failover loop, and the copies
 * had drifted apart. One executor means one behaviour, one attempt record and
 * one place to add a signal.
 */

import type { GatewayConfig, ModelEntry, ProviderConfig } from '../config/schema.js';
import { HealthTracker } from './health.js';
import { OpenAiCompatibleAdapter } from './adapter.js';
import { profileForProvider } from './registry.js';
import { catalogFor } from './catalog.js';
import { capabilityMismatchReason, modelSupports } from './capabilities.js';
import type { RouteRequirement } from './capabilities.js';
import { ProviderError } from './types.js';
import type {
  ChatCompletionRequest,
  ProviderAdapter,
  ProviderCallOptions,
  ProviderCompletionResult,
  ProviderStreamResult,
} from './types.js';
import { SecretStore } from '../security/secret-store.js';

/** The key id used for a provider that is called without any credential. */
const ANONYMOUS_KEY_ID = 'anonymous';

/**
 * The gateway's own model id.
 *
 * It is not a model a provider offers: it is the gateway's way of saying
 * "any free model you have allowlisted". A client can be configured with
 * this id once and keeps working when the allowlist changes, because the
 * router always resolves it to the best free model available at that
 * moment.
 */
export const GATEWAY_AUTO_MODEL = 'mukto-auto/free';

/** The signals behind a score, exposed so a decision can be explained. */
export interface ScoreSignals {
  /** 0..1, where 1 is the best possible priority. */
  readonly priority: number;
  /** 0..1, where 1 means an instant response. */
  readonly latency: number;
  /** 0..1, from the observed success ratio. */
  readonly health: number;
  /** 0..1, favouring a larger context window. */
  readonly context: number;
}

/** One candidate route: a provider, a model and a key. */
export interface RouteCandidate {
  readonly provider: ProviderConfig;
  readonly model: ModelEntry;
  readonly keyId: string;
  readonly secretId: string;
  /**
   * True when the candidate carries no credential.
   *
   * A provider whose free tier needs no key is routable without one, and
   * such a request must not look for a secret to decrypt.
   */
  readonly anonymous: boolean;
  /** The score the router computed. Higher is better. */
  readonly score: number;
  /** The individual signals, for the routing explanation. */
  readonly signals: ScoreSignals;
  /** True when this candidate is a circuit-breaker probe. */
  readonly probe: boolean;
}

/** One failed attempt. */
export interface RouteAttempt {
  readonly providerId: string;
  readonly model: string;
  readonly keyId: string;
  readonly reason: string;
}

/** What the router did, for the response header and the console. */
export interface RouteTrace {
  readonly attempts: readonly RouteAttempt[];
  /** One sentence explaining the winning choice. */
  readonly decision: string;
  /** How many candidates were eligible. */
  readonly eligible: number;
  /** Candidates skipped because a model declared the wrong capabilities. */
  readonly capabilitySkipped: number;
  /**
   * True when the gateway's own auto alias chose the model, rather than the
   * client naming it. Callers report this to analytics instead of comparing
   * the request string, because an empty model resolves to the configured
   * default first and only falls back to the alias when no default is set.
   */
  readonly auto: boolean;
}

/** A candidate that was considered but could not serve the request. */
export interface RejectedCandidate {
  readonly providerId: string;
  readonly model: string;
  readonly reason: string;
}

/** The full routing explanation for one model. */
export interface RoutingExplanation {
  readonly requestedModel: string;
  readonly resolvedModel: string;
  readonly mode: string;
  readonly requirement: RouteRequirement;
  /** True when the auto alias selected the model, not the request. */
  readonly auto: boolean;
  readonly candidates: Array<{
    readonly providerId: string;
    readonly providerLabel: string;
    readonly model: string;
    readonly keyId: string;
    readonly score: number;
    readonly signals: ScoreSignals;
    readonly probe: boolean;
  }>;
  readonly rejected: readonly RejectedCandidate[];
}

/** Why a request could not be served. */
export class RoutingError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly attempts: Array<{ providerId: string; model: string; keyId: string; reason: string }>;

  constructor(
    code: string,
    message: string,
    statusCode: number,
    attempts: Array<{ providerId: string; model: string; keyId: string; reason: string }> = [],
  ) {
    super(message);
    this.name = 'RoutingError';
    this.code = code;
    this.statusCode = statusCode;
    this.attempts = attempts;
  }
}

/** Dependencies of the router. */
export interface RouterDependencies {
  readonly config: GatewayConfig;
  readonly secrets: SecretStore;
  readonly health: HealthTracker;
}

/**
 * Normalise a requested model name.
 *
 * Clients vary in how they spell a model, so comparison is case-insensitive
 * and treats `-` and `_` as equivalent.
 */
function normaliseModel(model: string): string {
  return model.trim().toLowerCase().replace(/_/g, '-');
}

/** A sentence describing the mode's weighting, used in the explanation. */
function describeMode(mode: string): string {
  if (mode === 'priority') return 'priority mode: the lowest priority number wins';
  if (mode === 'latency') return 'latency mode: the fastest measured response wins';
  return 'hybrid mode: priority, latency and health are weighted';
}

/** The hybrid router. */
export class Router {
  private readonly deps: RouterDependencies;

  constructor(deps: RouterDependencies) {
    this.deps = deps;
  }

  /** The health tracker, exposed for the admin status endpoint. */
  get health(): HealthTracker {
    return this.deps.health;
  }

  /** The configuration the router is working from. */
  get config(): GatewayConfig {
    return this.deps.config;
  }

  /**
   * Every allowlisted, free model the gateway can serve, across all enabled
   * providers that can be called at all.
   */
  availableModels(): Array<{ providerId: string; providerLabel: string; model: ModelEntry }> {
    const models: Array<{ providerId: string; providerLabel: string; model: ModelEntry }> = [];
    for (const provider of this.deps.config.providers) {
      if (!provider.enabled) continue;
      if (!this.isRoutable(provider)) continue;
      for (const model of provider.models) {
        if (!model.free) continue;
        models.push({ providerId: provider.id, providerLabel: provider.label, model });
      }
    }
    return models;
  }

  /**
   * True when the provider must be called with an API key.
   *
   * A provider whose free tier works without a key is routable without one:
   * the request simply carries no credential.
   */
  private requiresCredential(provider: ProviderConfig): boolean {
    return !provider.anonymous && catalogFor(provider.kind).requiresKey;
  }

  /**
   * True when the provider can be called at all.
   *
   * A provider that needs a key needs at least one enabled key. A provider
   * that does not need one is routable exactly as it is configured.
   */
  private isRoutable(provider: ProviderConfig): boolean {
    if (!this.requiresCredential(provider)) return true;
    return this.hasUsableKey(provider);
  }

  /** True when the provider has at least one enabled key. */
  private hasUsableKey(provider: ProviderConfig): boolean {
    return provider.keys.some((key) => key.enabled);
  }

  /**
   * Resolve the model a request should use.
   *
   * An empty model falls back to the configured default. The default must
   * itself be allowlisted and free. When no default is configured, the
   * gateway's own auto model is used, so the gateway works out of the box.
   * That fallback comes from the same free allowlist, so the free-only
   * guarantee still holds.
   */
  private resolveRequestedModel(requested: string | undefined): string {
    const candidate = requested?.trim() || this.deps.config.routing.defaultModel.trim();
    if (candidate) return candidate;

    if (this.availableModels().length > 0) return GATEWAY_AUTO_MODEL;

    throw new RoutingError(
      'no_model_requested',
      'No model was requested, no default model is configured, and no free model is allowlisted.',
      400,
    );
  }

  /**
   * The candidate list for a model, ranked.
   *
   * This is the only place a model becomes routable, and therefore the only
   * place the free-only guarantee has to be enforced.
   */
  async candidates(requestedModel: string): Promise<RouteCandidate[]> {
    return (await this.rank(requestedModel, 'chat')).candidates;
  }

  /**
   * Rank every candidate for a model, keeping the rejected ones with a reason.
   *
   * The reason list is what makes routing transparent: an administrator who
   * asks "why was my provider not used" gets an answer instead of a guess.
   */
  private async rank(
    requestedModel: string,
    requirement: RouteRequirement,
  ): Promise<{ resolvedModel: string; auto: boolean; candidates: RouteCandidate[]; rejected: RejectedCandidate[] }> {
    const model = this.resolveRequestedModel(requestedModel);
    const target = normaliseModel(model);
    const auto = target === normaliseModel(GATEWAY_AUTO_MODEL);
    const results: RouteCandidate[] = [];
    const rejected: RejectedCandidate[] = [];

    for (const provider of this.deps.config.providers) {
      if (!provider.enabled) {
        if (!auto) {
          for (const entry of provider.models) {
            if (normaliseModel(entry.id) === target) {
              rejected.push({ providerId: provider.id, model: entry.id, reason: 'The provider is disabled.' });
            }
          }
        }
        continue;
      }

      for (const entry of provider.models) {
        if (!auto && normaliseModel(entry.id) !== target) continue;

        // Free-only enforcement. This is the single choke point that keeps
        // the gateway from ever contacting a paid model.
        if (!entry.free) {
          rejected.push({
            providerId: provider.id,
            model: entry.id,
            reason: 'The model is not marked free, so it is never eligible.',
          });
          continue;
        }

        // Capability enforcement. Undeclared models stay eligible.
        if (!modelSupports(entry, requirement)) {
          rejected.push({
            providerId: provider.id,
            model: entry.id,
            reason: capabilityMismatchReason(entry, requirement),
          });
          continue;
        }

        const keys = provider.keys.filter((key) => key.enabled);
        if (keys.length === 0) {
          // A provider that needs no key is a candidate without one. A
          // provider that needs a key but has none is skipped entirely, so
          // the request is never sent without a credential.
          if (this.requiresCredential(provider)) {
            rejected.push({
              providerId: provider.id,
              model: entry.id,
              reason: 'The provider needs an API key and has no enabled key.',
            });
            continue;
          }

          const available = this.deps.health.isAvailable(provider.id, ANONYMOUS_KEY_ID);
          const probe = this.deps.health.isProbeEligible(provider.id, ANONYMOUS_KEY_ID);
          if (!available && !probe) {
            rejected.push({
              providerId: provider.id,
              model: entry.id,
              reason: 'The provider is in cooldown or its circuit breaker is open.',
            });
            continue;
          }

          const signals = this.signals(provider, ANONYMOUS_KEY_ID, entry);
          results.push({
            provider,
            model: entry,
            keyId: ANONYMOUS_KEY_ID,
            secretId: '',
            anonymous: true,
            score: this.weightedScore(signals),
            signals,
            probe,
          });
          continue;
        }

        for (const key of keys) {
          const available = this.deps.health.isAvailable(provider.id, key.id);
          const probe = this.deps.health.isProbeEligible(provider.id, key.id);
          if (!available && !probe) {
            rejected.push({
              providerId: provider.id,
              model: entry.id,
              reason: `Key ${key.id} is in cooldown or its circuit breaker is open.`,
            });
            continue;
          }

          const signals = this.signals(provider, key.id, entry);
          results.push({
            provider,
            model: entry,
            keyId: key.id,
            secretId: key.secretId,
            anonymous: false,
            score: this.weightedScore(signals),
            signals,
            probe,
          });
        }
      }
    }

    results.sort((a, b) => {
      // Probes go last so a healthy candidate is preferred.
      if (a.probe !== b.probe) return a.probe ? 1 : -1;
      if (b.score !== a.score) return b.score - a.score;
      if (a.provider.priority !== b.provider.priority) return a.provider.priority - b.provider.priority;
      if (a.keyId !== b.keyId) return a.keyId < b.keyId ? -1 : 1;
      return 0;
    });

    return { resolvedModel: model, auto, candidates: results, rejected };
  }

  /**
   * The individual routing signals for a candidate, each normalised to 0..1.
   */
  private signals(provider: ProviderConfig, keyId: string, model: ModelEntry): ScoreSignals {
    const health = this.deps.health;
    // Priority: lower number is better, so invert it.
    const priority = 1 - Math.min(provider.priority, 1000) / 1000;

    const state = health.state(provider.id, keyId);
    // Latency: 0 ms scores 1, 5 s scores 0. Unknown latency is neutral.
    const latency = state.latencyMs === null ? 0.5 : Math.max(0, 1 - state.latencyMs / 5000);

    const healthScore = health.healthScore(provider.id, keyId);

    // A model with a larger context window is mildly preferred, because it
    // is more likely to satisfy a long conversation.
    const context = model.contextWindow ? Math.min(1, model.contextWindow / 200_000) : 0.5;

    return { priority, latency, health: healthScore, context };
  }

  /**
   * Combine signals using the weights implied by the routing mode.
   *
   * `mode` is a real control: priority mode ignores latency and health,
   * latency mode ignores priority and health, and hybrid uses the configured
   * weights. The context preference is a small constant tie-breaker in every
   * mode.
   */
  private weightedScore(signals: ScoreSignals): number {
    const mode = this.deps.config.routing.mode;
    const configured = this.deps.config.routing.weights;
    const weights =
      mode === 'priority'
        ? { priority: 1, latency: 0, health: 0 }
        : mode === 'latency'
          ? { priority: 0, latency: 1, health: 0 }
          : configured;

    return (
      weights.priority * signals.priority +
      weights.latency * signals.latency +
      weights.health * signals.health +
      0.5 * signals.context
    );
  }

  /**
   * Build an adapter for a candidate, resolving the API key.
   *
   * The key is decrypted only when the candidate is actually attempted, so
   * a request that succeeds on its first choice decrypts exactly one key.
   * An anonymous candidate carries no credential, so nothing is decrypted.
   */
  private async adapterFor(candidate: RouteCandidate): Promise<ProviderAdapter> {
    let apiKey: string | undefined;
    if (!candidate.anonymous) {
      try {
        const resolved = await this.deps.secrets.get(candidate.secretId);
        apiKey = resolved === null ? undefined : resolved;
      } catch {
        apiKey = undefined;
      }
    }
    // A provider that requires a key must never be called without one. A
    // provider whose free tier needs no key is called exactly as it is.
    if (this.requiresCredential(candidate.provider) && !apiKey) {
      throw new ProviderError('The provider key is not available.', {
        authFailure: true,
        retryable: false,
      });
    }
    return new OpenAiCompatibleAdapter({
      kind: candidate.provider.kind,
      providerId: candidate.provider.id,
      keyId: candidate.keyId,
      model: candidate.model.id,
      profile: profileForProvider(candidate.provider),
      apiKey,
    });
  }

  /**
   * The credential group of a candidate.
   *
   * Two candidates that share a credential are skipped together after an
   * authentication failure. An anonymous candidate has no credential, so it
   * is grouped per provider instead of per key.
   */
  private failureGroup(candidate: RouteCandidate): string {
    return candidate.anonymous ? `anonymous:${candidate.provider.id}` : candidate.secretId;
  }

  /**
   * The per-key failure policy, when the administrator set one.
   *
   * Falls back to the global routing values, so an unconfigured key behaves
   * exactly as it did before.
   */
  private failurePolicyFor(candidate: RouteCandidate): { failureThreshold?: number; cooldownMs?: number } {
    if (candidate.anonymous) return {};
    const key = candidate.provider.keys.find((entry) => entry.id === candidate.keyId);
    if (!key) return {};
    return { failureThreshold: key.failureThreshold, cooldownMs: key.cooldownMs };
  }

  /** A one-sentence explanation of the winning candidate. */
  private decisionFor(candidate: RouteCandidate, attemptCount: number): string {
    const mode = describeMode(this.deps.config.routing.mode);
    const probe = candidate.probe ? ', circuit-breaker probe' : '';
    return `${candidate.provider.id}/${candidate.model.id} via key ${candidate.keyId} scored ${candidate.score.toFixed(2)} after ${attemptCount} attempt(s); ${mode}${probe}`;
  }

  /**
   * The single failover executor.
   *
   * Bounded by `routing.maxAttempts`. A candidate is skipped without being
   * attempted when the same credential was already rejected by this request,
   * because retrying a rejected key is pointless — under this key or any
   * other that shares the secret.
   */
  private async runWithFailover<T>(
    requestedModel: string,
    requirement: RouteRequirement,
    options: ProviderCallOptions,
    call: (
      adapter: ProviderAdapter,
      candidate: RouteCandidate,
      options: ProviderCallOptions,
    ) => Promise<{ value: T; latencyMs: number }>,
  ): Promise<{ value: T; candidate: RouteCandidate; trace: RouteTrace }> {
    const { resolvedModel, auto, candidates, rejected } = await this.rank(requestedModel, requirement);
    const capabilitySkipped = rejected.filter((entry) => entry.reason.includes('does not declare')).length;

    if (candidates.length === 0) {
      const capabilityNote =
        capabilitySkipped > 0
          ? ` ${capabilitySkipped} allowlisted model(s) were skipped because they do not declare the "${requirement}" capability.`
          : '';
      throw new RoutingError(
        'no_candidate',
        `No enabled provider offers a free model for "${resolvedModel}" that can serve a ${requirement} request.${capabilityNote}`,
        404,
      );
    }

    const maxAttempts = Math.min(this.deps.config.routing.maxAttempts, candidates.length);
    const attempts: Array<{ providerId: string; model: string; keyId: string; reason: string }> = [];
    const failedGroups = new Set<string>();

    for (const candidate of candidates.slice(0, maxAttempts)) {
      if (failedGroups.has(this.failureGroup(candidate))) continue;

      // A half-open breaker admits exactly one probe. If another request
      // claimed it first, this candidate is skipped rather than stampeding
      // the provider the breaker is trying to protect.
      if (candidate.probe && !this.deps.health.beginProbe(candidate.provider.id, candidate.keyId)) continue;

      try {
        const adapter = await this.adapterFor(candidate);
        const outcome = await call(adapter, candidate, options);
        this.deps.health.recordSuccess(candidate.provider.id, candidate.keyId, outcome.latencyMs);
        return {
          value: outcome.value,
          candidate,
          trace: {
            attempts,
            decision: this.decisionFor(candidate, attempts.length + 1),
            eligible: candidates.length,
            capabilitySkipped,
            auto,
          },
        };
      } catch (error) {
        const providerError =
          error instanceof ProviderError
            ? error
            : new ProviderError('The provider call failed.', { retryable: true });

        this.deps.health.recordFailure(
          candidate.provider.id,
          candidate.keyId,
          {
            message: providerError.message,
            authFailure: providerError.authFailure,
            rateLimited: providerError.rateLimited,
          },
          this.failurePolicyFor(candidate),
        );

        attempts.push({
          providerId: candidate.provider.id,
          model: candidate.model.id,
          keyId: candidate.keyId,
          reason: providerError.message.slice(0, 200),
        });

        if (providerError.authFailure) {
          // The credential is rejected. Retrying it, under this key or any
          // other that shares the secret, cannot succeed.
          failedGroups.add(this.failureGroup(candidate));
        }
        // Every failure falls through to the next candidate. The attempt
        // budget — not the error class — is what bounds the loop.
      }
    }

    throw new RoutingError(
      'all_attempts_failed',
      `Every candidate failed for model "${resolvedModel}".`,
      502,
      attempts,
    );
  }

  /**
   * Explain how a model would be routed, without calling anything.
   *
   * This is what makes a routing decision auditable after the fact.
   */
  async explain(
    requestedModel: string,
    requirement: RouteRequirement = 'chat',
  ): Promise<RoutingExplanation> {
    const { resolvedModel, auto, candidates, rejected } = await this.rank(requestedModel, requirement);
    return {
      requestedModel,
      resolvedModel,
      mode: this.deps.config.routing.mode,
      requirement,
      auto,
      candidates: candidates.map((candidate) => ({
        providerId: candidate.provider.id,
        providerLabel: candidate.provider.label,
        model: candidate.model.id,
        keyId: candidate.keyId,
        score: Number(candidate.score.toFixed(4)),
        signals: {
          priority: Number(candidate.signals.priority.toFixed(3)),
          latency: Number(candidate.signals.latency.toFixed(3)),
          health: Number(candidate.signals.health.toFixed(3)),
          context: Number(candidate.signals.context.toFixed(3)),
        },
        probe: candidate.probe,
      })),
      rejected,
    };
  }

  /** Execute a non-streaming chat completion. */
  async complete(
    request: ChatCompletionRequest,
    options: ProviderCallOptions,
  ): Promise<{ result: ProviderCompletionResult; candidate: RouteCandidate; trace: RouteTrace }> {
    const { value, candidate, trace } = await this.runWithFailover<ProviderCompletionResult>(
      request.model,
      'chat',
      options,
      (adapter, current, callOptions) =>
        adapter.complete({ ...request, model: current.model.id }, callOptions).then((result) => ({
          value: result,
          latencyMs: result.latencyMs,
        })),
    );
    return { result: value, candidate, trace };
  }

  /**
   * Execute a streaming request.
   *
   * Provider selection completes before the first downstream byte: the
   * upstream connection is established and the adapter resolved before the
   * route writes any SSE frame.
   */
  async stream(
    request: ChatCompletionRequest,
    options: ProviderCallOptions,
  ): Promise<{ result: ProviderStreamResult; candidate: RouteCandidate; trace: RouteTrace }> {
    const { value, candidate, trace } = await this.runWithFailover<ProviderStreamResult>(
      request.model,
      'chat',
      options,
      (adapter, current, callOptions) =>
        adapter.stream({ ...request, model: current.model.id }, callOptions).then((result) => ({
          value: result,
          latencyMs: result.latencyMs,
        })),
    );
    return { result: value, candidate, trace };
  }

  /** Create an embedding vector. */
  async embed(
    request: { model?: string; input: string },
    options: ProviderCallOptions,
  ): Promise<{
    result: { object: string; data: Array<{ embedding: number[]; index: number }>; usage: { prompt_tokens: number; completion_tokens?: number }; model: string };
    latencyMs: number;
    candidate: RouteCandidate;
    trace: RouteTrace;
  }> {
    const { value, candidate, trace } = await this.runWithFailover<{
      result: { object: string; data: Array<{ embedding: number[]; index: number }>; usage: { prompt_tokens: number; completion_tokens?: number }; model: string };
      latencyMs: number;
    }>(request.model ?? '', 'embeddings', options, async (adapter, current, callOptions) => {
      const result = await adapter.embed({ ...request, model: current.model.id }, callOptions);
      return { value: { result: result.result, latencyMs: result.latencyMs }, latencyMs: result.latencyMs };
    });
    return { ...value, candidate, trace };
  }

  /** Generate an image. */
  async imageGenerate(
    request: { prompt: string; size?: string; model?: string },
    options: ProviderCallOptions,
  ): Promise<{
    result: { url: string; b64_json?: string; revised_prompt?: string };
    latencyMs: number;
    candidate: RouteCandidate;
    trace: RouteTrace;
  }> {
    const { value, candidate, trace } = await this.runWithFailover<{
      result: { url: string; b64_json?: string; revised_prompt?: string };
      latencyMs: number;
    }>(request.model ?? '', 'images', options, async (adapter, current, callOptions) => {
      const result = await adapter.imageGenerate({ ...request, model: current.model.id }, callOptions);
      return { value: { result: result.result, latencyMs: result.latencyMs }, latencyMs: result.latencyMs };
    });
    return { ...value, candidate, trace };
  }

  /** Create a response using the Responses API. */
  async responseCreate(
    request: {
      model: string;
      instructions: string;
      input: string;
      temperature?: number;
      max_tokens?: number;
      stream?: boolean;
    },
    options: ProviderCallOptions,
  ): Promise<{ result: unknown; candidate: RouteCandidate; trace: RouteTrace }> {
    const { value, candidate, trace } = await this.runWithFailover<{ result: unknown }>(
      request.model,
      'chat',
      options,
      async (adapter, current, callOptions) => {
        const startedAt = Date.now();
        const result = await adapter.responseCreate({ ...request, model: current.model.id }, callOptions);
        return { value: { result }, latencyMs: Date.now() - startedAt };
      },
    );
    return { result: value.result, candidate, trace };
  }
}
