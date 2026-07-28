import { ServiceUnavailableException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { describe, expect, it } from 'vitest';

import { MongoService } from '@infra/mongo/mongo.service.js';
import type { MongoStatus } from '@infra/mongo/mongo.service.js';
import { HealthController } from './health.controller.js';

async function controllerWith(mongo: MongoStatus): Promise<HealthController> {
  const moduleRef = await Test.createTestingModule({
    controllers: [HealthController],
    providers: [
      {
        provide: MongoService,
        useValue: { ping: () => Promise.resolve(mongo) } satisfies Pick<MongoService, 'ping'>,
      },
    ],
  }).compile();
  return moduleRef.get(HealthController);
}

describe('HealthController', () => {
  it('reports liveness without touching any dependency', async () => {
    const controller = await controllerWith({ status: 'down', readyState: 0, attempts: 3 });
    const report = controller.liveness();
    expect(report.status).toBe('ok');
    expect(report.protocolVersion).toBe(1);
    expect(report.uptimeSeconds).toBeGreaterThanOrEqual(0);
  });

  it('is ready when mongo answers', async () => {
    const controller = await controllerWith({
      status: 'up',
      readyState: 1,
      latencyMs: 1.2,
      attempts: 1,
    });
    await expect(controller.readiness()).resolves.toEqual({
      status: 'ready',
      checks: { mongo: { status: 'up', readyState: 1, latencyMs: 1.2, attempts: 1 } },
    });
  });

  it('answers 503 while mongo is unreachable', async () => {
    const controller = await controllerWith({
      status: 'down',
      readyState: 0,
      attempts: 2,
      error: 'not connected',
    });
    await expect(controller.readiness()).rejects.toBeInstanceOf(ServiceUnavailableException);
    await controller.readiness().catch((error: unknown) => {
      const response = (error as ServiceUnavailableException).getResponse();
      expect(response).toMatchObject({
        status: 'not-ready',
        checks: { mongo: { status: 'down' } },
      });
      expect((error as ServiceUnavailableException).getStatus()).toBe(503);
    });
  });
});
