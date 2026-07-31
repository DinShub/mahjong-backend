import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';

import { AuthController } from './auth.controller.js';
import { AuthService } from './auth.service.js';
import { JwtAuthGuard, OptionalJwtAuthGuard, WsJwtGuard } from './jwt-auth.guard.js';
import { TokensService } from './tokens.service.js';

/**
 * `JwtModule.register({})` on purpose: the access and refresh tokens are signed with *different*
 * secrets (`docs/06-backend.md` §4 requires the two to differ, and boot fails if they do not), so
 * a module-level secret would only be one of them. Every call passes its own.
 *
 * The guards are exported rather than registered globally — `/health` and the invite-link table
 * lookup are public, and a global guard would mean remembering to exempt them.
 */
@Module({
  imports: [JwtModule.register({})],
  controllers: [AuthController],
  providers: [AuthService, TokensService, JwtAuthGuard, OptionalJwtAuthGuard, WsJwtGuard],
  exports: [AuthService, TokensService, JwtAuthGuard, OptionalJwtAuthGuard, WsJwtGuard],
})
export class AuthModule {}
