import { HealthController } from './health.controller';
import { PrismaService } from '../database/prisma.service';
import { DatabaseService } from '../database/database.service';

describe('HealthController', () => {
  it('returns ok status when Prisma and Neon serverless ping succeed', async () => {
    const prisma = {
      $queryRaw: jest.fn().mockResolvedValue([{ '?column?': 1 }]),
    } as unknown as PrismaService;
    const dbService = {
      ping: jest.fn().mockResolvedValue(true),
    } as unknown as DatabaseService;

    const controller = new HealthController(prisma, dbService);
    const res = await controller.check();

    expect(res.status).toBe('ok');
    expect(res.database).toBe('connected');
    expect(res.neonServerless).toBe('connected');
    expect(typeof res.latencyMs).toBe('number');
  });

  it('returns degraded status when database query fails and handles absent DatabaseService', async () => {
    const prisma = {
      $queryRaw: jest.fn().mockRejectedValue(new Error('Connection refused')),
    } as unknown as PrismaService;

    const controller = new HealthController(prisma);
    const res = await controller.check();

    expect(res.status).toBe('degraded');
    expect(res.database).toBe('disconnected');
    expect(res.neonServerless).toBe('skipped');
  });

  it('marks neonServerless disconnected if DatabaseService ping throws while Prisma succeeds', async () => {
    const prisma = {
      $queryRaw: jest.fn().mockResolvedValue([1]),
    } as unknown as PrismaService;
    const dbService = {
      ping: jest.fn().mockRejectedValue(new Error('Neon HTTP timeout')),
    } as unknown as DatabaseService;

    const controller = new HealthController(prisma, dbService);
    const res = await controller.check();

    expect(res.status).toBe('ok');
    expect(res.database).toBe('connected');
    expect(res.neonServerless).toBe('disconnected');
  });
});
