import { BadRequestException, ForbiddenException } from '@nestjs/common';
import Decimal from 'decimal.js';
import { Prisma } from '@prisma/client';
import { CashDepositService } from './cash-deposit.service';
import { PrismaService } from '../database/prisma.service';
import { AuditService } from '../audit/audit.service';
import { ApprovalsService } from '../approvals/approvals.service';
import { ExchangeRateResolverService } from '../common/services/exchange-rate-resolver.service';
import { NumberSeriesGeneratorService } from '../common/services/number-series-generator.service';
import { AuthenticatedUser } from '../common/interfaces/authenticated-user.interface';

describe('CashDepositService', () => {
  const outletCashier: AuthenticatedUser = {
    id: 2,
    username: 'ashujau',
    fullName: 'Ahmed Shujau',
    email: 'ashujau@brewfeast.mv',
    empNo: 'CSH-104',
    designation: 'Head Cashier',
    roleId: 5,
    roleCode: 'OUT-CSH',
    roleName: 'Outlet Cashier',
    employeeId: 1,
    companyIds: [1],
    branchIds: [1],
    outletIds: [1],
    departmentIds: [1],
    permissions: {
      cashDeposit: { read: true, create: true, update: true, delete: false, approve: false, unblock: false },
    },
    screenAuthorizations: {},
  };

  const makeScopeMocks = () => ({
    company: {
      findMany: jest.fn().mockResolvedValue([{ id: 1 }]),
      findUnique: jest.fn().mockResolvedValue({ id: 1, name: 'Brew & Feast Maldives Pvt Ltd' }),
    },
    branch: {
      findMany: jest.fn().mockResolvedValue([{ id: 1, companyId: 1 }]),
      findUnique: jest.fn().mockResolvedValue({ id: 1, companyId: 1, name: 'Velana Int. Airport' }),
      findFirst: jest.fn().mockResolvedValue({ id: 1, companyId: 1 }),
    },
    outlet: {
      findMany: jest.fn().mockResolvedValue([
        { id: 1, branchId: 1 },
        { id: 2, branchId: 1 },
      ]),
      findUnique: jest.fn(({ where }: { where: { id: number } }) =>
        Promise.resolve({
          id: where.id,
          branchId: 1,
          name: where.id === 1 ? 'Male Airport Outlet' : 'Hulhumale Grand Cafe',
          branch: { id: 1, companyId: 1 },
        }),
      ),
    },
  });

  it('rejects deposit creation when user requests an unauthorized outlet (403 scope boundary)', async () => {
    const prisma = {
      ...makeScopeMocks(),
    } as unknown as PrismaService;

    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      { initiateApproval: jest.fn() } as unknown as ApprovalsService,
      {} as ExchangeRateResolverService,
      {} as NumberSeriesGeneratorService,
    );

    await expect(
      service.createDeposit(outletCashier, {
        docDate: '2026-10-20',
        collectionDate: '2026-10-20',
        collectionTime: '10:00 AM',
        companyId: 1,
        branchId: 1,
        outletId: 2, // NOT in outletCashier.outletIds [1]
        cashierId: 1,
        cashCollectorId: 2,
        paymentTypeId: 1,
        envelopeNo: 'ENV-999',
        currencies: [{ currency: 'USD', amount: 100 }],
      }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('rejects cashier settlement when transferAmount exceeds server-computed closing balance', async () => {
    const prisma = {
      ...makeScopeMocks(),
      currency: { findUnique: jest.fn().mockResolvedValue({ id: 1, code: 'USD', symbol: '$' }) },
    } as unknown as PrismaService;

    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ id: 1, code: 'USD', symbol: '$' }),
      convertToBase: jest.fn(),
    } as unknown as ExchangeRateResolverService;

    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as ApprovalsService,
      fxResolver,
      {} as NumberSeriesGeneratorService,
    );

    // opening 500 + collection 300 - cashOut 200 = closing 600; transfer 750 > 600 must fail
    await expect(
      service.createSettlement(outletCashier, {
        docDate: '2026-10-20',
        fromDate: '2026-10-19',
        toDate: '2026-10-20',
        companyId: 1,
        branchId: 1,
        outletId: 1,
        fromCashier: 'Ahmed Shujau',
        toCashier: 'Fathimath Reema',
        lines: [
          {
            currency: 'USD',
            openingBalance: 500,
            collection: 300,
            cashOut: 200,
            transferAmount: 750,
          },
        ],
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('creates balanced bank deposit GL entries and marks linked cash deposits Posted', async () => {
    const createdBankDeposit = {
      id: 55,
      docNo: 'BD-2026-0001',
      docDate: new Date('2026-10-20T00:00:00Z'),
      fromDate: new Date('2026-10-19T00:00:00Z'),
      toDate: new Date('2026-10-20T00:00:00Z'),
      depositDate: new Date('2026-10-20T00:00:00Z'),
      companyId: 1,
      branchId: 1,
      outletId: 1,
      depositBankRefNo: 'BML-REF-777',
      depositAccountName: 'BML Corporate USD #7730',
      processFlowDecision: 'bank',
      totalCollectionAmount: new Prisma.Decimal(2500),
      settledAmount: new Prisma.Decimal(2500),
      balance: new Prisma.Decimal(0),
      glAccounting: [
        { account: 'Common Bank Clearing Account #1015-00', type: 'Credit (-)', amount: 2500 },
        { account: 'BML Corporate USD #7730 #1020-01', type: 'Debit (+)', amount: 2500 },
      ],
      status: 'Completed Deposit',
      remark: '',
      company: { name: 'Brew & Feast Maldives Pvt Ltd' },
      branch: { name: 'Velana Int. Airport' },
      outlet: { name: 'Male Airport Outlet' },
      currency: { code: 'USD' },
      collectionItems: [],
    };

    const txMock = {
      outletBankDeposit: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue(createdBankDeposit),
      },
      outletBankDepositItem: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
      cashDeposit: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      bankReconciliation: {
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn().mockResolvedValue({ id: 1 }),
      },
    };

    const prisma = {
      ...makeScopeMocks(),
      currency: { findUnique: jest.fn().mockResolvedValue({ id: 1, code: 'USD', symbol: '$' }) },
      cashDeposit: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 10,
            docNo: 'CCD-2026-0042',
            collectionDate: new Date('2026-10-20T00:00:00Z'),
            totalBaseAmount: new Prisma.Decimal(2500),
            status: 'Approved',
          },
        ]),
      },
      outletBankDeposit: {
        findMany: jest.fn().mockResolvedValue([createdBankDeposit]),
      },
      $transaction: jest.fn(async (cb: (tx: typeof txMock) => Promise<number>) => cb(txMock)),
    } as unknown as PrismaService;

    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ id: 1, code: 'USD', symbol: '$' }),
      convertToBase: jest.fn().mockResolvedValue({ rate: new Decimal(1), baseAmount: new Decimal(2500) }),
    } as unknown as ExchangeRateResolverService;

    const numberSeries = {
      allocateNextNumber: jest.fn().mockResolvedValue('BD-2026-0001'),
    } as unknown as NumberSeriesGeneratorService;

    const audit = { log: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;

    const service = new CashDepositService(
      prisma,
      audit,
      {} as ApprovalsService,
      fxResolver,
      numberSeries,
    );

    const res = await service.createBankDeposit(outletCashier, {
      docDate: '2026-10-20',
      companyId: 1,
      branchId: 1,
      outletId: 1,
      depositBankRefNo: 'BML-REF-777',
      currency: 'USD',
      depositAccount: 'BML Corporate USD #7730',
      processFlowDecision: 'bank',
      cashDepositIds: [10],
    });

    expect(txMock.cashDeposit.updateMany).toHaveBeenCalledWith({
      where: { id: { in: [10] }, status: 'Approved' },
      data: { status: 'Posted', updateUserId: outletCashier.id },
    });
    expect(txMock.bankReconciliation.create).toHaveBeenCalled();
    expect(res?.status).toBe('Completed Deposit');
    expect(res?.totalCollectionAmount).toBe(2500);
    expect(Array.isArray(res?.glAccounting)).toBe(true);
    const gl = res?.glAccounting as Array<{ type: string; amount: number }>;
    const credits = gl.filter((g) => g.type.includes('Credit')).reduce((s, g) => s + g.amount, 0);
    const debits = gl.filter((g) => g.type.includes('Debit')).reduce((s, g) => s + g.amount, 0);
    expect(credits).toBe(debits);
  });

  it('blocks scoped users from escaping entity scope via query parameters on listDeposits (403)', async () => {
    const prisma = {
      ...makeScopeMocks(),
      cashDeposit: { count: jest.fn(), findMany: jest.fn() },
    } as unknown as PrismaService;
    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as ApprovalsService,
      {} as ExchangeRateResolverService,
      {} as NumberSeriesGeneratorService,
    );

    await expect(
      service.listDeposits(outletCashier, { companyId: 2 }),
    ).rejects.toThrow(ForbiddenException);

    await expect(
      service.listDeposits(outletCashier, { outletId: '2' }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('rejects bank deposit if any selected cash deposit is not Approved (prevents double deposit)', async () => {
    const prisma = {
      ...makeScopeMocks(),
      currency: { findUnique: jest.fn().mockResolvedValue({ id: 1, code: 'USD', symbol: '$' }) },
      cashDeposit: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 10,
            docNo: 'CCD-2026-0042',
            collectionDate: new Date('2026-10-20T00:00:00Z'),
            totalBaseAmount: new Prisma.Decimal(2500),
            status: 'Posted',
          },
        ]),
      },
    } as unknown as PrismaService;
    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ id: 1, code: 'USD', symbol: '$' }),
    } as unknown as ExchangeRateResolverService;
    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as ApprovalsService,
      fxResolver,
      {} as NumberSeriesGeneratorService,
    );

    await expect(
      service.createBankDeposit(outletCashier, {
        docDate: '2026-10-20',
        companyId: 1,
        branchId: 1,
        outletId: 1,
        depositBankRefNo: 'BML-DUP-001',
        currency: 'USD',
        depositAccount: 'BML Corporate USD',
        processFlowDecision: 'bank',
        cashDepositIds: [10],
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('requires Difference Narration and blocks direct Handover Verified when envelope submitted != receipt amount', async () => {
    const prisma = {
      ...makeScopeMocks(),
      employee: {
        findUnique: jest.fn(({ where }: { where: { id: number } }) =>
          Promise.resolve({ id: where.id, name: `Emp ${where.id}`, empNo: `E-${where.id}` }),
        ),
      },
      paymentType: { findUnique: jest.fn().mockResolvedValue({ id: 1, name: 'Cash' }) },
      currency: { findUnique: jest.fn().mockResolvedValue({ id: 1, code: 'MVR', symbol: 'Rf' }) },
    } as unknown as PrismaService;

    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'MVR', symbol: 'Rf', operationalCurrency: 'MVR', operationalSymbol: 'Rf' }),
      convertToBase: jest.fn().mockResolvedValue({ baseCurrency: 'MVR', baseSymbol: 'Rf', rate: new Decimal(1), baseAmount: new Decimal(950) }),
    } as unknown as ExchangeRateResolverService;

    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      { initiateApproval: jest.fn() } as unknown as ApprovalsService,
      fxResolver,
      {} as NumberSeriesGeneratorService,
    );

    // Missing narration with difference (1000 submitted vs 950 receipt) -> must throw BadRequestException
    await expect(
      service.createDeposit(outletCashier, {
        docDate: '2026-11-30',
        collectionMode: 'envelope',
        companyId: 1,
        branchId: 1,
        outletId: 1,
        cashierId: 1,
        cashCollectorId: 2,
        paymentTypeId: 1,
        envelopeNo: 'ENV-SR-001',
        status: 'Draft',
        currencies: [{ currency: 'MVR', submittedAmount: 1000, amount: 950 }],
      }),
    ).rejects.toThrow(BadRequestException);

    // With narration, trying to finalize directly as Handover Verified -> must throw BadRequestException
    await expect(
      service.createDeposit(outletCashier, {
        docDate: '2026-11-30',
        collectionMode: 'envelope',
        companyId: 1,
        branchId: 1,
        outletId: 1,
        cashierId: 1,
        cashCollectorId: 2,
        paymentTypeId: 1,
        envelopeNo: 'ENV-SR-001',
        status: 'Handover Verified',
        differenceNarration: 'Missing Rf 50 note during shift count',
        currencies: [{ currency: 'MVR', submittedAmount: 1000, amount: 950 }],
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('blocks duplicate or over-settled Cashier Payout Reimbursement', async () => {
    const txMock = {
      cashierPayment: {
        findUnique: jest.fn().mockResolvedValue({
          id: 7,
          paymentVoucherNo: 'PV-0007',
          docNo: 'CPAY-0007',
          paymentDate: new Date('2026-11-28T00:00:00Z'),
          cashierName: 'Ahmed Shujau',
          requesterName: 'Ahmed Shujau',
          floatAccountName: 'Primary Float',
          floatAccountId: 1,
          cashAdvanceType: 'Employee Cash Pay',
          amount: new Prisma.Decimal(200),
          isReimbursed: true,
          currency: { code: 'MVR' },
        }),
      },
    };
    const prisma = {
      ...makeScopeMocks(),
      outlet: {
        ...makeScopeMocks().outlet,
        findFirst: jest.fn().mockResolvedValue({ id: 1, branchId: 1 }),
      },
      $transaction: jest.fn(async (cb: (tx: typeof txMock) => Promise<number>) => cb(txMock)),
    } as unknown as PrismaService;

    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'MVR', symbol: 'Rf', operationalCurrency: 'MVR', operationalSymbol: 'Rf' }),
    } as unknown as ExchangeRateResolverService;

    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as ApprovalsService,
      fxResolver,
      { allocateNextNumber: jest.fn().mockResolvedValue('PRD-2026-0001') } as unknown as NumberSeriesGeneratorService,
    );

    await expect(
      service.createPayoutReimbursement(outletCashier, {
        fromDate: '2026-11-01',
        toDate: '2026-11-30',
        companyId: 1,
        branchId: 1,
        bankAccountName: 'Main Bank Account (Common Account)',
        items: [{ sourceTable: 'cashier_payment', sourcePaymentId: 7, settleAmount: 200 }],
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('blocks re-reconciling an already reconciled Deposit Control Account transaction', async () => {
    const txMock = {
      outletBankDeposit: {
        findUnique: jest.fn().mockResolvedValue({
          id: 55,
          companyId: 1,
          docNo: 'BD-2026-0001',
          depositDate: new Date('2026-11-28T00:00:00Z'),
          depositBankRefNo: 'BML-001',
          settledAmount: new Prisma.Decimal(5000),
          totalCollectionAmount: new Prisma.Decimal(5000),
          remark: '',
          currency: { code: 'MVR' },
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };
    const prisma = {
      ...makeScopeMocks(),
      outlet: {
        ...makeScopeMocks().outlet,
        findFirst: jest.fn().mockResolvedValue({ id: 1, branchId: 1 }),
      },
      $transaction: jest.fn(async (cb: (tx: typeof txMock) => Promise<number>) => cb(txMock)),
    } as unknown as PrismaService;

    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'MVR', symbol: 'Rf', operationalCurrency: 'MVR', operationalSymbol: 'Rf' }),
    } as unknown as ExchangeRateResolverService;

    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as ApprovalsService,
      fxResolver,
      { allocateNextNumber: jest.fn().mockResolvedValue('DCR-2026-0001') } as unknown as NumberSeriesGeneratorService,
    );

    await expect(
      service.executeDepositControlReconciliation(outletCashier, {
        fromDate: '2026-11-01',
        toDate: '2026-11-30',
        companyId: 1,
        reconciliationAccountName: 'Deposit Control Account',
        items: [
          {
            side: 'pay',
            sourceType: 'outlet_bank_settlement',
            sourceId: 55,
            documentType: 'Outlet Cash Sales – Bank Settlement',
            documentNo: 'BD-2026-0001',
            documentDate: '2026-11-28',
            currencyCode: 'MVR',
            amount: 5000,
          },
        ],
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('blocks duplicate linking when sourceReconId is already linked to another CashDeposit', async () => {
    const txMock = {
      cashDeposit: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 99, docNo: 'CCD-2026-0199', envelopeNo: 'ENV-SREC-1' }),
      },
      cashDepositCurrency: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
      salesReconciliation: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    };
    const prisma = {
      ...makeScopeMocks(),
      employee: {
        findUnique: jest.fn(({ where }: { where: { id: number } }) =>
          Promise.resolve({ id: where.id, name: `Emp ${where.id}`, empNo: `E-${where.id}` }),
        ),
      },
      paymentType: { findUnique: jest.fn().mockResolvedValue({ id: 1, name: 'Cash' }) },
      currency: { findUnique: jest.fn().mockResolvedValue({ id: 1, code: 'USD', symbol: '$' }) },
      $transaction: jest.fn(async (cb: (tx: typeof txMock) => Promise<number>) => cb(txMock)),
    } as unknown as PrismaService;

    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'USD', symbol: '$', operationalCurrency: 'MVR', operationalSymbol: 'Rf' }),
      convertToBase: jest.fn().mockResolvedValue({ baseCurrency: 'USD', baseSymbol: '$', rate: new Decimal(1), baseAmount: new Decimal(500) }),
    } as unknown as ExchangeRateResolverService;

    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      { initiateApproval: jest.fn() } as unknown as ApprovalsService,
      fxResolver,
      { allocateNextNumber: jest.fn().mockResolvedValue('CCD-2026-0199') } as unknown as NumberSeriesGeneratorService,
    );

    await expect(
      service.createDeposit(outletCashier, {
        docDate: '2026-12-04',
        collectionMode: 'envelope',
        companyId: 1,
        branchId: 1,
        outletId: 1,
        cashierId: 1,
        cashCollectorId: 2,
        paymentTypeId: 1,
        sourceReconId: 12,
        envelopeNo: 'ENV-SREC-1',
        status: 'Draft',
        currencies: [{ currency: 'USD', submittedAmount: 500, amount: 500 }],
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('unlinks SalesReconciliation.linkedCashDepositId when a CashDeposit is cancelled', async () => {
    const depRecord = {
      id: 40,
      docNo: 'CCD-2026-0040',
      docDate: new Date('2026-12-04T00:00:00Z'),
      collectionDate: new Date('2026-12-04T00:00:00Z'),
      collectionTime: '10:00 AM',
      companyId: 1,
      branchId: 1,
      outletId: 1,
      cashierId: 1,
      cashCollectorId: 2,
      paymentTypeId: 1,
      envelopeNo: 'ENV-40',
      collectionMode: 'envelope',
      sourceReconId: 7,
      receiveFrom: 'Cashier',
      baseCurrencyCode: 'USD',
      totalSubmittedBase: new Prisma.Decimal(300),
      totalBaseAmount: new Prisma.Decimal(300),
      totalDifferenceBase: new Prisma.Decimal(0),
      differenceNarration: null,
      isReconciled: false,
      status: 'Submitted',
      remark: '',
      createdById: 2,
      createUserId: 2,
      company: { name: 'BF' },
      branch: { name: 'BR' },
      outlet: { name: 'Male Airport Outlet' },
      cashier: { name: 'Ahmed', empNo: 'CSH-104' },
      cashCollector: { name: 'Latheef', empNo: 'COL-01' },
      paymentType: { name: 'Cash' },
      currencies: [],
      denominations: [],
    };
    const txMock = {
      cashDeposit: { update: jest.fn().mockResolvedValue({ ...depRecord, status: 'Cancelled' }) },
      salesReconciliation: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      approvalInstance: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    const prisma = {
      ...makeScopeMocks(),
      cashDeposit: {
        findUnique: jest.fn()
          .mockResolvedValueOnce(depRecord)
          .mockResolvedValueOnce({ ...depRecord, status: 'Cancelled' }),
      },
      documentAttachment: { findMany: jest.fn().mockResolvedValue([]) },
      auditLog: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn(async (cb: (tx: typeof txMock) => Promise<void>) => cb(txMock)),
    } as unknown as PrismaService;

    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as ApprovalsService,
      {} as ExchangeRateResolverService,
      {} as NumberSeriesGeneratorService,
    );

    const res = await service.cancelDeposit(outletCashier, 40, 'Envelope recounted');
    expect(txMock.salesReconciliation.updateMany).toHaveBeenCalledWith({
      where: { linkedCashDepositId: 40 },
      data: { linkedCashDepositId: null, updateUserId: outletCashier.id },
    });
    expect(res.status).toBe('Cancelled');
  });

  it('refunds old float and deducts new float when switching float accounts on CashierPayment update', async () => {
    const existingPay = {
      id: 11,
      docNo: 'CPAY-2026-0011',
      paymentVoucherNo: 'PV-0011',
      companyId: 1,
      branchId: 1,
      outletId: 1,
      floatAccountId: 1,
      amount: new Prisma.Decimal(100),
      totalBalanceInHand: new Prisma.Decimal(900),
      approvalStatus: 'Draft',
      isReimbursed: false,
      cashierLevel: 'Assistant Cashier',
      requesterId: 1,
      requesterName: 'Ahmed',
      receiptNumber: null,
      narration: '',
      denominations: {},
    };
    const txMock = {
      cashierPayment: {
        findUnique: jest.fn().mockResolvedValue(existingPay),
        update: jest.fn().mockResolvedValue({
          ...existingPay,
          floatAccountId: 2,
          floatAccountName: 'Float 2',
          amount: new Prisma.Decimal(150),
          baseCurrencyCode: 'USD',
          baseAmount: new Prisma.Decimal(150),
          totalBalanceInHand: new Prisma.Decimal(1850),
          company: { name: 'BF' },
          branch: { name: 'BR' },
          outlet: { name: 'Male Airport Outlet' },
          currency: { code: 'USD' },
        }),
      },
      floatAccount: {
        findUnique: jest.fn()
          .mockResolvedValueOnce({ id: 2, name: 'Float 2', currencyId: 1, currentBalance: new Prisma.Decimal(2000) })
          .mockResolvedValueOnce({ id: 2, name: 'Float 2', currencyId: 1, currentBalance: new Prisma.Decimal(1850) }),
        update: jest.fn().mockResolvedValue({ id: 1, currentBalance: new Prisma.Decimal(1000) }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const prisma = {
      ...makeScopeMocks(),
      currency: { findUnique: jest.fn().mockResolvedValue({ id: 1, code: 'USD', symbol: '$' }) },
      $transaction: jest.fn(async (cb: (tx: typeof txMock) => Promise<unknown>) => cb(txMock)),
    } as unknown as PrismaService;
    const fxResolver = {
      convertToBase: jest.fn().mockResolvedValue({ baseCurrency: 'USD', baseAmount: new Decimal(150), rate: new Decimal(1) }),
    } as unknown as ExchangeRateResolverService;

    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as ApprovalsService,
      fxResolver,
      {} as NumberSeriesGeneratorService,
    );

    await service.updateCashierPayment(outletCashier, 11, {
      docDate: '2026-12-04',
      companyId: 1,
      branchId: 1,
      outletId: 1,
      vendor: 'Supplier A',
      cashAdvanceType: 'Gen Purchase',
      transactionCurrency: 'USD',
      amount: 150,
      floatAccountId: 2,
      approvalStatus: 'Draft',
    });

    expect(txMock.floatAccount.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { currentBalance: { increment: new Prisma.Decimal(100) }, updateUserId: outletCashier.id },
    });
    expect(txMock.floatAccount.updateMany).toHaveBeenCalledWith({
      where: { id: 2, currentBalance: { gte: new Prisma.Decimal(150) } },
      data: { currentBalance: { decrement: new Prisma.Decimal(150) }, updateUserId: outletCashier.id },
    });
  });

  it('rejects zero-amount and duplicate Main Cash Collection Receipts and auto-accepts linked settlement', async () => {
    const prisma = {
      ...makeScopeMocks(),
      currency: { findUnique: jest.fn().mockResolvedValue({ id: 1, code: 'USD', symbol: '$' }) },
    } as unknown as PrismaService;
    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'USD', symbol: '$' }),
      resolveRate: jest.fn().mockResolvedValue(new Decimal(1)),
    } as unknown as ExchangeRateResolverService;

    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as ApprovalsService,
      fxResolver,
      { allocateNextNumber: jest.fn().mockResolvedValue('REC-2026-0002') } as unknown as NumberSeriesGeneratorService,
    );

    // Zero-amount receipt must fail
    await expect(
      service.createReceipt(outletCashier, {
        docDate: '2026-12-04',
        companyId: 1,
        branchId: 1,
        outletId: 1,
        receivedFrom: 'Ahmed',
        lines: [{ currency: 'USD', settlementAmount: 0, receiptAmount: 0 }],
      }),
    ).rejects.toThrow(BadRequestException);

    // Duplicate receipt for an already-receipted settlement must fail
    const txDup = {
      cashierSettlement: {
        findUnique: jest.fn().mockResolvedValue({
          id: 3,
          docNo: 'CST-2026-0003',
          companyId: 1,
          branchId: 1,
          outletId: 1,
          status: 'Pending Acceptance',
          docDate: new Date('2026-12-04T00:00:00Z'),
        }),
      },
      cashCollectionReceipt: { count: jest.fn().mockResolvedValue(1) },
    };
    (prisma as unknown as Record<string, unknown>).$transaction = jest.fn(
      async (cb: (tx: typeof txDup) => Promise<number>) => cb(txDup),
    );
    await expect(
      service.createReceipt(outletCashier, {
        docDate: '2026-12-04',
        companyId: 1,
        branchId: 1,
        outletId: 1,
        settledDocNo: 'CST-2026-0003',
        receivedFrom: 'Ahmed',
        lines: [{ currency: 'USD', settlementAmount: 200, receiptAmount: 200 }],
      }),
    ).rejects.toThrow(BadRequestException);
  });
});
