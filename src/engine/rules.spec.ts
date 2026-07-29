import { describe, expect, it } from 'vitest';

import { STANDARD_RULES } from '@contracts/actions.js';
import { YAOCHUU_KINDS, kindOf, tileIdToStr } from '@contracts/tiles.js';
import type { GameEvent, Seat } from '@contracts/actions.js';
import type { TileId } from '@contracts/tiles.js';

import { applyAction, closeWindowOnTimeout, finalPlacements } from './apply.js';
import { hasNagashi, legalActions } from './legal.js';
import { newPlayerHand } from './state.js';
import type { EngineAction, GameState } from './state.js';
import {
  find,
  passAll,
  playTurn,
  runHand,
  stackedGame,
  stackedGameFrom,
  tiles,
} from './testkit.js';

const DEALER: Seat = 0;

function types(state: GameState, seat: Seat): string[] {
  return [...new Set(legalActions(state, seat).map((a) => a.type))].sort();
}

function riichiDeclaration(state: GameState, seat: Seat): EngineAction {
  const hand = state.hands[seat];
  const declaration = legalActions(state, seat).find(
    (action) => action.type === 'discard' && action.riichi === true && action.tile === hand.drawn,
  );
  if (declaration === undefined) throw new Error(`Seat ${String(seat)} cannot declare riichi`);
  return declaration;
}

describe('kan dora timing', () => {
  it('flips an ankan’s dora immediately, before the replacement draw', () => {
    const state = stackedGameFrom({ hands: ['1111m123456789p'], draws: '1z' });
    applyAction(state, DEALER, { type: 'draw' });
    expect(state.wall.doraRevealed).toBe(1);

    const ankan = find(legalActions(state, DEALER), 'ankan')!;
    const events = applyAction(state, DEALER, ankan);

    expect(state.wall.doraRevealed).toBe(2);
    const order = events.map((event) => event.t);
    expect(order.indexOf('dora-revealed')).toBeLessThan(order.lastIndexOf('draw'));
  });

  it('holds a daiminkan’s dora back until the caller discards', () => {
    const state = stackedGameFrom({ hands: [undefined, '333m9m19p19s12345z'], draws: '3m' });
    applyAction(state, DEALER, { type: 'draw' });
    applyAction(state, DEALER, { type: 'auto-discard' });

    applyAction(state, 1, find(legalActions(state, 1), 'daiminkan')!);
    // The replacement tile has been drawn, but the new dora is still face down.
    expect(state.wall.doraRevealed).toBe(1);
    expect(state.phase).toBe('awaiting-discard');

    const events = applyAction(state, 1, { type: 'auto-discard' });
    expect(state.wall.doraRevealed).toBe(2);
    expect(events.map((event) => event.t)).toContain('dora-revealed');
  });

  it('pays both indicators when a second kan comes before the discard', () => {
    // A daiminkan's dora waits for the caller's discard — but the caller may kan again off the
    // replacement tile first, and then both are owed. Found by the conformance corpus, where the
    // debt was a boolean and the first kan's indicator was silently dropped.
    const state = stackedGameFrom({
      hands: [undefined, '333m111p123s456s7z'],
      draws: '3m',
      rinshan: '1p',
    });
    applyAction(state, DEALER, { type: 'draw' });
    applyAction(state, DEALER, { type: 'auto-discard' });

    applyAction(state, 1, find(legalActions(state, 1), 'daiminkan')!);
    expect(state.wall.doraRevealed).toBe(1);

    // The replacement tile was the fourth 1p, so seat 1 kans again without discarding.
    applyAction(state, 1, find(legalActions(state, 1), 'ankan')!);
    expect(state.wall.doraRevealed).toBe(3);
  });
});

describe('chankan', () => {
  /**
   * Seat 2 pons a 3m, and later draws the fourth to add to it. Seat 1 reaches tenpai on 3m in the
   * meantime — they could not have ronned the earlier discard, so they are not furiten — and robs
   * the added tile.
   */
  function chankanSetup(): GameState {
    const state = stackedGameFrom({
      hands: [undefined, '45m234p567p234s9s9p', '33m19p19s1234567z'],
      draws: '3m 1z 2z 9s 3m',
    });
    // 1. Dealer draws the 3m and throws it; seat 2 pons.
    applyAction(state, DEALER, { type: 'draw' });
    applyAction(state, DEALER, { type: 'auto-discard' });
    applyAction(state, 1, { type: 'pass' });
    applyAction(state, 2, find(legalActions(state, 2), 'pon')!);
    // 2. Seat 2 discards, then seats 3 and 0 play a plain turn each.
    applyAction(state, 2, { type: 'auto-discard' });
    passAll(state);
    playTurn(state);
    playTurn(state);
    // 3. Seat 1 draws the 9s and throws the 9p, reaching tenpai on 3m/6m.
    applyAction(state, 1, { type: 'draw' });
    const throw9p = legalActions(state, 1).find(
      (action): action is Extract<EngineAction, { type: 'discard' }> =>
        action.type === 'discard' && kindOf(action.tile) === 17 /* 9p */,
    )!;
    applyAction(state, 1, throw9p);
    passAll(state);
    // 4. Seat 2 draws the fourth 3m and adds it to the pon.
    applyAction(state, 2, { type: 'draw' });
    return state;
  }

  it('opens a window on a shouminkan and lets the waiting seat rob it', () => {
    const state = chankanSetup();
    const shouminkan = find(legalActions(state, 2), 'shouminkan')!;
    applyAction(state, 2, shouminkan);

    expect(state.phase).toBe('awaiting-chankan');
    expect(types(state, 1)).toContain('ron');

    const events = applyAction(state, 1, { type: 'ron' });
    const agari = events.find((event) => event.t === 'agari');
    expect(agari).toBeDefined();
    expect(state.outcome).toMatchObject({ kind: 'agari' });
    if (agari?.t === 'agari') {
      expect(agari.winners[0]?.yaku.map((y) => y.name)).toContain('chankan');
    }
  });

  it('continues to the replacement draw when nobody robs', () => {
    const state = chankanSetup();
    applyAction(state, 2, find(legalActions(state, 2), 'shouminkan')!);
    applyAction(state, 1, { type: 'pass' });
    expect(state.phase).toBe('awaiting-discard');
    expect(state.turn).toBe(2);
    expect(state.lastDrawWasRinshan).toBe(true);
  });

  it('does not open on an ankan — kokushi cannot rob one either', () => {
    const state = stackedGameFrom({
      hands: ['1111m123456789p', '23m456p789p234s99s'],
      draws: '1z',
    });
    applyAction(state, DEALER, { type: 'draw' });
    applyAction(state, DEALER, find(legalActions(state, DEALER), 'ankan')!);
    expect(state.phase).toBe('awaiting-discard');
    expect(legalActions(state, 1)).toEqual([]);
  });
});

describe('multiple ron', () => {
  const PINFU_1 = '45m123p789p123s99s';
  const PINFU_2 = '45m234p567p234s88s';
  const PINFU_3 = '45m345p678p345s77s';

  it('pays both winners in full and head-bumps the extras', () => {
    const state = stackedGameFrom({ hands: [undefined, PINFU_1, PINFU_2], draws: '3m' });
    state.honba = 2;
    state.riichiSticks = 1;
    state.scores = [24_000, 25_000, 25_000, 25_000];

    applyAction(state, DEALER, { type: 'draw' });
    applyAction(state, DEALER, { type: 'auto-discard' });
    expect(types(state, 1)).toContain('ron');
    expect(types(state, 2)).toContain('ron');

    applyAction(state, 1, { type: 'ron' });
    const events = applyAction(state, 2, { type: 'ron' });
    const agari = events.find(
      (event): event is Extract<GameEvent, { t: 'agari' }> => event.t === 'agari',
    )!;

    expect(agari.winners).toHaveLength(2);
    // Seat 1 is pinfu alone (1 han 30 fu, 1000); seat 2 is all simples too, so pinfu + tanyao
    // (2 han 30 fu, 2000). Both are paid in full. Seat 1 sits nearer the discarder, so the 600 of
    // honba and the 1000-point stick head-bump to them.
    expect(agari.scoreDeltas).toEqual([-3600, 2600, 2000, 0]);
    expect(state.riichiSticks).toBe(0);
  });

  it('aborts the hand when three players ron the same discard', () => {
    const state = stackedGameFrom({ hands: [undefined, PINFU_1, PINFU_2, PINFU_3], draws: '3m' });
    applyAction(state, DEALER, { type: 'draw' });
    applyAction(state, DEALER, { type: 'auto-discard' });

    applyAction(state, 1, { type: 'ron' });
    applyAction(state, 2, { type: 'ron' });
    const events = applyAction(state, 3, { type: 'ron' });

    expect(state.outcome).toMatchObject({ kind: 'ryuukyoku', reason: 'sanchahou' });
    expect(events.find((event) => event.t === 'ryuukyoku')).toBeDefined();
    expect(state.honba).toBe(1);
  });

  it('closes the window early once every ron-capable seat has answered', () => {
    // Seat 1 can ron; seat 2 can only pon. The pon never gets to matter, so the window resolves
    // without waiting for seat 2 to say anything.
    const state = stackedGameFrom({
      hands: [undefined, PINFU_1, '33m19p19s1234567z'],
      draws: '3m',
    });
    applyAction(state, DEALER, { type: 'draw' });
    applyAction(state, DEALER, { type: 'auto-discard' });
    expect(types(state, 2)).toContain('pon');

    applyAction(state, 1, { type: 'ron' });
    expect(state.outcome).toMatchObject({ kind: 'agari' });
  });
});

describe('abortive draws', () => {
  it('suufon renda — four identical wind first discards', () => {
    const state = stackedGameFrom({ draws: '1z 1z 1z 1z' });
    for (let i = 0; i < 4; i++) playTurn(state);
    expect(state.outcome).toMatchObject({ kind: 'ryuukyoku', reason: 'suufon_renda' });
    expect(state.honba).toBe(1);
  });

  it('does not abort when the four winds differ', () => {
    const state = stackedGameFrom({ draws: '1z 2z 3z 4z' });
    for (let i = 0; i < 4; i++) playTurn(state);
    expect(state.outcome).toBeNull();
  });

  it('suucha riichi — the fourth declaration survives its discard', () => {
    const state = stackedGameFrom({
      hands: [
        '234m567m234p567p2s',
        '345m678m345p678p3s',
        '456m789m456p789p4s',
        '123m234m123p234p5s',
      ],
      draws: '1z 2z 3z 4z',
    });
    for (let seat = 0; seat < 4; seat++) {
      applyAction(state, seat as Seat, { type: 'draw' });
      applyAction(state, seat as Seat, riichiDeclaration(state, seat as Seat));
      passAll(state);
    }
    expect(state.outcome).toMatchObject({ kind: 'ryuukyoku', reason: 'suucha_riichi' });
    // The sticks stay on the table for the next hand.
    expect(state.riichiSticks).toBe(4);
    expect(state.scores).toEqual([24_000, 24_000, 24_000, 24_000]);
  });

  it('suukaikan — a fourth kan spread across the table', () => {
    const state = stackedGameFrom({ hands: ['1111m123456789p'], draws: '1z' });
    // Seat 1 has already declared three kans this hand.
    state.kanCount = 3;
    state.kansBySeat = [0, 3, 0, 0];
    state.wall.rinshanDrawn = 3;
    state.wall.liveEnd -= 3;
    state.wall.doraRevealed = 4;

    applyAction(state, DEALER, { type: 'draw' });
    applyAction(state, DEALER, find(legalActions(state, DEALER), 'ankan')!);
    expect(state.kanCount).toBe(4);
    expect(state.outcome).toBeNull();

    applyAction(state, DEALER, { type: 'auto-discard' });
    passAll(state);
    expect(state.outcome).toMatchObject({ kind: 'ryuukyoku', reason: 'suukaikan' });
  });

  it('exempts four kans belonging to one player', () => {
    const state = stackedGameFrom({ hands: ['1111m123456789p'], draws: '1z' });
    state.kanCount = 3;
    state.kansBySeat = [3, 0, 0, 0];
    state.wall.rinshanDrawn = 3;
    state.wall.liveEnd -= 3;
    state.wall.doraRevealed = 4;

    applyAction(state, DEALER, { type: 'draw' });
    applyAction(state, DEALER, find(legalActions(state, DEALER), 'ankan')!);
    applyAction(state, DEALER, { type: 'auto-discard' });
    passAll(state);
    expect(state.outcome).toBeNull();
  });
});

describe('the exhaustive draw', () => {
  const NOTEN = [
    '147m258p369s1234z',
    '147m258p369s4567z',
    '258m369p147s1122z',
    '369m147p258s3456z',
  ];
  const TENPAI = [
    '234m567m234p567p2s',
    '345m678m345p678p3s',
    '456m789m456p789p4s',
    '123m234m123p234p5s',
  ];

  /** Tsumogiri never changes a hand, so a hand dealt tenpai is still tenpai at the wall's end. */
  function drawTo(hands: (string | undefined)[]): GameState {
    const state = stackedGameFrom({ hands });
    runHand(state);
    return state;
  }

  it('pays 3000 from the pool when one player is tenpai', () => {
    const state = drawTo([TENPAI[0], NOTEN[0], NOTEN[1], NOTEN[2]]);
    expect(state.outcome).toMatchObject({ kind: 'ryuukyoku', reason: 'exhaustive' });
    if (state.outcome?.kind !== 'ryuukyoku') throw new Error('expected a draw');
    expect(state.outcome.tenpai).toEqual([true, false, false, false]);
    expect(state.outcome.scoreDeltas).toEqual([3000, -1000, -1000, -1000]);
  });

  it('splits 1500 each way when two are tenpai', () => {
    const state = drawTo([TENPAI[0], TENPAI[1], NOTEN[0], NOTEN[1]]);
    if (state.outcome?.kind !== 'ryuukyoku') throw new Error('expected a draw');
    expect(state.outcome.scoreDeltas).toEqual([1500, 1500, -1500, -1500]);
  });

  it('takes 3000 from the single noten player when three are tenpai', () => {
    const state = drawTo([TENPAI[0], TENPAI[1], TENPAI[2], NOTEN[0]]);
    if (state.outcome?.kind !== 'ryuukyoku') throw new Error('expected a draw');
    expect(state.outcome.scoreDeltas).toEqual([1000, 1000, 1000, -3000]);
  });

  it('moves nothing when everyone or nobody is tenpai', () => {
    const all = drawTo(TENPAI);
    if (all.outcome?.kind !== 'ryuukyoku') throw new Error('expected a draw');
    expect(all.outcome.scoreDeltas).toEqual([0, 0, 0, 0]);

    const none = drawTo(NOTEN);
    if (none.outcome?.kind !== 'ryuukyoku') throw new Error('expected a draw');
    expect(none.outcome.tenpai).toEqual([false, false, false, false]);
    expect(none.outcome.scoreDeltas).toEqual([0, 0, 0, 0]);
  });

  it('keeps the deal when the dealer is tenpai and passes it otherwise', () => {
    const kept = drawTo([TENPAI[0], NOTEN[0], NOTEN[1], NOTEN[2]]);
    expect(kept.dealerSeat).toBe(DEALER);
    expect(kept.honba).toBe(1);

    const passed = drawTo([NOTEN[0], TENPAI[0], NOTEN[1], NOTEN[2]]);
    expect(passed.dealerSeat).toBe(1);
    // The deal moves on, but a draw still counts a honba — only a non-dealer *win* clears it.
    expect(passed.honba).toBe(1);
  });
});

describe('nagashi mangan', () => {
  /** Give one seat a whole hand's worth of terminal and honour draws, and let them tsumogiri. */
  function nagashiWall(seat: 0 | 1): GameState {
    const yaochuu: TileId[] = YAOCHUU_KINDS.flatMap((kind) =>
      [0, 1, 2, 3].map((c) => kind * 4 + c),
    );
    const draws: TileId[] = [];
    // Draw i goes to seat i % 4, so this seat's draws are the ones congruent to its offset.
    for (let i = seat; i < 70; i += 4) draws[i] = yaochuu.shift()!;
    return stackedGame({ draws });
  }

  it('pays as a mangan tsumo and replaces the tenpai payments', () => {
    const state = nagashiWall(1);
    runHand(state);

    if (state.outcome?.kind !== 'ryuukyoku') throw new Error('expected a draw');
    expect(state.outcome.reason).toBe('exhaustive');
    expect(state.outcome.nagashi).toEqual([1]);
    // Non-dealer nagashi: 4000 from the dealer, 2000 from each of the others.
    expect(state.outcome.scoreDeltas).toEqual([-4000, 8000, -2000, -2000]);
  });

  it('pays 4000 all when the dealer scores it', () => {
    const state = nagashiWall(0);
    runHand(state);
    if (state.outcome?.kind !== 'ryuukyoku') throw new Error('expected a draw');
    expect(state.outcome.nagashi).toEqual([0]);
    expect(state.outcome.scoreDeltas).toEqual([12_000, -4000, -4000, -4000]);
  });

  it('is lost the moment one of those discards is called', () => {
    const clean = { tsumogiri: true, riichiDeclaration: false, calledBy: null } as const;
    const yaochuu = tiles('19m19p1z');
    expect(
      hasNagashi({ ...newPlayerHand(), discards: yaochuu.map((tile) => ({ tile, ...clean })) }),
    ).toBe(true);
    // One tile taken by seat 2 is enough to lose it, even though every discard is still a terminal.
    expect(
      hasNagashi({
        ...newPlayerHand(),
        discards: yaochuu.map((tile, index) => ({
          tile,
          ...clean,
          calledBy: index === 1 ? 2 : null,
        })),
      }),
    ).toBe(false);
  });

  it('is lost when any discard is a simple', () => {
    const clean = { tsumogiri: true, riichiDeclaration: false, calledBy: null } as const;
    const mixed = tiles('19m5p1z');
    expect(
      hasNagashi({ ...newPlayerHand(), discards: mixed.map((tile) => ({ tile, ...clean })) }),
    ).toBe(false);
  });
});

describe('ippatsu', () => {
  it('is cancelled by any call', () => {
    const state = stackedGameFrom({
      hands: ['234m567m234p567p2s', undefined, '99s19m19p1234567z'],
      draws: '9s',
    });
    applyAction(state, DEALER, { type: 'draw' });
    applyAction(state, DEALER, riichiDeclaration(state, DEALER));
    // Seat 2 pons the declaring discard, which both accepts the riichi and kills its ippatsu.
    applyAction(state, 2, find(legalActions(state, 2), 'pon')!);

    expect(state.hands[DEALER].riichi).not.toBeNull();
    expect(state.hands[DEALER].riichi?.ippatsuLive).toBe(false);
  });

  it('is cancelled by a kan out of a hand, not just by a call on a discard', () => {
    // "Any call" includes an ankan, which the engine used to exempt — quietly paying an extra han
    // on every riichi hand that kanned inside its ippatsu turn. The conformance corpus found it.
    const state = stackedGameFrom({
      hands: ['234m567m234p567p2s', '1111z234p567p234s'],
      draws: '9s 3z',
    });
    applyAction(state, DEALER, { type: 'draw' });
    applyAction(state, DEALER, riichiDeclaration(state, DEALER));
    passAll(state);
    expect(state.hands[DEALER].riichi?.ippatsuLive).toBe(true);

    applyAction(state, 1, { type: 'draw' });
    applyAction(state, 1, find(legalActions(state, 1), 'ankan')!);
    expect(state.hands[DEALER].riichi?.ippatsuLive).toBe(false);
  });

  it('survives an uninterrupted go-around', () => {
    const state = stackedGameFrom({ hands: ['234m567m234p567p2s'], draws: '9s' });
    applyAction(state, DEALER, { type: 'draw' });
    applyAction(state, DEALER, riichiDeclaration(state, DEALER));
    passAll(state);
    expect(state.hands[DEALER].riichi?.ippatsuLive).toBe(true);

    for (let i = 0; i < 3; i++) playTurn(state);
    expect(state.hands[DEALER].riichi?.ippatsuLive).toBe(true);
  });

  it('expires when the declarer discards again', () => {
    const state = stackedGameFrom({ hands: ['234m567m234p567p2s'], draws: '9s' });
    applyAction(state, DEALER, { type: 'draw' });
    applyAction(state, DEALER, riichiDeclaration(state, DEALER));
    passAll(state);
    for (let i = 0; i < 3; i++) playTurn(state);
    playTurn(state);
    expect(state.hands[DEALER].riichi?.ippatsuLive).toBe(false);
  });
});

describe('ankan during riichi', () => {
  it('is allowed when it leaves the wait untouched', () => {
    // 111m 234m 567m 234p + 5p tanki. Kanning the 1m changes nothing about the wait.
    // Draws 0…3 are one per seat, so the dealer's second draw is the fifth entry.
    const state = stackedGameFrom({ hands: ['111m234m567m234p5p'], draws: '1z 2z 3z 4z 1m' });
    applyAction(state, DEALER, { type: 'draw' });
    applyAction(state, DEALER, riichiDeclaration(state, DEALER));
    passAll(state);
    for (let i = 0; i < 3; i++) playTurn(state);

    applyAction(state, DEALER, { type: 'draw' });
    expect(tileIdToStr(state.hands[DEALER].drawn!)).toBe('1m');
    expect(types(state, DEALER)).toContain('ankan');
  });

  it('is refused when it would change the wait', () => {
    // 23444m 234p 567p 88s waits on 4m/8s by shanpon; kanning the 4m turns it into a 1m/4m ryanmen.
    const state = stackedGameFrom({ hands: ['23444m234p567p88s'], draws: '4m' });
    applyAction(state, DEALER, { type: 'draw' });
    state.hands[DEALER].riichi = { declaredOnTurn: 0, isDouble: false, ippatsuLive: false };
    expect(types(state, DEALER)).not.toContain('ankan');
  });

  it('is refused for a tile that was not just drawn', () => {
    const state = stackedGameFrom({ hands: ['1111m234m567m234p'], draws: '5p' });
    applyAction(state, DEALER, { type: 'draw' });
    state.hands[DEALER].riichi = { declaredOnTurn: 0, isDouble: false, ippatsuLive: false };
    expect(types(state, DEALER)).not.toContain('ankan');
  });
});

describe('tsumo', () => {
  it('pays the dealer’s share from the dealer', () => {
    // Dealer draws into 234m 567m 234p 567p 22s: pinfu + tanyao + menzen tsumo, 3 han 20 fu.
    // The win is on the second draw, so it is not also tenhou.
    const state = stackedGameFrom({ hands: ['234m567m234p56p22s'], draws: '1z 2z 3z 4z 7p' });
    playTurn(state);
    for (let i = 0; i < 3; i++) playTurn(state);
    applyAction(state, DEALER, { type: 'draw' });
    expect(types(state, DEALER)).toContain('tsumo');

    const events = applyAction(state, DEALER, { type: 'tsumo' });
    const agari = events.find(
      (event): event is Extract<GameEvent, { t: 'agari' }> => event.t === 'agari',
    )!;
    expect(agari.winners[0]).toMatchObject({ han: 3, fu: 20, from: DEALER, seat: DEALER });
    expect(agari.scoreDeltas).toEqual([3900, -1300, -1300, -1300]);
  });

  it('reveals the ura indicators to a riichi winner', () => {
    const state = stackedGameFrom({
      hands: ['234m567m234p567p2s'],
      draws: '9s 1z 2z 3z 2s',
    });
    applyAction(state, DEALER, { type: 'draw' });
    applyAction(state, DEALER, riichiDeclaration(state, DEALER));
    passAll(state);
    for (let i = 0; i < 3; i++) playTurn(state);

    applyAction(state, DEALER, { type: 'draw' });
    const events = applyAction(state, DEALER, { type: 'tsumo' });
    const agari = events.find(
      (event): event is Extract<GameEvent, { t: 'agari' }> => event.t === 'agari',
    )!;
    expect(agari.uraIndicators).toHaveLength(1);
    // Declared on the first discard with nothing intervening, so it is double riichi.
    expect(agari.winners[0]?.yaku.map((y) => y.name)).toContain('double_riichi');
    expect(agari.winners[0]?.yaku.map((y) => y.name)).toContain('ippatsu');
  });
});

describe('sekinin barai', () => {
  it('does not make the discarder liable for a daiminkan rinshan tsumo', () => {
    const state = stackedGameFrom({
      hands: [undefined, '333m234p567p234s9s'],
      draws: '3m',
      rinshan: '9s',
    });
    applyAction(state, DEALER, { type: 'draw' });
    applyAction(state, DEALER, { type: 'auto-discard' });
    applyAction(state, 1, find(legalActions(state, 1), 'daiminkan')!);

    expect(state.lastDrawWasRinshan).toBe(true);
    const events = applyAction(state, 1, { type: 'tsumo' });
    const agari = events.find(
      (event): event is Extract<GameEvent, { t: 'agari' }> => event.t === 'agari',
    )!;
    expect(agari.winners[0]?.yaku.map((y) => y.name)).toContain('rinshan_kaihou');
    // Paid as an ordinary tsumo. Paper rulesets bill the seat whose 3m was kanned for the whole
    // hand; Tenhou does not, and the conformance corpus in `test/corpus/` is what settled it.
    expect(agari.scoreDeltas[1]).toBe(agari.winners[0]!.points);
    expect(agari.scoreDeltas[2]).toBeLessThan(0);
    expect(agari.scoreDeltas[3]).toBeLessThan(0);
    // The dealer pays double, so their share is the largest of the three.
    expect(agari.scoreDeltas[DEALER]).toBeLessThan(agari.scoreDeltas[2]!);
  });
});

describe('window timeouts', () => {
  it('treat every outstanding seat as a pass', () => {
    const state = stackedGameFrom({ hands: [undefined, '33m19p19s1234567z'], draws: '3m' });
    applyAction(state, DEALER, { type: 'draw' });
    applyAction(state, DEALER, { type: 'auto-discard' });
    expect(state.phase).toBe('awaiting-calls');

    closeWindowOnTimeout(state);
    expect(state.phase).toBe('awaiting-draw');
    expect(state.turn).toBe(1);
  });

  it('do nothing when no window is open', () => {
    const state = stackedGameFrom({});
    expect(closeWindowOnTimeout(state)).toEqual([]);
  });
});

describe('game end', () => {
  it('ends the game the moment someone goes below zero', () => {
    const state = stackedGameFrom({ hands: [undefined, '45m123p789p123s99s'], draws: '3m' });
    state.scores = [500, 25_000, 25_000, 49_500];
    applyAction(state, DEALER, { type: 'draw' });
    applyAction(state, DEALER, { type: 'auto-discard' });
    applyAction(state, 1, { type: 'ron' });
    expect(state.scores[DEALER]).toBeLessThan(0);
    expect(state.gameOver).toBe(true);
    expect(state.phase).toBe('game-end');
  });

  it('lets the final dealer stop from first place — agari-yame', () => {
    const state = stackedGameFrom({ hands: ['45m123p789p123s99s'], draws: '1z 3m' });
    state.round = 1;
    state.kyoku = 4;
    state.scores = [40_000, 20_000, 20_000, 20_000];

    applyAction(state, DEALER, { type: 'draw' });
    applyAction(state, DEALER, { type: 'auto-discard' });
    passAll(state);
    applyAction(state, 1, { type: 'draw' });
    applyAction(state, 1, { type: 'auto-discard' });
    applyAction(state, DEALER, { type: 'ron' });

    expect(state.gameOver).toBe(true);
  });

  it('keeps the deal when the final dealer wins from behind', () => {
    const state = stackedGameFrom({ hands: ['45m123p789p123s99s'], draws: '1z 3m' });
    state.round = 1;
    state.kyoku = 4;
    state.scores = [20_000, 40_000, 20_000, 20_000];

    applyAction(state, DEALER, { type: 'draw' });
    applyAction(state, DEALER, { type: 'auto-discard' });
    passAll(state);
    applyAction(state, 1, { type: 'draw' });
    applyAction(state, 1, { type: 'auto-discard' });
    applyAction(state, DEALER, { type: 'ron' });

    expect(state.gameOver).toBe(false);
    expect(state.dealerSeat).toBe(DEALER);
  });

  /** Seat 1 rons the dealer's discard, so the deal rotates past the last hand of the round. */
  function finishLastHand(round: 0 | 1 | 2, scores: [number, number, number, number]): GameState {
    const state = stackedGameFrom({ hands: [undefined, '45m123p789p123s99s'], draws: '3m' });
    state.round = round;
    state.kyoku = 4;
    state.scores = scores;
    applyAction(state, DEALER, { type: 'draw' });
    applyAction(state, DEALER, { type: 'auto-discard' });
    applyAction(state, 1, { type: 'ron' });
    return state;
  }

  it('plays on into an extension round when nobody has reached the return points', () => {
    const state = finishLastHand(1, [25_000, 25_000, 25_000, 25_000]);
    expect(Math.max(...state.scores)).toBeLessThan(STANDARD_RULES.returnPoints);
    expect(state.gameOver).toBe(false);
    expect(state.round).toBe(2);
    expect(state.kyoku).toBe(1);
  });

  it('ends the game as soon as someone reaches the return points', () => {
    const state = finishLastHand(1, [25_000, 32_000, 25_000, 18_000]);
    expect(state.gameOver).toBe(true);
  });

  it('stops at the hard cap even with nobody at the return points', () => {
    const state = finishLastHand(2, [25_000, 25_000, 25_000, 25_000]);
    expect(state.gameOver).toBe(true);
  });

  it('ends a tonpuusen after East 4', () => {
    const state = stackedGameFrom(
      { hands: [undefined, '45m123p789p123s99s'], draws: '3m' },
      { ...STANDARD_RULES, length: 'tonpuusen' },
    );
    state.kyoku = 4;
    state.scores = [25_000, 40_000, 20_000, 15_000];
    applyAction(state, DEALER, { type: 'draw' });
    applyAction(state, DEALER, { type: 'auto-discard' });
    applyAction(state, 1, { type: 'ron' });
    expect(state.gameOver).toBe(true);
  });

  it('keeps playing when tobi is disabled', () => {
    const state = stackedGameFrom(
      { hands: [undefined, '45m123p789p123s99s'], draws: '3m' },
      { ...STANDARD_RULES, tobi: false },
    );
    state.scores = [500, 25_000, 25_000, 49_500];
    applyAction(state, DEALER, { type: 'draw' });
    applyAction(state, DEALER, { type: 'auto-discard' });
    applyAction(state, 1, { type: 'ron' });
    expect(state.gameOver).toBe(false);
  });
});

describe('final placements', () => {
  function placementsFor(scores: [number, number, number, number], sticks = 0) {
    const state = stackedGameFrom({});
    state.scores = scores;
    state.riichiSticks = sticks;
    return finalPlacements(state);
  }

  it('applies oka and uma', () => {
    const places = placementsFor([40_000, 30_000, 20_000, 10_000]);
    expect(places.map((p) => p.seat)).toEqual([0, 1, 2, 3]);
    // First place takes the 20 000 the starting stake leaves on the table: 10 + 15 + 20.
    expect(places.map((p) => p.netScore)).toEqual([45, 5, -15, -35]);
    // Net scores must sum to zero. Subtracting the return points without awarding the oka leaves
    // a −20 hole that the M5 rating pipeline would treat as a real loss every single game.
    expect(places.reduce((sum, p) => sum + p.netScore, 0)).toBe(0);
  });

  it('breaks ties by seat order from the starting dealer', () => {
    const places = placementsFor([25_000, 25_000, 25_000, 25_000]);
    expect(places.map((p) => p.seat)).toEqual([0, 1, 2, 3]);
    expect(places.map((p) => p.place)).toEqual([1, 2, 3, 4]);
  });

  it('gives leftover riichi sticks to first place', () => {
    const places = placementsFor([40_000, 30_000, 20_000, 9_000], 1);
    expect(places[0]?.finalScore).toBe(41_000);
    expect(places[3]?.finalScore).toBe(9_000);
  });
});

describe('tiles helper sanity', () => {
  it('keeps written order for draw sequences', () => {
    expect(tiles('9s 6m').map(tileIdToStr)).toEqual(['9s', '6m']);
  });
});
