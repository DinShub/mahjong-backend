import { describe, expect, it } from 'vitest';

import { BOT_PROFILES, botPlayerInfoFor, profileByKey, profileForLevel } from './profiles.js';

describe('botProfiles', () => {
  it('seeds one enabled profile per level', () => {
    expect(BOT_PROFILES).toHaveLength(3);
    for (const level of ['easy', 'normal', 'hard'] as const) {
      const profile = profileForLevel(level);
      expect(profile.level).toBe(level);
      expect(profile.enabled).toBe(true);
      expect(profile.policy).toBe('baseline_v1');
    }
  });

  it('has unique keys, as the collection’s index requires', () => {
    const keys = new Set(BOT_PROFILES.map((profile) => profile.key));
    expect(keys.size).toBe(BOT_PROFILES.length);
  });

  it('looks a profile up by key', () => {
    expect(profileByKey('baseline_v1_hard')?.level).toBe('hard');
    expect(profileByKey('nope')).toBeUndefined();
  });

  it('refuses to seat a level with no enabled profile', () => {
    const disabled = BOT_PROFILES.map((profile) => ({ ...profile, enabled: false }));
    expect(() => profileForLevel('normal', disabled)).toThrow(RangeError);
  });

  it('never disguises a bot as a human', () => {
    // `docs/10-bots.md` §5. The UI needs `isBot` and the level to label the seat; a bot with a
    // `userId` would also break every "games with a bot seat do not affect rating" query.
    for (const seat of [0, 1, 2, 3] as const) {
      const info = botPlayerInfoFor(profileForLevel('easy'), seat);
      expect(info.isBot).toBe(true);
      expect(info.userId).toBeNull();
      expect(info.botLevel).toBe('easy');
      expect(info.displayName).toContain('Bot');
    }
  });

  it('numbers bot seats so a table of four reads as four players', () => {
    const names = [0, 1, 2, 3].map(
      (seat) => botPlayerInfoFor(profileForLevel('normal'), seat as 0 | 1 | 2 | 3).displayName,
    );
    expect(new Set(names).size).toBe(4);
  });
});
