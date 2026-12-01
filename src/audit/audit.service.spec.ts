import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { AuditService } from './audit.service';
import { PrismaService } from '../database/prisma.service';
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
  permissions: { auditExport: { read: true, create: true, update: true, delete: false, approve: false, unblock: false } },
  screenAuthorizations: {},
};

const cashierUser: AuthenticatedUser = {
  ...adminUser,
  id: 4,
  username: 'cashier1',
  fullName: 'Aishath',
  roleId: 3,
  roleCode: 'CSH',
  roleName: 'Outlet Cashier',
  companyIds: [1],
  branchIds: [10],
  outletIds: [101],
  permissions: {},
};

function createMocks() {
  const tx = {
    auditExportBatch: { create: jest.fn() },
    auditLog: { create: jest.fn() },
  };
  const prisma = {
    company: { findMany: jest.fn().mockResolvedValue([{ id: 1 }]) },
    branch: { findMany: jest.fn().mockResolvedValue([{ id: 10, companyId: 1 }]) },
    outlet: { findMany: jest.fn().mockResolvedValue([{ id: 101, branchId: 10 }]) },
    auditLog: { create: jest.fn(), count: jest.fn(), findMany: jest.fn() },
    cashDeposit: { findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
    pettyCashRequest: { findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
    salesReconciliation: { findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
    glAccount: { findMany: jest.fn().mockResolvedValue([{ code: '4000-10', name: 'Outlet Sales' }]) },
    user: { findMany: jest.fn().mockResolvedValue([]) },
    auditExportBatch: { findMany: jest.fn().mockResolvedValue([]) },
    $transaction: jest.fn((fn: (client: typeof tx) => unknown) => fn(tx)),
  } as unknown as PrismaService;
  const fxResolver = {
    getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'MVR', symbol: 'Rf' }),
  } as unknown as ExchangeRateResolverService;
  const changeLogService = { logCreate: jest.fn().mockResolvedValue(undefined) } as unknown as ChangeLogService;
  return { prisma, tx, fxResolver, changeLogService };
}

describe('AuditService', () => {
  it('blocks non-auditors from global audit log queries without entityType + entityId', async () => {
    const { prisma, fxResolver, changeLogService } = createMocks();
    const service = new AuditService(prisma, fxResolver, changeLogService);

    await expect(service.getLogs(cashierUser, {})).rejects.toThrow(ForbiddenException);
  });

  it('enforces outlet scope and throws NotFoundException for missing target documents on getLogs / addComment', async () => {
    const { prisma, fxResolver, changeLogService } = createMocks();
    const service = new AuditService(prisma, fxResolver, changeLogService);

    (prisma.cashDeposit.findUnique as jest.Mock).mockResolvedValueOnce(null);
    await expect(
      service.getLogs(cashierUser, { entityType: 'cash_deposit', entityId: 999 }),
    ).rejects.toThrow(NotFoundException);

    (prisma.cashDeposit.findUnique as jest.Mock).mockResolvedValueOnce({
      companyId: 1,
      branchId: 10,
      outletId: 999, // outside cashierUser scope
    });
    await expect(
      service.addComment(cashierUser, {
        entityType: 'cash_deposit',
        entityId: 5,
        comment: 'Unauthorized peek',
      }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('allows scoped user to add comment on an in-scope cash deposit', async () => {
    const { prisma, fxResolver, changeLogService } = createMocks();
    (prisma.cashDeposit.findUnique as jest.Mock).mockResolvedValue({
      companyId: 1,
      branchId: 10,
      outletId: 101,
    });
    const service = new AuditService(prisma, fxResolver, changeLogService);

    const res = await service.addComment(cashierUser, {
      entityType: 'cash_deposit',
      entityId: 5,
      docNo: 'CCD-005',
      comment: 'Verified envelope seal',
    });

    expect(res).toEqual({ logged: true });
    expect(prisma.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'COMMENT',
          remarks: 'Verified envelope seal',
        }),
      }),
    );
  });

  it('generates CSV export batch with formula-injection protection and exact MVR totals', async () => {
    const { prisma, tx, fxResolver, changeLogService } = createMocks();
    const docDate = new Date('2026-12-01T00:00:00Z');
    (prisma.cashDeposit.findMany as jest.Mock).mockResolvedValue([
      {
        id: 1,
        docNo: 'CCD-001',
        docDate,
        outlet: { name: '=HYPERLINK("http://evil")' },
        approvedById: 1,
        paymentType: { glAccount: { code: '1010-01', name: 'Cash' } },
        totalBaseAmount: 1500.5,
        baseCurrencyCode: 'MVR',
        status: 'Approved',
      },
    ]);
    (prisma.user.findMany as jest.Mock).mockResolvedValue([{ id: 1, fullName: 'Finance Mgr' }]);
    tx.auditExportBatch.create.mockResolvedValue({
      id: 12,
      batchCode: 'AUDIT-20261201-ABC123',
      format: 'CSV',
      recordCount: 1,
      totalBaseAmount: 1500.5,
      baseCurrency: 'MVR',
      createdAt: docDate,
    });

    const service = new AuditService(prisma, fxResolver, changeLogService);
    const exportRes = await service.generateExportBatch(adminUser, { format: 'CSV' });

    expect(exportRes.mimeType).toBe('text/csv;charset=utf-8');
    expect(exportRes.batch.totalBaseAmount).toBe(1500.5);
    // Formula injection cell must be prefixed with single quote inside CSV quotes
    expect(exportRes.content).toContain(`"'=HYPERLINK(""http://evil"")"`);
    expect(changeLogService.logCreate).toHaveBeenCalled();
  });

  it('generates structured JSON export batch cleanly', async () => {
    const { prisma, tx, fxResolver, changeLogService } = createMocks();
    const docDate = new Date('2026-12-01T00:00:00Z');
    tx.auditExportBatch.create.mockResolvedValue({
      id: 13,
      batchCode: 'AUDIT-20261201-DEF456',
      format: 'JSON',
      recordCount: 0,
      totalBaseAmount: 0,
      baseCurrency: 'MVR',
      createdAt: docDate,
    });

    const service = new AuditService(prisma, fxResolver, changeLogService);
    const exportRes = await service.generateExportBatch(adminUser, { format: 'JSON' });

    expect(exportRes.mimeType).toBe('application/json');
    const parsed = JSON.parse(exportRes.content);
    expect(parsed.baseCurrency).toBe('MVR');
    expect(parsed.records).toEqual([]);
  });
});
