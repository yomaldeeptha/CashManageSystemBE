import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcryptjs';
import { AuthService } from './auth.service';
import { PrismaService } from '../database/prisma.service';
import { AuditService } from '../audit/audit.service';
import { AuthenticatedUser } from '../common/interfaces/authenticated-user.interface';

describe('AuthService', () => {
  let service: AuthService;
  let prisma: Record<string, any>;
  let jwtService: { signAsync: jest.Mock };
  let auditService: { log: jest.Mock };
  let passwordHash: string;

  const authActor: AuthenticatedUser = {
    id: 4,
    username: 'hshareef',
    fullName: 'Hassan Shareef',
    email: 'hshareef@brewfeast.mv',
    empNo: 'FIN-091',
    designation: 'Finance Checker',
    roleId: 3,
    roleCode: 'FIN-CHK',
    roleName: 'Finance Checker',
    employeeId: 4,
    companyIds: [1],
    branchIds: [1],
    outletIds: [1],
    departmentIds: [],
    permissions: {},
    screenAuthorizations: {},
  };

  beforeAll(async () => {
    passwordHash = await bcrypt.hash('bnf@checker2026', 4);
  });

  beforeEach(() => {
    const tx = {
      user: { update: jest.fn() },
      refreshToken: {
        create: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    prisma = {
      user: {
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn(),
      },
      refreshToken: {
        create: jest.fn(),
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        findMany: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
      },
      company: { findMany: jest.fn().mockResolvedValue([{ id: 1 }]) },
      branch: { findMany: jest.fn().mockResolvedValue([{ id: 1, companyId: 1 }]) },
      outlet: { findMany: jest.fn().mockResolvedValue([{ id: 1, branchId: 1 }]) },
      $transaction: jest.fn((fn: (client: typeof tx) => unknown) => fn(tx)),
      __tx: tx,
    };
    jwtService = { signAsync: jest.fn().mockResolvedValue('signed-jwt-token') };
    auditService = { log: jest.fn().mockResolvedValue(undefined) };

    const configService = {
      get: jest.fn((key: string) => {
        if (key === 'ACCESS_TOKEN_SECRET') return 'test-access-secret-minimum-32-characters';
        if (key === 'ACCESS_TOKEN_EXPIRES_IN') return '15m';
        if (key === 'REFRESH_TOKEN_EXPIRES_IN') return '7d';
        return undefined;
      }),
    } as unknown as ConfigService;

    service = new AuthService(
      prisma as unknown as PrismaService,
      jwtService as unknown as JwtService,
      configService,
      auditService as unknown as AuditService,
    );
  });

  it('rejects unknown username with generic invalid credentials error', async () => {
    prisma.user.findFirst.mockResolvedValue(null);
    await expect(
      service.login({ username: 'nobody', password: 'wrong' }),
    ).rejects.toThrow(new UnauthorizedException('Invalid username or password.'));
  });

  it('rejects wrong password with the exact same generic error message', async () => {
    prisma.user.findFirst.mockResolvedValue({
      id: 4,
      username: 'hshareef',
      isActive: true,
      passwordHash,
    });
    await expect(
      service.login({ username: 'hshareef', password: 'wrong-password' }),
    ).rejects.toThrow(new UnauthorizedException('Invalid username or password.'));
  });

  it('issues JWT access token and stores hashed refresh token on valid login', async () => {
    prisma.user.findFirst.mockResolvedValue({
      id: 4,
      username: 'hshareef',
      isActive: true,
      passwordHash,
    });
    prisma.user.findUnique.mockResolvedValue({
      id: 4,
      username: 'hshareef',
      fullName: 'Hassan Shareef',
      email: 'hshareef@brewfeast.mv',
      empNo: 'FIN-091',
      designation: 'Finance Checker',
      roleId: 3,
      employeeId: 4,
      defaultCompanyId: 1,
      isActive: true,
      role: { id: 3, code: 'FIN-CHK', name: 'Finance Checker', permissions: [] },
      userGroup: null,
      companyAccess: [{ companyId: 1 }],
      branchAccess: [{ branchId: 1 }],
      outletAccess: [{ outletId: 1 }],
      departmentAccess: [],
      screenAuthorizations: [],
    });

    const result = await service.login({ username: 'hshareef', password: 'bnf@checker2026' });

    expect(result.accessToken).toBe('signed-jwt-token');
    expect(result.refreshToken).toBeDefined();
    expect(result.user.defaultCompanyId).toBe(1);
    expect(prisma.refreshToken.create).toHaveBeenCalledTimes(1);
    const storedHash = prisma.refreshToken.create.mock.calls[0][0].data.tokenHash as string;
    expect(storedHash).not.toBe(result.refreshToken);
    expect(storedHash).toHaveLength(64); // SHA-256 hex digest
    expect(auditService.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'LOGIN' }));
  });

  it('rotates refresh token atomically and blocks expired or already-used replay tokens', async () => {
    // Expired token rejected
    prisma.refreshToken.findUnique.mockResolvedValueOnce({
      id: 1,
      userId: 4,
      revokedAt: null,
      expiresAt: new Date(Date.now() - 10_000),
    });
    await expect(service.refresh('expired-raw-token')).rejects.toThrow(UnauthorizedException);

    // Replay race rejected when conditional updateMany returns count = 0
    prisma.refreshToken.findUnique.mockResolvedValueOnce({
      id: 2,
      userId: 4,
      revokedAt: null,
      expiresAt: new Date(Date.now() + 60_000),
      deviceInfo: 'Chrome',
    });
    prisma.user.findUnique.mockResolvedValueOnce({
      id: 4,
      username: 'hshareef',
      fullName: 'Hassan Shareef',
      email: 'hshareef@brewfeast.mv',
      empNo: 'FIN-091',
      designation: 'Finance Checker',
      roleId: 3,
      employeeId: 4,
      defaultCompanyId: 1,
      isActive: true,
      role: { id: 3, code: 'FIN-CHK', name: 'Finance Checker', permissions: [] },
      userGroup: null,
      companyAccess: [{ companyId: 1 }],
      branchAccess: [{ branchId: 1 }],
      outletAccess: [{ outletId: 1 }],
      departmentAccess: [],
      screenAuthorizations: [],
    });
    prisma.__tx.refreshToken.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(service.refresh('replayed-token')).rejects.toThrow(/already been used/i);
  });

  it('revokes targeted token or all user tokens on logout', async () => {
    await service.logout(authActor, 'raw-refresh-token');
    expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ userId: 4, tokenHash: expect.any(String), revokedAt: null }),
      }),
    );

    await service.logout(authActor);
    expect(prisma.refreshToken.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { userId: 4, revokedAt: null } }),
    );
  });

  it('verifies password for session unlock and rejects wrong password or inactive user', async () => {
    prisma.user.findUnique.mockResolvedValueOnce({ passwordHash, isActive: true });
    expect(await service.verifyPassword(authActor, 'bnf@checker2026')).toEqual({ verified: true });

    prisma.user.findUnique.mockResolvedValueOnce({ passwordHash, isActive: true });
    await expect(service.verifyPassword(authActor, 'bad')).rejects.toThrow(UnauthorizedException);

    prisma.user.findUnique.mockResolvedValueOnce({ passwordHash, isActive: false });
    await expect(service.verifyPassword(authActor, 'bnf@checker2026')).rejects.toThrow(UnauthorizedException);
  });

  it('changes password, revokes all refresh tokens, and rejects wrong current password', async () => {
    prisma.user.findUnique.mockResolvedValueOnce({ passwordHash });
    await expect(
      service.changePassword(authActor, { currentPassword: 'wrong', newPassword: 'NewPassword@2026' }),
    ).rejects.toThrow(BadRequestException);

    prisma.user.findUnique.mockResolvedValueOnce({ passwordHash });
    const res = await service.changePassword(authActor, {
      currentPassword: 'bnf@checker2026',
      newPassword: 'NewPassword@2026',
    });
    expect(res).toEqual({ updated: true });
    expect(prisma.__tx.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ isTemporaryPassword: false, requireChangeOnLogin: false }),
      }),
    );
    expect(prisma.__tx.refreshToken.updateMany).toHaveBeenCalled();
  });

  it('lists active sessions and supports revoking "others" or specific session IDs', async () => {
    const now = new Date();
    const exp = new Date(Date.now() + 86400000);
    prisma.refreshToken.findMany.mockResolvedValueOnce([
      { id: 10, deviceInfo: 'Edge', ipAddress: '10.0.0.1', createdAt: now, expiresAt: exp },
      { id: 9, deviceInfo: 'Mobile', ipAddress: '10.0.0.2', createdAt: now, expiresAt: exp },
    ]);
    const sessions = await service.getSessions(authActor);
    expect(sessions[0].isCurrent).toBe(true);
    expect(sessions[1].isCurrent).toBe(false);

    prisma.refreshToken.findFirst.mockResolvedValueOnce({ id: 10 });
    expect(await service.revokeSession(authActor, 'others')).toEqual({ revokedOthers: true });
    expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: { not: 10 } }) }),
    );

    await expect(service.revokeSession(authActor, 'not-a-number')).rejects.toThrow(BadRequestException);
    expect(await service.revokeSession(authActor, '9')).toEqual({ revoked: true });
  });
});
