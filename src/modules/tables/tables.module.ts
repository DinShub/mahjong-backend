import { Module } from '@nestjs/common';

import { GameRecorder } from './game-recorder.service.js';
import { RecoveryService } from './recovery.service.js';
import { TableController } from './table.controller.js';
import { TableService } from './table.service.js';

/**
 * `docs/06-backend.md` §2: tables are created and driven over sockets, so this module exports the
 * actor registry and the write path, and its only HTTP surface is the read-only lookup an invite
 * link lands on.
 */
@Module({
  controllers: [TableController],
  providers: [TableService, GameRecorder, RecoveryService],
  exports: [TableService, GameRecorder, RecoveryService],
})
export class TablesModule {}
