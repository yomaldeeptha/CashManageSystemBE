import { Prisma } from '@prisma/client';
import { PettyCashService } from './petty-cash.service';
import { PrismaService } from '../database/prisma.service';
import { AuditService } from '../audit/audit.service';
import { ApprovalsService } from '../approvals/approvals.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ExchangeRateResolverService } from '../common/services/exchange-rate-resolver.service';
import { NumberSeriesGeneratorService } from '../common/services/number-series-generator.service';
import { GlAccountingService, GL_MAPPING_KEYS } from '../common/services/gl-accounting.service';
import { AuthenticatedUser } from '../common/interfaces/authenticated-user.interface';

describe('PettyCashService GL Accounting Integration (Spec §6.7–§6.12)', () => {
  const admin = {
    id: 1,
    username: 'admin',
    fullName: 'Finance Admin',
    email: 'admin@bnf.local',
    empNo: 'EMP-001',
    designation: 'Administrator',
    employeeId: 1,
    roleId: 1,
    roleCode: 'ADM',
    roleName: 'Super Admin',
    permissions: {},
    companyIds: [],
    branchIds: [],
    outletIds: [],
  } as unknown as AuthenticatedUser;

  const scopeMocks = () => ({
    company: {
      findUnique: jest.fn().mockResolvedValue({ id: 1, name: 'BFM' }),
      findMany: jest.fn().mockResolvedValue([{ id: 1 }]),
    },
    branch: {
      findUnique: jest.fn().mockResolvedValue({ id: 1, companyId: 1 }),
      findMany: jest.fn().mockResolvedValue([{ id: 1, companyId: 1 }]),
    },
    outlet: {
      findUnique: jest.fn().mockResolvedValue({ id: 1, branchId: 1, branch: { id: 1, companyId: 1 } }),
      findMany: jest.fn().mockResolvedValue([{ id: 1, branchId: 1 }]),
    },
  });

  const makeFx = () =>
    ({
      getSystemBaseCurrency: jest.fn().mockResolvedValue({
        code: 'MVR',
        symbol: 'Rf',
        operationalCurrency: 'MVR',
        decimalPrecision: 2,
        roundingMethod: 'standard',
        pettyCashGstRate: new Prisma.Decimal(8),
      }),
      convertToBase: jest.fn(async (amount: number) => ({
        baseCurrency: 'MVR',
        rate: new Prisma.Decimal(1),
        baseAmount: new Prisma.Decimal(amount),
      })),
      resolveRate: jest.fn().mockResolvedValue(new Prisma.Decimal(1)),
    }) as unknown as ExchangeRateResolverService;

  const makeNumberSeries = () =>
    ({
      allocateNextNumber: jest.fn().mockResolvedValue('DOC-2026-0001'),
    }) as unknown as NumberSeriesGeneratorService;

  const makeAudit = () => ({ log: jest.fn().mockResolvedValue(undefined) }) as unknown as AuditService;
  const makeNotifs = () =>
    ({ createSystemAlert: jest.fn().mockResolvedValue(undefined) }) as unknown as NotificationsService;

  it('posts ZERO GL journals for Petty Cash Request (pure workflow authorization — Spec §6.7)', async () => {
    const postJournalEntry = jest.fn();
    const gl = { postJournalEntry } as unknown as GlAccountingService;
    const approvals = {
      initiateApproval: jest.fn().mockResolvedValue({ triggered: false, autoApproved: true, triggerSummary: 'Auto' }),
    } as unknown as ApprovalsService;

    const tx = {
      pettyCashRequest: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 10, requestId: 'REQ-001', purpose: 'Stationery' }),
        update: jest.fn().mockResolvedValue({ id: 10, status: 'Approved' }),
      },
    };
    const prisma = {
      ...scopeMocks(),
      department: { findUnique: jest.fn().mockResolvedValue({ id: 1, name: 'Ops' }) },
      employee: { findUnique: jest.fn().mockResolvedValue({ id: 2, name: 'Ali', empNo: 'E02', designation: 'Staff' }) },
      expenseCategory: { findUnique: jest.fn().mockResolvedValue({ id: 3, name: 'Office', glAccountId: 50 }) },
      currency: { findUnique: jest.fn().mockResolvedValue({ id: 1, code: 'MVR' }) },
      budget: { findMany: jest.fn().mockResolvedValue([]) },
      pettyCashRequest: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn(async (cb: (t: unknown) => Promise<unknown>) => cb(tx)),
    } as unknown as PrismaService;

    const svc = new PettyCashService(prisma, makeAudit(), approvals, makeNotifs(), makeFx(), makeNumberSeries(), undefined, gl);
    await svc.createRequest(admin, {
      requestDate: '2026-12-10',
      requestType: 'Direct Petty Cash',
      companyId: 1,
      branchId: 1,
      outletId: 1,
      departmentId: 1,
      requestedById: 2,
      expenseCategoryId: 3,
      currency: 'MVR',
      requestAmount: 500,
      purpose: 'Stationery purchase',
    });

    expect(postJournalEntry).not.toHaveBeenCalled();
  });

  it('posts Dr Employee Petty Cash Advance / Cr Petty Cash Float on Advance Payment (Spec §6.8)', async () => {
    const postJournalEntry = jest.fn().mockResolvedValue({ entry: { id: 1, entryNo: 'GLJ-1' }, lines: [] });
    const gl = { postJournalEntry } as unknown as GlAccountingService;
    const approvals = {} as ApprovalsService;

    const tx = {
      floatAccount: {
        findUnique: jest.fn().mockResolvedValue({ id: 4, code: 'PC-FLT', name: 'HQ Petty Float', currencyId: 1, glAccountId: 22, currentBalance: new Prisma.Decimal(5000) }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      budget: { findFirst: jest.fn().mockResolvedValue(null) },
      pettyCashAdvance: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({
          id: 15,
          docNo: 'PCA-2026-0015',
          docDate: new Date('2026-12-10T00:00:00Z'),
          requesterName: 'Ali',
          bankOrCashAccount: 'HQ Petty Float',
          status: 'Paid',
        }),
      },
      pettyCashIOU: { create: jest.fn().mockResolvedValue({ id: 1, docId: 'PCA-2026-0015' }) },
    };

    const prisma = {
      ...scopeMocks(),
      currency: { findUnique: jest.fn().mockResolvedValue({ id: 1, code: 'MVR' }) },
      businessConfig: { findFirst: jest.fn().mockResolvedValue({ pettyCashAllowedCurrencies: ['MVR'] }) },
      pettyCashAdvance: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn(async (cb: (t: unknown) => Promise<unknown>) => cb(tx)),
    } as unknown as PrismaService;

    const svc = new PettyCashService(prisma, makeAudit(), approvals, makeNotifs(), makeFx(), makeNumberSeries(), undefined, gl);
    await svc.createAdvance(admin, {
      docDate: '2026-12-10',
      companyId: 1,
      branchId: 1,
      requester: 'Ali',
      requestedAmount: 1000,
      amountPaid: 1000,
      floatAccountId: 4,
      paymentType: 'Cash Handover',
      currency: 'MVR',
    });

    expect(postJournalEntry).toHaveBeenCalledTimes(1);
    const arg = postJournalEntry.mock.calls[0][0];
    expect(arg.sourceEntityType).toBe('petty_cash_advance_payment');
    expect(arg.sourceEventKey).toBe('petty_cash_advance_payment:15:POST');
    expect(arg.lines[0].mappingKey).toBe(GL_MAPPING_KEYS.EMPLOYEE_PETTY_CASH_ADVANCE);
    expect(Number(arg.lines[0].debitAmount)).toBe(1000);
    expect(arg.lines[1].glAccountId).toBe(22);
    expect(Number(arg.lines[1].creditAmount)).toBe(1000);
  });

  it('posts Dr Expense Category GL / Cr Employee Advance (+ Excess Payable) on Bill Verification (Spec §6.8–§6.9)', async () => {
    const postJournalEntry = jest.fn().mockResolvedValue({ entry: { id: 2, entryNo: 'GLJ-2' }, lines: [] });
    const gl = { postJournalEntry } as unknown as GlAccountingService;
    const approvals = {} as ApprovalsService;

    const billRecord = {
      id: 30,
      docNo: 'BSUB-2026-0030',
      docDate: new Date('2026-12-10T00:00:00Z'),
      companyId: 1,
      branchId: 1,
      outletId: 1,
      departmentId: 1,
      employeeName: 'Ali',
      submissionType: 'Advance Settlement Direct',
      advanceId: null,
      baseCurrencyCode: 'MVR',
      totalAdvanceBalance: new Prisma.Decimal(800),
      totalAdvanceSettlement: new Prisma.Decimal(800),
      totalBillAmount: new Prisma.Decimal(1000),
      status: 'Pending Verification',
      createdById: 99,
      lines: [
        { billNo: 'INV-1', supplierName: 'Shop A', expenseCategoryId: 3, description: 'Printer ink', baseAmount: new Prisma.Decimal(1000) },
      ],
    };

    const tx = {
      pettyCashBillSubmission: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue(billRecord),
      },
      expenseCategory: {
        findMany: jest.fn().mockResolvedValue([{ id: 3, glAccountId: 521 }]),
      },
    };
    const prisma = {
      ...scopeMocks(),
      pettyCashBillSubmission: {
        findUnique: jest.fn().mockResolvedValue(billRecord),
        findMany: jest.fn().mockResolvedValue([]),
      },
      $transaction: jest.fn(async (cb: (t: unknown) => Promise<unknown>) => cb(tx)),
    } as unknown as PrismaService;

    const svc = new PettyCashService(prisma, makeAudit(), approvals, makeNotifs(), makeFx(), makeNumberSeries(), undefined, gl);
    await svc.verifyBillSubmission(admin, 30, { decision: 'approve' });

    expect(postJournalEntry).toHaveBeenCalledTimes(1);
    const arg = postJournalEntry.mock.calls[0][0];
    expect(arg.sourceEntityType).toBe('petty_cash_bill');
    expect(arg.sourceEventKey).toBe('petty_cash_bill:30:SETTLE');
    expect(arg.lines).toHaveLength(3);
    expect(arg.lines[0].glAccountId).toBe(521);
    expect(Number(arg.lines[0].debitAmount)).toBe(1000);
    expect(arg.lines[1].mappingKey).toBe(GL_MAPPING_KEYS.EMPLOYEE_PETTY_CASH_ADVANCE);
    expect(Number(arg.lines[1].creditAmount)).toBe(800);
    expect(arg.lines[2].mappingKey).toBe(GL_MAPPING_KEYS.EMPLOYEE_PAYABLE_CLEARING);
    expect(Number(arg.lines[2].creditAmount)).toBe(200);
  });

  it('posts Dr Petty Cash Float / Cr Bank on Approved Float Reimbursement without re-debiting Expense (Spec §6.11)', async () => {
    const postJournalEntry = jest.fn().mockResolvedValue({ entry: { id: 3, entryNo: 'GLJ-3' }, lines: [] });
    const gl = { postJournalEntry } as unknown as GlAccountingService;
    const approvals = {
      initiateApproval: jest.fn().mockResolvedValue({ triggered: false, autoApproved: true, triggerSummary: 'Auto' }),
    } as unknown as ApprovalsService;

    const reimb = {
      id: 41,
      docNo: 'REIMB-2026-0041',
      docDate: new Date('2026-12-10T00:00:00Z'),
      companyId: 1,
      branchId: 1,
      outletId: 1,
      floatAccountId: 4,
      floatAccountName: 'HQ Petty Float',
      baseCurrencyCode: 'MVR',
      reimburseAmount: new Prisma.Decimal(2500),
      status: 'Draft',
    };

    const tx = {
      floatReimbursement: {
        update: jest.fn().mockResolvedValue({ ...reimb, status: 'Approved' }),
        findUnique: jest.fn().mockResolvedValue({ ...reimb, status: 'Approved' }),
      },
      floatAccount: {
        findUnique: jest.fn().mockResolvedValue({ id: 4, glAccountId: 22 }),
      },
    };
    const prisma = {
      ...scopeMocks(),
      floatReimbursement: {
        findUnique: jest.fn().mockResolvedValue(reimb),
        findMany: jest.fn().mockResolvedValue([]),
      },
      $transaction: jest.fn(async (cb: (t: unknown) => Promise<unknown>) => cb(tx)),
    } as unknown as PrismaService;

    const svc = new PettyCashService(prisma, makeAudit(), approvals, makeNotifs(), makeFx(), makeNumberSeries(), undefined, gl);
    await svc.submitReimbursement(admin, 41);

    expect(postJournalEntry).toHaveBeenCalledTimes(1);
    const arg = postJournalEntry.mock.calls[0][0];
    expect(arg.sourceEntityType).toBe('float_reimbursement');
    expect(arg.sourceEventKey).toBe('float_reimbursement:41:POST');
    expect(arg.lines[0].glAccountId).toBe(22);
    expect(Number(arg.lines[0].debitAmount)).toBe(2500);
    expect(arg.lines[1].mappingKey).toBe(GL_MAPPING_KEYS.BANK_MAIN_ACCOUNT);
    expect(Number(arg.lines[1].creditAmount)).toBe(2500);
  });

  it('does NOT post GL when Petty Cash Advance Payment or Petty Cash Return is Pending Approval', async () => {
    const postJournalEntry = jest.fn();
    const gl = { postJournalEntry } as unknown as GlAccountingService;
    const pendingApprovals = {
      initiateApproval: jest.fn().mockResolvedValue({ triggered: true, autoApproved: false, triggerSummary: 'Pending Approval' }),
    } as unknown as ApprovalsService;

    const advUpdate = jest.fn().mockResolvedValue({ id: 16, status: 'Pending Approval' });
    const retUpdate = jest.fn().mockResolvedValue({ id: 17, status: 'Pending Approval' });
    const tx = {
      floatAccount: {
        findUnique: jest.fn().mockResolvedValue({ id: 4, code: 'PC-FLT', name: 'HQ Petty Float', currencyId: 1, glAccountId: 22, currentBalance: new Prisma.Decimal(5000) }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue({ id: 4, currentBalance: new Prisma.Decimal(5200) }),
      },
      budget: { findFirst: jest.fn().mockResolvedValue(null) },
      pettyCashAdvance: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({
          id: 16,
          docNo: 'PCA-2026-0016',
          docDate: new Date('2026-12-15T00:00:00Z'),
          requesterName: 'Ali',
          departmentName: 'Ops',
          bankOrCashAccount: 'HQ Petty Float',
          status: 'Paid',
        }),
        update: advUpdate,
      },
      pettyCashIOU: { create: jest.fn().mockResolvedValue({ id: 1 }), findFirst: jest.fn().mockResolvedValue(null) },
      pettyCashReturn: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({
          id: 17,
          docNo: 'RET-2026-0017',
          docDate: new Date('2026-12-15T00:00:00Z'),
          requesterName: 'Ali',
          departmentName: 'Ops',
          departmentId: 1,
          bankOrCashAccount: 'HQ Petty Float',
          status: 'Receipt Issued & Settled',
        }),
        update: retUpdate,
      },
    };

    const prisma = {
      ...scopeMocks(),
      currency: { findUnique: jest.fn().mockResolvedValue({ id: 1, code: 'MVR' }) },
      businessConfig: { findFirst: jest.fn().mockResolvedValue({ pettyCashAllowedCurrencies: ['MVR'] }) },
      pettyCashAdvance: { findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue(null) },
      pettyCashReturn: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn(async (cb: (t: unknown) => Promise<unknown>) => cb(tx)),
    } as unknown as PrismaService;

    const svc = new PettyCashService(prisma, makeAudit(), pendingApprovals, makeNotifs(), makeFx(), makeNumberSeries(), undefined, gl);

    await svc.createAdvance(admin, {
      docDate: '2026-12-15',
      companyId: 1,
      branchId: 1,
      requester: 'Ali',
      requestedAmount: 1000,
      amountPaid: 1000,
      floatAccountId: 4,
      paymentType: 'Cash Handover',
      currency: 'MVR',
    });
    expect(advUpdate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'Pending Approval' }) }));

    await svc.createReturn(admin, {
      docDate: '2026-12-15',
      companyId: 1,
      branchId: 1,
      requester: 'Ali',
      receivedBy: 'Finance Admin',
      returnAmount: 200,
      receiptType: 'Cash',
      currency: 'MVR',
    });
    expect(retUpdate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'Pending Approval' }) }));

    expect(postJournalEntry).not.toHaveBeenCalled();
  });
});
