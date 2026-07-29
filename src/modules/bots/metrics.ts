/**
 * What a bot seat reports about itself.
 *
 * Spec: `docs/06-backend.md` §5 (`mahjong_bot_decision_ms`); `docs/10-bots.md` §2.
 *
 * A sink interface rather than a prom-client dependency: `infra/metrics` arrives with M6, the soak
 * harness wants the same numbers as counters it can assert on, and a policy that silently falls
 * back on every third decision must be visible in both. The M6 exporter implements this interface;
 * nothing else changes.
 */

/** Why a seat could not use its policy's answer. */
export type FallbackReason =
  /** The policy did not answer within `deadlineMs`. */
  | 'timeout'
  /** `decide` threw or rejected. */
  | 'error'
  /** The answer was not one of the offered options. */
  | 'illegal';

export interface BotMetrics {
  /** One completed policy decision — `mahjong_bot_decision_ms`. */
  decision(policyKey: string, durationMs: number): void;
  /** One decision the table had to answer for. Always paired with a log line at the call site. */
  fallback(policyKey: string, reason: FallbackReason): void;
}

/** A sink that drops everything. Frozen, so it cannot become mutable global state by accident. */
export const NULL_BOT_METRICS: BotMetrics = Object.freeze({
  decision(): void {
    /* no-op */
  },
  fallback(): void {
    /* no-op */
  },
});

/**
 * Counters in memory — what the soak asserts on.
 *
 * A soak that reports "10 000 hanchans, no crashes" while a policy timed out on a third of its
 * decisions has proved nothing about the policy, so the harness fails on any fallback at all.
 */
export class InMemoryBotMetrics implements BotMetrics {
  decisions = 0;
  totalMs = 0;
  maxMs = 0;
  readonly fallbacks = new Map<FallbackReason, number>();

  decision(_policyKey: string, durationMs: number): void {
    this.decisions++;
    this.totalMs += durationMs;
    if (durationMs > this.maxMs) this.maxMs = durationMs;
  }

  fallback(_policyKey: string, reason: FallbackReason): void {
    this.fallbacks.set(reason, (this.fallbacks.get(reason) ?? 0) + 1);
  }

  get fallbackCount(): number {
    let total = 0;
    for (const count of this.fallbacks.values()) total += count;
    return total;
  }

  get meanMs(): number {
    return this.decisions === 0 ? 0 : this.totalMs / this.decisions;
  }
}
