import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { RolesService } from './roles.service';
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
    role: {
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    rolePermission: {
      createMany: jest.fn(),
      upsert: jest.fn(),
    },
  };
  const prisma = {
    role: { findMany: jest.fn() },
    $transaction: jest.fn((fn: (client: typeof tx) => unknown) => fn(tx)),
  } as unknown as PrismaService;
  const auditService = { log: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;
  const changeLogService = {
    logCreate: jest.fn().mockResolvedValue(undefined),
    logUpdate: jest.fn().mockResolvedValue(undefined),
  } as unknown as ChangeLogService;
  return { prisma, tx, auditService, changeLogService };
}

describe('RolesService', () => {
  it('lists all roles with default permission matrices merged with saved permissions', async () => {
    const { prisma, auditService, changeLogService } = createMocks();
    (prisma.role.findMany as jest.Mock).mockResolvedValue([
      {
        id: 2,
        code: 'CSH',
        name: 'Outlet Cashier',
        description: 'Handles cash',
        isActive: true,
        _count: { users: 4 },
        permissions: [
          {
            moduleKey: 'cashDeposit',
            canRead: true,
            canCreate: true,
            canUpdate: false,
            canDelete: false,
            canApprove: false,
            canUnblock: false,
          },
        ],
      },
    ]);

    const service = new RolesService(prisma, auditService, changeLogService);
    const roles = await service.findAll();

    expect(roles).toHaveLength(1);
    expect(roles[0].usersCount).toBe(4);
    expect(roles[0].permissions.cashDeposit).toEqual({
      read: true,
      create: true,
      update: false,
      delete: false,
      approve: false,
      unblock: false,
    });
    expect(roles[0].permissions.pettyCash.read).toBe(false);
  });

  it('creates a new role, initializes all 11 default module permissions, and logs audit + changeLog', async () => {
    const { prisma, tx, auditService, changeLogService } = createMocks();
    tx.role.create.mockResolvedValue({
      id: 5,
      code: 'AUD',
      name: 'Internal Auditor',
      description: 'Audit access',
      isActive: true,
    });
    (prisma.role.findMany as jest.Mock).mockResolvedValue([
      { id: 5, code: 'AUD', name: 'Internal Auditor', description: 'Audit access', isActive: true, _count: { users: 0 }, permissions: [] },
    ]);

    const service = new RolesService(prisma, auditService, changeLogService);
    const created = await service.create(actor, { code: ' aud ', name: ' Internal Auditor ', description: 'Audit access' });

    expect(tx.role.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ code: 'AUD', name: 'Internal Auditor' }),
      }),
    );
    expect(tx.rolePermission.createMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.arrayContaining([expect.objectContaining({ roleId: 5, moduleKey: 'cashDeposit', canRead: true })]) }),
    );
    expect(changeLogService.logCreate).toHaveBeenCalled();
    expect(auditService.log).toHaveBeenCalled();
    expect(created?.code).toBe('AUD');
  });

  it('protects System Administrator (ADM) from code change or deactivation', async () => {
    const { prisma, tx, auditService, changeLogService } = createMocks();
    tx.role.findUnique.mockResolvedValue({
      id: 1,
      code: 'ADM',
      name: 'System Administrator',
      isActive: true,
      _count: { users: 1 },
    });

    const service = new RolesService(prisma, auditService, changeLogService);

    await expect(
      service.update(actor, 1, { code: 'SUPER', name: 'Super Admin', status: 1 }),
    ).rejects.toThrow(ForbiddenException);

    await expect(
      service.update(actor, 1, { code: 'ADM', name: 'System Administrator', status: 0 }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('prevents deactivating a role that still has active users assigned', async () => {
    const { prisma, tx, auditService, changeLogService } = createMocks();
    tx.role.findUnique.mockResolvedValue({
      id: 3,
      code: 'FIN',
      name: 'Finance Officer',
      isActive: true,
      _count: { users: 2 },
    });

    const service = new RolesService(prisma, auditService, changeLogService);
    await expect(
      service.update(actor, 3, { code: 'FIN', name: 'Finance Officer', status: 0 }),
    ).rejects.toThrow(BadRequestException);
  });

  it('throws NotFoundException when updating a non-existent role', async () => {
    const { prisma, tx, auditService, changeLogService } = createMocks();
    tx.role.findUnique.mockResolvedValue(null);
    const service = new RolesService(prisma, auditService, changeLogService);

    await expect(
      service.update(actor, 999, { code: 'X', name: 'Missing' }),
    ).rejects.toThrow(NotFoundException);
  });

  it('rejects unknown module keys in updatePermissions and upserts valid modules', async () => {
    const { prisma, tx, auditService, changeLogService } = createMocks();
    tx.role.findUnique.mockResolvedValue({
      id: 2,
      code: 'CSH',
      name: 'Cashier',
      permissions: [],
    });
    (prisma.role.findMany as jest.Mock).mockResolvedValue([
      { id: 2, code: 'CSH', name: 'Cashier', description: '', isActive: true, _count: { users: 1 }, permissions: [] },
    ]);

    const service = new RolesService(prisma, auditService, changeLogService);

    await expect(
      service.updatePermissions(actor, 2, {
        permissions: { nonexistentModule: { read: true, create: false, update: false, delete: false, approve: false, unblock: false } },
      }),
    ).rejects.toThrow(BadRequestException);

    await service.updatePermissions(actor, 2, {
      permissions: {
        cashDeposit: { read: true, create: true, update: true, delete: false, approve: false, unblock: false },
      },
    });
    expect(tx.rolePermission.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { roleId_moduleKey: { roleId: 2, moduleKey: 'cashDeposit' } },
      }),
    );
    expect(changeLogService.logUpdate).toHaveBeenCalled();
  });
});
