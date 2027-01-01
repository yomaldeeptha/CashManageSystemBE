jest.mock('@nestjs/schedule', () => ({
  Cron: () => () => undefined,
}));

import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SystemBackupService } from './system-backup.service';
import { AuthenticatedUser } from '../common/interfaces/authenticated-user.interface';

describe('SystemBackupService (security & safety guardrails)', () => {
  const adminUser = {
    id: 1,
    username: 'superadmin',
    fullName: 'Super Admin',
    roleCode: 'ADM',
  } as AuthenticatedUser;

  function buildService(overrides?: {
    prisma?: Record<string, unknown>;
    env?: Record<string, string>;
  }) {
    const prisma = {
      systemBackupConfig: {
        findUnique: jest.fn().mockResolvedValue({
          id: 1,
          enabled: true,
          scheduleTimeUtc: '02:00',
          displayTimezone: 'Indian/Maldives',
          retentionDays: 30,
          activeProvider: 'none',
          encryptionAlgorithm: 'AES-256-GCM',
          notifyOnSuccess: false,
          notifyOnFailure: true,
          notifyEmailTo: null,
          updatedAt: new Date('2027-01-01T00:00:00Z'),
        }),
        update: jest.fn(),
        create: jest.fn(),
      },
      backupCloudConnection: {
        findUnique: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([
          {
            provider: 'gdrive',
            status: 'connected',
            accountEmail: 'ops@example.com',
            accountName: 'Ops Backup',
            folderId: 'fld123',
            folderName: 'BNF-CMS-Backups',
            tokenScope: 'drive.file',
            lastError: null,
            connectedAt: new Date('2027-01-01T00:00:00Z'),
            lastVerifiedAt: null,
            encryptedRefreshToken: 'v1:SECRET_NEVER_EXPOSE',
          },
        ]),
      },
      backupRun: {
        findFirst: jest.fn().mockResolvedValue(null),
        count: jest.fn().mockResolvedValue(1),
        findUnique: jest.fn().mockResolvedValue({
          id: 42,
          filename: 'CashManagement_2027-01-01_02-00-00.dump.enc',
          status: 'successful',
          verificationStatus: 'verified',
        }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      ...(overrides?.prisma || {}),
    };

    const configMap: Record<string, string> = {
      BACKUP_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
      OAUTH_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString('base64'),
      RESTORE_DATABASE_URL: 'postgresql://cms_restore:secret@localhost:5432/bnf_cms',
      ...(overrides?.env || {}),
    };
    const configService = {
      get: jest.fn((key: string) => configMap[key]),
    } as unknown as ConfigService;

    const googleDrive = { isConfigured: jest.fn().mockReturnValue(true) };
    const oneDrive = { isConfigured: jest.fn().mockReturnValue(false) };
    const emailAlert = { isConfigured: jest.fn().mockReturnValue(false), sendAlert: jest.fn() };

    const service = new SystemBackupService(
      prisma as never,
      configService,
      googleDrive as never,
      oneDrive as never,
      emailAlert as never,
    );
    return { service, prisma };
  }

  it('never leaks encryptedRefreshToken in overview response', async () => {
    const { service } = buildService();
    const overview = await service.getOverview();
    const serialized = JSON.stringify(overview);
    expect(serialized).not.toContain('SECRET_NEVER_EXPOSE');
    expect(serialized).not.toContain('encryptedRefreshToken');
    const gdrive = overview.connections.find((c) => c.provider === 'gdrive');
    expect(gdrive?.hasToken).toBe(true);
    expect(gdrive?.oauthAppConfigured).toBe(true);
  });

  it('blocks activating a cloud provider that is not connected', async () => {
    const { service } = buildService();
    await expect(
      service.updateConfig({ activeProvider: 'onedrive' }, adminUser),
    ).rejects.toThrow(BadRequestException);
  });

  it('requires exact typed confirmation phrase before restoring production DB', async () => {
    const { service } = buildService();
    await expect(
      service.restoreBackup(42, { targetMode: 'production', confirmationText: 'YES' }, adminUser),
    ).rejects.toThrow(/RESTORE bnf_cms/);
  });

  it('requires exact confirmation phrase for test restore database too', async () => {
    const { service } = buildService();
    await expect(
      service.restoreBackup(42, { targetMode: 'test', confirmationText: 'restore test' }, adminUser),
    ).rejects.toThrow(/RESTORE bnf_cms_restore_test/);
  });

  it('refuses restore when RESTORE_DATABASE_URL is not configured', async () => {
    const { service } = buildService({ env: { RESTORE_DATABASE_URL: '' } });
    await expect(
      service.restoreBackup(42, { targetMode: 'test', confirmationText: 'RESTORE bnf_cms_restore_test' }, adminUser),
    ).rejects.toThrow(/RESTORE_DATABASE_URL/);
  });
});
