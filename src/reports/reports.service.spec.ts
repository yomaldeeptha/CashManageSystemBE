import { Prisma } from '@prisma/client';
import { ReportsService } from './reports.service';
import { PrismaService } from '../database/prisma.service';
import { ExchangeRateResolverService } from '../common/services/exchange-rate-resolver.service';
import { AuthenticatedUser } from '../common/interfaces/authenticated-user.interface';

describe('ReportsService', () => {
  const adminUser: AuthenticatedUser = {
    id: 6,
    username: 'superadmin',
    fullName: 'Pramuditha Bandara',
    email: 'admin@brewfeast.mv',
    empNo: 'ADM-001',
    designation: 'System Administrator',
    roleId: 1,
    roleCode: 'SYS-ADM',
    roleName: 'System Administrator',
    employeeId: null,
    companyIds: [],
    branchIds: [],
    outletIds: [],
    departmentIds: [],
    permissions: {
      reports: { read: true, create: true, update: true, delete: true, approve: true, unblock: true },
    },
    screenAuthorizations: {},
  };

  it('reconciles RPT-001 Cash & Banking totals, compliance %, and returns array currencies for RightDrawer safety', async () => {
    const prisma = {
      company: { findMany: jest.fn().mockResolvedValue([{ id: 1 }]) },
      branch: { findMany: jest.fn().mockResolvedValue([{ id: 1, companyId: 1 }]) },
      outlet: { findMany: jest.fn().mockResolvedValue([{ id: 1, branchId: 1 }]) },
      cashDeposit: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 1,
            docNo: 'CCD-2026-0041',
            collectionDate: new Date('2026-10-19T00:00:00Z'),
            collectionTime: '09:30 AM',
            baseCurrencyCode: 'USD',
            totalBaseAmount: new Prisma.Decimal(3000),
            status: 'Approved',
            envelopeNo: 'ENV-1',
            outlet: { name: 'Male Airport Outlet' },
            branch: { name: 'Velana Int. Airport' },
            cashier: { name: 'Ahmed Shujau' },
            cashCollector: { name: 'Mohamed Latheef' },
            currencies: [
              {
                currency: { code: 'USD' },
                amount: new Prisma.Decimal(3000),
                exRate: new Prisma.Decimal(1),
                baseAmount: new Prisma.Decimal(3000),
              },
            ],
            bankDepositItems: [
              {
                bankDeposit: {
                  depositAccountName: 'BML Corporate USD',
                  depositBankRefNo: 'BML-1001',
                },
              },
            ],
          },
          {
            id: 2,
            docNo: 'CCD-2026-0042',
            collectionDate: new Date('2026-10-20T00:00:00Z'),
            collectionTime: '11:00 AM',
            baseCurrencyCode: 'USD',
            totalBaseAmount: new Prisma.Decimal(1000),
            status: 'Submitted',
            envelopeNo: 'ENV-2',
            outlet: { name: 'Male Airport Outlet' },
            branch: { name: 'Velana Int. Airport' },
            cashier: { name: 'Ahmed Shujau' },
            cashCollector: { name: 'Mohamed Latheef' },
            currencies: [
              {
                currency: { code: 'MVR' },
                amount: new Prisma.Decimal(15420),
                exRate: new Prisma.Decimal(0.06485),
                baseAmount: new Prisma.Decimal(1000),
              },
            ],
            bankDepositItems: [],
          },
        ]),
      },
    } as unknown as PrismaService;

    const fx = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ id: 1, code: 'USD', symbol: '$' }),
    } as unknown as ExchangeRateResolverService;

    const service = new ReportsService(prisma, fx);
    const report = await service.getCashBankingReport(adminUser, { dateRange: 'all' });

    expect(report.reportCode).toBe('RPT-001');
    expect(report.kpis.totalCollections).toBe(4000);
    expect(report.kpis.bankedTotal).toBe(3000);
    expect(report.kpis.inVaultTotal).toBe(1000);
    expect(report.kpis.bankingCompliancePct).toBe(75);
    expect(Array.isArray(report.rows[0].currencies)).toBe(true);
    expect(report.rows[0].currencies[0].currency).toBe('USD');
  });

  it('calculates RPT-002 Sales Tender breakdown and flags variances accurately', async () => {
    const prisma = {
      company: { findMany: jest.fn().mockResolvedValue([{ id: 1 }]) },
      branch: { findMany: jest.fn().mockResolvedValue([{ id: 1, companyId: 1 }]) },
      outlet: { findMany: jest.fn().mockResolvedValue([{ id: 1, branchId: 1 }]) },
      salesReconciliation: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 1,
            docNo: 'REC-2026-001',
            docDate: new Date('2026-10-20T00:00:00Z'),
            posGrossSales: new Prisma.Decimal(5000),
            returnsAmount: new Prisma.Decimal(100),
            netSales: new Prisma.Decimal(4900),
            totalCollectionBase: new Prisma.Decimal(4850),
            varianceAmount: new Prisma.Decimal(-50),
            isPeriodLocked: false,
            status: 'Exception',
            approverName: null,
            outlet: { name: 'Male Airport Outlet' },
            shift: { name: 'Morning Shift' },
            cashier: { name: 'Ahmed Shujau' },
            lines: [
              { paymentTypeName: 'Cash', subTypeName: 'USD Cash', baseAmount: new Prisma.Decimal(2000) },
              { paymentTypeName: 'Card', subTypeName: 'BML Visa Terminal', baseAmount: new Prisma.Decimal(2000) },
              { paymentTypeName: 'Online', subTypeName: 'Amex Transfer', baseAmount: new Prisma.Decimal(850) },
            ],
          },
        ]),
      },
    } as unknown as PrismaService;

    const fx = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ id: 1, code: 'USD', symbol: '$' }),
    } as unknown as ExchangeRateResolverService;

    const service = new ReportsService(prisma, fx);
    const report = await service.getSalesTenderReport(adminUser);

    expect(report.kpis.totalPosGross).toBe(5000);
    expect(report.kpis.totalCash).toBe(2000);
    expect(report.kpis.totalCardOnline).toBe(2850);
    expect(report.kpis.netVariance).toBe(-50);
    expect(report.kpis.exceptionCount).toBe(1);
    expect(report.rows[0].hasException).toBe(true);
  });

  it('computes RPT-003 Petty IOU aging buckets (0-15, 16-30, 31-60, >60) and excludes settled items from overdue', async () => {
    const daysAgo = (n: number) => new Date(Date.now() - n * 86400000);
    const prisma = {
      company: { findMany: jest.fn().mockResolvedValue([{ id: 1 }]) },
      branch: { findMany: jest.fn().mockResolvedValue([{ id: 1, companyId: 1 }]) },
      outlet: { findMany: jest.fn().mockResolvedValue([{ id: 1, branchId: 1 }]) },
      pettyCashIOU: {
        findMany: jest.fn().mockResolvedValue([
          { id: 1, docId: 'IOU-1', docDate: daysAgo(5), employeeName: 'A', employeeNo: 'E1', departmentName: 'Ops', purpose: 'P1', advAmount: new Prisma.Decimal(100), settledAmount: new Prisma.Decimal(0), returnAmount: new Prisma.Decimal(0), status: 'Open' },
          { id: 2, docId: 'IOU-2', docDate: daysAgo(20), employeeName: 'B', employeeNo: 'E2', departmentName: 'Ops', purpose: 'P2', advAmount: new Prisma.Decimal(200), settledAmount: new Prisma.Decimal(50), returnAmount: new Prisma.Decimal(0), status: 'Open' },
          { id: 3, docId: 'IOU-3', docDate: daysAgo(45), employeeName: 'C', employeeNo: 'E3', departmentName: 'Ops', purpose: 'P3', advAmount: new Prisma.Decimal(300), settledAmount: new Prisma.Decimal(0), returnAmount: new Prisma.Decimal(0), status: 'Overdue' },
          { id: 4, docId: 'IOU-4', docDate: daysAgo(90), employeeName: 'D', employeeNo: 'E4', departmentName: 'Ops', purpose: 'P4', advAmount: new Prisma.Decimal(400), settledAmount: new Prisma.Decimal(100), returnAmount: new Prisma.Decimal(50), status: 'Overdue' },
          { id: 5, docId: 'IOU-5', docDate: daysAgo(120), employeeName: 'E', employeeNo: 'E5', departmentName: 'Ops', purpose: 'P5', advAmount: new Prisma.Decimal(500), settledAmount: new Prisma.Decimal(500), returnAmount: new Prisma.Decimal(0), status: 'Settled' },
        ]),
      },
    } as unknown as PrismaService;
    const fx = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ id: 2, code: 'MVR', symbol: 'Rf' }),
    } as unknown as ExchangeRateResolverService;

    const service = new ReportsService(prisma, fx);
    const report = await service.getPettyIouReport(adminUser);

    expect(report.reportCode).toBe('RPT-003');
    expect(report.kpis).toEqual({
      bucket0_15: 100,
      bucket16_30: 150,
      bucket31_60: 300,
      bucket60Plus: 250,
      totalOutstanding: 800,
      overdueCount: 2,
    });
  });

  it('computes RPT-004 Variance Audit shortages, overages, payroll deductions, and open count', async () => {
    const prisma = {
      company: { findMany: jest.fn().mockResolvedValue([{ id: 1 }]) },
      branch: { findMany: jest.fn().mockResolvedValue([{ id: 1, companyId: 1 }]) },
      outlet: { findMany: jest.fn().mockResolvedValue([{ id: 1, branchId: 1 }]) },
      varianceIncident: {
        findMany: jest.fn().mockResolvedValue([
          { id: 1, incidentCode: 'VAR-1', incidentDate: new Date('2026-12-01'), shiftTime: 'AM', outlet: { name: 'Male Main' }, cashierName: 'Ali', type: 'Shortage', posExpectedAmount: new Prisma.Decimal(1000), actualCountAmount: new Prisma.Decimal(920), varianceAmount: new Prisma.Decimal(-80), rootCause: 'Change error', recoveryMode: 'Payroll Deduction', auditStatus: 'Investigating' },
          { id: 2, incidentCode: 'VAR-2', incidentDate: new Date('2026-12-01'), shiftTime: 'PM', outlet: { name: 'Male Main' }, cashierName: 'Sara', type: 'Overage', posExpectedAmount: new Prisma.Decimal(1000), actualCountAmount: new Prisma.Decimal(1030), varianceAmount: new Prisma.Decimal(30), rootCause: 'Tip mixed', recoveryMode: 'Treasury Credit', auditStatus: 'Resolved' },
        ]),
      },
    } as unknown as PrismaService;
    const fx = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ id: 2, code: 'MVR', symbol: 'Rf' }),
    } as unknown as ExchangeRateResolverService;

    const service = new ReportsService(prisma, fx);
    const report = await service.getVarianceAuditReport(adminUser);

    expect(report.reportCode).toBe('RPT-004');
    expect(report.kpis).toEqual({
      totalShortages: -80,
      totalOverages: 30,
      payrollDeductions: 80,
      openCount: 1,
    });
  });

  it('computes RPT-005 Currency Valuation distribution, FX conversion, and denomination totals', async () => {
    const Decimal = (await import('decimal.js')).default;
    const prisma = {
      company: { findMany: jest.fn().mockResolvedValue([{ id: 1 }]) },
      branch: { findMany: jest.fn().mockResolvedValue([{ id: 1, companyId: 1 }]) },
      outlet: { findMany: jest.fn().mockResolvedValue([{ id: 1, branchId: 1 }]) },
      currency: {
        findMany: jest.fn().mockResolvedValue([
          { id: 1, code: 'USD', name: 'US Dollar', symbol: '$' },
          { id: 2, code: 'MVR', name: 'Maldivian Rufiyaa', symbol: 'Rf' },
        ]),
      },
      cashDeposit: {
        findMany: jest.fn().mockResolvedValue([
          { status: 'Draft', currencies: [{ currencyId: 2, amount: new Prisma.Decimal(1000) }] },
          { status: 'Submitted', currencies: [{ currencyId: 1, amount: new Prisma.Decimal(100) }] },
          { status: 'Approved', currencies: [{ currencyId: 2, amount: new Prisma.Decimal(2000) }] },
        ]),
      },
      cashDepositDenomination: {
        findMany: jest.fn().mockResolvedValue([
          { currencyId: 1, denominationValue: new Prisma.Decimal(100), noteCount: 1 },
        ]),
      },
      floatAccount: {
        findMany: jest.fn().mockResolvedValue([
          { currencyId: 2, currentBalance: new Prisma.Decimal(500) },
        ]),
      },
    } as unknown as PrismaService;
    const fx = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ id: 2, code: 'MVR', symbol: 'Rf' }),
      convertToBase: jest.fn(async (amt: any, code: string) => {
        const rate = code === 'USD' ? new Decimal('15.42') : new Decimal('1');
        return { rate, baseAmount: new Decimal(amt).times(rate) };
      }),
    } as unknown as ExchangeRateResolverService;

    const service = new ReportsService(prisma, fx);
    const report = await service.getCurrencyValuationReport(adminUser);

    expect(report.reportCode).toBe('RPT-005');
    expect(report.totalBaseValuation).toBe(5042); // 100*15.42 + (500+1000+2000)
    const mvr = report.holdings.find((h) => h.currency === 'MVR');
    expect(mvr?.distribution).toEqual({ outletsTill: 1500, transitBags: 0, centralVault: 2000 });
  });

  it('computes RPT-006 Audit Governance SLA, first-pass approval rate, and reviewer ratings', async () => {
    const t0 = new Date('2026-12-01T00:00:00Z');
    const t2h = new Date('2026-12-01T02:00:00Z');
    const t12h = new Date('2026-12-01T12:00:00Z');
    const prisma = {
      company: { findMany: jest.fn().mockResolvedValue([{ id: 1 }]) },
      branch: { findMany: jest.fn().mockResolvedValue([{ id: 1, companyId: 1 }]) },
      outlet: { findMany: jest.fn().mockResolvedValue([{ id: 1, branchId: 1 }]) },
      approvalInstance: {
        findMany: jest.fn().mockResolvedValue([
          { id: 1, status: 'Approved', createdAt: t0, completedAt: t2h },
          { id: 2, status: 'Rejected', createdAt: t0, completedAt: t12h },
        ]),
      },
      approvalDecision: {
        findMany: jest.fn().mockResolvedValue([
          { decidedById: 4, decision: 'approve', decidedAt: t2h, instance: { createdAt: t0 }, decidedBy: { fullName: 'Hassan', empNo: 'FIN-1', role: { name: 'Checker' } } },
          { decidedById: 5, decision: 'reject', decidedAt: t12h, instance: { createdAt: t0 }, decidedBy: { fullName: 'Aishath', empNo: 'FIN-2', role: { name: 'Manager' } } },
        ]),
      },
      salesReconciliation: {
        findMany: jest.fn().mockResolvedValue([
          { isPeriodLocked: true, status: 'Locked' },
          { isPeriodLocked: false, status: 'Approved' },
        ]),
      },
    } as unknown as PrismaService;
    const fx = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ id: 2, code: 'MVR', symbol: 'Rf' }),
    } as unknown as ExchangeRateResolverService;

    const service = new ReportsService(prisma, fx);
    const report = await service.getAuditGovernanceReport(adminUser);

    expect(report.reportCode).toBe('RPT-006');
    expect(report.kpis.firstPassRate).toBe(50);
    expect(report.kpis.returnRate).toBe(50);
    expect(report.kpis.periodLockCompliance).toBe(50);
    expect(report.kpis.avgVerificationSlaHours).toBe(7);
    expect(report.reviewers.find((r) => r.name === 'Hassan')?.rating).toBe('Excellent');
    expect(report.reviewers.find((r) => r.name === 'Aishath')?.rating).toBe('Needs Review');
  });

  it('computes RPT-007 Main Cash Collection Denomination Variances (exact match, note-mix swap, and cash shortage)', async () => {
    const prisma = {
      company: { findMany: jest.fn().mockResolvedValue([{ id: 1 }]) },
      branch: { findMany: jest.fn().mockResolvedValue([{ id: 1, companyId: 1 }]) },
      outlet: { findMany: jest.fn().mockResolvedValue([{ id: 1, branchId: 1 }]) },
      cashCollectionReceipt: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 101,
            docNo: 'REC-2026-0001',
            receiptVoucherNo: 'REC-2026-0001',
            receiptDate: new Date('2026-12-10T00:00:00Z'),
            settledDocNo: 'DS-2026-0001',
            settledDocDate: new Date('2026-12-10T00:00:00Z'),
            receivedFromName: 'Assistant Cashier',
            baseCurrencyCode: 'MVR',
            postedStatus: 'Posted to Ledger',
            postedByName: 'Main Cashier',
            company: { name: 'BFM' },
            branch: { name: 'Airport' },
            outlet: { name: 'Airport T2' },
            lines: [
              {
                currency: { code: 'MVR', name: 'Maldivian Rufiyaa', symbol: 'Rf' },
                settlementAmount: new Prisma.Decimal(20000),
                receiptAmount: new Prisma.Decimal(20000),
                exRate: new Prisma.Decimal(1),
                denominations: { '1000': 20 },
              },
            ],
            settlement: {
              docNo: 'DS-2026-0001',
              docDate: new Date('2026-12-10T00:00:00Z'),
              fromCashierName: 'Assistant Cashier',
              toCashierName: 'Main Cashier',
              baseCurrencyCode: 'MVR',
              lines: [
                {
                  currency: { code: 'MVR', name: 'Maldivian Rufiyaa', symbol: 'Rf' },
                  transferAmount: new Prisma.Decimal(20000),
                  exRate: new Prisma.Decimal(1),
                  denominations: { '1000': 20 },
                },
              ],
            },
          },
          {
            id: 102,
            docNo: 'REC-2026-0002',
            receiptVoucherNo: 'REC-2026-0002',
            receiptDate: new Date('2026-12-11T00:00:00Z'),
            settledDocNo: 'DS-2026-0002',
            settledDocDate: new Date('2026-12-11T00:00:00Z'),
            receivedFromName: 'Assistant Cashier',
            baseCurrencyCode: 'MVR',
            postedStatus: 'Posted to Ledger',
            postedByName: 'Main Cashier',
            company: { name: 'BFM' },
            branch: { name: 'Airport' },
            outlet: { name: 'Airport T2' },
            lines: [
              {
                currency: { code: 'MVR', name: 'Maldivian Rufiyaa', symbol: 'Rf' },
                settlementAmount: new Prisma.Decimal(10000),
                receiptAmount: new Prisma.Decimal(10000),
                exRate: new Prisma.Decimal(1),
                // Same total 10,000, but 2 fewer 1000s and 4 extra 500s
                denominations: { '1000': 8, '500': 4 },
              },
            ],
            settlement: {
              docNo: 'DS-2026-0002',
              docDate: new Date('2026-12-11T00:00:00Z'),
              fromCashierName: 'Assistant Cashier',
              toCashierName: 'Main Cashier',
              baseCurrencyCode: 'MVR',
              lines: [
                {
                  currency: { code: 'MVR', name: 'Maldivian Rufiyaa', symbol: 'Rf' },
                  transferAmount: new Prisma.Decimal(10000),
                  exRate: new Prisma.Decimal(1),
                  denominations: { '1000': 10 },
                },
              ],
            },
          },
          {
            id: 103,
            docNo: 'REC-2026-0003',
            receiptVoucherNo: 'REC-2026-0003',
            receiptDate: new Date('2026-12-12T00:00:00Z'),
            settledDocNo: 'DS-2026-0003',
            settledDocDate: new Date('2026-12-12T00:00:00Z'),
            receivedFromName: 'Assistant Cashier',
            baseCurrencyCode: 'MVR',
            postedStatus: 'Posted to Ledger',
            postedByName: 'Main Cashier',
            company: { name: 'BFM' },
            branch: { name: 'Airport' },
            outlet: { name: 'Airport T2' },
            lines: [
              {
                currency: { code: 'USD', name: 'US Dollar', symbol: '$' },
                settlementAmount: new Prisma.Decimal(500),
                receiptAmount: new Prisma.Decimal(400),
                exRate: new Prisma.Decimal(15.41),
                denominations: { '100': 4 },
              },
            ],
            settlement: {
              docNo: 'DS-2026-0003',
              docDate: new Date('2026-12-12T00:00:00Z'),
              fromCashierName: 'Assistant Cashier',
              toCashierName: 'Main Cashier',
              baseCurrencyCode: 'MVR',
              lines: [
                {
                  currency: { code: 'USD', name: 'US Dollar', symbol: '$' },
                  transferAmount: new Prisma.Decimal(500),
                  exRate: new Prisma.Decimal(15.41),
                  denominations: { '100': 5 },
                },
              ],
            },
          },
        ]),
      },
      cashierSettlement: { findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as PrismaService;

    const fx = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ id: 2, code: 'MVR', symbol: 'Rf' }),
    } as unknown as ExchangeRateResolverService;

    const service = new ReportsService(prisma, fx);
    const full = await service.getDenominationVarianceReport(adminUser, { dateRange: 'all' });

    expect(full.reportCode).toBe('RPT-007');
    expect(full.kpis.totalReceipts).toBe(3);
    expect(full.kpis.matchedCount).toBe(1);
    expect(full.kpis.denominationMismatchCount).toBe(2);
    expect(full.kpis.amountVarianceCount).toBe(1);
    expect(full.kpis.totalAbsDenomQtyDiff).toBe(7); // |-2| + |+4| + |-1|
    expect(full.kpis.netAmountVarianceBase).toBe(-1541); // -100 USD * 15.41

    const matchedRow = full.rows.find((r) => r.receiptDocNo === 'REC-2026-0001');
    expect(matchedRow?.varianceStatus).toBe('Matched');
    expect(matchedRow?.denominations[0]).toMatchObject({
      denomination: 1000,
      settledQty: 20,
      receivedQty: 20,
      qtyVariance: 0,
      valueVariance: 0,
      status: 'Matched',
    });

    const swapRow = full.rows.find((r) => r.receiptDocNo === 'REC-2026-0002');
    expect(swapRow?.varianceStatus).toBe('Note Mix Variance');
    expect(swapRow?.amountVariance).toBe(0);
    expect(swapRow?.denominations).toEqual([
      expect.objectContaining({ denomination: 1000, settledQty: 10, receivedQty: 8, qtyVariance: -2, valueVariance: -2000, status: 'Shortage' }),
      expect.objectContaining({ denomination: 500, settledQty: 0, receivedQty: 4, qtyVariance: 4, valueVariance: 2000, status: 'Overage' }),
    ]);

    const shortRow = full.rows.find((r) => r.receiptDocNo === 'REC-2026-0003');
    expect(shortRow?.varianceStatus).toBe('Amount Variance');
    expect(shortRow?.amountVariance).toBe(-100);
    expect(shortRow?.denominations[0]).toMatchObject({
      denomination: 100,
      settledQty: 5,
      receivedQty: 4,
      qtyVariance: -1,
      valueVariance: -100,
      status: 'Shortage',
    });

    // Filter to variances only
    const variancesOnly = await service.getDenominationVarianceReport(adminUser, {
      status: 'variances',
      currency: 'USD',
    });
    expect(variancesOnly.rows).toHaveLength(1);
    expect(variancesOnly.rows[0].receiptDocNo).toBe('REC-2026-0003');
  });
});
