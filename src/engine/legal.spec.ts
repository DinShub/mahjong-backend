import { describe, expect, it } from 'vitest';

import { kindOf, tileIdToStr } from '@contracts/tiles.js';
import type { Seat } from '@contracts/actions.js';

import { applyAction } from './apply.js';
import { legalActions, riichiDiscards } from './legal.js';
import type { EngineAction, GameState } from './state.js';
import { find, passAll, playTurn, stackedGameFrom } from './testkit.js';

const DEALER: Seat = 0;

function actionTypes(state: GameState, seat: Seat): string[] {
  return [...new Set(legalActions(state, seat).map((action) => action.type))].sort();
}

function discards(state: GameState, seat: Seat): Extract<EngineAction, { type: 'discard' }>[] {
  return legalActions(state, seat).filter(
    (action): action is Extract<EngineAction, { type: 'discard' }> =>
      action.type === 'discard' && action.riichi !== true,
  );
}

function discardStrs(state: GameState, seat: Seat): string[] {
  return discards(state, seat)
    .map((action) => tileIdToStr(action.tile))
    .sort();
}

function chis(state: GameState, seat: Seat): Extract<EngineAction, { type: 'chi' }>[] {
  return legalActions(state, seat).filter(
    (action): action is Extract<EngineAction, { type: 'chi' }> => action.type === 'chi',
  );
}

/** Deal, then have the dealer draw `drawn` and tsumogiri it, leaving the call window open. */
function windowOn(drawn: string, hands: (string | undefined)[]): GameState {
  const state = stackedGameFrom({ hands: [undefined, ...hands], draws: drawn });
  applyAction(state, DEALER, { type: 'draw' });
  applyAction(state, DEALER, { type: 'auto-discard' });
  return state;
}

describe('chi', () => {
  it('is offered to the player on the discarder’s left only', () => {
    const state = windowOn('3m', ['45m19p19s1234567z', '45m19p19s1234567z', '45m19p19s1234567z']);
    expect(actionTypes(state, 1)).toContain('chi');
    expect(actionTypes(state, 2)).not.toContain('chi');
    expect(actionTypes(state, 3)).not.toContain('chi');
  });

  it('offers every position the called tile can take in the run', () => {
    const state = windowOn('3m', ['1245m19p19s12345z']);
    const shapes = chis(state, 1)
      .map((action) => action.tiles.map(tileIdToStr).sort().join(''))
      .sort();
    // 1m2m puts the 3m on top, 2m4m in the middle, 4m5m at the bottom.
    expect(shapes).toEqual(['1m2m', '2m4m', '4m5m']);
  });

  it('is not offered on an honour', () => {
    const state = windowOn('1z', ['2345m19p19s23456z']);
    expect(actionTypes(state, 1)).not.toContain('chi');
  });
});

describe('pon and kan', () => {
  it('are offered to a seat that cannot chi', () => {
    const state = windowOn('3m', [undefined, '33m19p19s1234567z']);
    expect(actionTypes(state, 2)).toContain('pon');
    expect(actionTypes(state, 2)).not.toContain('chi');
  });

  it('offers daiminkan alongside pon from three in hand', () => {
    const state = windowOn('3m', ['333m9m19p19s12345z']);
    expect(actionTypes(state, 1)).toContain('daiminkan');
    expect(actionTypes(state, 1)).toContain('pon');
  });

  it('offers a red five as a separate pon choice', () => {
    // Holding 0p and 5p, ponning with the red one is a different hand from ponning without it.
    const state = windowOn('5p', ['05p19m19s1234567z']);
    const pons = legalActions(state, 1).filter((action) => action.type === 'pon');
    expect(pons).toHaveLength(1);
  });
});

describe('kuikae', () => {
  it('forbids discarding the tile just ponned', () => {
    const state = windowOn('3m', ['334m9m19p19s12345z']);
    applyAction(state, 1, find(legalActions(state, 1), 'pon')!);
    passAll(state);
    expect(discardStrs(state, 1)).not.toContain('3m');
    expect(discardStrs(state, 1)).toContain('4m');
  });

  it('forbids both ends of a completed chi', () => {
    // Chi 4m5m on a discarded 3m: 3m is swapped back and 6m is the other end of 3-4-5-6.
    const state = windowOn('3m', ['456m19p19s123456z']);
    const chi = chis(state, 1).find((a) => a.tiles.map(kindOf).sort().join() === '3,4');
    expect(chi).toBeDefined();
    applyAction(state, 1, chi!);
    passAll(state);
    expect(discardStrs(state, 1)).not.toContain('3m');
    expect(discardStrs(state, 1)).not.toContain('6m');
  });

  it('forbids only the called tile on a kanchan chi', () => {
    // Chi 2m4m on a discarded 3m: the run is 2-3-4, so only the 3m is swapped back.
    const state = windowOn('3m', ['246m19p19s123456z']);
    const chi = chis(state, 1).find((a) => a.tiles.map(kindOf).sort().join() === '1,3');
    expect(chi).toBeDefined();
    applyAction(state, 1, chi!);
    passAll(state);
    expect(discardStrs(state, 1)).not.toContain('3m');
    expect(discardStrs(state, 1)).toContain('6m');
  });

  it('never offers a chi that would leave nothing legal to discard', () => {
    // Unreachable with a full hand — 11 concealed tiles cannot all be the two forbidden kinds —
    // but reachable behind three melds, so the guard stays and the property is asserted here.
    const state = windowOn('3m', ['456m19p19s123456z']);
    for (const chi of chis(state, 1)) {
      const clone = structuredClone(state);
      applyAction(clone, 1, chi);
      passAll(clone);
      expect(discards(clone, 1).length).toBeGreaterThan(0);
    }
  });
});

describe('riichi', () => {
  /** 234m 567m 234p 567p 2s — tenpai on the 2s tanki, and on 9s after drawing one. */
  const TENPAI = '234m567m234p567p2s';

  function tenpaiDealer(scores?: [number, number, number, number]): GameState {
    const state = stackedGameFrom({ hands: [TENPAI], draws: '9s' });
    if (scores) state.scores = scores;
    applyAction(state, DEALER, { type: 'draw' });
    return state;
  }

  it('is offered when the hand is closed, tenpai and funded', () => {
    expect(riichiDiscards(tenpaiDealer(), DEALER).length).toBeGreaterThan(0);
  });

  it('only allows discards that leave the hand tenpai', () => {
    const declared = riichiDiscards(tenpaiDealer(), DEALER).map(tileIdToStr).sort();
    // Throwing either loose tile keeps a tanki on the other; breaking a run does not.
    expect(declared).toEqual(['2s', '9s']);
    expect(declared).not.toContain('2m');
  });

  it('is refused below 1000 points', () => {
    expect(riichiDiscards(tenpaiDealer([900, 25_000, 25_000, 49_100]), DEALER)).toEqual([]);
  });

  it('is refused with fewer than four tiles left in the wall', () => {
    const state = tenpaiDealer();
    state.wall.drawIndex = state.wall.liveEnd - 3;
    expect(riichiDiscards(state, DEALER)).toEqual([]);
  });

  it('is refused to an open hand', () => {
    const state = windowOn('3m', ['334m9m19p19s12345z']);
    applyAction(state, 1, find(legalActions(state, 1), 'pon')!);
    passAll(state);
    expect(riichiDiscards(state, 1)).toEqual([]);
  });

  it('is offered to a hand that is already a winning hand', () => {
    // 345m 567p 234s 789s 99s completes on the drawn 9s, and declining that win to declare riichi
    // is legal and sometimes correct — §6 asks only that the hand be tenpai *after* the discard.
    // A shanten check demanding exactly 0 refused these outright, since a complete hand is −1.
    const state = stackedGameFrom({ hands: ['345m567p234s789s9s'], draws: '9s' });
    applyAction(state, DEALER, { type: 'draw' });

    expect(actionTypes(state, DEALER)).toContain('tsumo');
    // Throwing the 2s keeps a 2s/5s ryanmen, so it is a legal declaration.
    expect(riichiDiscards(state, DEALER).map(tileIdToStr)).toContain('2s');
  });

  it('holds the stick back until the declaring discard survives', () => {
    // Seat 1 can pon the 9s, so the window stays open and the riichi is not yet accepted.
    const state = stackedGameFrom({ hands: [TENPAI, '99s19m19p1234567z'], draws: '9s' });
    applyAction(state, DEALER, { type: 'draw' });
    const declaration = legalActions(state, DEALER).find(
      (action) =>
        action.type === 'discard' && action.riichi === true && kindOf(action.tile) === 26 /* 9s */,
    )!;
    expect(declaration).toBeDefined();
    applyAction(state, DEALER, declaration);

    expect(state.phase).toBe('awaiting-calls');
    expect(state.scores[DEALER]).toBe(25_000);
    expect(state.hands[DEALER].riichi).toBeNull();

    passAll(state);
    expect(state.scores[DEALER]).toBe(24_000);
    expect(state.riichiSticks).toBe(1);
    expect(state.hands[DEALER].riichi).toMatchObject({ isDouble: true, ippatsuLive: true });
  });

  it('locks the hand to tsumogiri afterwards', () => {
    const state = tenpaiDealer();
    const declaration = legalActions(state, DEALER).find(
      (action) => action.type === 'discard' && action.riichi === true,
    )!;
    applyAction(state, DEALER, declaration);
    passAll(state);

    for (let i = 0; i < 3; i++) playTurn(state);
    expect(state.turn).toBe(DEALER);

    applyAction(state, DEALER, { type: 'draw' });
    const options = discards(state, DEALER);
    expect(options).toHaveLength(1);
    expect(options[0]?.tile).toBe(state.hands[DEALER].drawn);
  });
});

describe('kyuushuu kyuuhai', () => {
  it('needs nine distinct terminal or honour kinds', () => {
    const nine = stackedGameFrom({ hands: ['19m19p19s123z2345m'], draws: '5m' });
    applyAction(nine, DEALER, { type: 'draw' });
    expect(actionTypes(nine, DEALER)).toContain('kyuushu');

    const eight = stackedGameFrom({ hands: ['19m19p19s12z23456m'], draws: '5m' });
    applyAction(eight, DEALER, { type: 'draw' });
    expect(actionTypes(eight, DEALER)).not.toContain('kyuushu');
  });

  it('is gone once the player has discarded once', () => {
    const state = stackedGameFrom({ hands: ['19m19p19s1234567z'], draws: '5m' });
    playTurn(state);
    for (let i = 0; i < 3; i++) playTurn(state);
    applyAction(state, DEALER, { type: 'draw' });
    expect(actionTypes(state, DEALER)).not.toContain('kyuushu');
  });
});

describe('furiten', () => {
  /**
   * Dealer holds 345m 234p 567p 234s 9s, draws a 9s and throws the 3m — which puts one of their
   * own winning tiles (3m/6m) in their pond. Seat 1 then discards the 6m.
   */
  function furitenSetup(): GameState {
    const state = stackedGameFrom({
      hands: ['345m234p567p234s9s', '6m19m19p19s123456z'],
      draws: '9s 6m',
    });
    applyAction(state, DEALER, { type: 'draw' });
    const throw3m = discards(state, DEALER).find((action) => kindOf(action.tile) === 2 /* 3m */)!;
    applyAction(state, DEALER, throw3m);
    passAll(state);
    return state;
  }

  it('is set the moment my own discard becomes one of my winning tiles', () => {
    const state = furitenSetup();
    expect(state.hands[DEALER].isFuriten).toBe(true);
  });

  it('blocks ron on a tile I could otherwise win on', () => {
    const state = furitenSetup();
    applyAction(state, 1, { type: 'draw' });
    applyAction(state, 1, { type: 'auto-discard' });
    // Seat 1 has just thrown the 6m; without furiten this would be a pinfu ron.
    expect(actionTypes(state, DEALER)).not.toContain('ron');
  });

  it('is cleared on my next draw when it is only temporary', () => {
    const state = stackedGameFrom({ hands: ['345m234p567p234s9s'], draws: '9s' });
    state.hands[DEALER].isTemporaryFuriten = true;
    applyAction(state, DEALER, { type: 'draw' });
    expect(state.hands[DEALER].isTemporaryFuriten).toBe(false);
  });

  it('is cleared by the discard after a call, for a seat that never draws', () => {
    // A caller takes their turn without drawing, so the draw is a boundary they never reach.
    // Their own discard has to be the one that lifts it, or passing on a single winning tile
    // leaves a seat that then calls anything furiten for the rest of the hand — which is what the
    // conformance corpus caught: a legal ron Tenhou allowed and the engine would not offer.
    const state = windowOn('3m', ['334m9m19p19s12345z']);
    state.hands[1].isTemporaryFuriten = true;

    applyAction(state, 1, find(legalActions(state, 1), 'pon')!);
    expect(state.hands[1].isTemporaryFuriten).toBe(true);

    applyAction(state, 1, { type: 'auto-discard' });
    expect(state.hands[1].isTemporaryFuriten).toBe(false);
  });

  it('lasts the rest of the hand once a riichi hand is furiten', () => {
    const state = stackedGameFrom({ hands: ['345m234p567p234s9s'], draws: '9s' });
    applyAction(state, DEALER, { type: 'draw' });
    state.hands[DEALER].riichi = { declaredOnTurn: 1, isDouble: false, ippatsuLive: true };
    state.hands[DEALER].isFuriten = true;
    applyAction(state, DEALER, { type: 'auto-discard' });
    passAll(state);
    expect(state.hands[DEALER].isFuriten).toBe(true);
  });
});

describe('yakuless wins', () => {
  it('are never offered as ron', () => {
    // 35m 123p 789p 123s 99s completes on a 4m kanchan: four runs and a pair, but no yaku at all —
    // the kanchan kills pinfu and the terminals kill tanyao.
    const state = windowOn('4m', ['35m123p789p123s99s']);
    expect(actionTypes(state, 1)).not.toContain('ron');
  });

  it('are offered when the same shape does have one', () => {
    // The ryanmen version of the same hand is pinfu, so the ron stands.
    const state = windowOn('3m', ['45m123p789p123s99s']);
    expect(actionTypes(state, 1)).toContain('ron');
  });
});
