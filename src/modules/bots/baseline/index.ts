/**
 * `baseline_v1` — the v1 bot.
 *
 * Spec: `docs/10-bots.md` §3. *"Deliberately simple, deliberately not embarrassing. Rule-based, no
 * search, no tuning."*
 *
 * The decision order is the whole policy:
 *
 * 1. **Take the win.** Always. A tsumo or ron on the table is the end of the discussion.
 * 2. Abort with kyuushu when the hand is not a kokushi attempt.
 * 3. In a call window: fold means pass; otherwise call if it helps and keeps a yaku.
 * 4. On your own turn: a free kan, then riichi, then a discard.
 *
 * Everything hard lives in the modules this file calls. What lives *here* is the order, because
 * the order is the part that a stronger policy will replace first and the part that a reader needs
 * to see whole.
 */

import type { Action, BotLevel } from '@contracts/actions.js';

import { buildContext } from './context.js';
import { chooseCall, chooseKan, shouldDeclareKyuushu } from './calls.js';
import { threatsIn } from './danger.js';
import { chooseDiscard, discardOptions } from './discard.js';
import { knobsFor } from './knobs.js';
import type { BaselineKnobs } from './knobs.js';
import { chooseRiichi, shouldFold } from './riichi.js';
import { BASELINE_POLICY_KEY } from '../profiles.js';
import type { BotInput, BotPolicy, PolicyFactory, RandomSource } from '../policy.js';

export { BASELINE_POLICY_KEY } from '../profiles.js';

function find(options: readonly Action[], type: Action['type']): Action | undefined {
  return options.find((option) => option.type === type);
}

export class BaselineV1Policy implements BotPolicy {
  readonly key = BASELINE_POLICY_KEY;

  constructor(
    readonly level: BotLevel,
    private readonly knobs: BaselineKnobs,
    private readonly rng: RandomSource,
  ) {}

  decide(input: BotInput): Action {
    const { options } = input;
    if (options.length === 0) throw new RangeError('baseline_v1 was prompted with no options');

    // 1. A win is never declined. The engine only offers a win that actually scores, so there is
    //    no "is it worth it" question to ask — see `legalActions`' yakuless-win rejection.
    const win = find(options, 'tsumo') ?? find(options, 'ron');
    if (win !== undefined) return win;

    const context = buildContext(input.view);
    const threats = threatsIn(input.view, context.seat);
    const folding = shouldFold(context, threats, this.knobs);

    // 2. Nine terminals.
    const kyuushu = find(options, 'kyuushu');
    if (kyuushu !== undefined && shouldDeclareKyuushu(context)) return kyuushu;

    // 3. A call window is the only prompt that offers a pass.
    const pass = find(options, 'pass');
    if (pass !== undefined) {
      return chooseCall(context, options, { knobs: this.knobs, threats, folding }) ?? pass;
    }

    // 4. Own turn.
    const kan = chooseKan(context, options, { folding });
    if (kan !== null) return kan;

    if (!folding) {
      const riichi = chooseRiichi(context, options, { knobs: this.knobs, threats });
      if (riichi !== null) return riichi;
    }

    const discards = discardOptions(options);
    if (discards.length === 0) return options[0]!;
    return chooseDiscard(context, discards, { threats, knobs: this.knobs, folding, rng: this.rng });
  }
}

/** Registry factory. `params` is the `botProfiles.params` blob — see `knobsFor`. */
export const baselineV1Factory: PolicyFactory = ({ level, params, rng }) =>
  new BaselineV1Policy(level, knobsFor(level, params), rng);
