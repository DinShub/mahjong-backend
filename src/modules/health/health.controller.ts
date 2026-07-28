import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';

import { PROTOCOL_VERSION } from '@contracts/protocol.js';
import { MongoService } from '@infra/mongo/mongo.service.js';
import type { MongoStatus } from '@infra/mongo/mongo.service.js';

export interface LivenessReport {
  status: 'ok';
  uptimeSeconds: number;
  protocolVersion: number;
}

export interface ReadinessReport {
  status: 'ready' | 'not-ready';
  checks: { mongo: MongoStatus };
}

/** `docs/06-backend.md` §5: `/health` is liveness, `/health/ready` pings Mongo. */
@Controller('health')
export class HealthController {
  constructor(private readonly mongo: MongoService) {}

  /** Liveness: the process is up. Deliberately touches no dependency. */
  @Get()
  liveness(): LivenessReport {
    return {
      status: 'ok',
      uptimeSeconds: Math.round(process.uptime()),
      protocolVersion: PROTOCOL_VERSION,
    };
  }

  /** Readiness: a real Mongo round-trip. 503 while the database is unreachable. */
  @Get('ready')
  async readiness(): Promise<ReadinessReport> {
    const mongo = await this.mongo.ping();
    const report: ReadinessReport = {
      status: mongo.status === 'up' ? 'ready' : 'not-ready',
      checks: { mongo },
    };
    if (report.status === 'not-ready') throw new ServiceUnavailableException(report);
    return report;
  }
}
