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

  it('auto-loads currency-wise opening balances from From Cashier floats and sums Cash Collections & Cashier Payments within From..To dates without double-counting float deductions', async () => {
    const usd = { id: 1, code: 'USD', name: 'US Dollar', symbol: '$', isBase: true };
    const mvr = { id: 2, code: 'MVR', name: 'Maldivian Rufiyaa', symbol: 'Rf', isBase: false };

    const prisma = {
      ...makeScopeMocks(),
      employee: {
        findUnique: jest.fn().mockResolvedValue({ id: 1, name: 'Ahmed Shujau', empNo: 'CSH-104' }),
      },
      user: {
        findMany: jest.fn().mockResolvedValue([{ id: 2 }]),
      },
      currency: {
        findMany: jest.fn().mockResolvedValue([usd, mvr]),
      },
      floatAccount: {
        findMany: jest.fn().mockResolvedValue([
          // Initial float was 1000 USD; an unreimbursed 100 USD payment on 2026-12-05 reduced currentBalance to 900
          { id: 10, currencyId: 1, assignedEmployeeId: 1, currentBalance: new Prisma.Decimal(900), currency: usd, outlet: null },
          // MVR float has 5000 MVR untouched
          { id: 11, currencyId: 2, assignedEmployeeId: 1, currentBalance: new Prisma.Decimal(5000), currency: mvr, outlet: null },
        ]),
      },
      cashierSettlement: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      cashDeposit: {
        findMany: jest.fn().mockResolvedValue([
          // Pre-range collection (2026-12-02): adds 200 USD to opening
          {
            id: 1,
            collectionDate: new Date('2026-12-02T00:00:00Z'),
            currencies: [{ currency: usd, amount: new Prisma.Decimal(200) }],
            denominations: [],
          },
          // In-range collection (2026-12-05): 500 USD + 2500 MVR with denominations
          {
            id: 2,
            collectionDate: new Date('2026-12-05T00:00:00Z'),
            currencies: [
              { currency: usd, amount: new Prisma.Decimal(500) },
              { currency: mvr, amount: new Prisma.Decimal(2500) },
            ],
            denominations: [
              { currency: usd, denominationValue: new Prisma.Decimal(100), noteCount: 5 },
              { currency: mvr, denominationValue: new Prisma.Decimal(500), noteCount: 5 },
            ],
          },
        ]),
      },
      cashierPayment: {
        findMany: jest.fn().mockResolvedValue([
          // In-range unreimbursed float payment (2026-12-05): 100 USD deducted from float #10
          {
            id: 101,
            paymentDate: new Date('2026-12-05T00:00:00Z'),
            floatAccountId: 10,
            isReimbursed: false,
            currency: usd,
            amount: new Prisma.Decimal(100),
          },
          // In-range non-float MVR payment (2026-12-06): 400 MVR
          {
            id: 102,
            paymentDate: new Date('2026-12-06T00:00:00Z'),
            floatAccountId: null,
            isReimbursed: false,
            currency: mvr,
            amount: new Prisma.Decimal(400),
          },
        ]),
      },
    } as unknown as PrismaService;

    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({
        code: 'USD',
        symbol: '$',
        operationalCurrency: 'MVR',
        operationalSymbol: 'Rf',
      }),
      convertToBase: jest.fn(async (amt: Decimal, curCode: string) => {
        const rate = curCode === 'MVR' ? new Decimal('0.064851') : new Decimal(1);
        return { rate, baseAmount: amt.times(rate).toDecimalPlaces(2) };
      }),
      resolveRate: jest.fn().mockResolvedValue(new Decimal('15.42')),
    } as unknown as ExchangeRateResolverService;

    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as ApprovalsService,
      fxResolver,
      {} as NumberSeriesGeneratorService,
    );

    const res = await service.getSettlementAutoLoad(outletCashier, {
      companyId: 1,
      fromCashierId: 1,
      fromDate: '2026-12-05',
      toDate: '2026-12-07',
      cashierLevel: 'Assistant Cashier',
    });

    expect(res.fromCashierId).toBe(1);
    expect(res.collectionCount).toBe(1);
    expect(res.paymentCount).toBe(2);
    expect(res.rows).toHaveLength(2);

    // USD: floatAtFromDate = 900 + 100 = 1000, + preCollection 200 = 1200 opening; +500 coll - 100 cashOut = 1600 closing
    const usdRow = res.rows.find((r) => r.currency === 'USD');
    expect(usdRow).toEqual(
      expect.objectContaining({
        currency: 'USD',
        openingBalance: 1200,
        collection: 500,
        cashOut: 100,
        closingBalance: 1600,
        suggestedDenominations: { '100': 5 },
      }),
    );

    // MVR: float 5000 opening; +2500 coll - 400 cashOut = 7100 closing
    const mvrRow = res.rows.find((r) => r.currency === 'MVR');
    expect(mvrRow).toEqual(
      expect.objectContaining({
        currency: 'MVR',
        openingBalance: 5000,
        collection: 2500,
        cashOut: 400,
        closingBalance: 7100,
        suggestedDenominations: { '500': 5 },
      }),
    );
  });

  it('carries forward opening balance from prior Cashier Settlement plus intervening transactions and normalizes denominations in getSettlementById', async () => {
    const mvr = { id: 2, code: 'MVR', name: 'Maldivian Rufiyaa', symbol: 'Rf', isBase: false };
    const usd = { id: 1, code: 'USD', name: 'US Dollar', symbol: '$', isBase: true };

    const prisma = {
      ...makeScopeMocks(),
      employee: {
        findUnique: jest.fn().mockResolvedValue({ id: 1, name: 'Ahmed Shujau', empNo: 'CSH-104' }),
      },
      user: { findMany: jest.fn().mockResolvedValue([{ id: 2 }]) },
      currency: { findMany: jest.fn().mockResolvedValue([usd, mvr]) },
      floatAccount: { findMany: jest.fn().mockResolvedValue([]) },
      cashierSettlement: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 50,
            toDate: new Date('2026-12-01T00:00:00Z'),
            lines: [
              // Prior settlement closed at 1000 MVR and transferred 700 MVR -> 300 MVR carried forward
              {
                currency: mvr,
                closingBalance: new Prisma.Decimal(1000),
                transferAmount: new Prisma.Decimal(700),
              },
            ],
          },
        ]),
        findUnique: jest.fn().mockResolvedValue({
          id: 50,
          docNo: 'CST-2026-0050',
          docDate: new Date('2026-12-01T00:00:00Z'),
          fromDate: new Date('2026-12-01T00:00:00Z'),
          toDate: new Date('2026-12-01T00:00:00Z'),
          companyId: 1,
          company: { name: 'Brew & Feast' },
          branchId: 1,
          branch: { name: 'Airport' },
          outletId: 1,
          outlet: { name: 'Outlet 1' },
          fromCashierId: 1,
          fromCashierName: 'Ahmed Shujau',
          toCashierId: 2,
          toCashierName: 'Main Cashier',
          floatAccountId: 10,
          floatAccountName: 'Primary Float',
          baseCurrencyCode: 'USD',
          localCurrencyCode: 'MVR',
          currentBalanceLocal: new Prisma.Decimal(1000),
          transferToValueLocal: new Prisma.Decimal(700),
          totalTransferBase: new Prisma.Decimal(45.4),
          narration: 'Handover MVR notes',
          status: 'Pending Acceptance',
          createdById: 2,
          createUserId: 2,
          receipts: [],
          lines: [
            {
              id: 501,
              currency: mvr,
              openingBalance: new Prisma.Decimal(200),
              collection: new Prisma.Decimal(800),
              cashOut: new Prisma.Decimal(0),
              closingBalance: new Prisma.Decimal(1000),
              transferAmount: new Prisma.Decimal(700),
              exRate: new Prisma.Decimal('0.064851'),
              baseTransferAmt: new Prisma.Decimal('45.40'),
              denominations: { '500.00': 1, '100': 2, '50': 0 },
            },
          ],
        }),
      },
      cashDeposit: {
        findMany: jest.fn().mockResolvedValue([
          // Before prior settlement (2026-12-01): must be IGNORED (already inside prior settlement)
          { id: 1, collectionDate: new Date('2026-12-01T00:00:00Z'), currencies: [{ currency: mvr, amount: new Prisma.Decimal(800) }], denominations: [] },
          // Intervening day (2026-12-02): adds 150 MVR to opening -> 300 + 150 = 450
          { id: 2, collectionDate: new Date('2026-12-02T00:00:00Z'), currencies: [{ currency: mvr, amount: new Prisma.Decimal(150) }], denominations: [] },
          // In-range (2026-12-04): adds 600 MVR to collection
          { id: 3, collectionDate: new Date('2026-12-04T00:00:00Z'), currencies: [{ currency: mvr, amount: new Prisma.Decimal(600) }], denominations: [] },
        ]),
      },
      cashierPayment: {
        findMany: jest.fn().mockResolvedValue([
          // Intervening day (2026-12-02): subtracts 50 MVR from opening -> 450 - 50 = 400
          { id: 201, paymentDate: new Date('2026-12-02T00:00:00Z'), floatAccountId: null, isReimbursed: false, currency: mvr, amount: new Prisma.Decimal(50) },
          // In-range (2026-12-04): 100 MVR cash out
          { id: 202, paymentDate: new Date('2026-12-04T00:00:00Z'), floatAccountId: null, isReimbursed: false, currency: mvr, amount: new Prisma.Decimal(100) },
        ]),
      },
    } as unknown as PrismaService;

    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({
        code: 'USD',
        symbol: '$',
        operationalCurrency: 'MVR',
        operationalSymbol: 'Rf',
      }),
      convertToBase: jest.fn(async (amt: Decimal) => ({
        rate: new Decimal('0.064851'),
        baseAmount: amt.times('0.064851').toDecimalPlaces(2),
      })),
      resolveRate: jest.fn().mockResolvedValue(new Decimal('15.42')),
    } as unknown as ExchangeRateResolverService;

    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as ApprovalsService,
      fxResolver,
      {} as NumberSeriesGeneratorService,
    );

    const auto = await service.getSettlementAutoLoad(outletCashier, {
      companyId: 1,
      fromCashierId: 1,
      fromDate: '2026-12-03',
      toDate: '2026-12-05',
    });
    expect(auto.rows).toHaveLength(1);
    expect(auto.rows[0]).toEqual(
      expect.objectContaining({
        currency: 'MVR',
        openingBalance: 400, // 300 carry-forward + 150 intervening coll - 50 intervening pay
        collection: 600,
        cashOut: 100,
        closingBalance: 900,
      }),
    );

    const single = await service.getSettlementById(outletCashier, 50);
    expect(single.fromCashierId).toBe(1);
    expect(single.lines[0].currency).toBe('MVR');
    expect(single.lines[0].denominations).toEqual({ '500': 1, '100': 2 });
  });

  it('lists unreimbursed Cashier Payments and Main Cashier Payments for the selected date range and excludes already reimbursed ones', async () => {
    const mvr = { id: 2, code: 'MVR', symbol: 'Rf' };
    const usd = { id: 1, code: 'USD', symbol: '$' };

    const cpFindMany = jest.fn().mockResolvedValue([
      {
        id: 31,
        docNo: 'CPAY-2026-0031',
        paymentVoucherNo: 'PV-2026-0031',
        docDate: new Date('2026-12-04T00:00:00Z'),
        paymentDate: new Date('2026-12-04T00:00:00Z'),
        companyId: 1,
        branchId: 1,
        outletId: 1,
        cashierName: 'Ahmed Shujau',
        requesterName: 'Ahmed Shujau',
        cashierLevel: 'Assistant Cashier',
        floatAccountName: 'Outlet Float',
        cashAdvanceType: 'Gen Purchase',
        approvalStatus: 'Approved',
        vendorName: 'Maldives Fresh Supply',
        departmentName: 'Kitchen',
        amount: new Prisma.Decimal(700),
        baseAmount: new Prisma.Decimal('45.40'),
        narration: 'Kitchen consumables',
        currency: mvr,
      },
    ]);

    const mpFindMany = jest.fn().mockResolvedValue([
      {
        id: 12,
        docNo: 'MPAY-2026-0012',
        paymentVoucherNo: 'MPV-2026-0012',
        docDate: new Date('2026-12-05T00:00:00Z'),
        paymentDate: new Date('2026-12-05T00:00:00Z'),
        companyId: 1,
        branchId: 1,
        outletId: 1,
        requesterName: 'Main Cashier',
        cashierLevel: 'Main Cashier',
        floatAccountName: 'Main Cash Control Account',
        cashAdvanceType: 'Employee Cash Pay',
        approvalStatus: 'Submitted',
        vendorName: 'Ali Hassan',
        departmentName: 'Finance',
        amount: new Prisma.Decimal(250),
        baseAmount: new Prisma.Decimal('250.00'),
        narration: 'Staff cash advance',
        currency: usd,
      },
    ]);

    const prisma = {
      ...makeScopeMocks(),
      cashierPayoutReimbursementItem: {
        findMany: jest.fn().mockResolvedValue([
          { sourceTable: 'cashier_payment', sourcePaymentId: 30 },
          { sourceTable: 'main_cashier_payment', sourcePaymentId: 11 },
        ]),
      },
      cashierPayment: { findMany: cpFindMany },
      mainCashierPayment: { findMany: mpFindMany },
    } as unknown as PrismaService;

    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'USD', symbol: '$', operationalCurrency: 'MVR', operationalSymbol: 'Rf' }),
      convertToBase: jest.fn(async (amt: Decimal) => ({ rate: new Decimal(1), baseAmount: amt })),
    } as unknown as ExchangeRateResolverService;

    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as ApprovalsService,
      fxResolver,
      {} as NumberSeriesGeneratorService,
    );

    const pending = await service.listPendingPayoutsForReimbursement(outletCashier, {
      fromDate: '2026-12-01',
      toDate: '2026-12-07',
      companyId: 1,
    });

    expect(cpFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          isReimbursed: false,
          id: { notIn: [30] },
          paymentDate: expect.objectContaining({
            gte: new Date('2026-12-01T00:00:00.000Z'),
            lte: new Date('2026-12-07T00:00:00.000Z'),
          }),
        }),
      }),
    );
    expect(mpFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          isReimbursed: false,
          id: { notIn: [11] },
        }),
      }),
    );

    expect(pending).toHaveLength(2);
    expect(pending[0]).toEqual(
      expect.objectContaining({
        key: 'main_cashier_payment:12',
        sourceTable: 'main_cashier_payment',
        documentType: 'Main Cashier Payment',
        paymentDocNo: 'MPV-2026-0012',
        currencyCode: 'USD',
        amount: 250,
      }),
    );
    expect(pending[1]).toEqual(
      expect.objectContaining({
        key: 'cashier_payment:31',
        sourceTable: 'cashier_payment',
        documentType: 'Cashier Payment',
        paymentDocNo: 'PV-2026-0031',
        currencyCode: 'MVR',
        amount: 700,
        baseAmount: 45.4,
      }),
    );
  });

  it('lists only uncollected non-draft Cashier Settlements when pendingCollectionOnly=true and blocks collecting Draft settlements', async () => {
    const csFindMany = jest.fn().mockResolvedValue([]);
    const txMock = {
      cashierSettlement: {
        findUnique: jest.fn().mockResolvedValue({
          id: 91,
          docNo: 'CST-2026-0091',
          companyId: 1,
          branchId: 1,
          outletId: 1,
          status: 'Draft',
        }),
      },
    };
    const prisma = {
      ...makeScopeMocks(),
      outlet: {
        ...makeScopeMocks().outlet,
        findFirst: jest.fn().mockResolvedValue({ id: 1, branchId: 1 }),
      },
      currency: {
        findUnique: jest.fn().mockResolvedValue({ id: 1, code: 'USD', symbol: '$' }),
      },
      cashierSettlement: { findMany: csFindMany },
      $transaction: jest.fn(async (cb: (tx: typeof txMock) => Promise<number>) => cb(txMock)),
    } as unknown as PrismaService;

    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'USD', symbol: '$', operationalCurrency: 'MVR', operationalSymbol: 'Rf' }),
      resolveRate: jest.fn().mockResolvedValue(new Decimal(1)),
    } as unknown as ExchangeRateResolverService;

    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as ApprovalsService,
      fxResolver,
      {} as NumberSeriesGeneratorService,
    );

    await service.listSettlements(outletCashier, { companyId: 1, pendingCollectionOnly: true });
    expect(csFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          receipts: { none: {} },
          status: { notIn: ['Draft', 'Rejected', 'Cancelled'] },
        }),
      }),
    );

    await expect(
      service.createReceipt(outletCashier, {
        docDate: '2026-12-07',
        companyId: 1,
        branchId: 1,
        outletId: 1,
        settlementId: 91,
        receivedFrom: 'Ahmed Shujau',
        lines: [{ currency: 'USD', settlementAmount: 100, receiptAmount: 100 }],
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('reimburses selected Cashier & Main Cashier Settlements and blocks duplicate settlement reimbursement', async () => {
    const mvr = { id: 2, code: 'MVR', symbol: 'Rf' };
    const usd = { id: 1, code: 'USD', symbol: '$' };
    const createItemsMock = jest.fn().mockResolvedValue({ count: 2 });
    const createHeaderMock = jest.fn().mockResolvedValue({ id: 77, docNo: 'PRD-2026-0077' });

    const txMock = {
      cashierSettlement: {
        findUnique: jest.fn().mockResolvedValue({
          id: 50,
          companyId: 1,
          branchId: 1,
          outletId: 1,
          docNo: 'CST-2026-0050',
          docDate: new Date('2026-12-04T00:00:00Z'),
          fromCashierName: 'Ahmed Shujau',
          toCashierName: 'Main Cashier',
          floatAccountName: 'Outlet Float',
          baseCurrencyCode: 'USD',
          totalTransferBase: new Prisma.Decimal('45.40'),
          status: 'Pending Acceptance',
          narration: 'Cashier handover',
          lines: [
            {
              currency: mvr,
              transferAmount: new Prisma.Decimal(700),
              baseTransferAmt: new Prisma.Decimal('45.40'),
              cashOut: new Prisma.Decimal(0),
              closingBalance: new Prisma.Decimal(700),
            },
          ],
        }),
      },
      mainCashierSettlement: {
        findUnique: jest.fn().mockResolvedValue({
          id: 10,
          companyId: 1,
          branchId: 1,
          outletId: 1,
          docNo: 'MSET-2026-0010',
          docDate: new Date('2026-12-05T00:00:00Z'),
          fromCashierName: 'Main Cashier',
          toBankName: 'BML Main Bank',
          baseCurrencyCode: 'USD',
          totalTransferBase: new Prisma.Decimal('250.00'),
          status: 'Completed',
          narration: 'Main settlement',
          lines: [
            {
              currency: usd,
              transferAmount: new Prisma.Decimal(250),
              baseTransferAmt: new Prisma.Decimal('250.00'),
              cashOut: new Prisma.Decimal(0),
              closingBalance: new Prisma.Decimal(250),
            },
          ],
        }),
      },
      cashierPayoutReimbursementItem: {
        findUnique: jest.fn().mockResolvedValue(null),
        createMany: createItemsMock,
      },
      cashierPayoutReimbursement: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: createHeaderMock,
      },
    };

    const prisma = {
      ...makeScopeMocks(),
      outlet: {
        ...makeScopeMocks().outlet,
        findFirst: jest.fn().mockResolvedValue({ id: 1, branchId: 1 }),
      },
      cashierPayoutReimbursement: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 77,
            docNo: 'PRD-2026-0077',
            docDate: new Date('2026-12-07T00:00:00Z'),
            fromDate: new Date('2026-12-01T00:00:00Z'),
            toDate: new Date('2026-12-07T00:00:00Z'),
            companyId: 1,
            company: { name: 'Brew & Feast Pvt Ltd' },
            branchId: 1,
            branch: { name: 'Male HQ' },
            bankAccountId: 1,
            bankAccountName: 'BML Main Account',
            baseCurrencyCode: 'USD',
            totalAmount: new Prisma.Decimal('295.40'),
            totalSettledAmount: new Prisma.Decimal('295.40'),
            status: 'Completed',
            isReconciled: false,
            remark: 'Settlement batch',
            items: [
              {
                id: 1,
                sourceTable: 'cashier_settlement',
                sourcePaymentId: 50,
                cashierName: 'Ahmed Shujau',
                cashierAccount: 'Outlet Float',
                currencyCode: 'MVR',
                paymentDocNo: 'CST-2026-0050',
                paymentDate: new Date('2026-12-04T00:00:00Z'),
                cashAdvanceType: 'Cashier Settlement',
                amount: new Prisma.Decimal(700),
                settleAmount: new Prisma.Decimal(700),
                remark: '',
              },
              {
                id: 2,
                sourceTable: 'main_cashier_settlement',
                sourcePaymentId: 10,
                cashierName: 'Main Cashier',
                cashierAccount: 'BML Main Bank',
                currencyCode: 'USD',
                paymentDocNo: 'MSET-2026-0010',
                paymentDate: new Date('2026-12-05T00:00:00Z'),
                cashAdvanceType: 'Main Cashier Settlement',
                amount: new Prisma.Decimal(250),
                settleAmount: new Prisma.Decimal(250),
                remark: '',
              },
            ],
          },
        ]),
      },
      $transaction: jest.fn(async (cb: (tx: typeof txMock) => Promise<number>) => cb(txMock)),
    } as unknown as PrismaService;

    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'USD', symbol: '$', operationalCurrency: 'MVR', operationalSymbol: 'Rf' }),
      convertToBase: jest.fn(async (amt: Decimal, code: string) =>
        code === 'MVR'
          ? { rate: new Decimal('0.064857'), baseAmount: new Decimal('45.40') }
          : { rate: new Decimal(1), baseAmount: amt },
      ),
    } as unknown as ExchangeRateResolverService;

    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as ApprovalsService,
      fxResolver,
      { allocateNextNumber: jest.fn().mockResolvedValue('PRD-2026-0077') } as unknown as NumberSeriesGeneratorService,
    );

    const created = await service.createPayoutReimbursement(outletCashier, {
      docDate: '2026-12-07',
      fromDate: '2026-12-01',
      toDate: '2026-12-07',
      companyId: 1,
      branchId: 1,
      bankAccountName: 'BML Main Account',
      remark: 'Settlement batch',
      items: [
        { sourceTable: 'cashier_settlement', sourcePaymentId: 50, settleAmount: 700 },
        { sourceTable: 'main_cashier_settlement', sourcePaymentId: 10, settleAmount: 250 },
      ],
    });

    expect(created?.docNo).toBe('PRD-2026-0077');
    expect(created?.items).toHaveLength(2);
    expect(createItemsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.arrayContaining([
          expect.objectContaining({ sourceTable: 'cashier_settlement', sourcePaymentId: 50 }),
          expect.objectContaining({ sourceTable: 'main_cashier_settlement', sourcePaymentId: 10 }),
        ]),
      }),
    );

    // Duplicate reimbursement attempt must be blocked
    txMock.cashierPayoutReimbursementItem.findUnique = jest.fn().mockResolvedValue({ id: 1 });
    await expect(
      service.createPayoutReimbursement(outletCashier, {
        docDate: '2026-12-07',
        fromDate: '2026-12-01',
        toDate: '2026-12-07',
        companyId: 1,
        branchId: 1,
        bankAccountName: 'BML Main Account',
        items: [{ sourceTable: 'cashier_settlement', sourcePaymentId: 50, settleAmount: 700 }],
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('computes cashier-specific Balance in Hand and Collector Current Balance when cashierId or cashierName is provided', async () => {
    const prisma = {
      ...makeScopeMocks(),
      floatAccount: { findUnique: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as PrismaService;

    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({
        code: 'USD',
        symbol: '$',
        operationalCurrency: 'MVR',
        operationalSymbol: 'Rf',
      }),
      resolveRate: jest.fn().mockResolvedValue(new Decimal('15.42')),
    } as unknown as ExchangeRateResolverService;

    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as ApprovalsService,
      fxResolver,
      {} as NumberSeriesGeneratorService,
    );

    jest.spyOn(service, 'getSettlementAutoLoad').mockResolvedValue({
      fromCashierId: 1,
      fromCashier: 'Pramuditha',
      fromDate: '2026-12-07',
      toDate: '2026-12-07',
      cashierLevel: 'Assistant Cashier',
      baseCurrency: 'USD',
      localCurrencyCode: 'MVR',
      localCurrencySymbol: 'Rf',
      baseToLocalRate: 15.42,
      collectionCount: 2,
      paymentCount: 1,
      totalClosingBase: 145.5,
      totalClosingLocal: 2243.61,
      rows: [
        {
          currency: 'MVR',
          currencyName: 'Maldivian Rufiyaa',
          symbol: 'Rf',
          exRate: 0.064851,
          openingBalance: 1000,
          collection: 1500,
          cashOut: 256.39,
          closingBalance: 2243.61,
          transferAmount: 2243.61,
          denominations: {},
          suggestedDenominations: {},
        },
      ],
    });

    const bal = await service.getBalanceInHand(outletCashier, {
      currency: 'MVR',
      companyId: 1,
      cashierId: 1,
      cashierName: 'Pramuditha',
      cashierLevel: 'Assistant Cashier',
    });

    expect(service.getSettlementAutoLoad).toHaveBeenCalledWith(
      outletCashier,
      expect.objectContaining({
        companyId: 1,
        fromCashierId: 1,
        fromCashier: 'Pramuditha',
        cashierLevel: 'Assistant Cashier',
      }),
    );
    expect(bal.currency).toBe('MVR');
    expect(bal.balanceInHand).toBe(2243.61);
    expect(bal.totalBalanceLocal).toBe(2243.61);
    expect(bal.cashierName).toBe('Pramuditha');
  });

  it('loads Main Cashier Balance in Hand from company-scoped Main Vault when no cashier target or personal balance exists', async () => {
    const prisma = {
      branch: { findMany: jest.fn().mockResolvedValue([{ id: 1, companyId: 1 }]) },
      outlet: { findMany: jest.fn().mockResolvedValue([{ id: 1, branchId: 1 }]) },
      mainCashierSettlement: { findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as PrismaService;
    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({
        code: 'MVR',
        symbol: 'Rf',
        operationalCurrency: 'MVR',
        operationalSymbol: 'Rf',
      }),
      resolveRate: jest.fn().mockResolvedValue(new Decimal('1')),
      convertToBase: jest.fn().mockImplementation(async (amt: Decimal, cur: string) => ({
        rate: cur === 'USD' ? new Decimal('15.41') : new Decimal('1'),
        baseAmount: cur === 'USD' ? amt.times(15.41) : amt,
      })),
    } as unknown as ExchangeRateResolverService;

    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as ApprovalsService,
      fxResolver,
      {} as NumberSeriesGeneratorService,
    );

    const autoSpy = jest
      .spyOn(service, 'getSettlementAutoLoad')
      .mockResolvedValueOnce({
        fromCashierId: 3,
        fromCashier: 'Main Cashier',
        fromDate: '2026-12-08',
        toDate: '2026-12-08',
        cashierLevel: 'Main Cashier',
        baseCurrency: 'MVR',
        localCurrencyCode: 'MVR',
        localCurrencySymbol: 'Rf',
        baseToLocalRate: 1,
        collectionCount: 0,
        paymentCount: 0,
        totalClosingBase: 0,
        totalClosingLocal: 0,
        rows: [],
      })
      .mockResolvedValueOnce({
        fromCashierId: null,
        fromCashier: 'Main Cashier',
        fromDate: '2026-12-08',
        toDate: '2026-12-08',
        cashierLevel: 'Main Cashier',
        baseCurrency: 'MVR',
        localCurrencyCode: 'MVR',
        localCurrencySymbol: 'Rf',
        baseToLocalRate: 1,
        collectionCount: 2,
        paymentCount: 1,
        totalClosingBase: 341380,
        totalClosingLocal: 341380,
        rows: [
          {
            currency: 'MVR',
            currencyName: 'Maldivian Rufiyaa',
            symbol: 'Rf',
            exRate: 1,
            openingBalance: 64000,
            collection: 0,
            cashOut: 0,
            closingBalance: 64000,
            transferAmount: 64000,
            denominations: {},
            suggestedDenominations: {},
          },
          {
            currency: 'USD',
            currencyName: 'US Dollar',
            symbol: '$',
            exRate: 15.41,
            openingBalance: 18000,
            collection: 0,
            cashOut: 0,
            closingBalance: 18000,
            transferAmount: 18000,
            denominations: {},
            suggestedDenominations: {},
          },
        ],
      });

    const bal = await service.getBalanceInHand(outletCashier, {
      currency: 'USD',
      companyId: 1,
      cashierId: 3,
      cashierName: 'Main Cashier',
      cashierLevel: 'Main Cashier',
    });

    expect(autoSpy).toHaveBeenCalledTimes(2);
    expect(autoSpy).toHaveBeenLastCalledWith(
      outletCashier,
      expect.objectContaining({
        companyId: 1,
        cashierLevel: 'Main Cashier',
        companyWideMainVault: true,
      }),
    );
    expect(bal.currency).toBe('USD');
    expect(bal.balanceInHand).toBe(18000);
    expect(bal.rows).toHaveLength(2);
  });
});
