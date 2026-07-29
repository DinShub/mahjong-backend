/**
 * Where corpus logs come from, and which of them we are allowed to compare against.
 *
 * Spec: `docs/04-game-engine.md` §5 ("Conformance").
 *
 * Dev-only. Nothing under `test/corpus/` is ever imported by `src/`, and none of it ships.
 *
 * A Tenhou game id carries its own ruleset: `2026072812gm-00a9-0000-232d5f0e` has `00a9` = 169,
 * and the bits of that number say whether the table used red fives, open tanyao, three players and
 * so on. Filtering on the id rather than on the archive's Japanese label means the filter is exact
 * and needs no text parsing — and it is the same filter in the fetch script and in the test, so a
 * log can never be downloaded that the harness would then refuse.
 */

/**
 * Bits of the `gm-XXXX` lobby type.
 *
 * Deliberately expressed as "the rule is ON when the bit is CLEAR" for aka and kuitan, because
 * that is how Tenhou encodes them: the flag means *disabled*.
 */
export const GAME_TYPE = {
  /** Set for a real (non-demo) game. */
  pvp: 0x01,
  /** Set when red fives are **off**. */
  noAka: 0x02,
  /** Set when open tanyao is **off**. */
  noKuitan: 0x04,
  /** Set for a hanchan; clear for tonpuusen. */
  hanchan: 0x08,
  /** Set for three-player. */
  sanma: 0x10,
  /** Fast tables — shorter clocks only, no rule difference. */
  fast: 0x40,
} as const;

/** Lobby level: 0 general, 1 joukyuu, 2 tokujou, 3 houou. Encoded across bits 5 and 7. */
export function lobbyLevel(type: number): number {
  return ((type & 0x20) >> 5) | ((type & 0x80) >> 6);
}

export interface GameRules {
  sanma: boolean;
  hanchan: boolean;
  aka: boolean;
  kuitan: boolean;
  level: number;
}

export function decodeGameType(type: number): GameRules {
  return {
    sanma: (type & GAME_TYPE.sanma) !== 0,
    hanchan: (type & GAME_TYPE.hanchan) !== 0,
    aka: (type & GAME_TYPE.noAka) === 0,
    kuitan: (type & GAME_TYPE.noKuitan) === 0,
    level: lobbyLevel(type),
  };
}

/** `2026072812gm-00a9-0000-232d5f0e` → `0x00a9`, or `null` if the id is not a game id. */
export function gameTypeOfId(logId: string): number | null {
  const match = /gm-([0-9a-f]{4})-/i.exec(logId);
  if (match === null) return null;
  return Number.parseInt(match[1]!, 16);
}

/**
 * Is this table's ruleset the one the engine implements?
 *
 * Four players, red fives, open tanyao. Length is *not* filtered — the harness configures the
 * engine for tonpuusen or hanchan from this same flag, and both are worth replaying.
 *
 * Everything else Tenhou varies (lobby level, clock speed) is not a rule.
 */
export function isReplayable(logId: string): boolean {
  const type = gameTypeOfId(logId);
  if (type === null) return false;
  const rules = decodeGameType(type);
  return !rules.sanma && rules.aka && rules.kuitan;
}
