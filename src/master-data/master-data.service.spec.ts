import { BadRequestException, NotFoundException } from '@nestjs/common';
import Decimal from 'decimal.js';
import { MasterDataService } from './master-data.service';
import { PrismaService } from '../database/prisma.service';
import { AuditService } from '../audit/audit.service';
import { ExchangeRateResolverService } from '../common/services/exchange-rate-resolver.service';
import { ChangeLogService } from '../common/audit/audit.service';
import { AuthenticatedUser } from '../common/interfaces/authenticated-user.interface';

const adminUser: AuthenticatedUser = {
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
    company: { create: jest.fn(), findUnique: jest.fn(), update: jest.fn(), delete: jest.fn() },
    currency: { create: jest.fn(), findUnique: jest.fn(), update: jest.fn(), delete: jest.fn() },
    outlet: { create: jest.fn(), findUnique: jest.fn(), update: jest.fn(), delete: jest.fn() },
    floatAccount: { findUnique: jest.fn(), update: jest.fn(), delete: jest.fn() },
    vendor: { findUnique: jest.fn(), delete: jest.fn() },
    jobRole: { create: jest.fn(), findUnique: jest.fn(), update: jest.fn(), delete: jest.fn() },
    employee: { create: jest.fn(), findUnique: jest.fn(), update: jest.fn(), delete: jest.fn(), count: jest.fn().mockResolvedValue(0) },
    cashierPayment: { count: jest.fn().mockResolvedValue(0) },
    cashierSettlement: { count: jest.fn().mockResolvedValue(0) },
    mainCashierPayment: { count: jest.fn().mockResolvedValue(0) },
    pettyCashAdvance: { count: jest.fn().mockResolvedValue(0) },
    floatReimbursement: { count: jest.fn().mockResolvedValue(0) },
    pettyCashBillLine: { count: jest.fn().mockResolvedValue(0) },
  };
  const prisma = {
    company: { findMany: jest.fn().mockResolvedValue([]) },
    branch: { findMany: jest.fn().mockResolvedValue([]) },
    outlet: { findMany: jest.fn().mockResolvedValue([]) },
    currency: { findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
    jobRole: { findMany: jest.fn().mockResolvedValue([]) },
    employee: { findMany: jest.fn().mockResolvedValue([]) },
    $transaction: jest.fn((fn: (client: typeof tx) => unknown) => fn(tx)),
  } as unknown as PrismaService;
  const auditService = { log: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;
  const fxResolver = {
    getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'MVR', symbol: 'Rf' }),
    resolveRate: jest.fn().mockResolvedValue(new Decimal('15.42')),
  } as unknown as ExchangeRateResolverService;
  const changeLogService = {
    logCreate: jest.fn().mockResolvedValue(undefined),
    logUpdate: jest.fn().mockResolvedValue(undefined),
    logDelete: jest.fn().mockResolvedValue(undefined),
    logAction: jest.fn().mockResolvedValue(undefined),
  } as unknown as ChangeLogService;
  return { prisma, tx, auditService, fxResolver, changeLogService };
}

describe('MasterDataService', () => {
  it('resolves currency IDs from integer, numeric string, or ISO code and rejects unknown currency', async () => {
    const { prisma, auditService, fxResolver, changeLogService } = createMocks();
    const service = new MasterDataService(prisma, auditService, fxResolver, changeLogService);

    expect(await service.resolveCurrencyId(3)).toBe(3);
    expect(await service.resolveCurrencyId('5')).toBe(5);

    (prisma.currency.findUnique as jest.Mock).mockResolvedValueOnce({ id: 2, code: 'MVR' });
    expect(await service.resolveCurrencyId('mvr')).toBe(2);

    (prisma.currency.findUnique as jest.Mock).mockResolvedValueOnce(null);
    await expect(service.resolveCurrencyId('XYZ')).rejects.toThrow(BadRequestException);
  });

  it('rejects unsupported catalog keys on create, toggleStatus, and deleteRecord', async () => {
    const { prisma, auditService, fxResolver, changeLogService } = createMocks();
    const service = new MasterDataService(prisma, auditService, fxResolver, changeLogService);

    await expect(service.createRecord('unknownCatalog', adminUser, {})).rejects.toThrow(BadRequestException);
    await expect(service.toggleStatus('unknownCatalog', 1, adminUser)).rejects.toThrow(BadRequestException);
    await expect(service.deleteRecord('unknownCatalog', 1, adminUser)).rejects.toThrow(BadRequestException);
  });

  it('protects System Primary Base Currency and positive-balance Float Account from deactivation', async () => {
    const { prisma, tx, auditService, fxResolver, changeLogService } = createMocks();
    const service = new MasterDataService(prisma, auditService, fxResolver, changeLogService);

    tx.currency.findUnique.mockResolvedValueOnce({ id: 1, code: 'MVR', isBase: true, isActive: true });
    await expect(service.toggleStatus('currency', 1, adminUser)).rejects.toThrow(
      /Cannot deactivate the active System Primary Base Currency/,
    );

    tx.floatAccount.findUnique.mockResolvedValueOnce({ id: 2, isActive: true, currentBalance: '2500.00' });
    await expect(service.toggleStatus('floatAccount', 2, adminUser)).rejects.toThrow(
      /Cannot deactivate a Float Account with a positive remaining balance/,
    );
  });

  it('protects referenced vendors, base currency, and active float accounts from deletion', async () => {
    const { prisma, tx, auditService, fxResolver, changeLogService } = createMocks();
    const service = new MasterDataService(prisma, auditService, fxResolver, changeLogService);

    tx.currency.findUnique.mockResolvedValueOnce({ id: 1, code: 'MVR', isBase: true });
    await expect(service.deleteRecord('currency', 1, adminUser)).rejects.toThrow(
      /Cannot delete the active System Primary Base Currency/,
    );

    tx.floatAccount.findUnique.mockResolvedValueOnce({ id: 2, currentBalance: '0' });
    tx.cashierPayment.count.mockResolvedValueOnce(3);
    await expect(service.deleteRecord('floatAccount', 2, adminUser)).rejects.toThrow(
      /referenced by existing financial transactions/,
    );

    tx.vendor.findUnique.mockResolvedValueOnce({ id: 4, name: 'Utility Corp' });
    tx.pettyCashBillLine.count.mockResolvedValueOnce(1);
    await expect(service.deleteRecord('vendor', 4, adminUser)).rejects.toThrow(
      /referenced by payment vouchers or bill submissions/,
    );
  });

  it('deletes unreferenced master record cleanly and records audit + changeLog', async () => {
    const { prisma, tx, auditService, fxResolver, changeLogService } = createMocks();
    const service = new MasterDataService(prisma, auditService, fxResolver, changeLogService);

    tx.vendor.findUnique.mockResolvedValueOnce({ id: 9, name: 'Unused Vendor' });
    const res = await service.deleteRecord('vendor', 9, adminUser);

    expect(tx.vendor.delete).toHaveBeenCalledWith({ where: { id: 9 } });
    expect(changeLogService.logDelete).toHaveBeenCalled();
    expect(auditService.log).toHaveBeenCalled();
    expect(res).toEqual({ deleted: true, id: 9 });
  });

  it('throws NotFoundException when deleting a non-existent master record', async () => {
    const { prisma, tx, auditService, fxResolver, changeLogService } = createMocks();
    tx.vendor.findUnique.mockResolvedValueOnce(null);
    const service = new MasterDataService(prisma, auditService, fxResolver, changeLogService);

    await expect(service.deleteRecord('vendor', 999, adminUser)).rejects.toThrow(NotFoundException);
  });

  it('resolves live exchange rates defaulting target currency to systemBaseCurrency (MVR)', async () => {
    const { prisma, auditService, fxResolver, changeLogService } = createMocks();
    const service = new MasterDataService(prisma, auditService, fxResolver, changeLogService);

    const res = await service.resolveExchangeRate('usd');
    expect(fxResolver.resolveRate).toHaveBeenCalledWith('usd', 'MVR');
    expect(res).toEqual({
      from: 'USD',
      to: 'MVR',
      rate: 15.42,
      systemBaseCurrency: 'MVR',
      systemBaseSymbol: 'Rf',
    });
  });

  it('filters listed company records by search keyword (case-insensitive)', async () => {
    const { prisma, auditService, fxResolver, changeLogService } = createMocks();
    (prisma.company.findMany as jest.Mock).mockResolvedValue([
      { id: 1, code: 'BFM', name: 'Brew & Feast Maldives', registrationNo: 'C1', taxId: 'T1', country: 'Maldives', baseCurrencyCode: 'MVR', isActive: true },
      { id: 2, code: 'OTH', name: 'Other Group', registrationNo: 'C2', taxId: 'T2', country: 'Maldives', baseCurrencyCode: 'USD', isActive: true },
    ]);
    const service = new MasterDataService(prisma, auditService, fxResolver, changeLogService);

    const filtered = await service.listCatalog('company', adminUser, { search: 'brew' });
    expect(filtered).toHaveLength(1);
    expect(filtered[0].code).toBe('BFM');
  });

  it('includes companyId on listed outlet records and scopes outlet queries by companyId', async () => {
    const { prisma, auditService, fxResolver, changeLogService } = createMocks();
    (prisma.outlet.findMany as jest.Mock).mockResolvedValue([
      {
        id: 11,
        branchId: 3,
        code: 'OUT-A1',
        name: 'Company A Outlet',
        outletType: 'Cafe',
        outletLocationType: 'Airport',
        posTerminals: 2,
        cashiersCount: 4,
        isActive: true,
        glAccountId: 3,
        glAccount: { id: 3, code: '1005', name: 'Outlet Cash Clearing A/C' },
        branch: { id: 3, companyId: 7, name: 'Company A Branch' },
      },
    ]);
    const service = new MasterDataService(prisma, auditService, fxResolver, changeLogService);

    const rows = await service.listCatalog('outlet', adminUser, { companyId: 7 });
    expect(prisma.outlet.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ branch: { companyId: 7 } }),
        include: { branch: true, glAccount: true },
      }),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: 11,
      branchId: 3,
      companyId: 7,
      glAccountId: 3,
      glAccountCode: '1005 - Outlet Cash Clearing A/C',
      name: 'Company A Outlet',
      branch: 'Company A Branch',
      type: 'Cafe',
      outletType: 'Airport',
    });
  });

  it('lists Job Roles with department and employeeCount and protects assigned Job Roles from deletion', async () => {
    const { prisma, tx, auditService, fxResolver, changeLogService } = createMocks();
    (prisma.jobRole.findMany as jest.Mock).mockResolvedValue([
      {
        id: 1,
        code: 'JR-OUT-CSH',
        name: 'Outlet Cashier',
        departmentId: 4,
        department: { name: 'Outlet' },
        description: 'Handles till operations',
        _count: { employees: 2 },
        isActive: true,
      },
    ]);
    const service = new MasterDataService(prisma, auditService, fxResolver, changeLogService);

    const rows = await service.listCatalog('jobRole', adminUser);
    expect(rows).toEqual([
      expect.objectContaining({
        id: 1,
        code: 'JR-OUT-CSH',
        name: 'Outlet Cashier',
        departmentId: 4,
        department: 'Outlet',
        employeeCount: 2,
        status: 'Active',
      }),
    ]);

    tx.jobRole.findUnique.mockResolvedValueOnce({ id: 1, code: 'JR-OUT-CSH', name: 'Outlet Cashier' });
    tx.employee.count.mockResolvedValueOnce(2);
    await expect(service.deleteRecord('jobRole', 1, adminUser)).rejects.toThrow(
      /assigned to 2 Employee\(s\)/,
    );

    tx.jobRole.findUnique.mockResolvedValueOnce({ id: 2, code: 'JR-TEMP', name: 'Temporary Role' });
    tx.employee.count.mockResolvedValueOnce(0);
    const deleted = await service.deleteRecord('jobRole', 2, adminUser);
    expect(deleted).toEqual({ deleted: true, id: 2 });
  });

  it('links Employee creation to JobRole, auto-fills designation from JobRole name, and rejects invalid jobRoleId', async () => {
    const { prisma, tx, auditService, fxResolver, changeLogService } = createMocks();
    const service = new MasterDataService(prisma, auditService, fxResolver, changeLogService);

    // Invalid jobRoleId rejected
    tx.jobRole.findUnique.mockResolvedValueOnce(null);
    await expect(
      service.createRecord('employee', adminUser, {
        empNo: 'EMP-999',
        name: 'Bad Role Emp',
        jobRoleId: 999,
        departmentId: 1,
      }),
    ).rejects.toThrow(/Job Role #999 does not exist/);

    // Valid jobRoleId links and auto-fills designation when omitted
    tx.jobRole.findUnique.mockResolvedValueOnce({ id: 3, name: 'Main Cashier' });
    tx.employee.create.mockResolvedValueOnce({
      id: 42,
      empNo: 'EMP-042',
      name: 'Mariyam Ali',
      jobRoleId: 3,
      departmentId: 2,
      outletId: null,
      designation: 'Main Cashier',
      isActive: true,
    });
    (prisma.employee.findMany as jest.Mock).mockResolvedValueOnce([
      {
        id: 42,
        empNo: 'EMP-042',
        name: 'Mariyam Ali',
        jobRoleId: 3,
        jobRole: { id: 3, name: 'Main Cashier' },
        departmentId: 2,
        department: { name: 'Head Office' },
        outletId: null,
        outlet: null,
        designation: 'Main Cashier',
        email: null,
        phone: null,
        isActive: true,
      },
    ]);

    const created = await service.createRecord('employee', adminUser, {
      empNo: 'EMP-042',
      name: 'Mariyam Ali',
      jobRoleId: 3,
      departmentId: 2,
    });
    expect(tx.employee.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          jobRoleId: 3,
          designation: 'Main Cashier',
        }),
      }),
    );
    expect(created).toEqual(
      expect.objectContaining({
        id: 42,
        jobRoleId: 3,
        jobRole: 'Main Cashier',
        designation: 'Main Cashier',
      }),
    );
  });

  it('validates Outlet Type strictly as Local or Airport on outlet create', async () => {
    const { prisma, tx, auditService, fxResolver, changeLogService } = createMocks();
    const service = new MasterDataService(prisma, auditService, fxResolver, changeLogService);

    await expect(
      service.createRecord('outlet', adminUser, {
        code: 'OUT-BAD',
        name: 'Bad Outlet Type',
        branchId: 1,
        outletType: 'Resort',
      }),
    ).rejects.toThrow(/Local.*Airport/i);

    tx.outlet.create = jest.fn().mockResolvedValue({
      id: 99,
      code: 'OUT-AIR',
      name: 'Velana Airport',
      outletLocationType: 'Airport',
    });
    (prisma.outlet.findMany as jest.Mock).mockResolvedValue([
      {
        id: 99,
        branchId: 1,
        glAccountId: null,
        glAccount: null,
        code: 'OUT-AIR',
        name: 'Velana Airport',
        outletType: 'Dine-in & GrabGo',
        outletLocationType: 'Airport',
        posTerminals: 1,
        cashiersCount: 2,
        isActive: true,
        branch: { id: 1, companyId: 1, name: 'Main' },
      },
    ]);

    const res = await service.createRecord('outlet', adminUser, {
      code: 'OUT-AIR',
      name: 'Velana Airport',
      branchId: 1,
      outletType: 'Airport',
    });
    expect(tx.outlet.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          outletLocationType: 'Airport',
        }),
      }),
    );
    expect(res).toMatchObject({ outletType: 'Airport' });
  });
});
