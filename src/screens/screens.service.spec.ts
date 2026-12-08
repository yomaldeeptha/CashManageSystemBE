import { NotFoundException } from '@nestjs/common';
import { ScreensService } from './screens.service';
import { PrismaService } from '../database/prisma.service';
import { AuditService } from '../audit/audit.service';
import { ChangeLogService } from '../common/audit/audit.service';
import { AuthenticatedUser } from '../common/interfaces/authenticated-user.interface';

const actor: AuthenticatedUser = {
  id: 1,
  username: 'admin',
  fullName: 'System Admin',
  email: 'admin@bnf.mv',
  empNo: 'EMP-001',
  designation: 'Admin',
  roleId: 1,
  roleCode: 'ADM',
  roleName: 'System Administrator',
  employeeId: 1,
  companyIds: [],
  branchIds: [],
  outletIds: [],
  departmentIds: [],
  permissions: {},
  screenAuthorizations: {},
};

function createMocks() {
  const tx = {
    screen: { findUnique: jest.fn(), upsert: jest.fn() },
    formMaster: { upsert: jest.fn() },
    user: { findUnique: jest.fn() },
    userScreenAuthorization: {
      findMany: jest.fn(),
      upsert: jest.fn(),
      deleteMany: jest.fn(),
      createMany: jest.fn(),
    },
  };
  const prisma = {
    screen: { findMany: jest.fn() },
    menuNode: { findMany: jest.fn() },
    user: { findUnique: jest.fn() },
    userScreenAuthorization: { findMany: jest.fn() },
    $transaction: jest.fn((fn: (client: typeof tx) => unknown) => fn(tx)),
  } as unknown as PrismaService;
  const auditService = { log: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;
  const changeLogService = {
    logCreate: jest.fn().mockResolvedValue(undefined),
    logUpdate: jest.fn().mockResolvedValue(undefined),
    logAction: jest.fn().mockResolvedValue(undefined),
  } as unknown as ChangeLogService;
  return { prisma, tx, auditService, changeLogService };
}

describe('ScreensService', () => {
  it('lists screens formatted with Active/Inactive status', async () => {
    const { prisma, auditService, changeLogService } = createMocks();
    (prisma.screen.findMany as jest.Mock).mockResolvedValue([
      {
        id: 1,
        screenId: 'SCR-CCD-01',
        formId: 'FRM-CCD-COLLECT',
        screenName: 'Outlet Cash Collection',
        category: 'Operations',
        routeKey: 'cash-deposit',
        iconName: null,
        description: null,
        makerCheckerType: 'Maker',
        isActive: true,
        supportedActions: ['view', 'create'],
      },
    ]);

    const service = new ScreensService(prisma, auditService, changeLogService);
    const list = await service.listScreens();

    expect(list[0]).toMatchObject({
      screenId: 'SCR-CCD-01',
      iconName: 'LayoutGrid',
      status: 'Active',
    });
  });

  it('saveScreen upserts FormMaster and Screen together and logs create vs update', async () => {
    const { prisma, tx, auditService, changeLogService } = createMocks();
    tx.screen.findUnique.mockResolvedValue(null);
    tx.screen.upsert.mockResolvedValue({
      id: 10,
      screenId: 'SCR-TEST-01',
      formId: 'FRM-TEST-01',
      screenName: 'Test Screen',
      category: 'Operations',
      routeKey: 'test',
      iconName: 'LayoutGrid',
      description: '',
      makerCheckerType: 'Standard',
      isActive: true,
      supportedActions: ['view', 'create'],
    });

    const service = new ScreensService(prisma, auditService, changeLogService);
    const res = await service.saveScreen(actor, {
      screenId: ' scr-test-01 ',
      formId: ' frm-test-01 ',
      screenName: ' Test Screen ',
      category: 'Operations',
      routeKey: 'test',
    });

    expect(tx.formMaster.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { formId: 'FRM-TEST-01' } }),
    );
    expect(tx.screen.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { screenId: 'SCR-TEST-01' } }),
    );
    expect(changeLogService.logCreate).toHaveBeenCalled();
    expect(res.screenId).toBe('SCR-TEST-01');
  });

  it('indexes user screen authorizations by both screenId and formId', async () => {
    const { prisma, auditService, changeLogService } = createMocks();
    (prisma.userScreenAuthorization.findMany as jest.Mock).mockResolvedValue([
      {
        userId: 3,
        canAccess: true,
        canCreate: true,
        canEdit: false,
        canApprove: false,
        canExport: true,
        authLevel: 2,
        screen: { screenId: 'SCR-01', formId: 'FRM-01' },
      },
    ]);

    const service = new ScreensService(prisma, auditService, changeLogService);
    const auths = await service.getUserAuthorizations(3);

    expect(auths['SCR-01']).toEqual(auths['FRM-01']);
    expect((auths['SCR-01'] as { canCreate: boolean }).canCreate).toBe(true);
  });

  it('saveUserAuthorizations deduplicates screenId/formId aliases and throws NotFoundException for unknown user', async () => {
    const { prisma, tx, auditService, changeLogService } = createMocks();
    (prisma.user.findUnique as jest.Mock).mockResolvedValueOnce(null);
    const service = new ScreensService(prisma, auditService, changeLogService);

    await expect(
      service.saveUserAuthorizations(actor, 404, { authorizations: {} }),
    ).rejects.toThrow(NotFoundException);

    (prisma.user.findUnique as jest.Mock).mockResolvedValueOnce({ id: 5, username: 'cashier1' });
    (prisma.screen.findMany as jest.Mock).mockResolvedValue([
      { id: 1, screenId: 'SCR-01', formId: 'FRM-01' },
    ]);
    tx.userScreenAuthorization.findMany.mockResolvedValue([]);
    (prisma.userScreenAuthorization.findMany as jest.Mock).mockResolvedValue([]);

    await service.saveUserAuthorizations(actor, 5, {
      authorizations: {
        'SCR-01': { screenId: 'SCR-01', authLevel: 2, canAccess: true, canCreate: true, canEdit: false, canApprove: false, canExport: false },
        'FRM-01': { formId: 'FRM-01', authLevel: 2, canAccess: true, canCreate: false, canEdit: false, canApprove: false, canExport: false },
      },
    });

    // Only upserted once despite both screenId & formId keys appearing in payload
    expect(tx.userScreenAuthorization.upsert).toHaveBeenCalledTimes(1);
    expect(changeLogService.logUpdate).toHaveBeenCalled();
  });

  it('saveUserAuthorizations skips unchanged screens and returns updated map without extra query', async () => {
    const { prisma, tx, auditService, changeLogService } = createMocks();
    (prisma.user.findUnique as jest.Mock).mockResolvedValueOnce({ id: 5, username: 'cashier1' });
    (prisma.screen.findMany as jest.Mock).mockResolvedValue([
      { id: 1, screenId: 'SCR-01', formId: 'FRM-01' },
      { id: 2, screenId: 'SCR-02', formId: 'FRM-02' },
    ]);
    tx.userScreenAuthorization.findMany.mockResolvedValue([
      {
        userId: 5,
        screenId: 1,
        authLevel: 2,
        canAccess: true,
        canCreate: true,
        canEdit: true,
        canApprove: false,
        canExport: true,
        screen: { id: 1, screenId: 'SCR-01', formId: 'FRM-01' },
      },
      {
        userId: 5,
        screenId: 2,
        authLevel: 6,
        canAccess: false,
        canCreate: false,
        canEdit: false,
        canApprove: false,
        canExport: false,
        screen: { id: 2, screenId: 'SCR-02', formId: 'FRM-02' },
      },
    ]);

    const service = new ScreensService(prisma, auditService, changeLogService);
    const res = await service.saveUserAuthorizations(actor, 5, {
      authorizations: {
        // Unchanged SCR-01 -> must NOT be upserted
        'SCR-01': { screenId: 'SCR-01', authLevel: 2, canAccess: true, canCreate: true, canEdit: true, canApprove: false, canExport: true },
        // Changed SCR-02 -> MUST be upserted
        'SCR-02': { screenId: 'SCR-02', authLevel: 4, canAccess: true, canCreate: false, canEdit: false, canApprove: false, canExport: true },
      },
    });

    expect(tx.userScreenAuthorization.upsert).toHaveBeenCalledTimes(1);
    expect(tx.userScreenAuthorization.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId_screenId: { userId: 5, screenId: 2 } },
      }),
    );
    // No extra post-transaction findMany query needed
    expect(prisma.userScreenAuthorization.findMany).not.toHaveBeenCalled();
    expect((res['SCR-02'] as { canAccess: boolean }).canAccess).toBe(true);
    expect((res['FRM-01'] as { canCreate: boolean }).canCreate).toBe(true);
  });

  it('copyAuthorizations replaces target authorizations and throws if source or target user is missing', async () => {
    const { prisma, tx, auditService, changeLogService } = createMocks();
    tx.user.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 2, username: 'target' });
    const service = new ScreensService(prisma, auditService, changeLogService);

    await expect(
      service.copyAuthorizations(actor, { sourceUserId: 99, targetUserId: 2 }),
    ).rejects.toThrow(NotFoundException);

    tx.user.findUnique
      .mockResolvedValueOnce({ id: 1, username: 'source' })
      .mockResolvedValueOnce({ id: 2, username: 'target' });
    tx.userScreenAuthorization.findMany.mockResolvedValue([
      { screenId: 10, authLevel: 3, canAccess: true, canCreate: true, canEdit: true, canApprove: true, canExport: true },
    ]);
    (prisma.userScreenAuthorization.findMany as jest.Mock).mockResolvedValue([]);

    await service.copyAuthorizations(actor, { sourceUserId: 1, targetUserId: 2 });

    expect(tx.userScreenAuthorization.deleteMany).toHaveBeenCalledWith({ where: { userId: 2 } });
    expect(tx.userScreenAuthorization.createMany).toHaveBeenCalledTimes(1);
    expect(changeLogService.logAction).toHaveBeenCalled();
  });
});
