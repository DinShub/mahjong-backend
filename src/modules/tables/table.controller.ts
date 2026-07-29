import { Controller, Get, NotFoundException, Param } from '@nestjs/common';

import type { GameLength } from '@contracts/actions.js';
import type { TableStatus } from '@contracts/views.js';

import { TableService } from './table.service.js';

/** What a shared invite link's landing page may know before anyone has signed in. */
export interface PublicTableInfo {
  tableId: string;
  status: TableStatus;
  length: GameLength;
  isPrivate: boolean;
  /** Seats with a human in them, out of four. */
  occupied: number;
  seats: { seat: number; occupied: boolean; isBot: boolean; displayName: string | null }[];
}

/**
 * `docs/06-backend.md` §2 (`tables`): *"Not a REST resource — tables are created and driven over
 * sockets. HTTP surface is read-only: `GET /tables/:id` — public table info (for a shared invite
 * link landing page)."*
 *
 * Deliberately unauthenticated, and therefore deliberately thin: an invite link is opened by
 * someone who does not have an account yet. It carries no invite code, no game state and no user
 * ids — enough to render "3/4 seats, hanchan, still waiting" and nothing that is not already
 * implied by holding the link.
 */
@Controller('tables')
export class TableController {
  constructor(private readonly tables: TableService) {}

  @Get(':id')
  find(@Param('id') id: string): PublicTableInfo {
    const table = this.tables.get(id);
    if (table === undefined) throw new NotFoundException({ code: 'TABLE_NOT_FOUND' });

    const state = table.tableState(null);
    return {
      tableId: table.id,
      status: state.status,
      length: table.length,
      isPrivate: table.isPrivate,
      occupied: state.seats.filter((seat) => seat.player !== null && !seat.player.isBot).length,
      seats: state.seats.map((seat) => ({
        seat: seat.seat,
        occupied: seat.player !== null,
        isBot: seat.player?.isBot ?? false,
        displayName: seat.player?.displayName ?? null,
      })),
    };
  }
}
