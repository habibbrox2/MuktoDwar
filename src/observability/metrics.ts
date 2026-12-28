/**
 * Local, content-free usage metrics.
 *
 * The console answers questions like "how many requests failed in the last
 * hour, against which provider, and why". Nothing here stores a prompt, a
 * response, a header or a credential: only counters, durations and the model
 * and provider identifiers the operator already configured.
 *
 * Memory is bounded by construction:
 *  - per-provider/model counters live in a map capped at {@link MAX_SERIES};
 *  - routing decisions live in a fixed-size ring buffer;
 *  - latencies are accumulated as sums and counts, never as samples.
 *
 * Token accounting keeps two separate, labelled totals. A provider that
 * returns `usage` is reported; a provider that does not is *estimated* from
 * character counts. The two are never added together, because presenting an
 * estimate as a reported figure would be a lie.
 */

/** How a request ended. */
export type OutcomeClass =
  | 'success'
  | 'rate_limited'
  | 'provider_error'
  | 'routing_error'
  | 'client_error'
  | 'internal_error'
  | 'cancelled';

/** The API surface a request used. */
export type RouteClass = 'chat' | 'embeddings' | 'images' | 'responses';

/** One completed request, as recorded. */
export interface RequestMeasurement {
  readonly route: RouteClass;
  readonly requestedModel: string;
  readonly resolvedModel?: string | undefined;
  readonly providerId?: string | undefined;
  readonly providerLabel?: string | undefined;
  readonly keyId?: string | undefined;
  readonly stream: boolean;
  readonly outcome: OutcomeClass;
  readonly latencyMs: number;
  /** How many provider candidates were tried. */
  readonly attempts: number;
  /** A short machine-readable class, e.g. `upstream_timeout`. */
  readonly errorCategory?: string | undefined;
  /** Tokens derived from message lengths. Never provider-reported. */
  readonly estimatedPromptTokens?: number | undefined;
  readonly estimatedCompletionTokens?: number | undefined;
  /** Tokens the provider itself reported in `usage`. */
  readonly reportedPromptTokens?: number | undefined;
  readonly reportedCompletionTokens?: number | undefined;
  /** Prompt tokens the provider served from its own prompt cache. */
  readonly reportedCachedPromptTokens?: number | undefined;
  /** Prompt tokens the provider wrote into its prompt cache. */
  readonly reportedCacheWriteTokens?: number | undefined;
  /**
   * True when the provider sent a `usage` block.
   *
   * This is separate from the token fields because a provider can report usage
   * with zero tokens; the question "was this measured or estimated" has to be
   * answerable on its own.
   */
  readonly usageReported?: boolean | undefined;
  /** Why the winning candidate was chosen, in one short sentence. */
  readonly decision?: string | undefined;
  /** True when the request was served by the gateway's auto model. */
  readonly autoRouted?: boolean | undefined;
}

/** Per provider/model accumulated figures. */
export interface SeriesTotals {
  readonly providerId: string;
  readonly providerLabel: string;
  readonly model: string;
  requests: number;
  successes: number;
  failures: number;
  latencySumMs: number;
  latencyCount: number;
  estimatedPromptTokens: number;
  estimatedCompletionTokens: number;
  reportedPromptTokens: number;
  reportedCompletionTokens: number;
}

/** One routing decision, as shown in the console. */
export interface RoutingRecord {
  readonly at: number;
  readonly requestedModel: string;
  readonly resolvedModel: string;
  readonly providerId: string;
  readonly model: string;
  readonly keyId: string;
  readonly attempts: number;
  readonly outcome: OutcomeClass;
  readonly latencyMs: number;
  readonly decision: string;
}

/** The shape returned by `GET /admin/analytics`. */
export interface AnalyticsSnapshot {
  readonly since: string;
  readonly uptimeSeconds: number;
  readonly totals: {
    readonly requests: number;
    readonly successes: number;
    readonly failures: number;
    readonly successRatio: number;
    readonly averageLatencyMs: number;
    readonly streamedRequests: number;
    readonly cancelledRequests: number;
    readonly autoRoutedRequests: number;
  };
  readonly tokens: {
    readonly reported: { readonly prompt: number; readonly completion: number; readonly total: number };
    readonly estimated: { readonly prompt: number; readonly completion: number; readonly total: number };
    /**
     * Prompt-cache traffic, as the provider reported it.
     *
     * `read` is the saving: those tokens were billed at the provider's cache
     * rate instead of the full prompt rate. `write` is what the provider
     * charged to store the prefix. Both are zero when no provider in use
     * implements prompt caching.
     */
    readonly cached: { readonly read: number; readonly write: number };
    /** Successful requests whose tokens were measured, not estimated. */
    readonly reportedRequests: number;
    /** Successful requests whose tokens had to be estimated. */
    readonly estimatedRequests: number;
    /** Prompt-cache markers the gateway had to drop for this provider. */
    readonly droppedCacheMarkers: number;
    readonly note: string;
  };
  readonly outcomes: Record<string, number>;
  readonly errorCategories: Record<string, number>;
  readonly routes: Record<string, number>;
  readonly providers: Array<Omit<SeriesTotals, never>>;
  readonly models: Array<Omit<SeriesTotals, never>>;
  readonly routing: RoutingRecord[];
}

/** Cap on distinct provider/model series. */
const MAX_SERIES = 200;

/** Cap on retained routing decisions. */
const MAX_ROUTING_RECORDS = 200;

/** Cap on distinct error category labels. */
const MAX_CATEGORIES = 40;

/** Rough characters-per-token ratio used for estimates only. */
const CHARS_PER_TOKEN = 4;

/**
 * Estimate prompt tokens from message contents.
 *
 * This is a heuristic, and it is labelled as one wherever it is displayed.
 */
export function estimatePromptTokens(messages: Array<{ content?: unknown }>): number {
  let characters = 0;
  for (const message of messages) {
    const content = message.content;
    if (typeof content === 'string') {
      characters += content.length;
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
          characters += (part as { text: string }).text.length;
        }
      }
    }
  }
  return Math.ceil(characters / CHARS_PER_TOKEN);
}

/** Estimate completion tokens from the text a provider returned. */
export function estimateCompletionTokens(text: unknown): number {
  if (typeof text !== 'string') return 0;
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/** The metrics recorder. */
export class MetricsRecorder {
  private readonly startedAt = Date.now();
  private requests = 0;
  private successes = 0;
  private failures = 0;
  private latencySumMs = 0;
  private streamed = 0;
  private cancelled = 0;
  private autoRouted = 0;
  private estimatedPrompt = 0;
  private estimatedCompletion = 0;
  private reportedPrompt = 0;
  private reportedCompletion = 0;
  private reportedCached = 0;
  private reportedCacheWrite = 0;
  private usageReported = 0;
  private usageUnreported = 0;
  private droppedCacheMarkers = 0;
  private readonly outcomes = new Map<string, number>();
  private readonly errors = new Map<string, number>();
  private readonly routes = new Map<string, number>();
  private readonly byProvider = new Map<string, SeriesTotals>();
  private readonly byModel = new Map<string, SeriesTotals>();
  private readonly routing: RoutingRecord[] = [];

  /** Record one finished request. */
  record(measurement: RequestMeasurement): void {
    this.requests += 1;
    this.latencySumMs += Math.max(0, measurement.latencyMs);
    if (measurement.outcome === 'success') this.successes += 1;
    else this.failures += 1;
    if (measurement.stream) this.streamed += 1;
    if (measurement.outcome === 'cancelled') this.cancelled += 1;
    if (measurement.autoRouted === true) this.autoRouted += 1;

    this.increment(this.outcomes, measurement.outcome);
    this.increment(this.routes, measurement.route);
    if (measurement.errorCategory) this.increment(this.errors, measurement.errorCategory.slice(0, 60));

    this.estimatedPrompt += measurement.estimatedPromptTokens ?? 0;
    this.estimatedCompletion += measurement.estimatedCompletionTokens ?? 0;
    this.reportedPrompt += measurement.reportedPromptTokens ?? 0;
    this.reportedCompletion += measurement.reportedCompletionTokens ?? 0;
    this.reportedCached += measurement.reportedCachedPromptTokens ?? 0;
    this.reportedCacheWrite += measurement.reportedCacheWriteTokens ?? 0;
    // Only a completed turn has a token answer worth classifying: a failed or
    // cancelled request never produced the usage block it would have produced.
    if (measurement.outcome === 'success') {
      if (measurement.usageReported === true) this.usageReported += 1;
      else this.usageUnreported += 1;
    }

    const providerId = measurement.providerId;
    if (providerId) {
      const label = measurement.providerLabel ?? providerId;
      const key = `${providerId}\u0000${label}`;
      this.accumulate(this.byProvider, key, {
        providerId,
        providerLabel: label,
        model: '',
        measurement,
      });
    }
    if (measurement.resolvedModel) {
      const modelKey = `${providerId ?? 'unknown'}\u0000${measurement.resolvedModel}`;
      this.accumulate(this.byModel, modelKey, {
        providerId: providerId ?? 'unknown',
        providerLabel: measurement.providerLabel ?? providerId ?? 'unknown',
        model: measurement.resolvedModel,
        measurement,
      });
    }

    if (providerId && measurement.resolvedModel) {
      this.routing.push({
        at: Date.now(),
        requestedModel: measurement.requestedModel.slice(0, 120),
        resolvedModel: measurement.resolvedModel.slice(0, 120),
        providerId,
        model: measurement.resolvedModel.slice(0, 120),
        keyId: measurement.keyId ?? 'anonymous',
        attempts: measurement.attempts,
        outcome: measurement.outcome,
        latencyMs: Math.round(measurement.latencyMs),
        decision: (measurement.decision ?? '').slice(0, 200),
      });
      if (this.routing.length > MAX_ROUTING_RECORDS) this.routing.shift();
    }
  }

  /** Increment a bounded counter map. */
  private increment(counter: Map<string, number>, key: string): void {
    if (!counter.has(key) && counter.size >= MAX_CATEGORIES) {
      // Fold overflow into a single bucket so the map cannot grow without bound.
      counter.set('other', (counter.get('other') ?? 0) + 1);
      return;
    }
    counter.set(key, (counter.get(key) ?? 0) + 1);
  }

  /** Accumulate a per-series total. */
  private accumulate(
    target: Map<string, SeriesTotals>,
    key: string,
    input: { providerId: string; providerLabel: string; model: string; measurement: RequestMeasurement },
  ): void {
    let series = target.get(key);
    if (!series) {
      if (target.size >= MAX_SERIES) return;
      series = {
        providerId: input.providerId,
        providerLabel: input.providerLabel,
        model: input.model,
        requests: 0,
        successes: 0,
        failures: 0,
        latencySumMs: 0,
        latencyCount: 0,
        estimatedPromptTokens: 0,
        estimatedCompletionTokens: 0,
        reportedPromptTokens: 0,
        reportedCompletionTokens: 0,
      };
      target.set(key, series);
    }
    const measurement = input.measurement;
    series.requests += 1;
    if (measurement.outcome === 'success') series.successes += 1;
    else series.failures += 1;
    series.latencySumMs += Math.max(0, measurement.latencyMs);
    series.latencyCount += 1;
    series.estimatedPromptTokens += measurement.estimatedPromptTokens ?? 0;
    series.estimatedCompletionTokens += measurement.estimatedCompletionTokens ?? 0;
    series.reportedPromptTokens += measurement.reportedPromptTokens ?? 0;
    series.reportedCompletionTokens += measurement.reportedCompletionTokens ?? 0;
  }

  /** True when nothing has been recorded yet. */
  get empty(): boolean {
    return this.requests === 0;
  }

  /**
   * Note that a request carried prompt-cache markers the serving provider
   * cannot honour.
   *
   * The count is what makes the loss visible: an operator who sets breakpoints
   * for Claude Code and sees `droppedCacheMarkers` climbing knows the provider
   * route is the reason caching is not saving anything, rather than suspecting
   * the gateway of ignoring them.
   */
  recordDroppedCacheMarkers(count: number): void {
    if (count <= 0) return;
    this.droppedCacheMarkers += Math.min(count, 1000);
  }

  /** Total requests recorded. */
  get requestCount(): number {
    return this.requests;
  }

  /** The current analytics snapshot. */
  snapshot(): AnalyticsSnapshot {
    const averageLatencyMs = this.requests === 0 ? 0 : Math.round(this.latencySumMs / this.requests);
    const completed = this.successes + this.failures;
    return {
      since: new Date(this.startedAt).toISOString(),
      uptimeSeconds: Math.round((Date.now() - this.startedAt) / 1000),
      totals: {
        requests: this.requests,
        successes: this.successes,
        failures: this.failures,
        successRatio: completed === 0 ? 0 : Number((this.successes / completed).toFixed(3)),
        averageLatencyMs,
        streamedRequests: this.streamed,
        cancelledRequests: this.cancelled,
        autoRoutedRequests: this.autoRouted,
      },
      tokens: {
        cached: { read: this.reportedCached, write: this.reportedCacheWrite },
        reportedRequests: this.usageReported,
        estimatedRequests: this.usageUnreported,
        droppedCacheMarkers: this.droppedCacheMarkers,
        reported: {
          prompt: this.reportedPrompt,
          completion: this.reportedCompletion,
          total: this.reportedPrompt + this.reportedCompletion,
        },
        estimated: {
          prompt: this.estimatedPrompt,
          completion: this.estimatedCompletion,
          total: this.estimatedPrompt + this.estimatedCompletion,
        },
        note:
          'Reported totals come from the provider usage block. Estimated totals are derived from character counts and are not additive with them. Cached counts are prompt tokens the provider served from its own cache.',
      },
      outcomes: Object.fromEntries(this.outcomes),
      errorCategories: Object.fromEntries(this.errors),
      routes: Object.fromEntries(this.routes),
      providers: [...this.byProvider.values()].map((series) => ({ ...series })),
      models: [...this.byModel.values()].map((series) => ({ ...series })),
      routing: this.routing.slice(-50).reverse(),
    };
  }

  /** Drop every recorded figure. */
  reset(): void {
    this.requests = 0;
    this.successes = 0;
    this.failures = 0;
    this.latencySumMs = 0;
    this.streamed = 0;
    this.cancelled = 0;
    this.autoRouted = 0;
    this.estimatedPrompt = 0;
    this.estimatedCompletion = 0;
    this.reportedPrompt = 0;
    this.reportedCompletion = 0;
    this.reportedCached = 0;
    this.reportedCacheWrite = 0;
    this.usageReported = 0;
    this.usageUnreported = 0;
    this.droppedCacheMarkers = 0;
    this.outcomes.clear();
    this.errors.clear();
    this.routes.clear();
    this.byProvider.clear();
    this.byModel.clear();
    this.routing.length = 0;
  }
}
