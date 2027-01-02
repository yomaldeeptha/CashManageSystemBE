import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PettyCashService } from './petty-cash.service';
import { PrismaService } from '../database/prisma.service';
import { AuditService } from '../audit/audit.service';
import { ApprovalsService } from '../approvals/approvals.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ExchangeRateResolverService } from '../common/services/exchange-rate-resolver.service';
import { NumberSeriesGeneratorService } from '../common/services/number-series-generator.service';
import { AuthenticatedUser } from '../common/interfaces/authenticated-user.interface';

describe('PettyCashService', () => {
  const cashierUser: AuthenticatedUser = {
    id: 1,
    username: 'ashujau',
    fullName: 'Ahmed Shujau',
    email: 'ashujau@brewfeast.mv',
    empNo: 'CSH-104',
    designation: 'Outlet Cashier',
    roleId: 5,
    roleCode: 'OUT-CSH',
    roleName: 'Outlet Cashier',
    employeeId: 1,
    companyIds: [1],
    branchIds: [1],
    outletIds: [1],
    departmentIds: [1],
    permissions: { pettyCash: { read: true, create: true, update: true, delete: false, approve: false, unblock: false } },
    screenAuthorizations: {},
  };

  const managerUser: AuthenticatedUser = {
    ...cashierUser,
    id: 5,
    roleCode: 'FIN-MGR',
    roleName: 'Finance Manager',
    permissions: { pettyCash: { read: true, create: true, update: true, delete: true, approve: true, unblock: true } },
  };

  it('masks hidden approvedAmount for non-approver cashier roles and exposes it for Finance Managers', async () => {
    const advanceRow = {
      id: 1,
      docNo: 'PCA-2026-0044',
      docDate: new Date('2026-10-18T00:00:00Z'),
      requestId: 1,
      requestRefLabel: 'REQ-014',
      companyId: 1,
      branchId: 1,
      outletId: 1,
      departmentName: 'Maintenance',
      expenseCategory: 'Repairs',
      requesterName: 'Ibrahim Rasheed',
      employeeNo: 'EMP-215',
      requestedAmount: new Prisma.Decimal(420),
      approvedAmount: new Prisma.Decimal(400),
      amountPaid: new Prisma.Decimal(400),
      settledAmount: new Prisma.Decimal(0),
      refundAmount: new Prisma.Decimal(0),
      refundDate: null,
      balanceDue: new Prisma.Decimal(400),
      paymentType: 'Cash Handover',
      bankOrCashAccount: 'Vault Float',
      exRate: new Prisma.Decimal(1),
      baseCurrencyCode: 'USD',
      baseAmountPaid: new Prisma.Decimal(400),
      amountInWords: '',
      narration: '',
      settledStatus: 'Unsettled',
      status: 'Paid',
      company: { name: 'Brew & Feast' },
      branch: { name: 'Airport' },
      outlet: { name: 'Male Airport' },
      currency: { code: 'USD' },
      request: null,
    };

    const prisma = {
      branch: { findMany: jest.fn().mockResolvedValue([{ id: 1, companyId: 1 }]) },
      outlet: { findMany: jest.fn().mockResolvedValue([{ id: 1, branchId: 1 }]) },
      pettyCashAdvance: { findMany: jest.fn().mockResolvedValue([advanceRow]) },
    } as unknown as PrismaService;

    const service = new PettyCashService(
      prisma,
      {} as AuditService,
      {} as ApprovalsService,
      {} as NotificationsService,
      {} as ExchangeRateResolverService,
      {} as NumberSeriesGeneratorService,
    );

    const cashierResult = await service.listAdvances(cashierUser);
    expect(cashierResult[0].approvedAmount).toBeNull();

    const managerResult = await service.listAdvances(managerUser);
    expect(managerResult[0].approvedAmount).toBe(400);
  });

  it('computes accurate IOU aging buckets strictly from open pending balances', async () => {
    const now = Date.now();
    const daysAgo = (n: number) => new Date(now - n * 86400000);
    const prisma = {
      pettyCashIOU: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 1, docId: 'PCA-CLOSED', docDate: daysAgo(150),
            employeeName: 'Closed Staff', employeeNo: 'EMP-1', departmentName: 'Ops', purpose: 'Done',
            baseCurrencyCode: 'USD', advAmount: new Prisma.Decimal(500), settledAmount: new Prisma.Decimal(500),
            returnAmount: new Prisma.Decimal(0), settledVfApproved: 'Verified', status: 'Active',
          },
          {
            id: 2, docId: 'PCA-45D', docDate: daysAgo(45),
            employeeName: 'Overdue Staff', employeeNo: 'EMP-2', departmentName: 'Kitchen', purpose: 'Pending',
            baseCurrencyCode: 'USD', advAmount: new Prisma.Decimal(600), settledAmount: new Prisma.Decimal(200),
            returnAmount: new Prisma.Decimal(50), settledVfApproved: 'Pending', status: 'Warning',
          },
        ]),
      },
    } as unknown as PrismaService;

    const fx = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'USD', symbol: '$' }),
    } as unknown as ExchangeRateResolverService;

    const service = new PettyCashService(
      prisma,
      {} as AuditService,
      {} as ApprovalsService,
      {} as NotificationsService,
      fx,
      {} as NumberSeriesGeneratorService,
    );

    const aging = await service.getIouAging();
    // Closed item must NOT pollute >120 bucket
    expect(aging[0].pending).toBe(0);
    expect(aging[0].bucket120Plus).toBe(0);
    expect(aging[0].status).toBe('Fully Closed');
    // 45-day open item: 600 - 200 - 50 = 350 in 30-60 bucket only
    expect(aging[1].pending).toBe(350);
    expect(aging[1].bucket30_60).toBe(350);
    expect(aging[1].bucket0_30).toBe(0);
    expect(aging[1].bucket60_90).toBe(0);
  });

  it('rejects multi-disbursement petty cash advances that exceed the approved request cap', async () => {
    const prisma = {
      company: { findUnique: jest.fn().mockResolvedValue({ id: 1, name: 'Brew & Feast' }) },
      branch: {
        findMany: jest.fn().mockResolvedValue([{ id: 1, companyId: 1 }]),
        findUnique: jest.fn().mockResolvedValue({ id: 1, companyId: 1 }),
      },
      outlet: {
        findMany: jest.fn().mockResolvedValue([{ id: 1, branchId: 1 }]),
        findUnique: jest.fn().mockResolvedValue({ id: 1, branchId: 1, branch: { id: 1, companyId: 1 } }),
      },
      currency: {
        findFirst: jest.fn().mockResolvedValue({ id: 1, code: 'USD' }),
        findUnique: jest.fn().mockResolvedValue({ id: 1, code: 'USD' }),
      },
      $transaction: jest.fn().mockImplementation(async (cb) =>
        cb({
          pettyCashRequest: {
            findUnique: jest.fn().mockResolvedValue({
              id: 10,
              requestId: 'REQ-010',
              status: 'Paid',
              requestAmount: new Prisma.Decimal(500),
              approvedAmount: new Prisma.Decimal(500),
              paidAmount: new Prisma.Decimal(400),
            }),
          },
        }),
      ),
    } as unknown as PrismaService;

    const fx = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'USD', symbol: '$' }),
      convertToBase: jest.fn().mockResolvedValue({
        baseCurrency: 'USD',
        rate: new Prisma.Decimal(1),
        baseAmount: new Prisma.Decimal(150),
      }),
    } as unknown as ExchangeRateResolverService;

    const service = new PettyCashService(
      prisma,
      {} as AuditService,
      {} as ApprovalsService,
      {} as NotificationsService,
      fx,
      {} as NumberSeriesGeneratorService,
    );

    await expect(
      service.createAdvance(cashierUser, {
        docDate: '2026-10-19',
        requestId: 10,
        companyId: 1,
        branchId: 1,
        outletId: 1,
        amountPaid: 150,
        currency: 'USD',
        paymentType: 'Cash Handover',
        bankOrCash: 'Vault Float',
      } as any),
    ).rejects.toThrow(BadRequestException);
  });

  it('enforces Maker != Checker on bill submission verification', async () => {
    const prisma = {
      company: { findUnique: jest.fn().mockResolvedValue({ id: 1, name: 'Brew & Feast' }) },
      branch: {
        findMany: jest.fn().mockResolvedValue([{ id: 1, companyId: 1 }]),
        findUnique: jest.fn().mockResolvedValue({ id: 1, companyId: 1 }),
      },
      outlet: {
        findMany: jest.fn().mockResolvedValue([{ id: 1, branchId: 1 }]),
        findUnique: jest.fn().mockResolvedValue({ id: 1, branchId: 1, branch: { id: 1, companyId: 1 } }),
      },
      pettyCashBillSubmission: {
        findUnique: jest.fn().mockResolvedValue({
          id: 55,
          docNo: 'BSUB-2026-0055',
          companyId: 1,
          branchId: 1,
          outletId: 1,
          status: 'Pending Verification',
          createUserId: managerUser.id,
          createdById: managerUser.id,
          totalBillAmount: new Prisma.Decimal(100),
        }),
      },
    } as unknown as PrismaService;

    const service = new PettyCashService(
      prisma,
      {} as AuditService,
      {} as ApprovalsService,
      {} as NotificationsService,
      {} as ExchangeRateResolverService,
      {} as NumberSeriesGeneratorService,
    );

    await expect(
      service.verifyBillSubmission(managerUser, 55, { decision: 'approve' }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('rejects non-MVR Petty Cash Requests', async () => {
    const prisma = {
      company: { findUnique: jest.fn().mockResolvedValue({ id: 1, name: 'Brew & Feast' }) },
      branch: {
        findMany: jest.fn().mockResolvedValue([{ id: 1, companyId: 1 }]),
        findUnique: jest.fn().mockResolvedValue({ id: 1, companyId: 1 }),
      },
      outlet: {
        findMany: jest.fn().mockResolvedValue([{ id: 1, branchId: 1 }]),
        findUnique: jest.fn().mockResolvedValue({ id: 1, branchId: 1, branch: { id: 1, companyId: 1 } }),
      },
      department: { findUnique: jest.fn().mockResolvedValue({ id: 1, name: 'Kitchen' }) },
      employee: { findUnique: jest.fn().mockResolvedValue({ id: 1, name: 'Ali', empNo: 'E1', designation: 'Chef' }) },
      expenseCategory: { findUnique: jest.fn().mockResolvedValue({ id: 1, name: 'Supplies' }) },
      currency: { findUnique: jest.fn().mockResolvedValue({ id: 1, code: 'USD' }) },
      segment: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null) },
    } as unknown as PrismaService;

    const fx = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'MVR', symbol: 'Rf' }),
    } as unknown as ExchangeRateResolverService;

    const service = new PettyCashService(
      prisma,
      {} as AuditService,
      {} as ApprovalsService,
      {} as NotificationsService,
      fx,
      {} as NumberSeriesGeneratorService,
    );

    await expect(
      service.createRequest(cashierUser, {
        requestType: 'Direct Petty Cash',
        companyId: 1,
        branchId: 1,
        outletId: 1,
        departmentId: 1,
        requestedById: 1,
        expenseCategoryId: 1,
        currency: 'USD',
        requestAmount: 500,
        purpose: 'Test MVR enforcement',
      } as any),
    ).rejects.toThrow(BadRequestException);
  });

  it('blocks advance currency not activated in Business Configuration', async () => {
    const prisma = {
      company: { findUnique: jest.fn().mockResolvedValue({ id: 1, name: 'Brew & Feast' }) },
      branch: {
        findMany: jest.fn().mockResolvedValue([{ id: 1, companyId: 1 }]),
        findUnique: jest.fn().mockResolvedValue({ id: 1, companyId: 1 }),
      },
      outlet: {
        findMany: jest.fn().mockResolvedValue([{ id: 1, branchId: 1 }]),
        findUnique: jest.fn().mockResolvedValue({ id: 1, branchId: 1, branch: { id: 1, companyId: 1 } }),
      },
      currency: { findUnique: jest.fn().mockResolvedValue({ id: 2, code: 'EUR' }) },
      businessConfig: { findFirst: jest.fn().mockResolvedValue({ pettyCashAllowedCurrencies: ['MVR'] }) },
    } as unknown as PrismaService;

    const fx = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'MVR', symbol: 'Rf' }),
    } as unknown as ExchangeRateResolverService;

    const service = new PettyCashService(
      prisma,
      {} as AuditService,
      {} as ApprovalsService,
      {} as NotificationsService,
      fx,
      {} as NumberSeriesGeneratorService,
    );

    await expect(
      service.createAdvance(cashierUser, {
        companyId: 1,
        branchId: 1,
        outletId: 1,
        requester: 'Ali Moosa',
        requestedAmount: 100,
        amountPaid: 100,
        currency: 'EUR',
      } as any),
    ).rejects.toThrow(BadRequestException);
  });

  it('prevents duplicate return postings for the same Bill Submission', async () => {
    const prisma = {
      company: { findUnique: jest.fn().mockResolvedValue({ id: 1, name: 'Brew & Feast' }) },
      branch: {
        findMany: jest.fn().mockResolvedValue([{ id: 1, companyId: 1 }]),
        findUnique: jest.fn().mockResolvedValue({ id: 1, companyId: 1 }),
      },
      outlet: {
        findMany: jest.fn().mockResolvedValue([{ id: 1, branchId: 1 }]),
        findUnique: jest.fn().mockResolvedValue({ id: 1, branchId: 1, branch: { id: 1, companyId: 1 } }),
      },
      currency: { findUnique: jest.fn().mockResolvedValue({ id: 3, code: 'MVR' }) },
      $transaction: jest.fn().mockImplementation(async (cb) =>
        cb({
          pettyCashReturn: {
            findFirst: jest.fn().mockResolvedValue({ id: 9, docNo: 'RET-2026-0009', billSubmissionId: 77 }),
          },
        }),
      ),
    } as unknown as PrismaService;

    const fx = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'MVR', symbol: 'Rf' }),
      convertToBase: jest.fn().mockResolvedValue({
        baseCurrency: 'MVR',
        rate: new Prisma.Decimal(1),
        baseAmount: new Prisma.Decimal(50),
      }),
    } as unknown as ExchangeRateResolverService;

    const service = new PettyCashService(
      prisma,
      {} as AuditService,
      {} as ApprovalsService,
      {} as NotificationsService,
      fx,
      {} as NumberSeriesGeneratorService,
    );

    await expect(
      service.createReturn(cashierUser, {
        companyId: 1,
        branchId: 1,
        outletId: 1,
        billSubmissionId: 77,
        requester: 'Ali Moosa',
        receiptType: 'Cash',
        returnAmount: 50,
        currency: 'MVR',
      } as any),
    ).rejects.toThrow(BadRequestException);
  });

  it('lists only verified & settled unreimbursed bill submissions for Float Reimbursement', async () => {
    const findMany = jest.fn().mockResolvedValue([
      {
        id: 21,
        docNo: 'BSUB-2026-0021',
        docDate: new Date('2026-12-20T00:00:00Z'),
        companyId: 1,
        branchId: 1,
        outletId: 1,
        departmentName: 'Operations',
        employeeName: 'Ali Moosa',
        employeeNo: 'EMP-10',
        submissionType: 'Direct',
        requestId: 5,
        advanceId: 8,
        baseCurrencyCode: 'MVR',
        totalBillAmount: new Prisma.Decimal(450),
        totalAdvanceSettlement: new Prisma.Decimal(0),
        taxTotal: new Prisma.Decimal(0),
        status: 'Verified & Settled',
        approverRemark: 'Approved expense',
        company: { name: 'Brew & Feast' },
        branch: { name: 'Male' },
        outlet: { name: 'Outlet 1' },
        request: { id: 5, requestId: 'REQ-005' },
        advance: { id: 8, docNo: 'PCA-2026-0008', floatAccountId: 3 },
        lines: [
          {
            billNo: 'INV-101',
            supplierName: 'Fresh Co',
            expenseCategoryName: 'Utilities',
            description: 'Water bill',
          },
        ],
      },
    ]);
    const prisma = {
      branch: { findMany: jest.fn().mockResolvedValue([{ id: 1, companyId: 1 }]) },
      outlet: { findMany: jest.fn().mockResolvedValue([{ id: 1, branchId: 1 }]) },
      pettyCashBillSubmission: { findMany },
      approvalInstance: { findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as PrismaService;

    const service = new PettyCashService(
      prisma,
      {} as AuditService,
      {} as ApprovalsService,
      {} as NotificationsService,
      {} as ExchangeRateResolverService,
      {} as NumberSeriesGeneratorService,
    );

    const rows = await service.listPendingBillsForReimbursement(cashierUser, {
      fromDate: '2026-12-01',
      toDate: '2026-12-21',
    });

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: 'Verified & Settled',
          reimbItems: {
            none: {
              reimbursement: { status: { notIn: ['Rejected', 'Cancelled'] } },
            },
          },
        }),
      }),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: 21,
      docNo: 'BSUB-2026-0021',
      pettyCashRequestNo: 'REQ-005',
      pettyVoucherNo: 'PCA-2026-0008',
      floatAccountId: 3,
      totalBillAmount: 450,
      expenseCategory: 'Utilities',
      supplierSummary: 'Fresh Co',
      billNos: ['INV-101'],
      billCount: 1,
    });
  });

  it('rejects duplicate or unverified bill claims and recalculates totals when removing a draft voucher', async () => {
    const prismaDup = {
      floatReimbursement: {
        findUnique: jest.fn().mockResolvedValue({
          id: 5,
          docNo: 'REIMB-2026-0005',
          companyId: 1,
          branchId: 1,
          outletId: 1,
          status: 'Draft',
          vouchers: [],
        }),
      },
      company: { findUnique: jest.fn().mockResolvedValue({ id: 1, name: 'Brew & Feast' }) },
      branch: {
        findMany: jest.fn().mockResolvedValue([{ id: 1, companyId: 1 }]),
        findUnique: jest.fn().mockResolvedValue({ id: 1, companyId: 1 }),
      },
      outlet: {
        findMany: jest.fn().mockResolvedValue([{ id: 1, branchId: 1 }]),
        findUnique: jest.fn().mockResolvedValue({ id: 1, branchId: 1, branch: { id: 1, companyId: 1 } }),
      },
      pettyCashBillSubmission: {
        findUnique: jest.fn().mockResolvedValue({ id: 30, docNo: 'BSUB-30', status: 'Pending Verification' }),
      },
      floatReimbursementVoucher: { findFirst: jest.fn().mockResolvedValue(null) },
    } as unknown as PrismaService;

    const svcDup = new PettyCashService(
      prismaDup,
      {} as AuditService,
      {} as ApprovalsService,
      {} as NotificationsService,
      {} as ExchangeRateResolverService,
      {} as NumberSeriesGeneratorService,
    );

    await expect(
      svcDup.addReimbursementVoucher(cashierUser, 5, {
        billSubmissionId: 30,
        voucherNo: 'BSUB-30',
        emp: 'Ali',
        expense: 'Fuel',
        amount: 100,
      }),
    ).rejects.toThrow(/Verified & Settled/i);

    const txVoucherUpdate = jest.fn().mockResolvedValue({});
    const txReimbUpdate = jest.fn().mockResolvedValue({ id: 5, reimburseAmount: new Prisma.Decimal(200) });
    const txVoucherDelete = jest.fn().mockResolvedValue({});
    const prismaRem = {
      floatReimbursement: {
        findUnique: jest.fn().mockResolvedValue({
          id: 5,
          docNo: 'REIMB-2026-0005',
          companyId: 1,
          branchId: 1,
          outletId: 1,
          status: 'Draft',
          vouchers: [
            { id: 1, amount: new Prisma.Decimal(150), runningTotal: new Prisma.Decimal(150) },
            { id: 2, amount: new Prisma.Decimal(200), runningTotal: new Prisma.Decimal(350) },
          ],
        }),
        findMany: jest.fn().mockResolvedValue([
          {
            id: 5,
            docNo: 'REIMB-2026-0005',
            docDate: new Date('2026-12-21T00:00:00Z'),
            fromDate: new Date('2026-12-14T00:00:00Z'),
            toDate: new Date('2026-12-21T00:00:00Z'),
            companyId: 1,
            branchId: 1,
            outletId: 1,
            floatAccountId: 1,
            floatAccountName: 'Float',
            baseCurrencyCode: 'MVR',
            floatAmount: new Prisma.Decimal(1000),
            reimburseAmount: new Prisma.Decimal(200),
            settledAmount: new Prisma.Decimal(0),
            balanceCashInHand: new Prisma.Decimal(800),
            status: 'Draft',
            company: { name: 'Brew & Feast' },
            branch: { name: 'Male' },
            outlet: { name: 'Outlet 1' },
            vouchers: [
              { id: 2, billSubmissionId: 22, voucherNo: 'BSUB-22', requestRef: '', voucherDate: '2026-12-21', employeeName: 'Ali', expenseCategoryName: 'Fuel', remark: '', amount: new Prisma.Decimal(200), runningTotal: new Prisma.Decimal(200) },
            ],
          },
        ]),
      },
      approvalInstance: { findMany: jest.fn().mockResolvedValue([]) },
      company: { findUnique: jest.fn().mockResolvedValue({ id: 1, name: 'Brew & Feast' }) },
      branch: {
        findMany: jest.fn().mockResolvedValue([{ id: 1, companyId: 1 }]),
        findUnique: jest.fn().mockResolvedValue({ id: 1, companyId: 1 }),
      },
      outlet: {
        findMany: jest.fn().mockResolvedValue([{ id: 1, branchId: 1 }]),
        findUnique: jest.fn().mockResolvedValue({ id: 1, branchId: 1, branch: { id: 1, companyId: 1 } }),
      },
      $transaction: jest.fn().mockImplementation(async (cb) =>
        cb({
          floatReimbursementVoucher: { delete: txVoucherDelete, update: txVoucherUpdate },
          floatReimbursement: { update: txReimbUpdate },
        }),
      ),
    } as unknown as PrismaService;

    const svcRem = new PettyCashService(
      prismaRem,
      {} as AuditService,
      {} as ApprovalsService,
      {} as NotificationsService,
      {} as ExchangeRateResolverService,
      {} as NumberSeriesGeneratorService,
    );

    const updated = await svcRem.removeReimbursementVoucher(cashierUser, 5, 1);
    expect(txVoucherDelete).toHaveBeenCalledWith({ where: { id: 1 } });
    expect(txVoucherUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 2 },
        data: expect.objectContaining({ runningTotal: new Prisma.Decimal(200) }),
      }),
    );
    expect(txReimbUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 5 },
        data: expect.objectContaining({ reimburseAmount: new Prisma.Decimal(200) }),
      }),
    );
    expect(updated?.reimburseAmount).toBe(200);
    expect(updated?.vouchers[0].billSubmissionId).toBe(22);
  });

  it('updates Draft float reimbursement header with selected floatAccountId and syncs float balances', async () => {
    const txReimbUpdate = jest.fn().mockResolvedValue({ id: 9, floatAccountId: 3, floatAccountName: 'FLOAT HOF' });
    const prisma = {
      floatReimbursement: {
        findUnique: jest.fn().mockResolvedValue({
          id: 9,
          docNo: 'REIMB-2026-0009',
          companyId: 1,
          branchId: 1,
          outletId: 1,
          floatAccountId: 1,
          floatAccountName: 'Asst Cash A/C',
          floatAmount: new Prisma.Decimal(0),
          balanceCashInHand: new Prisma.Decimal(0),
          status: 'Draft',
        }),
        findMany: jest.fn().mockResolvedValue([
          {
            id: 9,
            docNo: 'REIMB-2026-0009',
            docDate: new Date('2026-12-21T00:00:00Z'),
            fromDate: new Date('2026-12-14T00:00:00Z'),
            toDate: new Date('2026-12-21T00:00:00Z'),
            companyId: 1,
            branchId: 1,
            outletId: 1,
            floatAccountId: 3,
            floatAccountName: 'FLOAT HOF',
            baseCurrencyCode: 'MVR',
            floatAmount: new Prisma.Decimal(25000),
            settledAmount: new Prisma.Decimal(0),
            reimburseAmount: new Prisma.Decimal(550),
            balanceCashInHand: new Prisma.Decimal(2800),
            status: 'Draft',
            company: { name: 'Brew & Feast' },
            branch: { name: 'Male' },
            outlet: { name: 'HOF' },
            vouchers: [],
          },
        ]),
      },
      floatAccount: {
        findUnique: jest.fn().mockResolvedValue({
          id: 3,
          name: 'FLOAT HOF',
          baseLimit: new Prisma.Decimal(25000),
          currentBalance: new Prisma.Decimal(2800),
        }),
      },
      approvalInstance: { findMany: jest.fn().mockResolvedValue([]) },
      company: { findUnique: jest.fn().mockResolvedValue({ id: 1, name: 'Brew & Feast' }) },
      branch: {
        findMany: jest.fn().mockResolvedValue([{ id: 1, companyId: 1 }]),
        findUnique: jest.fn().mockResolvedValue({ id: 1, companyId: 1 }),
      },
      outlet: {
        findMany: jest.fn().mockResolvedValue([{ id: 1, branchId: 1 }]),
        findUnique: jest.fn().mockResolvedValue({ id: 1, branchId: 1, branch: { id: 1, companyId: 1 } }),
      },
      $transaction: jest.fn().mockImplementation(async (cb) =>
        cb({
          floatReimbursement: { update: txReimbUpdate },
        }),
      ),
    } as unknown as PrismaService;

    const svc = new PettyCashService(
      prisma,
      {} as AuditService,
      {} as ApprovalsService,
      {} as NotificationsService,
      {} as ExchangeRateResolverService,
      {} as NumberSeriesGeneratorService,
    );

    const updated = await svc.updateReimbursement(cashierUser, 9, { floatAccountId: 3 });
    expect(txReimbUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 9 },
        data: expect.objectContaining({
          floatAccountId: 3,
          floatAccountName: 'FLOAT HOF',
          floatAmount: new Prisma.Decimal(25000),
          balanceCashInHand: new Prisma.Decimal(2800),
        }),
      }),
    );
    expect(updated?.floatAccountId).toBe(3);
    expect(updated?.floatAccountName).toBe('FLOAT HOF');
  });

  it('filters pending bills by floatAccountId and returns floatAccountName', async () => {
    const findMany = jest.fn().mockResolvedValue([
      {
        id: 50,
        docNo: 'BSUB-2026-0050',
        docDate: new Date('2026-12-21T00:00:00Z'),
        companyId: 1,
        branchId: 1,
        outletId: 1,
        departmentName: 'Ops',
        employeeName: 'Ali',
        employeeNo: 'EMP-1',
        submissionType: 'Advance Settlement Direct',
        requestId: 10,
        advanceId: 20,
        baseCurrencyCode: 'MVR',
        totalBillAmount: new Prisma.Decimal(50000),
        totalAdvanceSettlement: new Prisma.Decimal(50000),
        taxTotal: new Prisma.Decimal(0),
        status: 'Verified & Settled',
        company: { name: 'Brew & Feast' },
        branch: { name: 'Male' },
        outlet: { name: 'Outlet 1' },
        request: { id: 10, requestId: 'REQ-ABC', advances: [] },
        advance: {
          id: 20,
          docNo: 'PCA-ABC',
          floatAccountId: 7,
          bankOrCashAccount: 'ABC Float',
          floatAccount: { id: 7, name: 'ABC Float' },
        },
        lines: [],
      },
    ]);
    const prisma = {
      branch: { findMany: jest.fn().mockResolvedValue([{ id: 1, companyId: 1 }]) },
      outlet: { findMany: jest.fn().mockResolvedValue([{ id: 1, branchId: 1 }]) },
      floatAccount: { findUnique: jest.fn().mockResolvedValue({ id: 7, name: 'ABC Float' }) },
      pettyCashBillSubmission: { findMany },
      approvalInstance: { findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as PrismaService;

    const svc = new PettyCashService(
      prisma,
      {} as AuditService,
      {} as ApprovalsService,
      {} as NotificationsService,
      {} as ExchangeRateResolverService,
      {} as NumberSeriesGeneratorService,
    );

    const rows = await svc.listPendingBillsForReimbursement(cashierUser, { floatAccountId: 7 });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          AND: expect.arrayContaining([
            expect.objectContaining({
              OR: expect.arrayContaining([
                { advance: { floatAccountId: 7 } },
                { advanceId: null, request: { advances: { some: { floatAccountId: 7 } } } },
                { advance: { floatAccountId: null, bankOrCashAccount: { equals: 'ABC Float', mode: 'insensitive' } } },
              ]),
            }),
          ]),
        }),
      }),
    );
    expect(rows[0].floatAccountId).toBe(7);
    expect(rows[0].floatAccountName).toBe('ABC Float');
  });
});
