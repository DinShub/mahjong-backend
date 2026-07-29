import { describe, expect, it } from 'vitest';

import type { Action } from '@contracts/actions.js';

import { createDefaultRegistry } from './index.js';
import { InMemoryBotMetrics, NULL_BOT_METRICS } from './metrics.js';
import { BotRegistry, UnknownPolicyError } from './policy.js';
import type { PolicyFactory } from './policy.js';
import { BASELINE_POLICY_KEY } from './profiles.js';
import { ZERO_RNG } from './testkit.js';

const stubFactory: PolicyFactory = ({ level }) => ({
  key: 'stub',
  level,
  decide: (): Action => ({ type: 'pass' }),
});

describe('BotRegistry', () => {
  it('creates a registered policy with its level and params', () => {
    const seen: unknown[] = [];
    const registry = new BotRegistry().register('stub', (options) => {
      seen.push(options.params);
      return stubFactory(options);
    });

    const policy = registry.create('stub', { level: 'hard', params: { a: 1 }, rng: ZERO_RNG });
    expect(policy.level).toBe('hard');
    expect(seen).toEqual([{ a: 1 }]);
  });

  it('refuses to register the same key twice', () => {
    const registry = new BotRegistry().register('stub', stubFactory);
    expect(() => registry.register('stub', stubFactory)).toThrow(/already registered/);
  });

  it('throws a typed error for an unknown key', () => {
    expect(() => new BotRegistry().create('nope', { level: 'easy', rng: ZERO_RNG })).toThrow(
      UnknownPolicyError,
    );
  });

  it('reports what it holds', () => {
    const registry = new BotRegistry().register('b', stubFactory).register('a', stubFactory);
    expect(registry.keys()).toEqual(['a', 'b']);
    expect(registry.has('a')).toBe(true);
    expect(registry.has('c')).toBe(false);
  });
});

describe('createDefaultRegistry', () => {
  it('ships baseline_v1 and hands out a fresh registry each time', () => {
    const first = createDefaultRegistry();
    const second = createDefaultRegistry();
    expect(first.keys()).toEqual([BASELINE_POLICY_KEY]);
    expect(first).not.toBe(second);

    // No module-level mutable state (`docs/02-architecture.md` §6): registering into one registry
    // must not be visible in the next one a caller builds.
    first.register('extra', stubFactory);
    expect(second.has('extra')).toBe(false);
  });

  it('builds a working baseline policy', () => {
    const policy = createDefaultRegistry().create(BASELINE_POLICY_KEY, {
      level: 'normal',
      rng: ZERO_RNG,
    });
    expect(policy.key).toBe(BASELINE_POLICY_KEY);
    expect(policy.level).toBe('normal');
  });
});

describe('metrics', () => {
  it('accumulates decisions and fallbacks', () => {
    const metrics = new InMemoryBotMetrics();
    metrics.decision('p', 4);
    metrics.decision('p', 6);
    metrics.fallback('p', 'timeout');
    metrics.fallback('p', 'timeout');
    metrics.fallback('p', 'error');

    expect(metrics.decisions).toBe(2);
    expect(metrics.meanMs).toBe(5);
    expect(metrics.maxMs).toBe(6);
    expect(metrics.fallbackCount).toBe(3);
    expect(metrics.fallbacks.get('timeout')).toBe(2);
  });

  it('reports a mean of zero before anything is recorded', () => {
    expect(new InMemoryBotMetrics().meanMs).toBe(0);
  });

  it('has a sink that drops everything', () => {
    expect(() => {
      NULL_BOT_METRICS.decision('p', 1);
      NULL_BOT_METRICS.fallback('p', 'error');
    }).not.toThrow();
  });
});
