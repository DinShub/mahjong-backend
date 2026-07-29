import { Module } from '@nestjs/common';

import { AuthModule } from '@modules/auth/auth.module.js';
import { MatchmakingModule } from '@modules/matchmaking/matchmaking.module.js';
import { TablesModule } from '@modules/tables/tables.module.js';

import { GameGateway } from './game.gateway.js';

/**
 * The gateway and nothing else. It depends on `tables`, `matchmaking` and `auth`; none of them
 * depends on it, which is the direction `docs/06-backend.md` §2 asks for — the loop is closed at
 * bootstrap by `GameGateway.onApplicationBootstrap`, not by an injection.
 */
@Module({
  imports: [AuthModule, TablesModule, MatchmakingModule],
  providers: [GameGateway],
  exports: [GameGateway],
})
export class GameModule {}
