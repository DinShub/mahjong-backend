import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import type {
  Action,
  AgariResult,
  ClientAction,
  GameEvent,
  MeldWire,
  Placement,
  PlayerInfo,
  RuleConfig,
  Seat,
} from './actions.js';
import { STANDARD_RULES } from './actions.js';
import type {
  ChangePasswordRequest,
  LoginRequest,
  LogoutRequest,
  RefreshRequest,
  RegisterRequest,
  UpgradeRequest,
} from './auth.js';
import type {
  GameActionPayload,
  HandshakeAuth,
  ProtocolError,
  TableCreatePayload,
} from './protocol.js';
import type {
  GameHistoryPage,
  GameSummary,
  PlayerStatsView,
  ReplayHandIndex,
  ReplayLog,
} from './stats.js';
import type {
  changePasswordRequestSchema,
  loginRequestSchema,
  logoutRequestSchema,
  refreshRequestSchema,
  registerRequestSchema,
  upgradeRequestSchema,
  meldWireSchema,
  placementSchema,
  playerInfoSchema,
  promptSchema,
  protocolErrorSchema,
  seatSchema,
  tableCreatePayloadSchema,
} from './schemas.js';
import {
  CLIENT_EVENT_SCHEMAS,
  SCHEMA_REGISTRY,
  actionSchema,
  agariResultSchema,
  clientActionSchema,
  gameActionPayloadSchema,
  gameEventSchema,
  gameHistoryPageSchema,
  gameHistoryQuerySchema,
  gameSummarySchema,
  handshakeAuthSchema,
  playerStatsViewSchema,
  playerViewSchema,
  replayHandIndexSchema,
  replayLogSchema,
  ruleConfigSchema,
  tableJoinPayloadSchema,
  tableStateSchema,
} from './schemas.js';
import type { PlayerView, Prompt, TableState } from './views.js';

/**
 * Compile-time drift guard: every schema must infer exactly its declared interface. If a field is
 * added to one side only, `npm run typecheck` fails here rather than a client receiving a payload
 * its types say cannot exist.
 */
type Assert<T extends true> = T;
type MutuallyAssignable<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

export type _Seat = Assert<MutuallyAssignable<z.infer<typeof seatSchema>, Seat>>;
export type _Action = Assert<MutuallyAssignable<z.infer<typeof actionSchema>, Action>>;
export type _ClientAction = Assert<
  MutuallyAssignable<z.infer<typeof clientActionSchema>, ClientAction>
>;
export type _MeldWire = Assert<MutuallyAssignable<z.infer<typeof meldWireSchema>, MeldWire>>;
export type _RuleConfig = Assert<MutuallyAssignable<z.infer<typeof ruleConfigSchema>, RuleConfig>>;
export type _PlayerInfo = Assert<MutuallyAssignable<z.infer<typeof playerInfoSchema>, PlayerInfo>>;
export type _Prompt = Assert<MutuallyAssignable<z.infer<typeof promptSchema>, Prompt>>;
export type _AgariResult = Assert<
  MutuallyAssignable<z.infer<typeof agariResultSchema>, AgariResult>
>;
export type _Placement = Assert<MutuallyAssignable<z.infer<typeof placementSchema>, Placement>>;
export type _GameEvent = Assert<MutuallyAssignable<z.infer<typeof gameEventSchema>, GameEvent>>;
export type _PlayerView = Assert<MutuallyAssignable<z.infer<typeof playerViewSchema>, PlayerView>>;
export type _TableState = Assert<MutuallyAssignable<z.infer<typeof tableStateSchema>, TableState>>;
export type _Handshake = Assert<
  MutuallyAssignable<z.infer<typeof handshakeAuthSchema>, HandshakeAuth>
>;
export type _GameAction = Assert<
  MutuallyAssignable<z.infer<typeof gameActionPayloadSchema>, GameActionPayload>
>;
export type _TableCreate = Assert<
  MutuallyAssignable<z.infer<typeof tableCreatePayloadSchema>, TableCreatePayload>
>;
export type _ProtocolError = Assert<
  MutuallyAssignable<z.infer<typeof protocolErrorSchema>, ProtocolError>
>;
export type _Register = Assert<
  MutuallyAssignable<z.infer<typeof registerRequestSchema>, RegisterRequest>
>;
export type _Login = Assert<MutuallyAssignable<z.infer<typeof loginRequestSchema>, LoginRequest>>;
export type _Upgrade = Assert<
  MutuallyAssignable<z.infer<typeof upgradeRequestSchema>, UpgradeRequest>
>;
export type _Refresh = Assert<
  MutuallyAssignable<z.infer<typeof refreshRequestSchema>, RefreshRequest>
>;
export type _Logout = Assert<
  MutuallyAssignable<z.infer<typeof logoutRequestSchema>, LogoutRequest>
>;
export type _ChangePassword = Assert<
  MutuallyAssignable<z.infer<typeof changePasswordRequestSchema>, ChangePasswordRequest>
>;
export type _PlayerStatsView = Assert<
  MutuallyAssignable<z.infer<typeof playerStatsViewSchema>, PlayerStatsView>
>;
export type _GameSummary = Assert<
  MutuallyAssignable<z.infer<typeof gameSummarySchema>, GameSummary>
>;
export type _GameHistoryPage = Assert<
  MutuallyAssignable<z.infer<typeof gameHistoryPageSchema>, GameHistoryPage>
>;
export type _ReplayHandIndex = Assert<
  MutuallyAssignable<z.infer<typeof replayHandIndexSchema>, ReplayHandIndex>
>;
export type _ReplayLog = Assert<MutuallyAssignable<z.infer<typeof replayLogSchema>, ReplayLog>>;

const TABLE_ID = '65a1b2c3d4e5f60718293a4b';
const PROMPT_ID = '3f1c0a54-9d0e-4f5a-9c8e-2b7a1f0d6e34';

describe('actions', () => {
  it('accepts the documented action shapes', () => {
    const cases: Action[] = [
      { type: 'draw' },
      { type: 'discard', tile: '3p' },
      { type: 'discard', tile: '0m', riichi: true },
      { type: 'chi', tiles: ['4m', '6m'] },
      { type: 'pon', tiles: ['1z', '1z'] },
      { type: 'daiminkan' },
      { type: 'shouminkan', tile: '5s' },
      { type: 'ankan', kind: 33 },
      { type: 'tsumo' },
      { type: 'ron' },
      { type: 'kyuushu' },
      { type: 'pass' },
      { type: 'auto-discard' },
    ];
    for (const action of cases) {
      expect(actionSchema.parse(action)).toEqual(action);
    }
  });

  it('rejects server-only actions from clients', () => {
    expect(clientActionSchema.safeParse({ type: 'draw' }).success).toBe(false);
    expect(clientActionSchema.safeParse({ type: 'auto-discard' }).success).toBe(false);
    expect(clientActionSchema.safeParse({ type: 'pass' }).success).toBe(true);
  });

  it('rejects malformed tiles, extra keys and out-of-range kinds', () => {
    expect(actionSchema.safeParse({ type: 'discard', tile: '10m' }).success).toBe(false);
    expect(actionSchema.safeParse({ type: 'discard', tile: '3p', seat: 0 }).success).toBe(false);
    expect(actionSchema.safeParse({ type: 'ankan', kind: 34 }).success).toBe(false);
    expect(actionSchema.safeParse({ type: 'chi', tiles: ['4m'] }).success).toBe(false);
    expect(actionSchema.safeParse({ type: 'nope' }).success).toBe(false);
  });
});

describe('inbound payloads', () => {
  it('validates a game action end to end', () => {
    const payload: GameActionPayload = {
      tableId: TABLE_ID,
      promptId: PROMPT_ID,
      action: { type: 'discard', tile: '1z', riichi: false } satisfies ClientAction,
    };
    expect(gameActionPayloadSchema.parse(payload)).toEqual(payload);
  });

  it('rejects ids that are not the documented shapes', () => {
    expect(
      gameActionPayloadSchema.safeParse({
        tableId: 'nope',
        promptId: PROMPT_ID,
        action: { type: 'pass' },
      }).success,
    ).toBe(false);
    expect(
      gameActionPayloadSchema.safeParse({
        tableId: TABLE_ID,
        promptId: 'nope',
        action: { type: 'pass' },
      }).success,
    ).toBe(false);
  });

  it('requires exactly one of tableId / inviteCode when joining', () => {
    expect(tableJoinPayloadSchema.safeParse({ tableId: TABLE_ID }).success).toBe(true);
    expect(tableJoinPayloadSchema.safeParse({ inviteCode: 'AB12CD' }).success).toBe(true);
    expect(tableJoinPayloadSchema.safeParse({}).success).toBe(false);
    expect(
      tableJoinPayloadSchema.safeParse({ tableId: TABLE_ID, inviteCode: 'AB12CD' }).success,
    ).toBe(false);
  });

  it('covers every client→server event with a schema', () => {
    const events = Object.keys(CLIENT_EVENT_SCHEMAS);
    expect(events).toContain('game:action');
    expect(events).toHaveLength(12);
    for (const schema of Object.values(CLIENT_EVENT_SCHEMAS)) {
      expect(typeof schema.safeParse).toBe('function');
    }
  });
});

describe('handshake', () => {
  it('coerces the protocol version out of a query string', () => {
    const parsed: HandshakeAuth = handshakeAuthSchema.parse({ protocolVersion: '1', token: 'jwt' });
    expect(parsed.protocolVersion).toBe(1);
  });

  it('rejects a missing or non-numeric protocol version', () => {
    expect(handshakeAuthSchema.safeParse({}).success).toBe(false);
    expect(handshakeAuthSchema.safeParse({ protocolVersion: 'v1' }).success).toBe(false);
    expect(handshakeAuthSchema.safeParse({ protocolVersion: ['1', '2'] }).success).toBe(false);
  });
});

describe('rules', () => {
  it('validates the standard profile', () => {
    expect(ruleConfigSchema.parse(STANDARD_RULES)).toEqual(STANDARD_RULES);
  });

  it('holds the v1 defaults from docs/01-ruleset.md §13', () => {
    expect(STANDARD_RULES.startingPoints).toBe(25_000);
    expect(STANDARD_RULES.returnPoints).toBe(30_000);
    expect(STANDARD_RULES.uma).toEqual([15, 5, -5, -15]);
    expect(STANDARD_RULES.kuitan).toBe(true);
    expect(STANDARD_RULES.kuikae).toBe(false);
    expect(STANDARD_RULES.doubleYakuman).toBe(false);
    expect(STANDARD_RULES.kiriageMangan).toBe(false);
    expect(STANDARD_RULES.chankanOnAnkan).toBe(false);
    expect(STANDARD_RULES.renhou).toBe('none');
  });
});

describe('events', () => {
  it('validates a hand-start with redacted opponent hands', () => {
    const event: GameEvent = {
      t: 'hand-start',
      handIndex: 0,
      round: 0,
      kyoku: 1,
      honba: 0,
      riichiSticks: 0,
      dealer: 0,
      scores: [25_000, 25_000, 25_000, 25_000],
      hands: [['1m', '2m', '3m'], null, null, null],
      doraIndicator: '7z',
    };
    expect(gameEventSchema.parse(event)).toEqual(event);
  });

  it('allows at most two winners on one discard', () => {
    const winner: AgariResult = {
      seat: 1,
      from: 0,
      hand: ['1m'],
      melds: [],
      winningTile: '1m',
      yaku: [{ name: 'riichi', han: 1 }],
      yakuman: [],
      dora: 0,
      uraDora: 0,
      redDora: 0,
      han: 1,
      fu: 40,
      points: 1300,
      scoreDeltas: [-1300, 1300, 0, 0],
      limitName: null,
    };
    const base = {
      t: 'agari' as const,
      scores: [23_700, 26_300, 25_000, 25_000],
      scoreDeltas: [-1300, 1300, 0, 0],
    };
    expect(gameEventSchema.safeParse({ ...base, winners: [winner] }).success).toBe(true);
    expect(
      gameEventSchema.safeParse({ ...base, winners: [winner, { ...winner, seat: 2 }] }).success,
    ).toBe(true);
    expect(
      gameEventSchema.safeParse({
        ...base,
        winners: [winner, { ...winner, seat: 2 }, { ...winner, seat: 3 }],
      }).success,
    ).toBe(false);
  });

  it('rejects an unknown yaku id', () => {
    expect(agariResultSchema.safeParse({ yaku: [{ name: 'super_riichi', han: 1 }] }).success).toBe(
      false,
    );
  });
});

describe('views', () => {
  it('accepts a spectator view with no concealed hands', () => {
    const seats: PlayerView['players'] = ([0, 1, 2, 3] as Seat[]).map((seat) => ({
      seat,
      player: {
        userId: null,
        displayName: `bot ${seat}`,
        avatarId: 'a1',
        isBot: true,
        botLevel: 'normal',
      },
      handSize: 13,
      hand: null,
      drawn: null,
      melds: [],
      discards: [],
      riichi: null,
      isTenpaiRevealed: false,
      connection: 'bot',
      clockBank: 20,
    }));

    const view: PlayerView = {
      seq: 1,
      tableId: TABLE_ID,
      config: STANDARD_RULES,
      round: 0,
      kyoku: 1,
      honba: 0,
      riichiSticks: 0,
      dealer: 0,
      mySeat: null,
      scores: [25_000, 25_000, 25_000, 25_000],
      wallRemaining: 70,
      doraIndicators: ['3s'],
      players: seats,
      phase: 'awaiting-discard',
      turn: 0,
      pendingPrompt: null,
      lastEventSeq: 1,
      myWaits: null,
    };
    expect(playerViewSchema.parse(view)).toEqual(view);
  });

  it('rejects a view with the wrong number of seats', () => {
    expect(playerViewSchema.safeParse({ players: [] }).success).toBe(false);
  });

  it('validates a pre-game table state', () => {
    const table: TableState = {
      tableId: TABLE_ID,
      status: 'waiting',
      hostUserId: '65a1b2c3d4e5f60718293a4c',
      config: STANDARD_RULES,
      length: 'hanchan',
      isPrivate: true,
      inviteCode: 'AB12CD',
      seats: ([0, 1, 2, 3] as Seat[]).map((seat) => ({
        seat,
        config: { fill: 'open' },
        player: null,
        ready: false,
        connection: 'disconnected',
      })),
      gameId: null,
    };
    expect(tableStateSchema.parse(table)).toEqual(table);
  });
});

describe('stats, history and replay', () => {
  it('accepts a stats document with a sparse yaku map', () => {
    const stats: PlayerStatsView = {
      userId: '65a1b2c3d4e5f60718293a4b',
      games: 3,
      hanchan: 2,
      tonpuusen: 1,
      placements: [1, 1, 1, 0],
      avgPlacement: 2,
      totalNetScore: 4.5,
      busts: 0,
      hands: 24,
      wins: 5,
      winRate: 5 / 24,
      dealIns: 3,
      dealInRate: 0.125,
      tsumoWins: 2,
      riichiDeclared: 7,
      riichiRate: 7 / 24,
      riichiWinRate: 3 / 7,
      callRate: 0.25,
      tenpaiAtDraw: 2,
      drawsPlayed: 4,
      avgWinPoints: 5200,
      avgDealInPoints: 4800,
      avgWinTurn: 11,
      yakuCounts: { riichi: 7, tanyao: 2 },
      yakumanCount: 0,
      updatedAt: '2026-07-31T10:00:00.000Z',
    };
    expect(playerStatsViewSchema.parse(stats)).toEqual(stats);
  });

  it('accepts an in-progress game summary with no result yet', () => {
    const summary: GameSummary = {
      gameId: TABLE_ID,
      status: 'in_progress',
      length: 'hanchan',
      isPrivate: false,
      hands: 2,
      players: [
        {
          seat: 0,
          userId: '65a1b2c3d4e5f60718293a4c',
          displayName: 'Player',
          avatarId: 'a1',
          isBot: false,
          botLevel: null,
          finalScore: null,
          placement: null,
          netScore: null,
        },
      ],
      seat: 0,
      seedHash: 'a'.repeat(64),
      seed: null,
      startedAt: '2026-07-31T10:00:00.000Z',
      endedAt: null,
      durationMs: null,
    };
    expect(gameSummarySchema.parse(summary)).toEqual(summary);
  });

  it('accepts an empty history page', () => {
    const page: GameHistoryPage = { games: [], nextCursor: null, total: 0 };
    expect(gameHistoryPageSchema.parse(page)).toEqual(page);
  });

  it('coerces the history query string', () => {
    expect(gameHistoryQuerySchema.parse({ limit: '10' })).toEqual({ limit: 10 });
    expect(gameHistoryQuerySchema.parse({})).toEqual({});
    expect(gameHistoryQuerySchema.safeParse({ limit: '0' }).success).toBe(false);
    expect(gameHistoryQuerySchema.safeParse({ limit: '500' }).success).toBe(false);
    expect(gameHistoryQuerySchema.safeParse({ cursor: 'nope' }).success).toBe(false);
  });

  it('indexes a hand by its slice of the event array', () => {
    const hand: ReplayHandIndex = {
      index: 0,
      round: 0,
      kyoku: 1,
      honba: 0,
      dealer: 0,
      result: 'tsumo',
      startEvent: 1,
      endEvent: 42,
      scoreDeltas: [4000, -1300, -1300, -1300],
      scoresAfter: [29_000, 23_700, 23_700, 23_700],
      winners: [{ seat: 0, han: 3, fu: 30, points: 3900, yaku: ['riichi', 'menzen_tsumo'] }],
    };
    expect(replayHandIndexSchema.parse(hand)).toEqual(hand);
  });

  it('requires a replay log to carry the seed the game committed to', () => {
    const log: Omit<ReplayLog, 'seed'> = {
      gameId: TABLE_ID,
      config: STANDARD_RULES,
      length: 'hanchan',
      players: ([0, 1, 2, 3] as Seat[]).map((seat) => ({
        userId: null,
        displayName: `Bot ${String(seat)}`,
        avatarId: 'bot',
        isBot: true,
        botLevel: 'normal' as const,
      })),
      userIds: [null, null, null, null],
      seedHash: 'a'.repeat(64),
      placements: ([0, 1, 2, 3] as Seat[]).map((seat) => ({
        seat,
        place: (seat + 1) as 1 | 2 | 3 | 4,
        finalScore: 25_000,
        netScore: 0,
      })),
      hands: [],
      events: [],
      startedAt: '2026-07-31T10:00:00.000Z',
      endedAt: '2026-07-31T10:40:00.000Z',
    };
    expect(replayLogSchema.safeParse(log).success).toBe(false);
    expect(replayLogSchema.safeParse({ ...log, seed: 'deadbeef' }).success).toBe(true);
  });
});

describe('JSON Schema emission', () => {
  it('converts every registered schema', () => {
    for (const [name, schema] of Object.entries(SCHEMA_REGISTRY)) {
      const json = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' });
      expect(json, name).toBeTypeOf('object');
    }
  });

  it('registers the wire types the frontend needs', () => {
    for (const name of ['TileStr', 'Action', 'GameEvent', 'PlayerView', 'Prompt', 'TableState']) {
      expect(Object.keys(SCHEMA_REGISTRY)).toContain(name);
    }
  });
});
