import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { UsersService } from './users.service';
import { PrismaService } from '../database/prisma.service';
import { AuditService } from '../audit/audit.service';
import { ChangeLogService } from '../common/audit/audit.service';
import { AuthenticatedUser } from '../common/interfaces/authenticated-user.interface';

const adminActor: AuthenticatedUser = {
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

const mgrActor: AuthenticatedUser = {
  ...adminActor,
  id: 2,
  username: 'manager',
  roleId: 2,
  roleCode: 'MGR',
  roleName: 'Branch Manager',
};

const serializedDbUser = {
  id: 10,
  username: 'cashier1',
  fullName: 'Aishath Ali',
  email: 'aishath@bnf.mv',
  empNo: 'EMP-010',
  designation: 'Outlet Cashier',
  contactNo: '+960-7770001',
  address: 'Male',
  remark: '',
  avatar: 'AA',
  isActive: true,
  isConfirmEmail: true,
  isTemporaryPassword: false,
  requireChangeOnLogin: false,
  twoFactorEnabled: false,
  roleId: 3,
  userGroupId: 1,
  defaultCompanyId: null as number | null,
  navMenuMode: 'both',
  docSectionMode: 'boxes',
  preferences: {},
  role: { id: 3, code: 'CSH', name: 'Outlet Cashier' },
  userGroup: { id: 1, userGroupId: 'UG-CSH', name: 'Cashiers' },
  companyAccess: [{ companyId: 1 }],
  branchAccess: [{ branchId: 1 }],
  outletAccess: [{ outletId: 1 }],
  departmentAccess: [],
  menuAuthorizations: [{ menuId: 1, authLevel: 2 }],
};

function createMocks() {
  const tx = {
    user: {
      create: jest.fn(),
      update: jest.fn(),
      findUnique: jest.fn(),
    },
    company: { findUnique: jest.fn() },
    userCompanyAccess: { createMany: jest.fn(), deleteMany: jest.fn() },
    userBranchAccess: { createMany: jest.fn(), deleteMany: jest.fn() },
    userOutletAccess: { createMany: jest.fn(), deleteMany: jest.fn() },
    userDepartmentAccess: { createMany: jest.fn(), deleteMany: jest.fn() },
    userMenuAuthorization: { createMany: jest.fn(), deleteMany: jest.fn() },
    userGroup: { findUnique: jest.fn(), upsert: jest.fn() },
    userGroupScreenDefault: { deleteMany: jest.fn(), createMany: jest.fn() },
    screen: { findMany: jest.fn() },
    userScreenAuthorization: { createMany: jest.fn() },
    refreshToken: { updateMany: jest.fn() },
  };
  const prisma = {
    user: { findMany: jest.fn(), findUnique: jest.fn() },
    role: { findUnique: jest.fn() },
    company: { findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([{ id: 1 }, { id: 6 }]) },
    branch: { findMany: jest.fn().mockResolvedValue([{ id: 1, companyId: 1 }]) },
    outlet: { findMany: jest.fn().mockResolvedValue([{ id: 1, branchId: 1 }]) },
    userGroup: { findUnique: jest.fn(), findMany: jest.fn() },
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

describe('UsersService', () => {
  it('lists and serializes users with scope arrays and menu authorizations', async () => {
    const { prisma, auditService, changeLogService } = createMocks();
    (prisma.user.findMany as jest.Mock).mockResolvedValue([serializedDbUser]);

    const service = new UsersService(prisma, auditService, changeLogService);
    const list = await service.findAll({ search: 'aishath', status: '1' });

    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      userName: 'cashier1',
      defaultCompanyId: null,
      selectedBusiness: [1],
      selectedBranch: [1],
      selectedOutlet: [1],
      status: 1,
    });
  });

  it('throws NotFoundException on findOne for unknown user', async () => {
    const { prisma, auditService, changeLogService } = createMocks();
    (prisma.user.findUnique as jest.Mock).mockResolvedValue(null);
    const service = new UsersService(prisma, auditService, changeLogService);

    await expect(service.findOne(404)).rejects.toThrow(NotFoundException);
  });

  it('blocks non-ADM from provisioning an ADM user and blocks reserved "system" username', async () => {
    const { prisma, auditService, changeLogService } = createMocks();
    const service = new UsersService(prisma, auditService, changeLogService);

    (prisma.role.findUnique as jest.Mock).mockResolvedValueOnce({ id: 1, code: 'ADM', name: 'System Administrator' });
    await expect(
      service.create(mgrActor, {
        userName: 'rogueadmin',
        fullName: 'Rogue',
        email: 'r@bnf.mv',
        systemUserRoleId: 1,
      }),
    ).rejects.toThrow(ForbiddenException);

    (prisma.role.findUnique as jest.Mock).mockResolvedValueOnce({ id: 3, code: 'CSH', name: 'Cashier' });
    await expect(
      service.create(adminActor, {
        userName: 'SYSTEM',
        fullName: 'Sys',
        email: 's@bnf.mv',
        systemUserRoleId: 3,
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('provisions a user, parses prefixed scope IDs, seeds group screen authorizations, and sets temp password flags', async () => {
    const { prisma, tx, auditService, changeLogService } = createMocks();
    (prisma.role.findUnique as jest.Mock).mockResolvedValue({ id: 3, code: 'CSH', name: 'Outlet Cashier' });
    (prisma.userGroup.findUnique as jest.Mock).mockResolvedValue({ id: 1, userGroupId: 'UG-CSH' });
    tx.user.create.mockResolvedValue({ id: 10, username: 'cashier1', isActive: true });
    tx.userGroup.findUnique.mockResolvedValue({ id: 1, isAllFullAuth: true, screenDefaults: [] });
    tx.screen.findMany.mockResolvedValue([{ id: 101 }, { id: 102 }]);
    (prisma.user.findUnique as jest.Mock).mockResolvedValue(serializedDbUser);

    const service = new UsersService(prisma, auditService, changeLogService);
    const created = await service.create(adminActor, {
      userName: 'Cashier1',
      fullName: 'Aishath Ali',
      email: 'Aishath@BNF.mv',
      systemUserRoleId: 3,
      userGroupId: 'UG-CSH',
      selectedBusiness: ['CMP-1'],
      selectedBranch: ['BR-1'],
      selectedOutlet: [1],
    });

    expect(tx.user.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          username: 'cashier1',
          email: 'aishath@bnf.mv',
          isTemporaryPassword: true,
          requireChangeOnLogin: true,
          avatar: 'AA',
        }),
      }),
    );
    expect(tx.userCompanyAccess.createMany).toHaveBeenCalled();
    expect(tx.userScreenAuthorization.createMany).toHaveBeenCalled();
    expect(created.id).toBe(10);
  });

  it('prevents modifying system account, non-ADM modifying ADM, or self-deactivation', async () => {
    const { prisma, auditService, changeLogService } = createMocks();
    const service = new UsersService(prisma, auditService, changeLogService);

    (prisma.user.findUnique as jest.Mock).mockResolvedValueOnce({ ...serializedDbUser, username: 'system' });
    await expect(service.update(adminActor, 10, { fullName: 'Hack' })).rejects.toThrow(ForbiddenException);

    (prisma.user.findUnique as jest.Mock).mockResolvedValueOnce({
      ...serializedDbUser,
      role: { id: 1, code: 'ADM', name: 'System Administrator' },
    });
    await expect(service.update(mgrActor, 10, { fullName: 'Hack' })).rejects.toThrow(ForbiddenException);

    (prisma.user.findUnique as jest.Mock).mockResolvedValueOnce({ ...serializedDbUser, id: 1 });
    await expect(service.toggleStatus(adminActor, 1)).rejects.toThrow(/cannot deactivate your own/i);
  });

  it('deactivating a user or resetting password immediately revokes all active refresh tokens', async () => {
    const { prisma, tx, auditService, changeLogService } = createMocks();
    const service = new UsersService(prisma, auditService, changeLogService);

    // toggleStatus active -> inactive
    (prisma.user.findUnique as jest.Mock)
      .mockResolvedValueOnce({ ...serializedDbUser, id: 10, isActive: true })
      .mockResolvedValueOnce({ ...serializedDbUser, id: 10, isActive: false });
    tx.user.update.mockResolvedValueOnce({ ...serializedDbUser, isActive: false });

    const deactivated = await service.toggleStatus(adminActor, 10);
    expect(tx.refreshToken.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 10, revokedAt: null } }),
    );
    expect(deactivated.status).toBe(0);

    // resetPassword
    (prisma.user.findUnique as jest.Mock).mockResolvedValueOnce({ ...serializedDbUser, id: 10 });
    tx.user.update.mockResolvedValueOnce({ ...serializedDbUser, isTemporaryPassword: true, requireChangeOnLogin: true });

    const resetRes = await service.resetPassword(adminActor, 10, { newPassword: 'TempPassword@123' });
    expect(resetRes).toEqual({ reset: true, userId: 10 });
    expect(tx.refreshToken.updateMany).toHaveBeenCalledTimes(2);
  });

  it('saveGroup upserts user group and maps default screen rows', async () => {
    const { prisma, tx, auditService, changeLogService } = createMocks();
    tx.userGroup.findUnique.mockResolvedValue(null);
    tx.userGroup.upsert.mockResolvedValue({ id: 7, userGroupId: 'UG-FIN', groupCode: 'FIN', name: 'Finance Team' });
    tx.screen.findMany.mockResolvedValue([{ id: 11, screenId: 'SCR-01' }]);
    (prisma.userGroup.findMany as jest.Mock).mockResolvedValue([
      {
        id: 7,
        userGroupId: 'UG-FIN',
        groupCode: 'FIN',
        name: 'Finance Team',
        description: '',
        defaultRoleId: 2,
        defaultRole: { name: 'Finance' },
        defaultBadge: 'Finance',
        isAllFullAuth: false,
        _count: { users: 0 },
        screenDefaults: [],
      },
    ]);

    const service = new UsersService(prisma, auditService, changeLogService);
    const saved = await service.saveGroup(adminActor, {
      code: 'fin',
      name: 'Finance Team',
      defaultRoleId: 2,
      defaultScreens: [
        { screenId: 'SCR-01', authLevel: 2, canAccess: true, canCreate: true, canEdit: true, canApprove: false, canExport: true },
      ],
    });

    expect(tx.userGroupScreenDefault.createMany).toHaveBeenCalledTimes(1);
    expect(saved?.code).toBe('FIN');
  });

  it('persists, reads, and resets per-user grid column preferences without overwriting other preferences', async () => {
    const { prisma, tx, auditService, changeLogService } = createMocks();
    const service = new UsersService(prisma, auditService, changeLogService);

    // Save grid preference while preserving unrelated preferences (e.g. theme)
    tx.user.findUnique.mockResolvedValueOnce({
      id: 1,
      preferences: {
        theme: 'navy',
        gridColumns: {
          'existing-grid': { order: ['code', 'name'], hidden: [], updatedAt: '2026-12-08T00:00:00.000Z' },
        },
      },
    });
    tx.user.update.mockResolvedValueOnce({ id: 1 });

    const saved = await service.saveMyGridPreference(adminActor, 'cashier-payment-register', {
      order: ['amount', 'doc-id', 'doc-id', 'vendor'],
      hidden: ['department'],
    });

    expect(saved.gridKey).toBe('cashier-payment-register');
    expect(saved.preference.order).toEqual(['amount', 'doc-id', 'vendor']);
    expect(saved.preference.hidden).toEqual(['department']);
    expect(tx.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 1 },
        data: expect.objectContaining({
          preferences: expect.objectContaining({
            theme: 'navy',
            gridColumns: expect.objectContaining({
              'existing-grid': expect.any(Object),
              'cashier-payment-register': expect.objectContaining({
                order: ['amount', 'doc-id', 'vendor'],
                hidden: ['department'],
              }),
            }),
          }),
        }),
      }),
    );

    // Read back persisted preferences
    (prisma.user.findUnique as jest.Mock).mockResolvedValueOnce({
      id: 1,
      preferences: {
        gridColumns: {
          'cashier-payment-register': {
            order: ['amount', 'doc-id', 'vendor'],
            hidden: ['department'],
            updatedAt: '2026-12-08T01:00:00.000Z',
          },
        },
      },
    });
    const loaded = await service.getMyGridPreferences(1);
    expect(loaded['cashier-payment-register']).toMatchObject({
      order: ['amount', 'doc-id', 'vendor'],
      hidden: ['department'],
    });

    // Reset single grid preference preserves other grids
    tx.user.findUnique.mockResolvedValueOnce({
      id: 1,
      preferences: {
        theme: 'navy',
        gridColumns: {
          'existing-grid': { order: ['code', 'name'], hidden: [], updatedAt: '2026-12-08T00:00:00.000Z' },
          'cashier-payment-register': { order: ['amount', 'doc-id'], hidden: ['department'], updatedAt: '2026-12-08T01:00:00.000Z' },
        },
      },
    });
    tx.user.update.mockResolvedValueOnce({ id: 1 });

    const resetRes = await service.resetMyGridPreference(adminActor, 'cashier-payment-register');
    expect(resetRes.reset).toBe(true);
    expect(resetRes.gridColumns['cashier-payment-register']).toBeUndefined();
    expect(resetRes.gridColumns['existing-grid']).toBeDefined();

    // updateMe merges preferences instead of clobbering gridColumns
    tx.user.findUnique.mockResolvedValueOnce({
      ...serializedDbUser,
      id: 1,
      preferences: {
        gridColumns: { 'existing-grid': { order: ['name', 'code'], hidden: [] } },
      },
    });
    tx.user.update.mockResolvedValueOnce({ ...serializedDbUser, id: 1 });
    (prisma.user.findUnique as jest.Mock).mockResolvedValueOnce({ ...serializedDbUser, id: 1 });

    await service.updateMe(adminActor, { preferences: { compactMode: true } });
    expect(tx.user.update).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          preferences: expect.objectContaining({
            compactMode: true,
            gridColumns: { 'existing-grid': { order: ['name', 'code'], hidden: [] } },
          }),
        }),
      }),
    );
  });

  it('validates, persists, and auto-clears defaultCompanyId on create, update, and updateMe', async () => {
    const { prisma, tx, auditService, changeLogService } = createMocks();
    const service = new UsersService(prisma, auditService, changeLogService);

    // 1. create with permitted defaultCompanyId succeeds
    (prisma.role.findUnique as jest.Mock).mockResolvedValueOnce({ id: 3, code: 'CSH', name: 'Outlet Cashier' });
    tx.company.findUnique.mockResolvedValueOnce({ id: 1 });
    tx.user.create.mockResolvedValueOnce({ id: 10, username: 'cashier1', isActive: true, defaultCompanyId: 1 });
    (prisma.user.findUnique as jest.Mock).mockResolvedValueOnce({ ...serializedDbUser, defaultCompanyId: 1 });

    const created = await service.create(adminActor, {
      userName: 'cashier1',
      fullName: 'Aishath Ali',
      email: 'aishath@bnf.mv',
      systemUserRoleId: 3,
      selectedBusiness: [1],
      defaultCompanyId: 1,
    });
    expect(created.defaultCompanyId).toBe(1);
    expect(tx.user.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ defaultCompanyId: 1 }) }),
    );

    // 2. create allows unrestricted ADM to pick any existing company
    (prisma.role.findUnique as jest.Mock).mockResolvedValueOnce({ id: 1, code: 'ADM', name: 'System Administrator' });
    tx.company.findUnique.mockResolvedValueOnce({ id: 6 });
    tx.user.create.mockResolvedValueOnce({ id: 11, username: 'admin2', isActive: true, defaultCompanyId: 6 });
    (prisma.user.findUnique as jest.Mock).mockResolvedValueOnce({
      ...serializedDbUser,
      id: 11,
      role: { id: 1, code: 'ADM', name: 'System Administrator' },
      companyAccess: [],
      defaultCompanyId: 6,
    });

    const createdAdmin = await service.create(adminActor, {
      userName: 'admin2',
      fullName: 'Admin Two',
      email: 'admin2@bnf.mv',
      systemUserRoleId: 1,
      selectedBusiness: [],
      defaultCompanyId: 6,
    });
    expect(createdAdmin.defaultCompanyId).toBe(6);

    // 3. create rejects non-existent defaultCompanyId or unpermitted defaultCompanyId
    (prisma.role.findUnique as jest.Mock).mockResolvedValueOnce({ id: 3, code: 'CSH', name: 'Outlet Cashier' });
    tx.company.findUnique.mockResolvedValueOnce(null);
    await expect(
      service.create(adminActor, {
        userName: 'badco',
        fullName: 'Bad Co',
        email: 'bad@bnf.mv',
        systemUserRoleId: 3,
        selectedBusiness: [1],
        defaultCompanyId: 999,
      }),
    ).rejects.toThrow(BadRequestException);

    (prisma.role.findUnique as jest.Mock).mockResolvedValueOnce({ id: 3, code: 'CSH', name: 'Outlet Cashier' });
    tx.company.findUnique.mockResolvedValueOnce({ id: 6 });
    await expect(
      service.create(adminActor, {
        userName: 'unperm',
        fullName: 'Unpermitted',
        email: 'unperm@bnf.mv',
        systemUserRoleId: 3,
        selectedBusiness: [1],
        defaultCompanyId: 6,
      }),
    ).rejects.toThrow(BadRequestException);

    // 4. update rejects defaultCompanyId outside effectiveCompanyIds
    (prisma.user.findUnique as jest.Mock).mockResolvedValueOnce({
      ...serializedDbUser,
      defaultCompanyId: 1,
    });
    tx.company.findUnique.mockResolvedValueOnce({ id: 6 });
    await expect(service.update(adminActor, 10, { defaultCompanyId: 6 })).rejects.toThrow(
      BadRequestException,
    );

    // 5. update auto-clears defaultCompanyId when removing that company from selectedBusiness
    (prisma.user.findUnique as jest.Mock)
      .mockResolvedValueOnce({ ...serializedDbUser, defaultCompanyId: 1 })
      .mockResolvedValueOnce({ ...serializedDbUser, companyAccess: [{ companyId: 6 }], defaultCompanyId: null });
    tx.user.update.mockResolvedValueOnce({ ...serializedDbUser, defaultCompanyId: null });

    const updated = await service.update(adminActor, 10, { selectedBusiness: [6] });
    expect(tx.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 10 },
        data: expect.objectContaining({ defaultCompanyId: null }),
      }),
    );
    expect(updated.defaultCompanyId).toBeNull();

    // 6. updateMe allows permitted company and blocks restricted user picking unpermitted company
    const scopedActor: AuthenticatedUser = {
      ...mgrActor,
      id: 10,
      companyIds: [1],
      branchIds: [1],
      outletIds: [1],
    };
    (prisma.company.findUnique as jest.Mock).mockResolvedValueOnce({ id: 1 });
    tx.user.findUnique.mockResolvedValueOnce({ ...serializedDbUser, id: 10, defaultCompanyId: null });
    tx.user.update.mockResolvedValueOnce({ ...serializedDbUser, id: 10, defaultCompanyId: 1 });
    (prisma.user.findUnique as jest.Mock).mockResolvedValueOnce({ ...serializedDbUser, id: 10, defaultCompanyId: 1 });

    const selfUpdated = await service.updateMe(scopedActor, { defaultCompanyId: 1 });
    expect(selfUpdated.defaultCompanyId).toBe(1);

    await expect(service.updateMe(scopedActor, { defaultCompanyId: 6 })).rejects.toThrow(
      ForbiddenException,
    );
  });
});
