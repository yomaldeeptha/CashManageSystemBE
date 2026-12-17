import { ForbiddenException } from '@nestjs/common';
import { DashboardService } from './dashboard.service';
import { PrismaService } from '../database/prisma.service';
import { ExchangeRateResolverService } from '../common/services/exchange-rate-resolver.service';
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

const scopedCashier: AuthenticatedUser = {
  ...adminUser,
  id: 5,
  username: 'cashier',
  roleId: 3,
  roleCode: 'CSH',
  roleName: 'Outlet Cashier',
  companyIds: [1],
  branchIds: [10],
  outletIds: [101],
};

function createMocks() {
  const prisma = {
    company: { findMany: jest.fn().mockResolvedValue([{ id: 1 }]) },
    branch: { findMany: jest.fn().mockResolvedValue([{ id: 10, companyId: 1 }]) },
    outlet: {
      findMany: jest.fn().mockResolvedValue([
        { id: 101, branchId: 10, name: 'Male Main', branch: { name: 'Male' } },
        { id: 102, branchId: 10, name: 'Airport', branch: { name: 'Male' } },
      ]),
    },
    cashDeposit: { findMany: jest.fn() },
    pettyCashRequest: { findMany: jest.fn().mockResolvedValue([]) },
    salesReconciliation: { findMany: jest.fn().mockResolvedValue([]) },
    pettyCashIOU: { findMany: jest.fn().mockResolvedValue([]) },
    approvalInstance: { findMany: jest.fn().mockResolvedValue([]) },
    varianceIncident: { findMany: jest.fn().mockResolvedValue([]) },
    floatAccount: { findMany: jest.fn().mockResolvedValue([]) },
    screen: { count: jest.fn().mockResolvedValue(12) },
    numberSeries: { count: jest.fn().mockResolvedValue(14) },
    notificationTemplate: { count: jest.fn().mockResolvedValue(6) },
    printTemplate: { count: jest.fn().mockResolvedValue(6) },
  } as unknown as PrismaService;
  const fxResolver = {
    getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'MVR', symbol: 'Rf' }),
  } as unknown as ExchangeRateResolverService;
  return { prisma, fxResolver };
}

describe('DashboardService', () => {
  it('blocks scoped users from querying unauthorized companyId or outletId', async () => {
    const { prisma, fxResolver } = createMocks();
    const service = new DashboardService(prisma, fxResolver);

    await expect(service.getSummary(scopedCashier, { companyId: 99 })).rejects.toThrow(
      ForbiddenException,
    );
    await expect(service.getSummary(scopedCashier, { outletId: '102' })).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('computes KPI totals accurately in dynamic system baseCurrency (MVR)', async () => {
    const { prisma, fxResolver } = createMocks();
    const today = new Date('2026-12-01T00:00:00.000Z');
    const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);

    // First call = activeCashDeposits, second call = periodDeposits
    (prisma.cashDeposit.findMany as jest.Mock)
      .mockResolvedValueOnce([
        {
          id: 1,
          docNo: 'CCD-001',
          outletId: 101,
          collectionDate: today,
          totalBaseAmount: 15420,
          status: 'Submitted',
          outlet: { name: 'Male Main' },
          currencies: [
            { amount: 1000, currency: { code: 'USD' } },
          ],
        },
        {
          id: 2,
          docNo: 'CCD-002',
          outletId: 102,
          collectionDate: today,
          totalBaseAmount: 5000,
          status: 'Draft',
          outlet: { name: 'Airport' },
          currencies: [
            { amount: 5000, currency: { code: 'MVR' } },
          ],
        },
      ])
      .mockResolvedValueOnce([
        { id: 3, docNo: 'CCD-003', outletId: 102, collectionDate: today, status: 'Rejected' },
      ]);

    (prisma.salesReconciliation.findMany as jest.Mock).mockResolvedValue([
      {
        id: 10,
        docNo: 'SR-001',
        outletId: 101,
        docDate: today,
        netSales: 20000,
        varianceAmount: 0,
        varianceStatus: 'Matched',
        status: 'Approved',
        isPeriodLocked: true,
        outlet: { name: 'Male Main' },
        shift: { name: 'Shift 1' },
      },
      {
        id: 11,
        docNo: 'SR-002',
        outletId: 102,
        docDate: today,
        netSales: 12000,
        varianceAmount: -450.5,
        varianceStatus: 'Shortage',
        status: 'In Review',
        isPeriodLocked: false,
        outlet: { name: 'Airport' },
        shift: { name: 'Shift 1' },
      },
    ]);

    (prisma.pettyCashIOU.findMany as jest.Mock).mockResolvedValue([
      { advAmount: 1000, settledAmount: 400, returnAmount: 100, docDate: threeDaysAgo },
      { advAmount: 500, settledAmount: 500, returnAmount: 0, docDate: today }, // fully settled -> excluded
    ]);

    (prisma.approvalInstance.findMany as jest.Mock).mockResolvedValue([
      { entityType: 'cash_deposit' },
      { entityType: 'sales_reconciliation' },
      { entityType: 'petty_cash_request' },
    ]);

    (prisma.varianceIncident.findMany as jest.Mock).mockResolvedValue([{ id: 1 }, { id: 2 }]);
    (prisma.floatAccount.findMany as jest.Mock).mockResolvedValue([
      { baseLimit: 50000, currentBalance: 38500 },
    ]);

    const service = new DashboardService(prisma, fxResolver);
    const summary = await service.getSummary(adminUser);

    expect(summary.baseCurrency).toBe('MVR');
    expect(summary.kpis.dailyCloseReadiness).toMatchObject({
      completed: 1,
      total: 2,
      percentage: 50,
    });
    expect(summary.kpis.cashInHand.amountBase).toBe(20420);
    expect(summary.kpis.cashInHand.breakdown).toContain('USD 1,000');
    expect(summary.kpis.cashInHand.breakdown).toContain('MVR 5,000');
    expect(summary.kpis.unreconciledSales.amountBase).toBe(450.5);
    expect(summary.kpis.unreconciledSales.exceptionsCount).toBe(1);
    expect(summary.kpis.pendingIOUs).toMatchObject({
      totalBase: 500,
      count: 1,
      floatLimitBase: 50000,
      floatBalanceBase: 38500,
    });
    expect(summary.kpis.pendingIOUs.oldestDays).toBeGreaterThanOrEqual(2);
    expect(summary.kpis.approvalQueue.pendingCount).toBe(3);
    expect(summary.kpis.approvalQueue.criticalCount).toBe(2);
    expect(summary.kpis.exceptionCount).toEqual({
      total: 3, // 2 open variances + 1 rejected deposit
      shortages: 2,
      missingSlips: 1,
      statusText: 'Action Required',
    });
    expect(summary.outletStatusRows).toHaveLength(2);
    expect(summary.outletStatusRows[0].dayEndLock).toBe('Locked');
    expect(summary.outletStatusRows[1].dayEndLock).toBe('Pending Review');
  });

  it('includes explicitly assigned cross-company approval stage items in Dashboard pending approvals for scoped users', async () => {
    const { prisma, fxResolver } = createMocks();
    (prisma.cashDeposit.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.approvalInstance.findMany as jest.Mock).mockResolvedValue([
      { entityType: 'cashier_settlement' },
    ]);

    const service = new DashboardService(prisma, fxResolver);
    const summary = await service.getSummary(scopedCashier, { companyId: 1 });

    expect(summary.kpis.approvalQueue.pendingCount).toBe(1);
    expect(summary.counts.approvals).toBe(1);
    const whereArg = (prisma.approvalInstance.findMany as jest.Mock).mock.calls[0][0].where;
    expect(JSON.stringify(whereArg)).toContain(`"userId":${scopedCashier.id}`);
  });
});
