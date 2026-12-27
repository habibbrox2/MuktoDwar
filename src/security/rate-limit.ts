/**
 * In-memory token-bucket rate limiting.
 *
 * The gateway is local-only, but "local" is not "trusted": another user's
 * process, a sandboxed app, or a runaway script inside the console window can
 * all reach loopback. Without a limiter a single bug exhausts every provider's
 * free daily quota, and the administrator token can be guessed without bound.
 *
 * Buckets are per class and per client key, held in a bounded map so a hostile
 * caller cannot grow memory by rotating identifiers.
 */

/** A limiting rule. */
export interface RateLimitRule {
  /** Requests that may be made back to back. */
  readonly capacity: number;
  /** Tokens restored per second. */
  readonly refillPerSecond: number;
}

/** One bucket. */
interface Bucket {
  tokens: number;
  updatedAt: number;
  /** Epoch ms until which the bucket is fully closed (after repeated failures). */
  lockedUntil: number;
  /** Consecutive failures, used for exponential lockout. */
  strikes: number;
}

/** The outcome of a single check. */
export interface RateLimitDecision {
  readonly allowed: boolean;
  /** Whole seconds the caller should wait before retrying. */
  readonly retryAfterSeconds: number;
  /** Whole tokens left in the bucket, after this request. */
  readonly remaining: number;
  /** Rule capacity, so a client can advertise the limit. */
  readonly limit: number;
}

/** What a limiter reports for the admin console. */
export interface RateLimitSnapshot {
  readonly trackedClients: number;
  readonly rules: Record<string, RateLimitRule>;
}

/** Default rules. Deliberately generous: this protects against runaway loops. */
export const DEFAULT_RATE_LIMITS: Record<string, RateLimitRule> = Object.freeze({
  /** OpenAI-compatible API surface. */
  v1: Object.freeze({ capacity: 20, refillPerSecond: 1 }),
  /** Admin reads (status, catalog, analytics, diagnostics). */
  'admin-read': Object.freeze({ capacity: 60, refillPerSecond: 2 }),
  /** Admin mutations (config, providers, tokens). */
  'admin-write': Object.freeze({ capacity: 30, refillPerSecond: 0.5 }),
  /** Token guessing surface: tightly bounded. */
  session: Object.freeze({ capacity: 5, refillPerSecond: 0.05 }),
});

/** How long the worst lockout may last. */
const MAX_LOCKOUT_MS = 15 * 60_000;

/** Upper bound on tracked clients. */
const MAX_BUCKETS = 512;

/** A bounded, monotonic-free token bucket limiter. */
export class RateLimiter {
  private readonly rules: Record<string, RateLimitRule>;
  private readonly buckets = new Map<string, Bucket>();
  private readonly maxBuckets: number;
  private readonly now: () => number;

  constructor(
    rules: Record<string, RateLimitRule> = DEFAULT_RATE_LIMITS,
    options: { maxBuckets?: number; now?: () => number } = {},
  ) {
    this.rules = rules;
    this.maxBuckets = options.maxBuckets ?? MAX_BUCKETS;
    this.now = options.now ?? Date.now;
  }

  /** The rule for a class, or the `v1` rule when the class is unknown. */
  private ruleFor(rateClass: string): RateLimitRule {
    return this.rules[rateClass] ?? this.rules.v1 ?? { capacity: 20, refillPerSecond: 1 };
  }

  /** Get or create a bucket, evicting the least recently used entry when full. */
  private bucket(key: string, rule: RateLimitRule): Bucket {
    const existing = this.buckets.get(key);
    if (existing) return existing;

    if (this.buckets.size >= this.maxBuckets) {
      // The map is insertion-ordered; drop the oldest entry.
      const oldest = this.buckets.keys().next();
      if (!oldest.done) this.buckets.delete(oldest.value);
    }
    const created: Bucket = { tokens: rule.capacity, updatedAt: this.now(), lockedUntil: 0, strikes: 0 };
    this.buckets.set(key, created);
    return created;
  }

  /**
   * Spend one token from a bucket.
   *
   * A locked bucket refuses every call until the lock expires, regardless of
   * how many tokens it has restored.
   */
  take(rateClass: string, clientKey: string): RateLimitDecision {
    const rule = this.ruleFor(rateClass);
    const bucket = this.bucket(`${rateClass}\u0000${clientKey}`, rule);
    const now = this.now();

    if (bucket.lockedUntil > now) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((bucket.lockedUntil - now) / 1000)),
        remaining: 0,
        limit: rule.capacity,
      };
    }

    const elapsedSeconds = Math.max(0, (now - bucket.updatedAt) / 1000);
    bucket.tokens = Math.min(rule.capacity, bucket.tokens + elapsedSeconds * rule.refillPerSecond);
    bucket.updatedAt = now;

    if (bucket.tokens < 1) {
      const deficit = 1 - bucket.tokens;
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil(deficit / rule.refillPerSecond)),
        remaining: 0,
        limit: rule.capacity,
      };
    }

    bucket.tokens -= 1;
    return { allowed: true, retryAfterSeconds: 0, remaining: Math.floor(bucket.tokens), limit: rule.capacity };
  }

  /**
   * Record a failed attempt (a rejected credential).
   *
   * This is what gives the session exchange its teeth: after a handful of
   * wrong tokens the bucket closes for an exponentially longer period, so an
   * attacker cannot iterate against a 256-bit token at loopback speed.
   */
  penalise(rateClass: string, clientKey: string): number {
    const rule = this.ruleFor(rateClass);
    const bucket = this.bucket(`${rateClass}\u0000${clientKey}`, rule);
    bucket.strikes += 1;
    bucket.tokens = 0;
    bucket.updatedAt = this.now();
    if (bucket.strikes < 3) return 0;

    const lockoutMs = Math.min(MAX_LOCKOUT_MS, 5_000 * 2 ** (bucket.strikes - 3));
    bucket.lockedUntil = this.now() + lockoutMs;
    return Math.ceil(lockoutMs / 1000);
  }

  /** Clear strikes for a bucket after a successful attempt. */
  forgive(rateClass: string, clientKey: string): void {
    const bucket = this.buckets.get(`${rateClass}\u0000${clientKey}`);
    if (!bucket) return;
    bucket.strikes = 0;
    bucket.lockedUntil = 0;
  }

  /** Drop expired buckets so memory stays bounded over a long run. */
  prune(): void {
    const now = this.now();
    for (const [key, bucket] of this.buckets) {
      const idleMs = now - bucket.updatedAt;
      if (bucket.lockedUntil <= now && idleMs > 15 * 60_000) this.buckets.delete(key);
    }
  }

  /** Drop every bucket. Used by tests and on shutdown. */
  clear(): void {
    this.buckets.clear();
  }

  /** A snapshot for the admin console. */
  snapshot(): RateLimitSnapshot {
    return { trackedClients: this.buckets.size, rules: { ...this.rules } };
  }
}

/**
 * The client key for a request.
 *
 * Every loopback caller shares 127.0.0.1, so the socket address alone is a
 * single global bucket. That is intentional: the threat is a runaway local
 * client, and a global bucket protects the shared provider quota. The bearer
 * token, when present, isolates well-behaved clients from each other without
 * ever appearing in the key in cleartext.
 */
export function clientKeyFor(address: string | undefined, credential: string | null): string {
  const host = address ?? 'loopback';
  if (!credential) return host;
  // A short, non-reversible fingerprint keeps buckets separate per token.
  let hash = 0;
  for (let index = 0; index < credential.length; index += 1) {
    hash = (hash * 31 + credential.charCodeAt(index)) >>> 0;
  }
  return `${host}#${hash.toString(36)}`;
}
