import { IoAdapter } from '@nestjs/platform-socket.io';
import type { INestApplicationContext } from '@nestjs/common';
import type { ServerOptions } from 'socket.io';

import type { AppConfig } from '@infra/config/app-config.js';

/**
 * Socket.IO configured from validated config: an explicit origin allowlist (never `*`) and
 * websocket-only transport — long-polling complicates sticky routing and we do not need the reach.
 */
export class SocketIoAdapter extends IoAdapter {
  constructor(
    app: INestApplicationContext,
    private readonly config: AppConfig,
  ) {
    super(app);
  }

  override createIOServer(port: number, options?: ServerOptions): unknown {
    return super.createIOServer(port, {
      ...options,
      transports: ['websocket'],
      cors: {
        origin: [...this.config.socket.origins],
        credentials: true,
      },
    });
  }
}
