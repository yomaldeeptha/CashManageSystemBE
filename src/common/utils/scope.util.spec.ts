import { BadRequestException, ForbiddenException } from '@nestjs/common';
import {
  applyEntityScopeToWhere,
  assertEntityScope,
  getEffectiveScope,
  invalidateAdminScopeCache,
  isUnrestrictedAdmin,
} from './scope.util';
import { PrismaService } from '../../database/prisma.service';
import { AuthenticatedUser } from '../interfaces/authenticated-user.interface';

function makeUser(overrides: Partial<AuthenticatedUser> = {}): AuthenticatedUser {
  return {
    id: 1,
    empNo: 'EMP-001',
    username: 'admin',
    fullName: 'System Admin',
    email: 'admin@bnf.mv',
    designation: 'Administrator',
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
    ...overrides,
  };
}

describe('scope.util', () => {
  beforeEach(() => {
    invalidateAdminScopeCache();
  });

  describe('isUnrestrictedAdmin', () => {
    it('returns true for ADM without explicit scope restrictions', () => {
      expect(isUnrestrictedAdmin(makeUser())).toBe(true);
    });

    it('returns false for ADM when explicit company/branch/outlet scope is assigned', () => {
      expect(isUnrestrictedAdmin(makeUser({ companyIds: [1] }))).toBe(false);
    });

    it('returns false for non-admin roles even with empty scope arrays', () => {
      expect(isUnrestrictedAdmin(makeUser({ roleCode: 'CSH', roleName: 'Cashier' }))).toBe(false);
    });
  });

  describe('getEffectiveScope', () => {
    it('loads all companies, branches, and outlets for unrestricted admins', async () => {
      const prisma = {
        company: { findMany: jest.fn().mockResolvedValue([{ id: 1 }, { id: 2 }]) },
        branch: { findMany: jest.fn().mockResolvedValue([{ id: 10 }, { id: 20 }]) },
        outlet: { findMany: jest.fn().mockResolvedValue([{ id: 100 }, { id: 200 }]) },
      } as unknown as PrismaService;

      const scope = await getEffectiveScope(prisma, makeUser());
      expect(scope).toEqual({
        unrestricted: true,
        companyIds: [1, 2],
        branchIds: [10, 20],
        outletIds: [100, 200],
      });
    });

    it('derives branch access from direct outlet assignments for scoped cashiers', async () => {
      const prisma = {
        branch: {
          findMany: jest.fn().mockResolvedValue([
            { id: 10, companyId: 1 },
            { id: 11, companyId: 1 },
          ]),
        },
        outlet: {
          findMany: jest.fn().mockResolvedValue([
            { id: 101, branchId: 10 },
            { id: 102, branchId: 11 },
          ]),
        },
      } as unknown as PrismaService;

      const cashier = makeUser({
        roleCode: 'CSH',
        roleName: 'Outlet Cashier',
        companyIds: [1],
        branchIds: [],
        outletIds: [101],
      });

      const scope = await getEffectiveScope(prisma, cashier);
      expect(scope).toEqual({
        unrestricted: false,
        companyIds: [1],
        branchIds: [10],
        outletIds: [101],
      });
    });

    it('grants all outlets under assigned branches when branchIds are set without outletIds', async () => {
      const prisma = {
        branch: { findMany: jest.fn().mockResolvedValue([{ id: 10, companyId: 1 }, { id: 11, companyId: 1 }]) },
        outlet: { findMany: jest.fn().mockResolvedValue([{ id: 101, branchId: 10 }, { id: 102, branchId: 11 }]) },
      } as unknown as PrismaService;

      const mgr = makeUser({
        roleCode: 'MGR',
        roleName: 'Branch Manager',
        companyIds: [1],
        branchIds: [11],
        outletIds: [],
      });

      const scope = await getEffectiveScope(prisma, mgr);
      expect(scope.outletIds).toEqual([102]);
      expect(scope.branchIds).toEqual([11]);
    });

    it('grants all branches and outlets of permitted companies when non-admin user has company-only permission', async () => {
      const prisma = {
        branch: {
          findMany: jest.fn().mockResolvedValue([
            { id: 10, companyId: 1 },
            { id: 11, companyId: 1 },
          ]),
        },
        outlet: {
          findMany: jest.fn().mockResolvedValue([
            { id: 101, branchId: 10 },
            { id: 102, branchId: 11 },
          ]),
        },
      } as unknown as PrismaService;

      const companyUser = makeUser({
        roleCode: 'CSH',
        roleName: 'Outlet Cashier',
        companyIds: [1],
        branchIds: [],
        outletIds: [],
      });

      const scope = await getEffectiveScope(prisma, companyUser);
      expect(scope).toEqual({
        unrestricted: false,
        companyIds: [1],
        branchIds: [10, 11],
        outletIds: [101, 102],
      });
    });

    it('returns empty scope for non-admin user with no company/branch/outlet permissions', async () => {
      const prisma = {
        branch: { findMany: jest.fn().mockResolvedValue([{ id: 10, companyId: 1 }]) },
        outlet: { findMany: jest.fn().mockResolvedValue([{ id: 101, branchId: 10 }]) },
      } as unknown as PrismaService;

      const noAccess = makeUser({
        roleCode: 'CSH',
        roleName: 'Outlet Cashier',
        companyIds: [],
        branchIds: [],
        outletIds: [],
      });

      const scope = await getEffectiveScope(prisma, noAccess);
      expect(scope).toEqual({
        unrestricted: false,
        companyIds: [],
        branchIds: [],
        outletIds: [],
      });
    });
  });

  describe('assertEntityScope', () => {
    it('rejects missing companyId when branch/outlet cannot derive one', async () => {
      const prisma = {} as PrismaService;
      await expect(assertEntityScope(prisma, makeUser(), {})).rejects.toThrow(BadRequestException);
    });

    it('rejects branch/company hierarchy mismatch', async () => {
      const prisma = {
        branch: { findUnique: jest.fn().mockResolvedValue({ id: 10, name: 'Male', companyId: 2 }) },
        company: { findUnique: jest.fn().mockResolvedValue({ id: 1, name: 'Company A' }) },
      } as unknown as PrismaService;

      await expect(
        assertEntityScope(prisma, makeUser(), { companyId: 1, branchId: 10 }),
      ).rejects.toThrow('Branch "Male" does not belong to Company "Company A".');
    });

    it('rejects outlet/branch hierarchy mismatch', async () => {
      const prisma = {
        outlet: { findUnique: jest.fn().mockResolvedValue({ id: 100, name: 'Cafe 1', branchId: 11 }) },
        branch: { findUnique: jest.fn().mockResolvedValue({ id: 10, name: 'Male', companyId: 1 }) },
        company: { findUnique: jest.fn().mockResolvedValue({ id: 1, name: 'Company A' }) },
      } as unknown as PrismaService;

      await expect(
        assertEntityScope(prisma, makeUser(), { companyId: 1, branchId: 10, outletId: 100 }),
      ).rejects.toThrow('Outlet "Cafe 1" does not belong to Branch "Male".');
    });

    it('enforces ForbiddenException when scoped user accesses unauthorized outlet', async () => {
      const prisma = {
        outlet: {
          findUnique: jest.fn().mockResolvedValue({ id: 102, name: 'Restricted Cafe', branchId: 10 }),
          findMany: jest.fn().mockResolvedValue([{ id: 101, branchId: 10 }, { id: 102, branchId: 10 }]),
        },
        branch: {
          findUnique: jest.fn().mockResolvedValue({ id: 10, name: 'Male', companyId: 1 }),
          findMany: jest.fn().mockResolvedValue([{ id: 10, companyId: 1 }]),
        },
        company: { findUnique: jest.fn().mockResolvedValue({ id: 1, name: 'Company A' }) },
      } as unknown as PrismaService;

      const scopedUser = makeUser({
        roleCode: 'CSH',
        roleName: 'Cashier',
        companyIds: [1],
        outletIds: [101],
      });

      await expect(
        assertEntityScope(prisma, scopedUser, { companyId: 1, outletId: 102 }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('resolves fallback branchId when only companyId is supplied', async () => {
      const prisma = {
        company: {
          findUnique: jest.fn().mockResolvedValue({ id: 1, name: 'Company A' }),
          findMany: jest.fn().mockResolvedValue([{ id: 1 }]),
        },
        branch: {
          findMany: jest.fn().mockResolvedValue([{ id: 10 }]),
          findFirst: jest.fn().mockResolvedValue({ id: 10, companyId: 1 }),
        },
        outlet: { findMany: jest.fn().mockResolvedValue([{ id: 101 }]) },
      } as unknown as PrismaService;

      const resolved = await assertEntityScope(prisma, makeUser(), { companyId: 1 });
      expect(resolved).toEqual({ companyId: 1, branchId: 10, outletId: null });
    });
  });

  describe('applyEntityScopeToWhere', () => {
    const scoped = {
      unrestricted: false,
      companyIds: [1],
      branchIds: [10],
      outletIds: [101, 102],
    };

    it('blocks scoped user from querying out-of-scope company, branch, or outlet', () => {
      expect(() => applyEntityScopeToWhere({}, scoped, { companyId: 2 })).toThrow(ForbiddenException);
      expect(() =>
        applyEntityScopeToWhere({}, scoped, { branchId: 99 }, { includeBranch: true }),
      ).toThrow(ForbiddenException);
      expect(() => applyEntityScopeToWhere({}, scoped, { outletId: 999 })).toThrow(ForbiddenException);
    });

    it('supports allowNullOutlet for header/main-cashier records alongside scoped outlets', () => {
      const where: Record<string, unknown> = {};
      applyEntityScopeToWhere(where, scoped, {}, { includeBranch: true, includeOutlet: true, allowNullOutlet: true });

      expect(where).toEqual({
        companyId: { in: [1] },
        branchId: { in: [10] },
        AND: [{ OR: [{ outletId: null }, { outletId: { in: [101, 102] } }] }],
      });
    });

    it('allows unrestricted admin to filter by specific IDs or omit filters for all records', () => {
      const unrestricted = { unrestricted: true, companyIds: [1, 2], branchIds: [10], outletIds: [101] };
      const whereAll: Record<string, unknown> = {};
      applyEntityScopeToWhere(whereAll, unrestricted, { companyId: 'all', outletId: '' });
      expect(whereAll).toEqual({});

      const whereSpecific: Record<string, unknown> = {};
      applyEntityScopeToWhere(whereSpecific, unrestricted, { companyId: '2', outletId: '101' });
      expect(whereSpecific).toEqual({ companyId: 2, outletId: 101 });
    });
  });
});
