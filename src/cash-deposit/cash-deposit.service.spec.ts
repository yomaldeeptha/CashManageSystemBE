import { BadRequestException, ForbiddenException } from '@nestjs/common';
import Decimal from 'decimal.js';
import { Prisma } from '@prisma/client';
import { CashDepositService } from './cash-deposit.service';
import { PrismaService } from '../database/prisma.service';
import { AuditService } from '../audit/audit.service';
import { ApprovalsService } from '../approvals/approvals.service';
import { ExchangeRateResolverService } from '../common/services/exchange-rate-resolver.service';
import { NumberSeriesGeneratorService } from '../common/services/number-series-generator.service';
import { GlAccountingService, GL_MAPPING_KEYS } from '../common/services/gl-accounting.service';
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
      where: { id: { in: [10] }, status: { in: ['Submitted', 'Approved', 'Handover Verified'] } },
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
      outlet: {
        ...makeScopeMocks().outlet,
        findFirst: jest.fn().mockResolvedValue({ id: 1, branchId: 1 }),
      },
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
      outlet: {
        ...makeScopeMocks().outlet,
        findFirst: jest.fn().mockResolvedValue({ id: 1, branchId: 1 }),
      },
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
      outlet: {
        ...makeScopeMocks().outlet,
        findFirst: jest.fn().mockResolvedValue({ id: 1, branchId: 1 }),
      },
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
      outlet: {
        ...makeScopeMocks().outlet,
        findFirst: jest.fn().mockResolvedValue({ id: 1, branchId: 1 }),
      },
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
          { sourceTable: 'cashier_payment', sourcePaymentId: 30, settleAmount: new Prisma.Decimal(100) },
          { sourceTable: 'main_cashier_payment', sourcePaymentId: 11, settleAmount: new Prisma.Decimal(250) },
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
          status: { notIn: ['Draft', 'Pending Approval', 'Rejected', 'Cancelled'] },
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
        findMany: jest.fn().mockResolvedValue([]),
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

    // Duplicate / fully reimbursed attempt must be blocked
    txMock.cashierPayoutReimbursementItem.findMany = jest
      .fn()
      .mockResolvedValue([{ settleAmount: new Prisma.Decimal(700) }]);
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

  it('supports partial payout reimbursement (100,000 -> 75,000 -> loads 25,000 balance -> blocks over-settlement -> completes final 25,000)', async () => {
    const mvr = { id: 1, code: 'MVR', symbol: 'Rf' };
    const cpRow = {
      id: 901,
      docNo: 'PV-PART-01',
      paymentVoucherNo: 'PV-PART-01',
      docDate: new Date('2026-12-25T00:00:00Z'),
      paymentDate: new Date('2026-12-25T00:00:00Z'),
      companyId: 1,
      branchId: 1,
      outletId: 1,
      toOutletId: 1,
      cashierId: 1,
      cashierName: 'Asst Cashier',
      cashierLevel: 'Assistant Cashier',
      requesterName: 'Asst Cashier',
      floatAccountId: null,
      floatAccountName: 'Asst Cash A/C',
      vendorName: 'Vendor A',
      departmentName: 'Head Office',
      cashAdvanceType: 'Gen Purchase',
      approvalStatus: 'Approved',
      isReimbursed: false,
      reimbursedAmount: new Prisma.Decimal(75000),
      amount: new Prisma.Decimal(100000),
      baseAmount: new Prisma.Decimal(100000),
      narration: 'Partial reimbursement test',
      currency: mvr,
    };
    const cpUpdateMany = jest.fn().mockResolvedValue({ count: 1 });
    const activeItems = [{ sourceTable: 'cashier_payment', sourcePaymentId: 901, settleAmount: new Prisma.Decimal(75000) }];
    const txMock = {
      cashierPayment: {
        findUnique: jest.fn().mockResolvedValue(cpRow),
        updateMany: cpUpdateMany,
      },
      cashierPayoutReimbursementItem: {
        findMany: jest.fn().mockResolvedValue(activeItems),
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      cashierPayoutReimbursement: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 500, docNo: 'PRB-PART-02', docDate: new Date('2026-12-25T00:00:00Z') }),
      },
      outlet: { findUnique: jest.fn().mockResolvedValue({ id: 1, glAccountId: null }) },
      employee: { findUnique: jest.fn().mockResolvedValue({ id: 1, glAccountId: null }) },
    };
    const prisma = {
      ...makeScopeMocks(),
      outlet: {
        ...makeScopeMocks().outlet,
        findFirst: jest.fn().mockResolvedValue({ id: 1, branchId: 1 }),
      },
      cashierPayment: { findMany: jest.fn().mockResolvedValue([cpRow]) },
      mainCashierPayment: { findMany: jest.fn().mockResolvedValue([]) },
      cashierPayoutReimbursementItem: { findMany: jest.fn().mockResolvedValue(activeItems) },
      cashierPayoutReimbursement: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn(async (cb: (tx: typeof txMock) => Promise<number>) => cb(txMock)),
    } as unknown as PrismaService;
    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'MVR', symbol: 'Rf' }),
      convertToBase: jest.fn(async (amt: Decimal) => ({ rate: new Decimal(1), baseAmount: amt })),
    } as unknown as ExchangeRateResolverService;
    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as ApprovalsService,
      fxResolver,
      { allocateNextNumber: jest.fn().mockResolvedValue('PRB-PART-02') } as unknown as NumberSeriesGeneratorService,
    );

    // 1. Loading pending payments shows remaining balance 25,000 (100,000 - 75,000)
    const pending = await service.listPendingPayoutsForReimbursement(outletCashier, {
      fromDate: '2026-12-01',
      toDate: '2026-12-31',
      companyId: 1,
    });
    expect(pending).toHaveLength(1);
    expect(pending[0]).toEqual(
      expect.objectContaining({
        amount: 100000,
        originalAmount: 100000,
        previouslyReimbursed: 75000,
        remainingBalance: 25000,
        settleAmount: 25000,
        status: 'Partially Reimbursed',
      }),
    );

    // 2. Trying to reimburse 30,000 (> 25,000 remaining balance) is rejected
    await expect(
      service.createPayoutReimbursement(outletCashier, {
        docDate: '2026-12-25',
        fromDate: '2026-12-01',
        toDate: '2026-12-31',
        companyId: 1,
        branchId: 1,
        bankAccountName: 'Main Bank',
        items: [{ sourceTable: 'cashier_payment', sourcePaymentId: 901, settleAmount: 30000 }],
      }),
    ).rejects.toThrow(/remaining balance/i);

    // 3. Reimbursing remaining 25,000 completes total to 100,000 and marks isReimbursed=true
    await service.createPayoutReimbursement(outletCashier, {
      docDate: '2026-12-25',
      fromDate: '2026-12-01',
      toDate: '2026-12-31',
      companyId: 1,
      branchId: 1,
      bankAccountName: 'Main Bank',
      items: [{ sourceTable: 'cashier_payment', sourcePaymentId: 901, settleAmount: 25000 }],
    });
    expect(cpUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          isReimbursed: true,
          reimbursedAmount: new Prisma.Decimal(100000),
          approvalStatus: 'Reimbursed',
        }),
      }),
    );
  });

  it('getSettlementControlReport balances Pending Bank Settlement - Asst On-Hand - Main On-Hand - Pending Reimbursement = 0', async () => {
    const mvr = { id: 1, code: 'MVR', symbol: 'Rf' };
    // Full cycle: Collected 100,000; Asst paid 20,000; Asst settled 60,000; Main receipted 60,000;
    // Main paid 15,000; Main settled to bank 45,000; Payout Reimb 25,000 (partial of 35,000);
    // Bank deposit settled 70,000 (= 45,000 + 25,000).
    // Expected: Pending Bank = 30,000; Asst = 20,000; Main = 0; Pending Reimb = 10,000 -> Control Balance = 0!
    const prisma = {
      ...makeScopeMocks(),
      cashDeposit: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 1, docNo: 'CCD-1', collectionDate: new Date('2026-12-20T00:00:00Z'),
            totalBaseAmount: new Prisma.Decimal(100000), status: 'Approved', envelopeNo: 'ENV-1',
            cashierId: 3, cashier: { name: 'Asst' }, outlet: { name: 'HOF' }, fromOutlet: { name: 'Out1' },
          },
        ]),
      },
      cashierPayment: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 10, docNo: 'PV-1', paymentVoucherNo: 'PV-1', paymentDate: new Date('2026-12-21T00:00:00Z'),
            amount: new Prisma.Decimal(20000), baseAmount: new Prisma.Decimal(20000), approvalStatus: 'Approved',
            cashierId: 3, cashierName: 'Asst', cashier: { name: 'Asst' }, vendorName: 'V1', currency: mvr,
          },
        ]),
      },
      cashierSettlement: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 20, docNo: 'DS-1', docDate: new Date('2026-12-22T00:00:00Z'),
            totalTransferBase: new Prisma.Decimal(60000), status: 'Accepted',
            fromCashierId: 3, fromCashierName: 'Asst', toCashierName: 'Main',
          },
        ]),
      },
      cashCollectionReceipt: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 30, docNo: 'MCR-1', receiptVoucherNo: 'MCR-1', receiptDate: new Date('2026-12-22T00:00:00Z'),
            settlementBaseAmt: new Prisma.Decimal(60000), receiptBaseAmt: new Prisma.Decimal(60000),
            differenceBaseAmt: new Prisma.Decimal(0), postedStatus: 'Posted', receivedFromName: 'Asst',
            settledDocNo: 'DS-1', postedByName: 'Main',
          },
        ]),
      },
      mainCashierPayment: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 40, docNo: 'MPAY-1', paymentVoucherNo: 'MPAY-1', paymentDate: new Date('2026-12-23T00:00:00Z'),
            amount: new Prisma.Decimal(15000), baseAmount: new Prisma.Decimal(15000), approvalStatus: 'Approved',
            cashierId: 4, cashierName: 'Main', cashier: { name: 'Main' }, vendorName: 'V2', currency: mvr,
          },
        ]),
      },
      mainCashierSettlement: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 50, docNo: 'MSET-1', docDate: new Date('2026-12-24T00:00:00Z'),
            totalTransferBase: new Prisma.Decimal(45000), status: 'Submitted',
            fromCashierId: 4, fromCashierName: 'Main', toBankName: 'Bank',
          },
        ]),
      },
      outletBankDeposit: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 60, docNo: 'BD-1', depositDate: new Date('2026-12-25T00:00:00Z'),
            settledAmount: new Prisma.Decimal(70000), totalCollectionAmount: new Prisma.Decimal(70000),
            currency: mvr, collectionItems: [{ cashDepositId: 1, settledAmount: new Prisma.Decimal(70000) }],
          },
        ]),
      },
      cashierPayoutReimbursement: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 70, docNo: 'PRB-1', docDate: new Date('2026-12-25T00:00:00Z'),
            totalSettledAmount: new Prisma.Decimal(25000), status: 'Completed',
            items: [{ sourceTable: 'cashier_payment', sourcePaymentId: 10, settleAmount: new Prisma.Decimal(15000) },
                    { sourceTable: 'main_cashier_payment', sourcePaymentId: 40, settleAmount: new Prisma.Decimal(10000) }],
          },
        ]),
      },
    } as unknown as PrismaService;
    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'MVR', symbol: 'Rf' }),
      convertToBase: jest.fn(async (amt: Decimal) => ({ rate: new Decimal(1), baseAmount: amt })),
    } as unknown as ExchangeRateResolverService;
    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as ApprovalsService,
      fxResolver,
      {} as NumberSeriesGeneratorService,
    );

    const rep = await service.getSettlementControlReport(outletCashier, { toDate: '2026-12-25', companyId: 1 });
    expect(rep.summary).toEqual({
      pendingSettlement: 30000,
      assistantCashierOnHand: 20000,
      mainCashierOnHand: 0,
      bankClearingBalance: 0,
      pendingReimbursement: 10000,
      controlBalance: 0,
      isBalanced: true,
    });
    expect(rep.reconciliation).toMatchObject({
      totalCollection: 100000,
      totalCashSalesBankTransfer: 70000,
      balanceToTransfer: 30000,
      bankClearingTotal: 0,
      payoutReimbursementPending: 10000,
      reconciledTotal: 30000,
      difference: 0,
      isBalanced: true,
    });
    expect(rep.bridge.cashInTransit).toBe(0);
    expect(rep.bridge.depositControlVariance).toBe(0);
    expect(rep.pendingReimbursements).toHaveLength(2);
  });

  it('getSettlementControlReport routes GL reimbursements to ASAC/MCASH/Bank Clearing and balances difference to 0', async () => {
    const mvr = { id: 1, code: 'MVR', symbol: 'Rf' };
    const prisma = {
      ...makeScopeMocks(),
      glAccountMapping: {
        findMany: jest.fn().mockResolvedValue([
          { mappingKey: 'ASSISTANT_CASHIER_CASH', companyId: null, glAccountId: 1 },
          { mappingKey: 'MAIN_CASHIER_CASH', companyId: null, glAccountId: 2 },
        ]),
      },
      cashDeposit: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 1, docNo: 'CCD-1', collectionDate: new Date('2026-12-29T00:00:00Z'),
            totalBaseAmount: new Prisma.Decimal(265410), status: 'Approved', envelopeNo: 'ENV-1',
            cashierId: 3, cashier: { name: 'Asst' }, outlet: { name: 'HOF' }, fromOutlet: { name: 'Out1' },
          },
        ]),
      },
      cashierPayment: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 10, docNo: 'PV-1', paymentVoucherNo: 'PV-1', paymentDate: new Date('2026-12-29T00:00:00Z'),
            amount: new Prisma.Decimal(65410), baseAmount: new Prisma.Decimal(65410), approvalStatus: 'Approved',
            cashierId: 3, cashierName: 'Asst', cashier: { name: 'Asst' }, vendorName: 'V1', currency: mvr,
          },
        ]),
      },
      cashierSettlement: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 20, docNo: 'DS-1', docDate: new Date('2026-12-29T00:00:00Z'),
            totalTransferBase: new Prisma.Decimal(150000), status: 'Accepted',
            fromCashierId: 3, fromCashierName: 'Asst', toCashierName: 'Main',
          },
        ]),
      },
      cashCollectionReceipt: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 30, docNo: 'MCR-1', receiptVoucherNo: 'MCR-1', receiptDate: new Date('2026-12-29T00:00:00Z'),
            settlementBaseAmt: new Prisma.Decimal(150000), receiptBaseAmt: new Prisma.Decimal(150000),
            differenceBaseAmt: new Prisma.Decimal(0), postedStatus: 'Posted', receivedFromName: 'Asst',
            settledDocNo: 'DS-1', postedByName: 'Main',
          },
        ]),
      },
      mainCashierPayment: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 40, docNo: 'MPAY-1', paymentVoucherNo: 'MPAY-1', paymentDate: new Date('2026-12-29T00:00:00Z'),
            amount: new Prisma.Decimal(25000), baseAmount: new Prisma.Decimal(25000), approvalStatus: 'Approved',
            cashierId: 4, cashierName: 'Main', cashier: { name: 'Main' }, vendorName: 'V2', currency: mvr,
          },
        ]),
      },
      mainCashierSettlement: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 50, docNo: 'MSET-1', docDate: new Date('2026-12-29T00:00:00Z'),
            totalTransferBase: new Prisma.Decimal(125000), status: 'Approved',
            fromCashierId: 4, fromCashierName: 'Main', toBankName: 'HOF-COM-BANK-898989',
            toBankAccount: { name: 'HOF-COM-BANK-898989', glAccount: { code: 'HOF-COM-BANK-898989' } },
          },
        ]),
      },
      outletBankDeposit: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 60, docNo: 'BD-1', depositDate: new Date('2026-12-29T00:00:00Z'),
            settledAmount: new Prisma.Decimal(185000), totalCollectionAmount: new Prisma.Decimal(265410),
            fromBankAccountName: 'HOF-COM-BANK-898989',
            fromBankAccount: { name: 'HOF-COM-BANK-898989', glAccount: { code: 'HOF-COM-BANK-898989' } },
            currency: mvr, collectionItems: [{ cashDepositId: 1, settledAmount: new Prisma.Decimal(185000) }],
          },
        ]),
      },
      cashierPayoutReimbursement: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 70, docNo: 'PRB-1', docDate: new Date('2026-12-29T00:00:00Z'),
            totalSettledAmount: new Prisma.Decimal(80000), status: 'Completed',
            glAccountId: 19, bankAccountName: 'HOF-COM-BANK-898989',
            glAccount: { id: 19, code: 'HOF-COM-BANK-898989', name: 'HOF-COM-BANK-898989' },
            items: [{ sourceTable: 'cashier_payment', sourcePaymentId: 10, settleAmount: new Prisma.Decimal(60000) },
                    { sourceTable: 'main_cashier_payment', sourcePaymentId: 40, settleAmount: new Prisma.Decimal(20000) }],
          },
          {
            id: 71, docNo: 'PRB-2', docDate: new Date('2026-12-29T00:00:00Z'),
            totalSettledAmount: new Prisma.Decimal(5410), status: 'Completed',
            glAccountId: 1, bankAccountName: 'ASAC - Assistant Cashier Cash A/C',
            glAccount: { id: 1, code: 'ASAC', name: 'Assistant Cashier Cash A/C' },
            items: [{ sourceTable: 'cashier_payment', sourcePaymentId: 10, settleAmount: new Prisma.Decimal(5410) }],
          },
          {
            id: 72, docNo: 'PRB-3', docDate: new Date('2026-12-29T00:00:00Z'),
            totalSettledAmount: new Prisma.Decimal(5000), status: 'Completed',
            glAccountId: 2, bankAccountName: 'MCASH - Main Cashier Cash A/C',
            glAccount: { id: 2, code: 'MCASH', name: 'Main Cashier Cash A/C' },
            items: [{ sourceTable: 'main_cashier_payment', sourcePaymentId: 40, settleAmount: new Prisma.Decimal(5000) }],
          },
        ]),
      },
    } as unknown as PrismaService;
    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'MVR', symbol: 'Rf' }),
      convertToBase: jest.fn(async (amt: Decimal) => ({ rate: new Decimal(1), baseAmount: amt })),
    } as unknown as ExchangeRateResolverService;
    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as ApprovalsService,
      fxResolver,
      {} as NumberSeriesGeneratorService,
    );

    const rep = await service.getSettlementControlReport(outletCashier, { toDate: '2026-12-29', companyId: 1 });
    expect(rep.reconciliation).toEqual({
      totalCollection: 265410,
      totalCashSalesBankTransfer: 185000,
      balanceToTransfer: 80410,
      cashInHand: {
        assistantCashier: 55410,
        mainCashier: 5000,
        assistantReimbIn: 5410,
        mainReimbIn: 5000,
        total: 60410,
      },
      bankClearingAccounts: [
        {
          key: 'HOF-COM-BANK-898989',
          label: 'HOF-COM-BANK-898989',
          glCode: 'HOF-COM-BANK-898989',
          settlementsIn: 125000,
          reimbursementsIn: 80000,
          bankDepositsOut: 185000,
          balance: 20000,
        },
      ],
      bankClearingTotal: 20000,
      payoutReimbursementPending: 0,
      cashInTransit: 0,
      receiptVariance: 0,
      reconciledTotal: 80410,
      difference: 0,
      isBalanced: true,
    });
    expect(rep.summary.isBalanced).toBe(true);
    expect(rep.summary.controlBalance).toBe(0);
    expect(rep.pendingReimbursements).toHaveLength(0);
  });

  it('rejects Outlet Cash Sales Bank Settlement when transfer exceeds From Bank available GL balance', async () => {
    const mvr = { id: 1, code: 'MVR', symbol: 'Rf' };
    const createdDeposit = {
      id: 90,
      docNo: 'BD-2026-0090',
      docDate: new Date('2026-12-29T00:00:00Z'),
      depositDate: new Date('2026-12-29T00:00:00Z'),
      fromDate: new Date('2026-12-29T00:00:00Z'),
      toDate: new Date('2026-12-29T00:00:00Z'),
      companyId: 1,
      company: { name: 'Head Office' },
      branchId: 1,
      branch: { name: 'Main Branch' },
      outletId: 1,
      outlet: { name: 'HOF' },
      depositBankRefNo: 'REF-BAL-01',
      currency: mvr,
      fromBankAccountId: 10,
      fromBankAccountName: 'HOF-COM-BANK-898989',
      bankAccountId: 11,
      depositAccountName: 'BFM-CH-Bank-797979',
      processFlowDecision: 'bank',
      totalCollectionAmount: new Prisma.Decimal(265410),
      settledAmount: new Prisma.Decimal(80000),
      balance: new Prisma.Decimal(185410),
      status: 'Completed Deposit',
      collectionItems: [],
    };
    const txMock = {
      outletBankDepositItem: {
        findMany: jest.fn().mockResolvedValue([]),
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      outletBankDeposit: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue(createdDeposit),
      },
      cashDeposit: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      bankReconciliation: {
        create: jest.fn().mockResolvedValue({ id: 1 }),
      },
    };
    const prisma = {
      ...makeScopeMocks(),
      currency: {
        findUnique: jest.fn().mockResolvedValue(mvr),
        findMany: jest.fn().mockResolvedValue([mvr]),
      },
      cashDeposit: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 10,
            docNo: 'CCD-2026-0001',
            collectionDate: new Date('2026-12-29T00:00:00Z'),
            totalBaseAmount: new Prisma.Decimal(265410),
            status: 'Approved',
          },
        ]),
      },
      bankAccount: {
        findUnique: jest.fn().mockImplementation(({ where }: { where: { id: number } }) =>
          where.id === 10
            ? Promise.resolve({
                id: 10,
                name: 'HOF-COM-BANK-898989',
                glAccountId: 19,
                glAccount: { id: 19, code: 'HOF-COM-BANK-898989', name: 'HOF-COM-BANK-898989' },
              })
            : Promise.resolve({
                id: 11,
                name: 'BFM-CH-Bank-797979',
                glAccountId: 20,
                glAccount: { id: 20, code: 'BFM-CH-BANK-797979', name: 'BFM-CH-Bank-797979' },
              }),
        ),
      },
      outletBankDeposit: {
        findMany: jest.fn().mockResolvedValue([createdDeposit]),
      },
      $transaction: jest.fn(async (cb: (tx: typeof txMock) => Promise<unknown>) => cb(txMock)),
    } as unknown as PrismaService;
    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue(mvr),
      convertToBase: jest.fn(async (amt: number) => ({ rate: new Decimal(1), baseAmount: new Decimal(amt) })),
    } as unknown as ExchangeRateResolverService;
    const glAccounting = {
      resolveGlAccount: jest.fn().mockResolvedValue({
        id: 19,
        code: 'HOF-COM-BANK-898989',
        name: 'HOF-COM-BANK-898989',
      }),
      getAccountBalance: jest.fn().mockResolvedValue({
        glAccountId: 19,
        netBalance: 80000,
        netBalanceBase: 80000,
      }),
      postJournalEntry: jest.fn().mockResolvedValue({ id: 1, lines: [] }),
    } as unknown as GlAccountingService;

    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as ApprovalsService,
      fxResolver,
      { allocateNextNumber: jest.fn().mockResolvedValue('BD-2026-0090') } as unknown as NumberSeriesGeneratorService,
      undefined,
      glAccounting,
    );

    await expect(
      service.createBankDeposit(outletCashier, {
        docDate: '2026-12-29',
        companyId: 1,
        branchId: 1,
        outletId: 1,
        depositBankRefNo: 'REF-OVER',
        fromBankAccountId: 10,
        bankAccountId: 11,
        processFlowDecision: 'bank',
        items: [{ cashDepositId: 10, settledAmount: 185000 }],
      }),
    ).rejects.toThrow(/exceeds available balance/i);
    expect(txMock.outletBankDeposit.create).not.toHaveBeenCalled();

    const okRes = await service.createBankDeposit(outletCashier, {
      docDate: '2026-12-29',
      companyId: 1,
      branchId: 1,
      outletId: 1,
      depositBankRefNo: 'REF-OK',
      fromBankAccountId: 10,
      bankAccountId: 11,
      processFlowDecision: 'bank',
      items: [{ cashDepositId: 10, settledAmount: 80000 }],
    });
    expect(okRes?.docNo).toBe('BD-2026-0090');
    expect(txMock.outletBankDeposit.create).toHaveBeenCalledTimes(1);
  });

  it('rejects non-reimbursement GL account and posts debit to selected reimbursement GL account', async () => {
    const mvr = { id: 1, code: 'MVR', symbol: 'Rf' };
    const cpRow = {
      id: 950, docNo: 'PV-GL-01', paymentVoucherNo: 'PV-GL-01',
      docDate: new Date('2026-12-25T00:00:00Z'), paymentDate: new Date('2026-12-25T00:00:00Z'),
      companyId: 1, branchId: 1, outletId: 1, toOutletId: 1, cashierId: 1,
      cashierName: 'Asst', requesterName: 'Asst', floatAccountId: null, floatAccountName: 'Asst Cash',
      vendorName: 'V1', departmentName: 'HO', cashAdvanceType: 'Gen Purchase',
      approvalStatus: 'Approved', isReimbursed: false, reimbursedAmount: new Prisma.Decimal(0),
      amount: new Prisma.Decimal(1000), baseAmount: new Prisma.Decimal(1000), currency: mvr,
    };
    const glFindUnique = jest.fn();
    const postJournalEntry = jest.fn().mockResolvedValue({ id: 1 });
    const createReimbMock = jest.fn().mockResolvedValue({ id: 800, docNo: 'PRB-GL-01', docDate: new Date('2026-12-25T00:00:00Z') });
    const txMock = {
      glAccount: { findUnique: glFindUnique },
      cashierPayment: { findUnique: jest.fn().mockResolvedValue(cpRow), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      cashierPayoutReimbursementItem: { findMany: jest.fn().mockResolvedValue([]), createMany: jest.fn().mockResolvedValue({ count: 1 }) },
      cashierPayoutReimbursement: { findUnique: jest.fn().mockResolvedValue(null), create: createReimbMock },
      outlet: { findUnique: jest.fn().mockResolvedValue({ id: 1, glAccountId: null }) },
      employee: { findUnique: jest.fn().mockResolvedValue({ id: 1, glAccountId: null }) },
    };
    const prisma = {
      ...makeScopeMocks(),
      outlet: { ...makeScopeMocks().outlet, findFirst: jest.fn().mockResolvedValue({ id: 1, branchId: 1 }) },
      cashierPayoutReimbursement: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn(async (cb: (tx: typeof txMock) => Promise<number>) => cb(txMock)),
    } as unknown as PrismaService;
    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'MVR', symbol: 'Rf' }),
      convertToBase: jest.fn(async (amt: Decimal) => ({ rate: new Decimal(1), baseAmount: amt })),
    } as unknown as ExchangeRateResolverService;
    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as ApprovalsService,
      fxResolver,
      { allocateNextNumber: jest.fn().mockResolvedValue('PRB-GL-01') } as unknown as NumberSeriesGeneratorService,
      undefined,
      { postJournalEntry } as unknown as GlAccountingService,
    );

    // 1. Rejects GL account without isReimbursementAccount=true
    glFindUnique.mockResolvedValueOnce({ id: 7, code: '1040', name: 'Main Bank', isActive: true, isHeader: false, isReimbursementAccount: false });
    await expect(
      service.createPayoutReimbursement(outletCashier, {
        docDate: '2026-12-25', fromDate: '2026-12-01', toDate: '2026-12-31',
        companyId: 1, branchId: 1, glAccountId: 7,
        items: [{ sourceTable: 'cashier_payment', sourcePaymentId: 950, settleAmount: 1000 }],
      }),
    ).rejects.toThrow(/Reimbursement Account/i);

    // 2. Accepts GL account with isReimbursementAccount=true and debits that exact glAccountId
    glFindUnique.mockResolvedValueOnce({ id: 7, code: '1040', name: 'Main Bank', isActive: true, isHeader: false, isReimbursementAccount: true });
    await service.createPayoutReimbursement(outletCashier, {
      docDate: '2026-12-25', fromDate: '2026-12-01', toDate: '2026-12-31',
      companyId: 1, branchId: 1, glAccountId: 7,
      items: [{ sourceTable: 'cashier_payment', sourcePaymentId: 950, settleAmount: 1000 }],
    });
    expect(createReimbMock).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ glAccountId: 7, bankAccountName: '1040 - Main Bank' }),
      }),
    );
    expect(postJournalEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        lines: expect.arrayContaining([
          expect.objectContaining({ glAccountId: 7, debitAmount: new Decimal(1000) }),
        ]),
      }),
    );
  });

  it('persists To Company, Reference No., and Reference Date on Payout Reimbursement and rejects invalid To Company', async () => {
    const mvr = { id: 1, code: 'MVR', symbol: 'Rf' };
    const cpRow = {
      id: 951, docNo: 'PV-HDR-01', paymentVoucherNo: 'PV-HDR-01',
      docDate: new Date('2026-12-30T00:00:00Z'), paymentDate: new Date('2026-12-30T00:00:00Z'),
      companyId: 1, branchId: 1, outletId: 1, toOutletId: 1, cashierId: 1,
      cashierName: 'Asst', requesterName: 'Asst', floatAccountId: null, floatAccountName: 'Asst Cash',
      vendorName: 'V1', departmentName: 'HO', cashAdvanceType: 'Gen Purchase',
      approvalStatus: 'Approved', isReimbursed: false, reimbursedAmount: new Prisma.Decimal(0),
      amount: new Prisma.Decimal(500), baseAmount: new Prisma.Decimal(500), currency: mvr,
    };
    const companyFindUnique = jest.fn();
    const createReimbMock = jest.fn().mockResolvedValue({ id: 801, docNo: 'PRB-HDR-01', docDate: new Date('2026-12-30T00:00:00Z') });
    const txMock = {
      company: { findUnique: companyFindUnique },
      glAccount: { findUnique: jest.fn().mockResolvedValue({ id: 6, code: '1030', name: 'Clearing', isActive: true, isHeader: false, isReimbursementAccount: true }) },
      cashierPayment: { findUnique: jest.fn().mockResolvedValue(cpRow), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      cashierPayoutReimbursementItem: { findMany: jest.fn().mockResolvedValue([]), createMany: jest.fn().mockResolvedValue({ count: 1 }) },
      cashierPayoutReimbursement: { findUnique: jest.fn().mockResolvedValue(null), create: createReimbMock },
      outlet: { findUnique: jest.fn().mockResolvedValue({ id: 1, glAccountId: null }) },
      employee: { findUnique: jest.fn().mockResolvedValue({ id: 1, glAccountId: null }) },
    };
    const prisma = {
      ...makeScopeMocks(),
      outlet: { ...makeScopeMocks().outlet, findFirst: jest.fn().mockResolvedValue({ id: 1, branchId: 1 }) },
      cashierPayoutReimbursement: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 801, docNo: 'PRB-HDR-01',
            docDate: new Date('2026-12-30T00:00:00Z'),
            fromDate: new Date('2026-12-01T00:00:00Z'),
            toDate: new Date('2026-12-31T00:00:00Z'),
            companyId: 1, company: { name: 'Head Office' },
            toCompanyId: 2, toCompany: { name: 'Airport Branch Co' },
            branchId: 1, branch: { name: 'Main Branch' },
            referenceNo: 'REF-PRB-77',
            referenceDate: new Date('2026-12-28T00:00:00Z'),
            bankAccountId: null, glAccountId: 6,
            glAccount: { code: '1030', name: 'Clearing' },
            bankAccountName: '1030 - Clearing',
            baseCurrencyCode: 'MVR',
            totalAmount: new Prisma.Decimal(500),
            totalSettledAmount: new Prisma.Decimal(500),
            status: 'Completed', isReconciled: false, remark: '', items: [],
          },
        ]),
      },
      $transaction: jest.fn(async (cb: (tx: typeof txMock) => Promise<number>) => cb(txMock)),
    } as unknown as PrismaService;
    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'MVR', symbol: 'Rf' }),
      convertToBase: jest.fn(async (amt: Decimal) => ({ rate: new Decimal(1), baseAmount: amt })),
    } as unknown as ExchangeRateResolverService;
    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as ApprovalsService,
      fxResolver,
      { allocateNextNumber: jest.fn().mockResolvedValue('PRB-HDR-01') } as unknown as NumberSeriesGeneratorService,
      undefined,
      { postJournalEntry: jest.fn().mockResolvedValue({ id: 1 }) } as unknown as GlAccountingService,
    );

    companyFindUnique.mockResolvedValueOnce(null);
    await expect(
      service.createPayoutReimbursement(outletCashier, {
        docDate: '2026-12-30', fromDate: '2026-12-01', toDate: '2026-12-31',
        companyId: 1, toCompanyId: 999, branchId: 1,
        referenceNo: 'REF-PRB-77', referenceDate: '2026-12-28',
        glAccountId: 6,
        items: [{ sourceTable: 'cashier_payment', sourcePaymentId: 951, settleAmount: 500 }],
      }),
    ).rejects.toThrow(/To Company #999 not found/i);

    companyFindUnique.mockResolvedValueOnce({ id: 2, name: 'Airport Branch Co' });
    const res = await service.createPayoutReimbursement(outletCashier, {
      docDate: '2026-12-30', fromDate: '2026-12-01', toDate: '2026-12-31',
      companyId: 1, toCompanyId: 2, branchId: 1,
      referenceNo: '  REF-PRB-77  ', referenceDate: '2026-12-28',
      glAccountId: 6,
      items: [{ sourceTable: 'cashier_payment', sourcePaymentId: 951, settleAmount: 500 }],
    });
    expect(createReimbMock).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          toCompanyId: 2,
          referenceNo: 'REF-PRB-77',
          referenceDate: new Date('2026-12-28T00:00:00.000Z'),
        }),
      }),
    );
    expect(res).toMatchObject({
      toCompanyId: 2,
      toCompany: 'Airport Branch Co',
      referenceNo: 'REF-PRB-77',
      referenceDate: '2026-12-28',
    });
  });

  it('debits the selected Main Bank GL Account (or BANK_MAIN_ACCOUNT fallback) in saveMainCashierSettlement', async () => {
    const mvr = { id: 1, code: 'MVR', symbol: 'Rf' };
    const postJournalEntry = jest.fn().mockResolvedValue({ id: 1 });
    const createdRow = {
      id: 700, docNo: 'MSET-GL-01', docDate: new Date('2026-12-30T00:00:00Z'),
      fromDate: new Date('2026-12-30T00:00:00Z'), toDate: new Date('2026-12-30T00:00:00Z'),
      companyId: 1, branchId: 1, outletId: 1,
      fromCashierId: 4, fromCashierName: 'Main Cashier',
      toBankAccountId: 1, toBankName: 'HOF-COM-BANK-898989',
      primaryCurrencyCode: 'MVR', baseCurrencyCode: 'MVR',
      totalTransferBase: new Prisma.Decimal(125000),
      status: 'Submitted', isReconciled: false, remark: '',
      company: { name: 'Head Office' }, branch: { name: 'Main' }, outlet: { name: 'HOF' },
      lines: [],
    };
    const txMock = {
      mainCashierSettlement: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue(createdRow),
      },
      mainCashierSettlementLine: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
      employee: { findUnique: jest.fn().mockResolvedValue({ id: 4, glAccountId: null }) },
    };
    const bankFindUnique = jest.fn().mockResolvedValue({
      id: 1, name: 'HOF-COM-BANK-898989', glAccountId: 19,
    });
    const prisma = {
      ...makeScopeMocks(),
      currency: {
        findUnique: jest.fn().mockResolvedValue(mvr),
        findMany: jest.fn().mockResolvedValue([mvr]),
      },
      bankAccount: { findUnique: bankFindUnique, findFirst: jest.fn().mockResolvedValue(null) },
      mainCashierSettlement: { findMany: jest.fn().mockResolvedValue([createdRow]) },
      $transaction: jest.fn(async (cb: (tx: typeof txMock) => Promise<number>) => cb(txMock)),
    } as unknown as PrismaService;
    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue(mvr),
      convertToBase: jest.fn(async (amt: Decimal) => ({ rate: new Decimal(1), baseAmount: amt })),
    } as unknown as ExchangeRateResolverService;
    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as ApprovalsService,
      fxResolver,
      { allocateNextNumber: jest.fn().mockResolvedValue('MSET-GL-01') } as unknown as NumberSeriesGeneratorService,
      undefined,
      { postJournalEntry } as unknown as GlAccountingService,
    );

    await service.saveMainCashierSettlement(outletCashier, {
      docDate: '2026-12-30', fromDate: '2026-12-30', toDate: '2026-12-30',
      companyId: 1, branchId: 1, outletId: 1,
      fromCashierId: 4, fromCashier: 'Main Cashier',
      toBankAccountId: 1, toBank: 'HOF-COM-BANK-898989',
      rows: [{ currency: 'MVR', openingBalance: 0, collection: 150000, cashOut: 0, transferAmount: 125000 }],
    });

    expect(postJournalEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        lines: expect.arrayContaining([
          expect.objectContaining({
            glAccountId: 19,
            mappingKey: 'BANK_MAIN_ACCOUNT',
            bankAccountId: 1,
            debitAmount: new Decimal(125000),
          }),
          expect.objectContaining({
            mappingKey: 'MAIN_CASHIER_CASH',
            creditAmount: new Decimal(125000),
          }),
        ]),
      }),
    );

    // Fallback when bank has no linked glAccountId uses BANK_MAIN_ACCOUNT (never DEPOSIT_CONTROL_CLEARING)
    postJournalEntry.mockClear();
    bankFindUnique.mockResolvedValueOnce({ id: 2, name: 'Unlinked Bank', glAccountId: null });
    await service.saveMainCashierSettlement(outletCashier, {
      docDate: '2026-12-30', fromDate: '2026-12-30', toDate: '2026-12-30',
      companyId: 1, branchId: 1, outletId: 1,
      fromCashierId: 4, fromCashier: 'Main Cashier',
      toBankAccountId: 2, toBank: 'Unlinked Bank',
      rows: [{ currency: 'MVR', openingBalance: 0, collection: 50000, cashOut: 0, transferAmount: 25000 }],
    });
    expect(postJournalEntry.mock.calls[0][0].lines[0]).toMatchObject({
      glAccountId: undefined,
      mappingKey: 'BANK_MAIN_ACCOUNT',
      bankAccountId: 2,
    });
  });

  it('excludes Petty Cash imprest floats (PETTY_CASH_FLOAT GL) from Collector Current Balance / getSettlementAutoLoad', async () => {
    const mvr = { id: 1, code: 'MVR', symbol: 'Rf' };
    const prisma = {
      ...makeScopeMocks(),
      currency: {
        findUnique: jest.fn().mockResolvedValue(mvr),
        findMany: jest.fn().mockResolvedValue([mvr]),
      },
      employee: {
        findUnique: jest.fn().mockResolvedValue({ id: 3, name: 'Head of Assistant Cashier', glAccountId: 1 }),
        findFirst: jest.fn().mockResolvedValue({ id: 3, name: 'Head of Assistant Cashier', glAccountId: 1 }),
      },
      user: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      glAccountMapping: {
        findMany: jest.fn().mockResolvedValue([{ glAccountId: 11 }]),
      },
      floatAccount: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 3, name: 'FLOAT HOF', currencyId: 1, currency: mvr,
            assignedEmployeeId: 3, outletId: 3, glAccountId: 11,
            baseLimit: new Prisma.Decimal(25000), currentBalance: new Prisma.Decimal(25000), isActive: true,
          },
          {
            id: 1, name: 'Asst Cash A/C', currencyId: 1, currency: mvr,
            assignedEmployeeId: 3, outletId: null, glAccountId: 1,
            baseLimit: new Prisma.Decimal(0), currentBalance: new Prisma.Decimal(0), isActive: true,
          },
        ]),
      },
      cashierSettlement: { findMany: jest.fn().mockResolvedValue([]) },
      cashDeposit: { findMany: jest.fn().mockResolvedValue([]) },
      cashierPayment: { findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as PrismaService;
    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'MVR', symbol: 'Rf', operationalCurrency: 'MVR', operationalSymbol: 'Rf' }),
      resolveRate: jest.fn().mockResolvedValue(new Decimal(1)),
      convertToBase: jest.fn(async (amt: Decimal) => ({ rate: new Decimal(1), baseAmount: amt })),
    } as unknown as ExchangeRateResolverService;
    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as ApprovalsService,
      fxResolver,
      {} as NumberSeriesGeneratorService,
    );

    const bih = await service.getBalanceInHand(outletCashier, {
      currency: 'MVR', cashierId: 3, cashierLevel: 'Assistant Cashier',
    });
    expect(bih.balanceInHand).toBe(0);
    expect(bih.totalBalanceBase).toBe(0);
    expect(bih.totalBalanceLocal).toBe(0);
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
        fromCashierId: 1,
        fromCashier: 'Pramuditha',
        cashierLevel: 'Assistant Cashier',
      }),
    );
    expect(
      (service.getSettlementAutoLoad as jest.Mock).mock.calls[0][1].companyId,
    ).toBeUndefined();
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
        cashierLevel: 'Main Cashier',
        companyWideMainVault: true,
      }),
    );
    expect(autoSpy.mock.calls[1]?.[1]?.companyId).toBeUndefined();
    expect(bal.currency).toBe('USD');
    expect(bal.balanceInHand).toBe(18000);
    expect(bal.rows).toHaveLength(2);
  });

  // ============================================================================
  // STANDARD ACCOUNTING GL & FULL CASH COLLECTION QA SCENARIO TESTS
  // ============================================================================

  it('TC-CC-01: Step 1 Outlet Cash Collection posts 3-line shortage variance GL (Dr ASAC + Dr 5190 / Cr 1005) and reverses on cancel', async () => {
    const depRecord = {
      id: 80,
      docNo: 'CCD-2026-0080',
      docDate: new Date('2026-12-09T00:00:00Z'),
      collectionDate: new Date('2026-12-09T00:00:00Z'),
      collectionTime: '11:00 AM',
      companyId: 1,
      branchId: 1,
      outletId: 1,
      cashierId: 2,
      cashCollectorId: 4,
      paymentTypeId: 1,
      envelopeNo: 'ENV-VAR-01',
      collectionMode: 'envelope',
      sourceReconId: null,
      receiveFrom: 'AIRPT2 Cashier',
      baseCurrencyCode: 'MVR',
      totalSubmittedBase: new Prisma.Decimal(1000),
      totalBaseAmount: new Prisma.Decimal(950),
      totalDifferenceBase: new Prisma.Decimal(-50),
      differenceNarration: 'Shortage of 50 MVR verified at count',
      isReconciled: false,
      status: 'Submitted',
      remark: '',
      createdById: 2,
      createUserId: 2,
      company: { name: 'BFM' },
      branch: { name: 'Head Office' },
      outlet: { name: 'Outlet 1' },
      cashier: { name: 'Assistant Cashier', empNo: 'EMP-02' },
      cashCollector: { name: 'AIRPT2 Cashier', empNo: 'EMP-04' },
      paymentType: { name: 'CASH', glAccountId: 1 },
      currencies: [{ currencyId: 1, currency: { code: 'MVR' }, submittedAmount: new Prisma.Decimal(1000), amount: new Prisma.Decimal(950), difference: new Prisma.Decimal(-50), exRate: new Prisma.Decimal(1), baseAmount: new Prisma.Decimal(950) }],
      denominations: [],
    };
    const txMock = {
      cashDeposit: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue(depRecord),
        update: jest.fn().mockResolvedValue({ ...depRecord, status: 'Cancelled' }),
      },
      cashDepositCurrency: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
      salesReconciliation: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      approvalInstance: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    };
    const prisma = {
      ...makeScopeMocks(),
      outlet: {
        ...makeScopeMocks().outlet,
        findFirst: jest.fn().mockResolvedValue({ id: 1, branchId: 1 }),
      },
      employee: {
        findUnique: jest.fn(({ where }: { where: { id: number } }) =>
          Promise.resolve({ id: where.id, name: `Emp ${where.id}`, empNo: `EMP-${where.id}` }),
        ),
      },
      paymentType: { findUnique: jest.fn().mockResolvedValue({ id: 1, name: 'CASH', glAccountId: 1 }) },
      currency: { findUnique: jest.fn().mockResolvedValue({ id: 1, code: 'MVR', symbol: 'Rf' }) },
      cashDeposit: {
        findUnique: jest
          .fn()
          .mockResolvedValueOnce(depRecord) // getDeposit after create
          .mockResolvedValueOnce(depRecord) // cancelDeposit lookup
          .mockResolvedValueOnce({ ...depRecord, status: 'Cancelled' }), // getDeposit after cancel
      },
      documentAttachment: { findMany: jest.fn().mockResolvedValue([]) },
      auditLog: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn(async (cb: (tx: typeof txMock) => Promise<unknown>) => cb(txMock)),
    } as unknown as PrismaService;

    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'MVR', symbol: 'Rf', operationalCurrency: 'MVR', operationalSymbol: 'Rf' }),
      convertToBase: jest.fn(async (amt: number | Decimal) => ({
        baseCurrency: 'MVR',
        baseSymbol: 'Rf',
        rate: new Decimal(1),
        baseAmount: new Decimal(amt),
      })),
    } as unknown as ExchangeRateResolverService;

    const glAccounting = {
      postJournalEntry: jest.fn().mockResolvedValue({ id: 1, entryNo: 'GLJ-2026-0001' }),
      reverseBySource: jest.fn().mockResolvedValue([2]),
    } as unknown as GlAccountingService;

    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      { initiateApproval: jest.fn().mockResolvedValue({ triggered: false, autoApproved: true, triggerSummary: 'Auto' }) } as unknown as ApprovalsService,
      fxResolver,
      { allocateNextNumber: jest.fn().mockResolvedValue('CCD-2026-0080') } as unknown as NumberSeriesGeneratorService,
      undefined,
      glAccounting,
    );

    await service.createDeposit(outletCashier, {
      docDate: '2026-12-09',
      collectionMode: 'envelope',
      companyId: 1,
      branchId: 1,
      outletId: 1,
      cashierId: 2,
      cashCollectorId: 4,
      paymentTypeId: 1,
      envelopeNo: 'ENV-VAR-01',
      status: 'Submitted',
      differenceNarration: 'Shortage of 50 MVR verified at count',
      currencies: [{ currency: 'MVR', submittedAmount: 1000, amount: 950 }],
    });

    expect(glAccounting.postJournalEntry).toHaveBeenCalledTimes(1);
    const postedLines = (glAccounting.postJournalEntry as jest.Mock).mock.calls[0][0].lines;
    expect(postedLines).toHaveLength(3);
    // Dr Cash 950 + Dr Variance 50 = Cr Outlet Clearing 1000
    expect(Number(postedLines[0].debitAmount)).toBe(950);
    expect(postedLines[1].mappingKey).toBe(GL_MAPPING_KEYS.CASH_OVER_SHORT_VARIANCE);
    expect(Number(postedLines[1].debitAmount)).toBe(50);
    expect(postedLines[2].mappingKey).toBe(GL_MAPPING_KEYS.OUTLET_CASH_CLEARING);
    expect(Number(postedLines[2].creditAmount)).toBe(1000);

    await service.cancelDeposit(outletCashier, 80, 'Recount required');
    expect(glAccounting.reverseBySource).toHaveBeenCalledWith(
      expect.objectContaining({ sourceEntityType: 'cash_deposit', sourceEntityId: 80, reason: 'Recount required' }),
      txMock,
    );
  });

  it('TC-CC-02 & TC-CC-03: Step 2 Assistant Cashier Payment succeeds with zero-limit float when Cash Balance & GL are sufficient, and blocks overdraft', async () => {
    const floatZero = {
      id: 1,
      name: 'Asst Cash A/C',
      currencyId: 1,
      glAccountId: 1,
      baseLimit: new Prisma.Decimal(0),
      currentBalance: new Prisma.Decimal(0),
    };
    const createdPayment = {
      id: 21,
      docNo: 'CPAY-2026-0001',
      docDate: new Date('2026-12-09T00:00:00Z'),
      paymentVoucherNo: 'PV-0001',
      paymentDate: new Date('2026-12-09T00:00:00Z'),
      vendorName: 'SUPPLIER',
      cashAdvanceType: 'Gen Purchase',
      departmentName: 'Outlet',
      requesterName: 'Assistant Cashier',
      floatAccountName: 'Asst Cash A/C',
      amount: new Prisma.Decimal(1500),
      totalBalanceInHand: new Prisma.Decimal(3500),
      approvalStatus: 'Submitted',
      approvedByName: null,
      receiptNumber: null,
      narration: 'Vendor payout',
      denominations: {},
      company: { name: 'BFM' },
      branch: { name: 'Head Office' },
      outlet: { name: 'Outlet 1' },
      currency: { code: 'MVR' },
    };
    const txMock = {
      floatAccount: {
        findUnique: jest.fn().mockResolvedValue(floatZero),
        findFirst: jest.fn().mockResolvedValue(floatZero),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      cashierPayment: { create: jest.fn().mockResolvedValue(createdPayment) },
    };
    const prisma = {
      ...makeScopeMocks(),
      currency: { findUnique: jest.fn().mockResolvedValue({ id: 1, code: 'MVR', symbol: 'Rf' }) },
      $transaction: jest.fn(async (cb: (tx: typeof txMock) => Promise<unknown>) => cb(txMock)),
    } as unknown as PrismaService;

    const fxResolver = {
      convertToBase: jest.fn(async (amt: number | Decimal) => ({
        baseCurrency: 'MVR',
        rate: new Decimal(1),
        baseAmount: new Decimal(amt),
      })),
    } as unknown as ExchangeRateResolverService;

    const glAccounting = {
      resolveGlAccount: jest.fn().mockResolvedValue({ id: 1, code: 'ASAC', name: 'Assistant Cashier Cash A/C' }),
      postJournalEntry: jest.fn().mockResolvedValue({ id: 10, entryNo: 'GLJ-2026-0010' }),
    } as unknown as GlAccountingService;

    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      { initiateApproval: jest.fn().mockResolvedValue({ triggered: false, autoApproved: true, triggerSummary: 'Auto' }) } as unknown as ApprovalsService,
      fxResolver,
      { allocateNextNumber: jest.fn().mockResolvedValue('CPAY-2026-0001') } as unknown as NumberSeriesGeneratorService,
      undefined,
      glAccounting,
    );

    // Live Balance in Hand is 5000 MVR from Step 1 Outlet Cash Collection (even though float currentBalance is 0)
    jest.spyOn(service, 'getBalanceInHand').mockResolvedValue({
      currency: 'MVR',
      balanceInHand: 5000,
      cashierId: 2,
      cashierName: 'Assistant Cashier',
      baseCurrency: 'MVR',
      totalBalanceBase: 5000,
      totalBalanceBaseUSD: 5000,
      localCurrencyCode: 'MVR',
      localCurrencySymbol: 'Rf',
      totalBalanceLocal: 5000,
      totalBalanceLocalMVR: 5000,
      baseToLocalRate: 1,
      usdToLocalRate: 1,
      glAccount: null,
      rows: [],
    });

    // Payment of 1500 MVR <= 5000 MVR must SUCCEED and post Dr 1210 / Cr ASAC with enforceCashGlBalance: true
    const paid = await service.createCashierPayment(outletCashier, {
      docDate: '2026-12-09',
      companyId: 1,
      branchId: 1,
      outletId: 1,
      cashierId: 2,
      cashierName: 'Assistant Cashier',
      vendor: 'SUPPLIER',
      cashAdvanceType: 'Gen Purchase',
      transactionCurrency: 'MVR',
      floatAccountId: 1,
      amount: 1500,
      approvalStatus: 'Submitted',
    });
    expect(paid.totalBalanceInHand).toBe(3500);
    expect(glAccounting.postJournalEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceEntityType: 'cashier_payment',
        enforceCashGlBalance: true,
        lines: expect.arrayContaining([
          expect.objectContaining({ mappingKey: GL_MAPPING_KEYS.CASHIER_ADVANCE_CLEARING, debitAmount: new Decimal(1500) }),
          expect.objectContaining({ glAccountId: 1, creditAmount: new Decimal(1500) }),
        ]),
      }),
    );

    // Overdraft of 6000 MVR > 5000 MVR Balance in Hand must FAIL
    await expect(
      service.createCashierPayment(outletCashier, {
        docDate: '2026-12-09',
        companyId: 1,
        branchId: 1,
        outletId: 1,
        cashierId: 2,
        cashierName: 'Assistant Cashier',
        vendor: 'SUPPLIER',
        cashAdvanceType: 'Gen Purchase',
        transactionCurrency: 'MVR',
        floatAccountId: 1,
        amount: 6000,
        approvalStatus: 'Submitted',
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('TC-CC-04: Step 3 Cashier Settlement blocks self-transfer, zero transfer, Draft acceptance, and deducts same-day settlements in auto-load', async () => {
    const mvr = { id: 1, code: 'MVR', name: 'Maldivian Rufiyaa', symbol: 'Rf', isBase: true };
    const prisma = {
      ...makeScopeMocks(),
      outlet: {
        ...makeScopeMocks().outlet,
        findFirst: jest.fn().mockResolvedValue({ id: 1, branchId: 1 }),
      },
      employee: { findUnique: jest.fn().mockResolvedValue({ id: 2, name: 'Assistant Cashier', empNo: 'EMP-02' }) },
      user: { findMany: jest.fn().mockResolvedValue([{ id: 2 }]) },
      currency: {
        findUnique: jest.fn().mockResolvedValue(mvr),
        findMany: jest.fn().mockResolvedValue([mvr]),
      },
      floatAccount: { findMany: jest.fn().mockResolvedValue([]) },
      cashDeposit: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 1,
            collectionDate: new Date('2026-12-09T00:00:00Z'),
            currencies: [{ currency: mvr, amount: new Prisma.Decimal(5000) }],
            denominations: [],
          },
        ]),
      },
      cashierPayment: { findMany: jest.fn().mockResolvedValue([]) },
      cashierSettlement: {
        findUnique: jest.fn().mockResolvedValue({ id: 7, docNo: 'CST-0007', status: 'Draft', companyId: 1, branchId: 1, outletId: 1 }),
        // Same-day settlement of 3000 MVR already submitted on 2026-12-09
        findMany: jest.fn().mockResolvedValue([
          {
            id: 6,
            toDate: new Date('2026-12-09T00:00:00Z'),
            lines: [{ currency: mvr, closingBalance: new Prisma.Decimal(5000), transferAmount: new Prisma.Decimal(3000) }],
          },
        ]),
      },
    } as unknown as PrismaService;

    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'MVR', symbol: 'Rf', operationalCurrency: 'MVR', operationalSymbol: 'Rf' }),
      convertToBase: jest.fn(async (amt: Decimal) => ({ rate: new Decimal(1), baseAmount: amt })),
      resolveRate: jest.fn().mockResolvedValue(new Decimal(1)),
    } as unknown as ExchangeRateResolverService;

    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as ApprovalsService,
      fxResolver,
      {} as NumberSeriesGeneratorService,
    );

    // 1. Self-transfer blocked
    await expect(
      service.createSettlement(outletCashier, {
        docDate: '2026-12-09',
        fromDate: '2026-12-09',
        toDate: '2026-12-09',
        companyId: 1,
        branchId: 1,
        outletId: 1,
        fromCashierId: 2,
        toCashierId: 2,
        fromCashier: 'Assistant Cashier',
        toCashier: 'Assistant Cashier',
        lines: [{ currency: 'MVR', openingBalance: 0, collection: 5000, cashOut: 0, transferAmount: 1000 }],
      }),
    ).rejects.toThrow(BadRequestException);

    // 2. Zero transfer blocked for non-Draft
    await expect(
      service.createSettlement(outletCashier, {
        docDate: '2026-12-09',
        fromDate: '2026-12-09',
        toDate: '2026-12-09',
        companyId: 1,
        branchId: 1,
        outletId: 1,
        fromCashierId: 2,
        toCashierId: 3,
        fromCashier: 'Assistant Cashier',
        toCashier: 'Main Cashier',
        status: 'Pending Acceptance',
        lines: [{ currency: 'MVR', openingBalance: 0, collection: 5000, cashOut: 0, transferAmount: 0 }],
      }),
    ).rejects.toThrow(BadRequestException);

    // 3. Accepting a Draft settlement is blocked
    await expect(service.acceptSettlement(outletCashier, 7)).rejects.toThrow(BadRequestException);

    // 4. Same-day auto-load reflects 5000 collection - 3000 same-day transfer = 2000 remaining closing balance (prevents double-settlement!)
    const autoLoad = await service.getSettlementAutoLoad(outletCashier, {
      companyId: 1,
      fromCashierId: 2,
      fromDate: '2026-12-09',
      toDate: '2026-12-09',
      cashierLevel: 'Assistant Cashier',
    });
    const mvrRow = autoLoad.rows.find((r) => r.currency === 'MVR');
    expect(mvrRow?.collection).toBe(5000);
    expect(mvrRow?.cashOut).toBe(3000);
    expect(mvrRow?.closingBalance).toBe(2000);
  });

  it('TC-CC-05: Step 4 Payout Reimbursement replenishes funded imprest float (baseLimit > 0) while leaving zero-limit sales cash drawers untouched', async () => {
    const mvr = { id: 1, code: 'MVR', name: 'Maldivian Rufiyaa', symbol: 'Rf', isBase: true };
    const prisma = {
      ...makeScopeMocks(),
      outlet: {
        ...makeScopeMocks().outlet,
        findFirst: jest.fn().mockResolvedValue({ id: 1, branchId: 1 }),
      },
      employee: { findUnique: jest.fn().mockResolvedValue({ id: 2, name: 'Assistant Cashier', empNo: 'EMP-02' }) },
      user: { findMany: jest.fn().mockResolvedValue([{ id: 2 }]) },
      currency: { findMany: jest.fn().mockResolvedValue([mvr]) },
      // Funded imprest float (baseLimit = 1500, currentBalance restored to 1500 after reimbursement)
      floatAccount: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 1,
            currencyId: 1,
            assignedEmployeeId: 2,
            baseLimit: new Prisma.Decimal(1500),
            currentBalance: new Prisma.Decimal(1500),
            currency: mvr,
            outlet: null,
          },
        ]),
      },
      cashierSettlement: { findMany: jest.fn().mockResolvedValue([]) },
      cashDeposit: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 1,
            collectionDate: new Date('2026-12-09T00:00:00Z'),
            currencies: [{ currency: mvr, amount: new Prisma.Decimal(5000) }],
            denominations: [],
          },
        ]),
      },
      // Paid 1500 MVR from imprest float, and 1500 MVR was reimbursed back into the imprest float
      cashierPayment: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 10,
            paymentDate: new Date('2026-12-09T00:00:00Z'),
            floatAccountId: 1,
            isReimbursed: true,
            reimbursedAmount: new Prisma.Decimal(1500),
            currency: mvr,
            amount: new Prisma.Decimal(1500),
          },
        ]),
      },
    } as unknown as PrismaService;

    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'MVR', symbol: 'Rf', operationalCurrency: 'MVR', operationalSymbol: 'Rf' }),
      convertToBase: jest.fn(async (amt: Decimal) => ({ rate: new Decimal(1), baseAmount: amt })),
      resolveRate: jest.fn().mockResolvedValue(new Decimal(1)),
    } as unknown as ExchangeRateResolverService;

    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as ApprovalsService,
      fxResolver,
      {} as NumberSeriesGeneratorService,
    );

    const autoLoad = await service.getSettlementAutoLoad(outletCashier, {
      companyId: 1,
      fromCashierId: 2,
      fromDate: '2026-12-09',
      toDate: '2026-12-09',
      cashierLevel: 'Assistant Cashier',
    });
    const mvrRow = autoLoad.rows.find((r) => r.currency === 'MVR');
    // Imprest opening (1500) + Collection (5000) + Imprest Reimb (1500) - CashOut (1500) = 6500 (1500 imprest + 5000 sales cash)
    expect(mvrRow?.openingBalance).toBe(1500);
    expect(mvrRow?.collection).toBe(6500);
    expect(mvrRow?.cashOut).toBe(1500);
    expect(mvrRow?.closingBalance).toBe(6500);
  });

  it('TC-CC-06: Step 5 Main Cash Collection Receipt clears 1015 Cash in Transit and books overage variance to 5190', async () => {
    const receiptRow = {
      id: 30,
      docNo: 'REC-2026-0030',
      docDate: new Date('2026-12-09T00:00:00Z'),
      companyId: 1,
      branchId: 1,
      outletId: 1,
      settlementId: 5,
      settledDocNo: 'CST-2026-0005',
      receivedFrom: 'Assistant Cashier',
      receivedByName: 'Main Cashier',
      cashierLevel: 'Main Cashier',
      baseCurrencyCode: 'MVR',
      totalReceiptBase: new Prisma.Decimal(3020),
      totalSettlementBase: new Prisma.Decimal(3000),
      totalDifferenceBase: new Prisma.Decimal(20),
      status: 'Posted',
      narration: '',
      company: { name: 'BFM' },
      branch: { name: 'Head Office' },
      outlet: { name: 'Outlet 1' },
      lines: [],
    };
    const txMock = {
      cashierSettlement: {
        findUnique: jest.fn().mockResolvedValue({ id: 5, docNo: 'CST-2026-0005', companyId: 1, branchId: 1, outletId: 1, status: 'Pending Acceptance' }),
        update: jest.fn().mockResolvedValue({ id: 5, status: 'Accepted' }),
      },
      cashCollectionReceipt: {
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn().mockResolvedValue(receiptRow),
      },
      cashCollectionReceiptLine: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    const prisma = {
      ...makeScopeMocks(),
      currency: { findUnique: jest.fn().mockResolvedValue({ id: 1, code: 'MVR', symbol: 'Rf' }) },
      cashCollectionReceipt: { findMany: jest.fn().mockResolvedValue([receiptRow]) },
      $transaction: jest.fn(async (cb: (tx: typeof txMock) => Promise<unknown>) => cb(txMock)),
    } as unknown as PrismaService;

    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'MVR', symbol: 'Rf' }),
      resolveRate: jest.fn().mockResolvedValue(new Decimal(1)),
    } as unknown as ExchangeRateResolverService;

    const glAccounting = {
      postJournalEntry: jest.fn().mockResolvedValue({ id: 20, entryNo: 'GLJ-2026-0020' }),
    } as unknown as GlAccountingService;

    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as ApprovalsService,
      fxResolver,
      { allocateNextNumber: jest.fn().mockResolvedValue('REC-2026-0030') } as unknown as NumberSeriesGeneratorService,
      undefined,
      glAccounting,
    );

    await service.createReceipt(outletCashier, {
      docDate: '2026-12-09',
      companyId: 1,
      branchId: 1,
      outletId: 1,
      settledDocNo: 'CST-2026-0005',
      receivedFrom: 'Assistant Cashier',
      lines: [{ currency: 'MVR', settlementAmount: 3000, receiptAmount: 3020 }],
    });

    expect(glAccounting.postJournalEntry).toHaveBeenCalledTimes(1);
    const lines = (glAccounting.postJournalEntry as jest.Mock).mock.calls[0][0].lines;
    // Dr MCASH 3020 / Cr 5190 Cash Overage 20 / Cr 1015 Cash in Transit 3000
    expect(lines).toHaveLength(3);
    const mcLine = lines.find((l: { mappingKey?: string }) => l.mappingKey === GL_MAPPING_KEYS.MAIN_CASHIER_CASH);
    const transitLine = lines.find((l: { mappingKey?: string }) => l.mappingKey === GL_MAPPING_KEYS.CASH_IN_TRANSIT);
    const varLine = lines.find((l: { mappingKey?: string }) => l.mappingKey === GL_MAPPING_KEYS.CASH_OVER_SHORT_VARIANCE);
    expect(Number(mcLine?.debitAmount)).toBe(3020);
    expect(Number(transitLine?.creditAmount)).toBe(3000);
    expect(Number(varLine?.creditAmount)).toBe(20);
  });

  it('TC-CC-08: Step 8 Main Cashier Settlement enforces date range, transfer <= closing, non-zero transfer, and status edit lock', async () => {
    const prisma = {
      ...makeScopeMocks(),
      currency: { findUnique: jest.fn().mockResolvedValue({ id: 1, code: 'MVR', symbol: 'Rf' }) },
      mainCashierSettlement: {
        findUnique: jest.fn().mockResolvedValue({
          id: 9,
          docNo: 'MST-2026-0009',
          companyId: 1,
          branchId: 1,
          outletId: 1,
          status: 'Approved',
          isReconciled: false,
        }),
      },
      $transaction: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) =>
        cb({
          mainCashierSettlement: {
            findUnique: jest.fn().mockResolvedValue({
              id: 9,
              docNo: 'MST-2026-0009',
              companyId: 1,
              branchId: 1,
              outletId: 1,
              status: 'Approved',
              isReconciled: false,
            }),
          },
        }),
      ),
    } as unknown as PrismaService;

    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'MVR', symbol: 'Rf' }),
      convertToBase: jest.fn(async (amt: Decimal) => ({ rate: new Decimal(1), baseAmount: amt })),
    } as unknown as ExchangeRateResolverService;

    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as ApprovalsService,
      fxResolver,
      {} as NumberSeriesGeneratorService,
    );

    // 1. toDate < fromDate -> rejected
    await expect(
      service.saveMainCashierSettlement(outletCashier, {
        docDate: '2026-12-09',
        fromDate: '2026-12-10',
        toDate: '2026-12-09',
        companyId: 1,
        branchId: 1,
        outletId: 1,
        fromCashier: 'Main Cashier',
        toBank: 'Corporate Bank',
        rows: [{ currency: 'MVR', openingBalance: 1000, collection: 0, cashOut: 0, transferAmount: 500 }],
      }),
    ).rejects.toThrow(BadRequestException);

    // 2. transfer > closing -> rejected
    await expect(
      service.saveMainCashierSettlement(outletCashier, {
        docDate: '2026-12-09',
        fromDate: '2026-12-09',
        toDate: '2026-12-09',
        companyId: 1,
        branchId: 1,
        outletId: 1,
        fromCashier: 'Main Cashier',
        toBank: 'Corporate Bank',
        rows: [{ currency: 'MVR', openingBalance: 1000, collection: 500, cashOut: 200, transferAmount: 1500 }],
      }),
    ).rejects.toThrow(BadRequestException);

    // 3. zero transfer on non-Draft -> rejected
    await expect(
      service.saveMainCashierSettlement(outletCashier, {
        docDate: '2026-12-09',
        fromDate: '2026-12-09',
        toDate: '2026-12-09',
        companyId: 1,
        branchId: 1,
        outletId: 1,
        fromCashier: 'Main Cashier',
        toBank: 'Corporate Bank',
        status: 'Submitted',
        rows: [{ currency: 'MVR', openingBalance: 1000, collection: 0, cashOut: 0, transferAmount: 0 }],
      }),
    ).rejects.toThrow(BadRequestException);

    // 4. Editing already Approved Main Cashier Settlement -> rejected (403)
    await expect(
      service.saveMainCashierSettlement(
        outletCashier,
        {
          docDate: '2026-12-09',
          fromDate: '2026-12-09',
          toDate: '2026-12-09',
          companyId: 1,
          branchId: 1,
          outletId: 1,
          fromCashier: 'Main Cashier',
          toBank: 'Corporate Bank',
          rows: [{ currency: 'MVR', openingBalance: 1000, collection: 0, cashOut: 0, transferAmount: 500 }],
        },
        9,
      ),
    ).rejects.toThrow(ForbiddenException);
  });

  it('TC-CC-09: Step 7b Outlet Bank Deposit Draft skips posting CashDeposits, BankReconciliation, and GL entries', async () => {
    const draftBankDeposit = {
      id: 66,
      docNo: 'BD-2026-0066',
      docDate: new Date('2026-12-09T00:00:00Z'),
      fromDate: new Date('2026-12-09T00:00:00Z'),
      toDate: new Date('2026-12-09T00:00:00Z'),
      depositDate: new Date('2026-12-09T00:00:00Z'),
      companyId: 1,
      branchId: 1,
      outletId: 1,
      depositBankRefNo: 'BML-DRAFT-01',
      depositAccountName: 'Corporate Bank',
      processFlowDecision: 'bank',
      totalCollectionAmount: new Prisma.Decimal(2000),
      settledAmount: new Prisma.Decimal(2000),
      balance: new Prisma.Decimal(0),
      glAccounting: [],
      status: 'Draft',
      remark: '',
      company: { name: 'BFM' },
      branch: { name: 'Head Office' },
      outlet: { name: 'Outlet 1' },
      currency: { code: 'MVR' },
      collectionItems: [],
    };
    const txMock = {
      outletBankDeposit: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue(draftBankDeposit),
      },
      outletBankDepositItem: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
      cashDeposit: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      bankReconciliation: { create: jest.fn() },
    };
    const prisma = {
      ...makeScopeMocks(),
      currency: { findUnique: jest.fn().mockResolvedValue({ id: 1, code: 'MVR', symbol: 'Rf' }) },
      cashDeposit: {
        findMany: jest.fn().mockResolvedValue([
          { id: 10, docNo: 'CCD-0010', collectionDate: new Date('2026-12-09T00:00:00Z'), totalBaseAmount: new Prisma.Decimal(2000), status: 'Approved' },
        ]),
      },
      outletBankDeposit: { findMany: jest.fn().mockResolvedValue([draftBankDeposit]) },
      $transaction: jest.fn(async (cb: (tx: typeof txMock) => Promise<unknown>) => cb(txMock)),
    } as unknown as PrismaService;

    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'MVR', symbol: 'Rf' }),
      convertToBase: jest.fn().mockResolvedValue({ rate: new Decimal(1), baseAmount: new Decimal(2000) }),
    } as unknown as ExchangeRateResolverService;

    const glAccounting = {
      postJournalEntry: jest.fn(),
    } as unknown as GlAccountingService;

    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      { initiateApproval: jest.fn() } as unknown as ApprovalsService,
      fxResolver,
      { allocateNextNumber: jest.fn().mockResolvedValue('BD-2026-0066') } as unknown as NumberSeriesGeneratorService,
      undefined,
      glAccounting,
    );

    const res = await service.createBankDeposit(outletCashier, {
      docDate: '2026-12-09',
      companyId: 1,
      branchId: 1,
      outletId: 1,
      depositBankRefNo: 'BML-DRAFT-01',
      currency: 'MVR',
      depositAccount: 'Corporate Bank',
      processFlowDecision: 'bank',
      status: 'Draft',
      cashDepositIds: [10],
    });

    expect(res?.status).toBe('Draft');
    expect(txMock.cashDeposit.updateMany).not.toHaveBeenCalled();
    expect(txMock.bankReconciliation.create).not.toHaveBeenCalled();
    expect(glAccounting.postJournalEntry).not.toHaveBeenCalled();
  });

  it('TC-CC-10: Step 8b Deposit Control normalizes cross-currency USD Pay (100 USD @ 15.41) against MVR Receive (1541 MVR) to exact 0.00 Balance', async () => {
    const reconCreated = {
      id: 90,
      docNo: 'DCR-2026-0090',
      reconciliationDate: new Date('2026-12-09T00:00:00Z'),
      fromDate: new Date('2026-12-01T00:00:00Z'),
      toDate: new Date('2026-12-09T00:00:00Z'),
      companyId: 1,
      company: { name: 'BFM' },
      reconciliationAccountName: 'Deposit Control Account',
      currencyCode: 'MVR',
      totalReceiveAmount: new Prisma.Decimal(1541),
      totalPayAmount: new Prisma.Decimal(1541),
      balanceAmount: new Prisma.Decimal(0),
      remarks: 'Cross-currency matched',
      status: 'Reconciled',
      reconciledByName: 'Ahmed Shujau',
      items: [],
    };
    const txMock = {
      mainCashierSettlement: {
        findUnique: jest.fn().mockResolvedValue({
          id: 1,
          companyId: 1,
          docNo: 'MST-0001',
          docDate: new Date('2026-12-09T00:00:00Z'),
          fromCashierName: 'Main Cashier',
          toBankName: 'Corporate Bank',
          baseCurrencyCode: 'MVR',
          totalTransferBase: new Prisma.Decimal(1541),
          isReconciled: false,
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      outletBankDeposit: {
        findUnique: jest.fn().mockResolvedValue({
          id: 2,
          companyId: 1,
          docNo: 'BD-0002',
          depositDate: new Date('2026-12-09T00:00:00Z'),
          depositBankRefNo: 'BML-USD-01',
          settledAmount: new Prisma.Decimal(100),
          totalCollectionAmount: new Prisma.Decimal(100),
          currency: { code: 'USD' },
          isReconciled: false,
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      depositControlReconciliation: {
        create: jest.fn().mockResolvedValue(reconCreated),
      },
      depositControlReconciliationItem: { createMany: jest.fn().mockResolvedValue({ count: 2 }) },
    };

    const prisma = {
      ...makeScopeMocks(),
      outlet: { ...makeScopeMocks().outlet, findFirst: jest.fn().mockResolvedValue({ id: 1, branchId: 1 }) },
      mainCashierSettlement: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 1,
            docNo: 'MST-0001',
            docDate: new Date('2026-12-09T00:00:00Z'),
            fromCashierName: 'Main Cashier',
            toBankName: 'Corporate Bank',
            baseCurrencyCode: 'MVR',
            totalTransferBase: new Prisma.Decimal(1541),
            outlet: { name: 'Outlet 1' },
          },
        ]),
      },
      cashierPayoutReimbursement: { findMany: jest.fn().mockResolvedValue([]) },
      salesReconciliation: { findMany: jest.fn().mockResolvedValue([]) },
      outletBankDeposit: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 2,
            docNo: 'BD-0002',
            depositDate: new Date('2026-12-09T00:00:00Z'),
            depositBankRefNo: 'BML-USD-01',
            settledAmount: new Prisma.Decimal(100),
            totalCollectionAmount: new Prisma.Decimal(100),
            currency: { code: 'USD' },
            outlet: { name: 'Outlet 1' },
          },
        ]),
      },
      depositControlReconciliation: { findMany: jest.fn().mockResolvedValue([reconCreated]) },
      $transaction: jest.fn(async (cb: (tx: typeof txMock) => Promise<unknown>) => cb(txMock)),
    } as unknown as PrismaService;

    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'MVR', symbol: 'Rf' }),
      convertToBase: jest.fn(async (amt: Decimal | number, cur: string) => ({
        rate: cur === 'USD' ? new Decimal('15.41') : new Decimal('1'),
        baseAmount: new Decimal(amt).times(cur === 'USD' ? '15.41' : '1'),
      })),
    } as unknown as ExchangeRateResolverService;

    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as ApprovalsService,
      fxResolver,
      { allocateNextNumber: jest.fn().mockResolvedValue('DCR-2026-0090') } as unknown as NumberSeriesGeneratorService,
    );

    // 1. Preview transaction list converts 100 USD pay item to 1541 MVR base
    const txList = await service.getDepositControlTransactions(outletCashier, { companyId: 1 });
    expect(txList.totalReceiveAmount).toBe(1541);
    expect(txList.totalPayAmount).toBe(1541);
    expect(txList.pay[0].amountBase).toBe(1541);

    // 2. Execution normalizes USD -> MVR base and saves exact 0.00 balance
    await service.executeDepositControlReconciliation(outletCashier, {
      fromDate: '2026-12-01',
      toDate: '2026-12-09',
      companyId: 1,
      reconciliationAccountName: 'Deposit Control Account',
      items: [
        { side: 'receive', sourceType: 'cashier_deposit', sourceId: 1, documentType: 'Cashier Deposit', documentNo: 'MST-0001', documentDate: '2026-12-09', currencyCode: 'MVR', amount: 1541 },
        { side: 'pay', sourceType: 'outlet_bank_settlement', sourceId: 2, documentType: 'Outlet Cash Sales – Bank Settlement', documentNo: 'BD-0002', documentDate: '2026-12-09', currencyCode: 'USD', amount: 100 },
      ],
    });
    expect(txMock.depositControlReconciliation.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          totalReceiveAmount: new Prisma.Decimal(1541),
          totalPayAmount: new Prisma.Decimal(1541),
          balanceAmount: new Prisma.Decimal(0),
        }),
      }),
    );
  });

  it('supports Cash reconciliation (Assistant & Main Cashier on-hand) with isolated isCashReconciled flag', async () => {
    const reconCreated = {
      id: 91,
      docNo: 'BREC-2026-0091',
      reconciliationDate: new Date('2026-12-25T00:00:00Z'),
      fromDate: new Date('2026-12-01T00:00:00Z'),
      toDate: new Date('2026-12-25T00:00:00Z'),
      companyId: 1,
      company: { name: 'BFM' },
      reconciliationType: 'cash',
      reconciliationAccountName: 'Cash on Hand (Assistant & Main Cashier)',
      currencyCode: 'MVR',
      totalReceiveAmount: new Prisma.Decimal(10000),
      totalPayAmount: new Prisma.Decimal(4000),
      balanceAmount: new Prisma.Decimal(6000),
      remarks: 'Cash count check',
      status: 'Reconciled',
      reconciledByName: 'Ahmed Shujau',
      items: [],
    };
    const txMock = {
      cashDeposit: {
        findUnique: jest.fn().mockResolvedValue({
          id: 10,
          companyId: 1,
          docNo: 'CCD-2026-0010',
          collectionDate: new Date('2026-12-24T00:00:00Z'),
          baseCurrencyCode: 'MVR',
          totalBaseAmount: new Prisma.Decimal(10000),
          isReconciled: false,
          outlet: { name: 'HOF' },
          cashier: { name: 'Asst Cashier' },
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      mainCashierSettlement: {
        findUnique: jest.fn().mockResolvedValue({
          id: 20,
          companyId: 1,
          docNo: 'MSET-2026-0020',
          docDate: new Date('2026-12-24T00:00:00Z'),
          fromCashierName: 'Main Cashier',
          toBankName: 'Main Bank',
          baseCurrencyCode: 'MVR',
          totalTransferBase: new Prisma.Decimal(4000),
          isCashReconciled: false,
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      depositControlReconciliation: { create: jest.fn().mockResolvedValue(reconCreated) },
      depositControlReconciliationItem: { createMany: jest.fn().mockResolvedValue({ count: 2 }) },
    };
    const prisma = {
      ...makeScopeMocks(),
      outlet: { ...makeScopeMocks().outlet, findFirst: jest.fn().mockResolvedValue({ id: 1, branchId: 1 }) },
      cashDeposit: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 10,
            docNo: 'CCD-2026-0010',
            collectionDate: new Date('2026-12-24T00:00:00Z'),
            envelopeNo: 'ENV-1',
            baseCurrencyCode: 'MVR',
            totalBaseAmount: new Prisma.Decimal(10000),
            outlet: { name: 'HOF' },
            cashier: { name: 'Asst Cashier' },
          },
        ]),
      },
      cashierPayment: { findMany: jest.fn().mockResolvedValue([]) },
      cashierSettlement: { findMany: jest.fn().mockResolvedValue([]) },
      cashCollectionReceipt: { findMany: jest.fn().mockResolvedValue([]) },
      mainCashierPayment: { findMany: jest.fn().mockResolvedValue([]) },
      mainCashierSettlement: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 20,
            docNo: 'MSET-2026-0020',
            docDate: new Date('2026-12-24T00:00:00Z'),
            fromCashierName: 'Main Cashier',
            toBankName: 'Main Bank',
            baseCurrencyCode: 'MVR',
            totalTransferBase: new Prisma.Decimal(4000),
          },
        ]),
      },
      depositControlReconciliation: { findMany: jest.fn().mockResolvedValue([reconCreated]) },
      $transaction: jest.fn(async (cb: (tx: typeof txMock) => Promise<unknown>) => cb(txMock)),
    } as unknown as PrismaService;
    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'MVR', symbol: 'Rf' }),
    } as unknown as ExchangeRateResolverService;
    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as ApprovalsService,
      fxResolver,
      { allocateNextNumber: jest.fn().mockResolvedValue('BREC-2026-0091') } as unknown as NumberSeriesGeneratorService,
    );

    const list = await service.getDepositControlTransactions(outletCashier, {
      companyId: 1,
      reconciliationType: 'cash',
      cashierRole: 'all',
    });
    expect(list.reconciliationType).toBe('cash');
    expect(list.receive[0].glAccountCode).toBe('ASAC');
    expect(list.pay[0].sourceType).toBe('main_cash_settlement_cash');

    await service.executeDepositControlReconciliation(outletCashier, {
      fromDate: '2026-12-01',
      toDate: '2026-12-25',
      companyId: 1,
      reconciliationType: 'cash',
      reconciliationAccountName: 'Cash on Hand (Assistant & Main Cashier)',
      items: [
        { side: 'receive', sourceType: 'assistant_cash_collection', sourceId: 10, documentType: 'Assistant Cash Collection', documentNo: 'CCD-2026-0010', documentDate: '2026-12-24', currencyCode: 'MVR', amount: 10000 },
        { side: 'pay', sourceType: 'main_cash_settlement_cash', sourceId: 20, documentType: 'Main Cashier Settlement (to Bank)', documentNo: 'MSET-2026-0020', documentDate: '2026-12-24', currencyCode: 'MVR', amount: 4000 },
      ],
    });
    expect(txMock.mainCashierSettlement.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 20, isCashReconciled: false } }),
    );
    expect(txMock.depositControlReconciliation.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ reconciliationType: 'cash', balanceAmount: new Prisma.Decimal(6000) }) }),
    );
  });

  it('supports Reimbursement reconciliation (Payout Reimbursement Receive + Float Reimbursement Pay) with isolated isReimbReconciled flag', async () => {
    const reconCreated = {
      id: 92,
      docNo: 'BREC-2026-0092',
      reconciliationDate: new Date('2026-12-25T00:00:00Z'),
      fromDate: new Date('2026-12-01T00:00:00Z'),
      toDate: new Date('2026-12-25T00:00:00Z'),
      companyId: 1,
      company: { name: 'BFM' },
      reconciliationType: 'reimbursement',
      reconciliationAccountName: 'All Reimbursement Accounts',
      currencyCode: 'MVR',
      totalReceiveAmount: new Prisma.Decimal(2500),
      totalPayAmount: new Prisma.Decimal(2150),
      balanceAmount: new Prisma.Decimal(350),
      remarks: '',
      status: 'Reconciled',
      reconciledByName: 'Ahmed Shujau',
      items: [],
    };
    const txMock = {
      cashierPayoutReimbursement: {
        findUnique: jest.fn().mockResolvedValue({
          id: 3,
          companyId: 1,
          docNo: 'PRD-2026-0003',
          docDate: new Date('2026-12-24T00:00:00Z'),
          bankAccountName: 'Corporate Bank',
          baseCurrencyCode: 'MVR',
          totalSettledAmount: new Prisma.Decimal(2500),
          isReimbReconciled: false,
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      floatReimbursement: {
        findUnique: jest.fn().mockResolvedValue({
          id: 5,
          companyId: 1,
          docNo: 'REIMB-2026-0005',
          docDate: new Date('2026-12-24T00:00:00Z'),
          floatAccountName: 'FLOAT HOF',
          baseCurrencyCode: 'MVR',
          reimburseAmount: new Prisma.Decimal(2150),
          isReconciled: false,
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      depositControlReconciliation: { create: jest.fn().mockResolvedValue(reconCreated) },
      depositControlReconciliationItem: { createMany: jest.fn().mockResolvedValue({ count: 2 }) },
    };
    const prisma = {
      ...makeScopeMocks(),
      outlet: { ...makeScopeMocks().outlet, findFirst: jest.fn().mockResolvedValue({ id: 1, branchId: 1 }) },
      cashierPayoutReimbursement: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 3,
            docNo: 'PRD-2026-0003',
            docDate: new Date('2026-12-24T00:00:00Z'),
            bankAccountName: 'Corporate Bank',
            baseCurrencyCode: 'MVR',
            totalSettledAmount: new Prisma.Decimal(2500),
          },
        ]),
      },
      floatReimbursement: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 5,
            docNo: 'REIMB-2026-0005',
            docDate: new Date('2026-12-24T00:00:00Z'),
            floatAccountName: 'FLOAT HOF',
            baseCurrencyCode: 'MVR',
            reimburseAmount: new Prisma.Decimal(2150),
            outlet: { name: 'HOF' },
          },
        ]),
      },
      depositControlReconciliation: { findMany: jest.fn().mockResolvedValue([reconCreated]) },
      $transaction: jest.fn(async (cb: (tx: typeof txMock) => Promise<unknown>) => cb(txMock)),
    } as unknown as PrismaService;
    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'MVR', symbol: 'Rf' }),
    } as unknown as ExchangeRateResolverService;
    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as ApprovalsService,
      fxResolver,
      { allocateNextNumber: jest.fn().mockResolvedValue('BREC-2026-0092') } as unknown as NumberSeriesGeneratorService,
    );

    const list = await service.getDepositControlTransactions(outletCashier, {
      companyId: 1,
      reconciliationType: 'reimbursement',
    });
    expect(list.receive[0].sourceType).toBe('payout_reimbursement_recon');
    expect(list.pay[0].sourceType).toBe('float_reimbursement_recon');

    await service.executeDepositControlReconciliation(outletCashier, {
      fromDate: '2026-12-01',
      toDate: '2026-12-25',
      companyId: 1,
      reconciliationType: 'reimbursement',
      reconciliationAccountName: 'All Reimbursement Accounts',
      items: [
        { side: 'receive', sourceType: 'payout_reimbursement_recon', sourceId: 3, documentType: 'Cashier Payout Reimbursement', documentNo: 'PRD-2026-0003', documentDate: '2026-12-24', currencyCode: 'MVR', amount: 2500 },
        { side: 'pay', sourceType: 'float_reimbursement_recon', sourceId: 5, documentType: 'Petty Cash Float Reimbursement', documentNo: 'REIMB-2026-0005', documentDate: '2026-12-24', currencyCode: 'MVR', amount: 2150 },
      ],
    });
    expect(txMock.cashierPayoutReimbursement.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 3, isReimbReconciled: false } }),
    );
    expect(txMock.floatReimbursement.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 5, isReconciled: false } }),
    );
  });

  it('TC-CC-11: Zero-limit cash drawer float (baseLimit=0, currentBalance=0) never fabricates phantom opening add-back on unreimbursed payments', async () => {
    const mvr = { id: 1, code: 'MVR', name: 'Maldivian Rufiyaa', symbol: 'Rf', isBase: true };
    const prisma = {
      ...makeScopeMocks(),
      outlet: {
        ...makeScopeMocks().outlet,
        findFirst: jest.fn().mockResolvedValue({ id: 1, branchId: 1 }),
      },
      employee: { findUnique: jest.fn().mockResolvedValue({ id: 2, name: 'Assistant Cashier', empNo: 'EMP-02' }) },
      user: { findMany: jest.fn().mockResolvedValue([{ id: 2 }]) },
      currency: { findMany: jest.fn().mockResolvedValue([mvr]) },
      floatAccount: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 1,
            currencyId: 1,
            assignedEmployeeId: 2,
            baseLimit: new Prisma.Decimal(0),
            currentBalance: new Prisma.Decimal(0),
            currency: mvr,
            outlet: null,
          },
        ]),
      },
      cashierSettlement: { findMany: jest.fn().mockResolvedValue([]) },
      cashDeposit: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 1,
            collectionDate: new Date('2026-12-09T00:00:00Z'),
            currencies: [{ currency: mvr, amount: new Prisma.Decimal(9950) }],
            denominations: [],
          },
        ]),
      },
      cashierPayment: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 10,
            paymentDate: new Date('2026-12-09T00:00:00Z'),
            floatAccountId: 1,
            isReimbursed: false,
            reimbursedAmount: new Prisma.Decimal(0),
            currency: mvr,
            amount: new Prisma.Decimal(1950),
          },
        ]),
      },
    } as unknown as PrismaService;

    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'MVR', symbol: 'Rf', operationalCurrency: 'MVR', operationalSymbol: 'Rf' }),
      convertToBase: jest.fn(async (amt: Decimal) => ({ rate: new Decimal(1), baseAmount: amt })),
      resolveRate: jest.fn().mockResolvedValue(new Decimal(1)),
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
      fromCashierId: 2,
      fromDate: '2026-12-09',
      toDate: '2026-12-09',
      cashierLevel: 'Assistant Cashier',
    });
    const mvrRow = res.rows.find((r) => r.currency === 'MVR');
    // Opening MUST be 0 (not 1950!), Collection 9950, CashOut 1950, Closing = 8000!
    expect(mvrRow?.openingBalance).toBe(0);
    expect(mvrRow?.collection).toBe(9950);
    expect(mvrRow?.cashOut).toBe(1950);
    expect(mvrRow?.closingBalance).toBe(8000);
  });

  it('TC-CC-12: Main Cashier collects 20,000 and pays out 8,000 (even after Payout Reimbursement on prior day) -> next-day & range Balance in Hand MUST be 12,000 (never 28,000)', async () => {
    const mvr = { id: 1, code: 'MVR', name: 'Maldivian Rufiyaa', symbol: 'Rf', isBase: true };
    const prisma = {
      ...makeScopeMocks(),
      outlet: {
        ...makeScopeMocks().outlet,
        findFirst: jest.fn().mockResolvedValue({ id: 1, branchId: 1 }),
      },
      employee: { findUnique: jest.fn().mockResolvedValue({ id: 3, name: 'Main Cashier', empNo: 'EMP-03' }) },
      user: { findMany: jest.fn().mockResolvedValue([{ id: 6 }]) },
      currency: { findMany: jest.fn().mockResolvedValue([mvr]) },
      // Zero-limit Main Cashier cash drawer (baseLimit=0, currentBalance=0)
      floatAccount: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 2,
            currencyId: 1,
            assignedEmployeeId: 3,
            baseLimit: new Prisma.Decimal(0),
            currentBalance: new Prisma.Decimal(0),
            currency: mvr,
            outlet: null,
          },
        ]),
      },
      mainCashierSettlement: { findMany: jest.fn().mockResolvedValue([]) },
      cashCollectionReceipt: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 7,
            receiptDate: new Date('2026-12-09T00:00:00Z'),
            lines: [{ currency: mvr, receiptAmount: new Prisma.Decimal(20000), denominations: {} }],
          },
        ]),
      },
      mainCashierPayment: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 6,
            paymentDate: new Date('2026-12-09T00:00:00Z'),
            floatAccountId: 2,
            isReimbursed: true,
            reimbursedAmount: new Prisma.Decimal(8000),
            currency: mvr,
            amount: new Prisma.Decimal(8000),
          },
        ]),
      },
    } as unknown as PrismaService;

    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'MVR', symbol: 'Rf', operationalCurrency: 'MVR', operationalSymbol: 'Rf' }),
      convertToBase: jest.fn(async (amt: Decimal) => ({ rate: new Decimal(1), baseAmount: amt })),
      resolveRate: jest.fn().mockResolvedValue(new Decimal(1)),
    } as unknown as ExchangeRateResolverService;

    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as ApprovalsService,
      fxResolver,
      {} as NumberSeriesGeneratorService,
    );

    // 1. Next day (2026-12-10 -> Balance in Hand call): Opening MUST be 20000 - 8000 = 12000, Closing = 12000!
    const nextDay = await service.getSettlementAutoLoad(outletCashier, {
      companyId: 1,
      fromCashierId: 3,
      fromCashier: 'Main Cashier',
      fromDate: '2026-12-10',
      toDate: '2026-12-10',
      cashierLevel: 'Main Cashier',
    });
    const nextRow = nextDay.rows.find((r) => r.currency === 'MVR');
    expect(nextRow?.openingBalance).toBe(12000);
    expect(nextRow?.collection).toBe(0);
    expect(nextRow?.cashOut).toBe(0);
    expect(nextRow?.closingBalance).toBe(12000);

    // 2. 7-day settlement window (2026-12-03..2026-12-10): Opening 0, Collection 20000, CashOut 8000, Closing = 12000!
    const rangeRes = await service.getSettlementAutoLoad(outletCashier, {
      companyId: 1,
      fromCashierId: 3,
      fromCashier: 'Main Cashier',
      fromDate: '2026-12-03',
      toDate: '2026-12-10',
      cashierLevel: 'Main Cashier',
    });
    const rangeRow = rangeRes.rows.find((r) => r.currency === 'MVR');
    expect(rangeRow?.openingBalance).toBe(0);
    expect(rangeRow?.collection).toBe(20000);
    expect(rangeRow?.cashOut).toBe(8000);
    expect(rangeRow?.closingBalance).toBe(12000);
  });

  it('TC-CC-13: Same-day collection occurring AFTER a morning settlement is still carried forward to next day opening balance', async () => {
    const mvr = { id: 1, code: 'MVR', name: 'Maldivian Rufiyaa', symbol: 'Rf', isBase: true };
    const prisma = {
      ...makeScopeMocks(),
      outlet: {
        ...makeScopeMocks().outlet,
        findFirst: jest.fn().mockResolvedValue({ id: 1, branchId: 1 }),
      },
      employee: { findUnique: jest.fn().mockResolvedValue({ id: 2, name: 'Assistant Cashier', empNo: 'EMP-02' }) },
      user: { findMany: jest.fn().mockResolvedValue([{ id: 6 }]) },
      currency: { findMany: jest.fn().mockResolvedValue([mvr]) },
      floatAccount: { findMany: jest.fn().mockResolvedValue([]) },
      cashierSettlement: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 8,
            toDate: new Date('2026-12-09T00:00:00Z'),
            createdAt: new Date('2026-12-09T10:30:00Z'),
            lines: [{ currency: mvr, closingBalance: new Prisma.Decimal(20000), transferAmount: new Prisma.Decimal(20000) }],
          },
        ]),
      },
      cashDeposit: {
        findMany: jest.fn().mockResolvedValue([
          // Morning collection BEFORE settlement -> already settled (ignored)
          {
            id: 1,
            collectionDate: new Date('2026-12-09T00:00:00Z'),
            createdAt: new Date('2026-12-09T09:00:00Z'),
            currencies: [{ currency: mvr, amount: new Prisma.Decimal(20000) }],
            denominations: [],
          },
          // Afternoon collection AFTER settlement on SAME day -> MUST carry forward to Dec 10 opening!
          {
            id: 2,
            collectionDate: new Date('2026-12-09T00:00:00Z'),
            createdAt: new Date('2026-12-09T16:00:00Z'),
            currencies: [{ currency: mvr, amount: new Prisma.Decimal(7000) }],
            denominations: [],
          },
        ]),
      },
      cashierPayment: { findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as PrismaService;

    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'MVR', symbol: 'Rf', operationalCurrency: 'MVR', operationalSymbol: 'Rf' }),
      convertToBase: jest.fn(async (amt: Decimal) => ({ rate: new Decimal(1), baseAmount: amt })),
      resolveRate: jest.fn().mockResolvedValue(new Decimal(1)),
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
      fromCashierId: 2,
      fromDate: '2026-12-10',
      toDate: '2026-12-10',
      cashierLevel: 'Assistant Cashier',
    });
    const row = res.rows.find((r) => r.currency === 'MVR');
    expect(row?.openingBalance).toBe(7000);
    expect(row?.closingBalance).toBe(7000);
  });

  it('TC-CC-14: Main Cashier Payment blocks raising $550 when USD Balance in Hand is $500 across Create Submitted, Create Draft, and Edit/Update', async () => {
    const usdCur = { id: 1, code: 'USD', name: 'US Dollar', symbol: '$' };
    const existingDraft = {
      id: 77,
      docNo: 'MPAY-2026-0077',
      paymentVoucherNo: 'MPV-2026-0077',
      companyId: 1,
      branchId: 1,
      outletId: 1,
      currencyId: 1,
      amount: new Prisma.Decimal(400),
      totalBalanceInHand: new Prisma.Decimal(500),
      floatAccountId: null,
      approvalStatus: 'Draft',
      isReimbursed: false,
      departmentId: null,
      requesterId: null,
    };
    const existingSubmitted = {
      ...existingDraft,
      id: 78,
      docNo: 'MPAY-2026-0078',
      approvalStatus: 'Submitted',
    };

    const txMock = {
      floatAccount: {
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      mainCashierPayment: {
        findUnique: jest.fn(({ where }: { where: { id?: number } }) => {
          if (where.id === 77) return Promise.resolve(existingDraft);
          if (where.id === 78) return Promise.resolve(existingSubmitted);
          return Promise.resolve(null);
        }),
        create: jest.fn().mockResolvedValue({ id: 79, docNo: 'MPAY-2026-0079' }),
        update: jest.fn().mockResolvedValue({ id: 78, docNo: 'MPAY-2026-0078' }),
      },
    };

    const prisma = {
      company: {
        findMany: jest.fn().mockResolvedValue([{ id: 1 }]),
        findFirst: jest.fn().mockResolvedValue({ id: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 1 }),
      },
      branch: {
        findMany: jest.fn().mockResolvedValue([{ id: 1, companyId: 1 }]),
        findFirst: jest.fn().mockResolvedValue({ id: 1, companyId: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 1, companyId: 1 }),
      },
      outlet: {
        findMany: jest.fn().mockResolvedValue([{ id: 1, branchId: 1, branch: { companyId: 1 } }]),
        findUnique: jest.fn().mockResolvedValue({ id: 1, branchId: 1, branch: { companyId: 1 } }),
        findFirst: jest.fn().mockResolvedValue({ id: 1, branchId: 1 }),
      },
      currency: {
        findFirst: jest.fn().mockResolvedValue(usdCur),
        findUnique: jest.fn().mockResolvedValue(usdCur),
      },
      mainCashierPayment: {
        findUnique: jest.fn().mockResolvedValue({
          ...existingSubmitted,
          amount: new Prisma.Decimal(500),
          company: { name: 'BFM' },
          branch: { name: 'Airport' },
          outlet: { name: 'Airport T2' },
          currency: usdCur,
          floatAccount: null,
        }),
        findMany: jest.fn().mockResolvedValue([
          {
            ...existingSubmitted,
            docDate: new Date('2026-12-13T00:00:00Z'),
            paymentDate: new Date('2026-12-13T00:00:00Z'),
            amount: new Prisma.Decimal(500),
            baseAmount: new Prisma.Decimal(7705),
            baseCurrencyCode: 'MVR',
            balanceCurrency: 'USD',
            company: { name: 'BFM' },
            branch: { name: 'Airport' },
            outlet: { name: 'Airport T2' },
            currency: usdCur,
            floatAccount: null,
          },
        ]),
      },
      approvalInstance: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn(async (cb: (tx: typeof txMock) => Promise<unknown>) => cb(txMock)),
    } as unknown as PrismaService;

    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'MVR', symbol: 'Rf', operationalCurrency: 'MVR', operationalSymbol: 'Rf' }),
      convertToBase: jest.fn(async (amt: number | Decimal) => ({
        baseCurrency: 'MVR',
        baseSymbol: 'Rf',
        rate: new Decimal('15.41'),
        baseAmount: new Decimal(amt).times('15.41'),
      })),
    } as unknown as ExchangeRateResolverService;

    const glAccounting = {
      postJournalEntry: jest.fn().mockResolvedValue({ id: 1 }),
      reverseBySource: jest.fn().mockResolvedValue([]),
      resolveGlAccount: jest.fn().mockResolvedValue({ id: 10, code: 'MCASH', name: 'Main Cash', allowNegativeBalance: false }),
      getAccountBalance: jest.fn().mockResolvedValue({ balanceInCurrency: new Decimal(500), balanceBase: new Decimal(7705) }),
    } as unknown as GlAccountingService;

    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      { initiateApproval: jest.fn().mockResolvedValue({ autoApproved: false }) } as unknown as ApprovalsService,
      fxResolver,
      { allocateNextNumber: jest.fn().mockResolvedValue('MPAY-2026-0079') } as unknown as NumberSeriesGeneratorService,
      undefined,
      glAccounting,
    );

    const balanceSpy = jest.spyOn(service, 'getBalanceInHand').mockResolvedValue({
      balanceInHand: 500,
      currency: 'USD',
      rows: [{ currency: 'USD', closingBalance: 500 }],
    } as any);

    const baseDto = {
      docDate: '2026-12-13',
      companyId: 1,
      branchId: 1,
      outletId: 1,
      transactionCurrency: 'USD',
      vendor: 'Supplier A',
      cashAdvanceType: 'Gen Purchase',
      cashierLevel: 'Main Cashier',
      amount: 550,
    };

    // 1. Create Submitted $550 with $500 balance -> BLOCKED
    await expect(
      service.saveMainCashierPayment(outletCashier, { ...baseDto, approvalStatus: 'Submitted' }),
    ).rejects.toThrow(/Insufficient Main Cashier Balance in Hand for USD.*Available: 500\.00.*Requested: 550\.00/);

    // 2. Create Draft $550 with $500 balance -> BLOCKED
    await expect(
      service.saveMainCashierPayment(outletCashier, { ...baseDto, approvalStatus: 'Draft' }),
    ).rejects.toThrow(/Insufficient Main Cashier Balance in Hand for USD.*Available: 500\.00.*Requested: 550\.00/);

    // 3. Edit existing $400 Draft and raise to $550 (with $500 balance) -> BLOCKED
    await expect(
      service.saveMainCashierPayment(outletCashier, { ...baseDto, amount: 550, approvalStatus: 'Submitted' }, 77),
    ).rejects.toThrow(/Insufficient Main Cashier Balance in Hand for USD.*Available: 500\.00.*Requested: 550\.00/);

    // 4. Edit existing $400 Submitted payment (remaining live balance $100 => $500 effective available)
    balanceSpy.mockResolvedValue({
      balanceInHand: 100,
      currency: 'USD',
      rows: [{ currency: 'USD', closingBalance: 100 }],
    } as any);

    // Raising to $550 -> BLOCKED (exceeds $500 effective available)
    await expect(
      service.saveMainCashierPayment(outletCashier, { ...baseDto, amount: 550, approvalStatus: 'Submitted' }, 78),
    ).rejects.toThrow(/Insufficient Main Cashier Balance in Hand for USD.*Available: 500\.00.*Requested: 550\.00/);

    // Raising to exact $500 -> ALLOWED
    await expect(
      service.saveMainCashierPayment(outletCashier, { ...baseDto, amount: 500, approvalStatus: 'Submitted' }, 78),
    ).resolves.toBeDefined();
  });

  it('TC-CC-15: links Outlet & Cashier COA into Standard Double-Entry GL for Collection (From Outlet) and Payments (To Outlet)', async () => {
    const postJournalEntry = jest.fn().mockResolvedValue({ entry: { id: 1, entryNo: 'JE-2026-0001' }, lines: [] });
    const reverseBySource = jest.fn().mockResolvedValue([]);
    const resolveGlAccount = jest.fn(async (params: { explicitGlAccountId?: number | null; mappingKey?: string }) => ({
      id: params.explicitGlAccountId ?? 999,
      code: params.explicitGlAccountId ? `GL-${params.explicitGlAccountId}` : (params.mappingKey || 'DEFAULT'),
      name: 'Resolved Account',
      allowNegativeBalance: false,
    }));

    const employeesById: Record<number, { id: number; empNo: string; name: string; glAccountId: number | null }> = {
      10: { id: 10, empNo: 'AC-01', name: 'Assistant Cashier', glAccountId: 101 },
      20: { id: 20, empNo: 'OC-01', name: 'Airport Submitted Cashier', glAccountId: 201 },
      21: { id: 21, empNo: 'OC-02', name: 'Unlinked Outlet Cashier', glAccountId: null },
      30: { id: 30, empNo: 'MC-01', name: 'Main Cashier', glAccountId: 102 },
    };
    const outletsById: Record<number, { id: number; code: string; name: string; branchId: number; glAccountId: number | null }> = {
      1: { id: 1, code: 'HO', name: 'HO Outlet', branchId: 1, glAccountId: 300 },
      2: { id: 2, code: 'AT2', name: 'Airport T2', branchId: 1, glAccountId: 301 },
      3: { id: 3, code: 'SUB', name: 'Hulhumale', branchId: 1, glAccountId: 302 },
    };

    const usdCur = { id: 1, code: 'USD', name: 'US Dollar', symbol: '$' };
    const createdDepositRow = {
      id: 501,
      docNo: 'CCD-2026-0001',
      docDate: new Date('2026-12-15T00:00:00Z'),
      collectionDate: new Date('2026-12-15T00:00:00Z'),
      collectionTime: '10:00 AM',
      companyId: 1,
      branchId: 1,
      outletId: 1,
      fromOutletId: 2,
      cashierId: 10,
      cashCollectorId: 20,
      paymentTypeId: 1,
      envelopeNo: 'ENV-101',
      collectionMode: 'manual',
      sourceReconId: null,
      receiveFrom: 'Airport Submitted Cashier',
      baseCurrencyCode: 'USD',
      totalSubmittedBase: new Prisma.Decimal(0),
      totalBaseAmount: new Prisma.Decimal(1000),
      totalDifferenceBase: new Prisma.Decimal(0),
      differenceNarration: null,
      isReconciled: false,
      status: 'Submitted',
      remark: '',
      company: { name: 'Head Office' },
      branch: { name: 'HO Branch' },
      outlet: outletsById[1],
      fromOutlet: outletsById[2],
      cashier: employeesById[10],
      cashCollector: employeesById[20],
      paymentType: { id: 1, name: 'Cash', glAccountId: null },
      currencies: [{ id: 1, currency: usdCur, submittedAmount: new Prisma.Decimal(0), amount: new Prisma.Decimal(1000), difference: new Prisma.Decimal(0), exRate: new Prisma.Decimal(1), baseAmount: new Prisma.Decimal(1000) }],
      denominations: [],
    };

    const txMock = {
      outlet: { findUnique: jest.fn(async ({ where }: { where: { id: number } }) => outletsById[where.id] ?? null) },
      employee: { findUnique: jest.fn(async ({ where }: { where: { id: number } }) => employeesById[where.id] ?? null) },
      floatAccount: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null) },
      cashDeposit: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn(async ({ data }: { data: any }) => ({ id: 501, ...data })),
        update: jest.fn(async ({ data }: { data: any }) => ({ id: 501, ...data })),
      },
      cashDepositCurrency: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
      cashDepositDenomination: { createMany: jest.fn().mockResolvedValue({ count: 0 }) },
      cashierPayment: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn(async ({ data }: { data: any }) => ({
          id: 601,
          ...data,
          company: { name: 'Head Office' },
          branch: { name: 'HO Branch' },
          outlet: outletsById[1],
          currency: usdCur,
        })),
        update: jest.fn(),
      },
      mainCashierPayment: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn(async ({ data }: { data: any }) => ({ id: 701, ...data })),
        update: jest.fn(),
      },
    };

    const scopeMocks = makeScopeMocks();
    const prisma = {
      ...scopeMocks,
      outlet: { ...scopeMocks.outlet, ...txMock.outlet },
      employee: txMock.employee,
      paymentType: { findUnique: jest.fn().mockResolvedValue({ id: 1, name: 'Cash', glAccountId: null }) },
      currency: { findUnique: jest.fn().mockResolvedValue(usdCur) },
      cashDeposit: { findUnique: jest.fn().mockResolvedValue(createdDepositRow) },
      documentAttachment: { findMany: jest.fn().mockResolvedValue([]) },
      auditLog: { findMany: jest.fn().mockResolvedValue([]) },
      approvalInstance: { findMany: jest.fn().mockResolvedValue([]) },
      mainCashierPayment: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 701,
            docNo: 'MPAY-2026-0001',
            docDate: new Date('2026-12-15T00:00:00Z'),
            paymentVoucherNo: 'MPV-1',
            paymentDate: new Date('2026-12-15T00:00:00Z'),
            companyId: 1,
            branchId: 1,
            outletId: 1,
            toOutletId: 3,
            cashierId: 30,
            cashierName: 'Main Cashier',
            cashierLevel: 'Main Cashier',
            payeeType: 'Vendor',
            payeeEmployeeId: null,
            isReimbursed: false,
            reimbursedAmount: new Prisma.Decimal(0),
            vendorName: 'Supplier B',
            cashAdvanceType: 'Gen Purchase',
            amount: new Prisma.Decimal(300),
            baseCurrencyCode: 'USD',
            baseAmount: new Prisma.Decimal(300),
            departmentName: 'Treasury',
            requesterName: 'Main Cashier',
            floatAccountId: null,
            floatAccountName: 'Main Float',
            totalBalanceInHand: new Prisma.Decimal(700),
            balanceCurrency: 'USD',
            approvalStatus: 'Submitted',
            approvedByName: 'Pending',
            receiptNumber: 'RCT-1',
            narration: '',
            denominations: {},
            company: { name: 'Head Office' },
            branch: { name: 'HO Branch' },
            outlet: outletsById[1],
            toOutlet: outletsById[3],
            cashier: employeesById[30],
            currency: usdCur,
            floatAccount: null,
          },
        ]),
      },
      $transaction: jest.fn(async (cb: (tx: typeof txMock) => Promise<unknown>) => cb(txMock)),
    } as unknown as PrismaService;

    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'USD', symbol: '$', operationalCurrency: 'MVR', operationalSymbol: 'Rf' }),
      resolveRate: jest.fn().mockResolvedValue(new Decimal(1)),
      convertToBase: jest.fn(async (amt: number | Decimal) => ({
        baseCurrency: 'USD',
        baseSymbol: '$',
        rate: new Decimal(1),
        baseAmount: new Decimal(amt),
      })),
    } as unknown as ExchangeRateResolverService;

    const glAccounting = {
      postJournalEntry,
      reverseBySource,
      resolveGlAccount,
      getAccountBalance: jest.fn().mockResolvedValue({ netBalance: 1000, netBalanceBase: 1000 }),
    } as unknown as GlAccountingService;

    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      { initiateApproval: jest.fn().mockResolvedValue({ triggered: false, autoApproved: true, triggerSummary: 'Auto' }) } as unknown as ApprovalsService,
      fxResolver,
      { allocateNextNumber: jest.fn().mockResolvedValue('DOC-2026-0001') } as unknown as NumberSeriesGeneratorService,
      undefined,
      glAccounting,
    );

    jest.spyOn(service, 'getBalanceInHand').mockResolvedValue({
      balanceInHand: 1000,
      currency: 'USD',
      rows: [{ currency: 'USD', closingBalance: 1000 }],
    } as any);

    // 1a. Outlet Cash Collection with linked Submitted Cashier GL (201) & Collector Cashier GL (101)
    await service.createDeposit(outletCashier, {
      docDate: '2026-12-15',
      collectionDate: '2026-12-15',
      collectionMode: 'manual',
      companyId: 1,
      branchId: 1,
      outletId: 1,
      fromOutletId: 2,
      cashierId: 10,
      cashCollectorId: 20,
      envelopeNo: 'ENV-101',
      status: 'Submitted',
      currencies: [{ currency: 'USD', amount: 1000 }],
    });

    expect(postJournalEntry).toHaveBeenCalledTimes(1);
    const col1Lines = postJournalEntry.mock.calls[0][0].lines;
    expect(col1Lines[0].glAccountId).toBe(101); // Dr Assistant Cashier (Collector) GL
    expect(col1Lines[0].debitAmount.toNumber()).toBe(1000);
    expect(col1Lines[1].glAccountId).toBe(201); // Cr Submitted Cashier GL
    expect(col1Lines[1].creditAmount.toNumber()).toBe(1000);
    expect(col1Lines[1].outletId).toBe(2); // Tagged to From Outlet

    // 1b. Outlet Cash Collection when Submitted Cashier has NO GL -> falls back to From Outlet GL (301)
    postJournalEntry.mockClear();
    await service.createDeposit(outletCashier, {
      docDate: '2026-12-15',
      collectionDate: '2026-12-15',
      collectionMode: 'manual',
      companyId: 1,
      branchId: 1,
      outletId: 1,
      fromOutletId: 2,
      cashierId: 10,
      cashCollectorId: 21,
      envelopeNo: 'ENV-102',
      status: 'Submitted',
      currencies: [{ currency: 'USD', amount: 500 }],
    });

    expect(postJournalEntry).toHaveBeenCalledTimes(1);
    const col2Lines = postJournalEntry.mock.calls[0][0].lines;
    expect(col2Lines[0].glAccountId).toBe(101); // Dr Assistant Cashier GL
    expect(col2Lines[1].glAccountId).toBe(301); // Cr From Outlet GL fallback

    // 2. Assistant Cashier Payment with To Outlet (3 -> GL 302) & Cashier (10 -> GL 101)
    postJournalEntry.mockClear();
    await service.createCashierPayment(outletCashier, {
      docDate: '2026-12-15',
      companyId: 1,
      branchId: 1,
      outletId: 1,
      toOutletId: 3,
      cashierId: 10,
      cashierName: 'Assistant Cashier',
      transactionCurrency: 'USD',
      vendor: 'Supplier A',
      cashAdvanceType: 'Gen Purchase',
      amount: 200,
      approvalStatus: 'Submitted',
    });

    expect(postJournalEntry).toHaveBeenCalledTimes(1);
    const payLines = postJournalEntry.mock.calls[0][0].lines;
    expect(payLines[0].glAccountId).toBe(302); // Dr To Outlet GL
    expect(payLines[0].debitAmount.toNumber()).toBe(200);
    expect(payLines[0].outletId).toBe(3);
    expect(payLines[1].glAccountId).toBe(101); // Cr Assistant Cashier GL
    expect(payLines[1].creditAmount.toNumber()).toBe(200);

    // 3. Main Cashier Payment with To Outlet (3 -> GL 302) & Main Cashier (30 -> GL 102)
    postJournalEntry.mockClear();
    const mainCreated = await service.saveMainCashierPayment(outletCashier, {
      docDate: '2026-12-15',
      companyId: 1,
      branchId: 1,
      outletId: 1,
      toOutletId: 3,
      cashierId: 30,
      cashierName: 'Main Cashier',
      cashierLevel: 'Main Cashier',
      transactionCurrency: 'USD',
      vendor: 'Supplier B',
      cashAdvanceType: 'Gen Purchase',
      amount: 300,
      approvalStatus: 'Submitted',
    });

    expect(mainCreated?.toOutletId).toBe(3);
    expect(mainCreated?.toOutlet).toBe('Hulhumale');
    expect(postJournalEntry).toHaveBeenCalledTimes(1);
    const mainPayLines = postJournalEntry.mock.calls[0][0].lines;
    expect(mainPayLines[0].glAccountId).toBe(302); // Dr To Outlet GL
    expect(mainPayLines[0].debitAmount.toNumber()).toBe(300);
    expect(mainPayLines[0].outletId).toBe(3);
    expect(mainPayLines[1].glAccountId).toBe(102); // Cr Main Cashier GL
    expect(mainPayLines[1].creditAmount.toNumber()).toBe(300);
  });

  it('TC-CC-16: loads all unsettled outlet cash collections and posts Bank-to-Bank & Outlet-Wise Bank GL entries', async () => {
    const postJournalEntry = jest.fn().mockResolvedValue({
      entry: { id: 88, entryNo: 'JE-2026-0088' },
      lines: [
        { account: '1041 - BML Airport T2', code: '1041', type: 'Debit (+)', amount: 400, currency: 'USD' },
        { account: '1040 - Corporate Main Bank', code: '1040', type: 'Credit (-)', amount: 400, currency: 'USD' },
      ],
    });

    const bankAccountsById: Record<number, any> = {
      10: {
        id: 10,
        name: 'Corporate Common Bank',
        accountNo: 'CORP-001',
        outletId: null,
        glAccountId: 400,
        isActive: true,
        glAccount: { id: 400, code: '1040', name: 'Corporate Common Bank GL' },
        outlet: null,
      },
      11: {
        id: 11,
        name: 'Airport T2 Outlet Bank',
        accountNo: 'AT2-001',
        outletId: 2,
        glAccountId: 401,
        isActive: true,
        glAccount: { id: 401, code: '1041', name: 'Airport T2 Bank GL' },
        outlet: { id: 2, name: 'Airport T2' },
      },
      12: {
        id: 12,
        name: 'Hulhumale Outlet Bank',
        accountNo: 'SUB-001',
        outletId: 3,
        glAccountId: 402,
        isActive: true,
        glAccount: { id: 402, code: '1042', name: 'Hulhumale Bank GL' },
        outlet: { id: 3, name: 'Hulhumale' },
      },
    };

    const unsettledDeposits = [
      {
        id: 101,
        docNo: 'CCD-2026-0001',
        collectionDate: new Date('2026-12-15T00:00:00Z'),
        companyId: 1,
        branchId: 1,
        outletId: 1,
        fromOutletId: 2,
        envelopeNo: 'ENV-AT2',
        baseCurrencyCode: 'USD',
        totalBaseAmount: new Prisma.Decimal(400),
        status: 'Submitted',
        company: { name: 'Head Office' },
        outlet: { id: 1, name: 'HO Outlet' },
        fromOutlet: { id: 2, name: 'Airport T2' },
        cashier: { name: 'Assistant Cashier' },
        cashCollector: { name: 'AIRPT2 Cashier' },
        currencies: [{ currency: { code: 'USD' }, amount: new Prisma.Decimal(400), baseAmount: new Prisma.Decimal(400) }],
        bankDepositItems: [],
      },
      {
        id: 102,
        docNo: 'CCD-2026-0002',
        collectionDate: new Date('2026-12-15T00:00:00Z'),
        companyId: 1,
        branchId: 1,
        outletId: 1,
        fromOutletId: 3,
        envelopeNo: 'ENV-SUB',
        baseCurrencyCode: 'USD',
        totalBaseAmount: new Prisma.Decimal(600),
        status: 'Approved',
        company: { name: 'Head Office' },
        outlet: { id: 1, name: 'HO Outlet' },
        fromOutlet: { id: 3, name: 'Hulhumale' },
        cashier: { name: 'Assistant Cashier' },
        cashCollector: { name: 'SUB Cashier' },
        currencies: [{ currency: { code: 'USD' }, amount: new Prisma.Decimal(600), baseAmount: new Prisma.Decimal(600) }],
        bankDepositItems: [],
      },
    ];

    const createdBankDep = {
      id: 900,
      docNo: 'BD-2026-0001',
      docDate: new Date('2026-12-15T00:00:00Z'),
      fromDate: new Date('2026-12-15T00:00:00Z'),
      toDate: new Date('2026-12-15T00:00:00Z'),
      depositDate: new Date('2026-12-15T00:00:00Z'),
      companyId: 1,
      branchId: 1,
      outletId: 1,
      depositBankRefNo: 'REF-100',
      currencyId: 1,
      fromBankAccountId: 10,
      fromBankAccountName: 'Corporate Common Bank',
      bankAccountId: 11,
      depositAccountName: 'Airport T2 Outlet Bank',
      useOutletWiseBank: false,
      processFlowDecision: 'bank',
      totalCollectionAmount: new Prisma.Decimal(1000),
      settledAmount: new Prisma.Decimal(1000),
      balance: new Prisma.Decimal(0),
      glAccounting: [],
      status: 'Completed Deposit',
      remark: '',
      company: { name: 'Head Office' },
      branch: { name: 'HO Branch' },
      outlet: { name: 'HO Outlet' },
      currency: { code: 'USD' },
      fromBankAccount: bankAccountsById[10],
      bankAccount: bankAccountsById[11],
      collectionItems: [],
    };

    const txMock = {
      bankAccount: {
        findUnique: jest.fn(async ({ where }: { where: { id: number } }) => bankAccountsById[where.id] ?? null),
        findMany: jest.fn().mockResolvedValue([bankAccountsById[11], bankAccountsById[12]]),
      },
      outletBankDeposit: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn(async ({ data }: { data: any }) => ({ ...createdBankDep, ...data, id: 900 })),
        update: jest.fn().mockResolvedValue(createdBankDep),
      },
      outletBankDepositItem: {
        findMany: jest.fn().mockResolvedValue([]),
        createMany: jest.fn().mockResolvedValue({ count: 2 }),
      },
      cashDeposit: {
        updateMany: jest.fn(async ({ where }: { where: { id: { in: number[] } } }) => ({
          count: where.id.in.length,
        })),
      },
      bankReconciliation: { create: jest.fn().mockResolvedValue({ id: 1 }) },
    };

    const adminScopeMocks = makeScopeMocks();
    const adminUser: AuthenticatedUser = {
      ...outletCashier,
      id: 1,
      roleCode: 'ADM',
      roleName: 'System Administrator',
      companyIds: [],
      branchIds: [],
      outletIds: [],
      departmentIds: [],
    };
    const prisma = {
      ...adminScopeMocks,
      userCompanyAccess: { findMany: jest.fn().mockResolvedValue([]) },
      userBranchAccess: { findMany: jest.fn().mockResolvedValue([]) },
      userOutletAccess: { findMany: jest.fn().mockResolvedValue([]) },
      company: { findMany: jest.fn().mockResolvedValue([{ id: 1 }]), findUnique: jest.fn().mockResolvedValue({ id: 1 }) },
      branch: { findMany: jest.fn().mockResolvedValue([{ id: 1, companyId: 1 }]), findUnique: jest.fn().mockResolvedValue({ id: 1, companyId: 1 }) },
      outlet: { findMany: jest.fn().mockResolvedValue([{ id: 1, branchId: 1 }, { id: 2, branchId: 1 }, { id: 3, branchId: 1 }]), findUnique: jest.fn().mockResolvedValue({ id: 1, branchId: 1 }) },
      currency: { findUnique: jest.fn().mockResolvedValue({ id: 1, code: 'USD', symbol: '$' }) },
      bankAccount: {
        findUnique: txMock.bankAccount.findUnique,
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: txMock.bankAccount.findMany,
      },
      cashDeposit: { findMany: jest.fn().mockResolvedValue(unsettledDeposits) },
      outletBankDeposit: { findMany: jest.fn().mockResolvedValue([createdBankDep]) },
      approvalInstance: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn(async (cb: (tx: typeof txMock) => Promise<unknown>) => cb(txMock)),
    } as unknown as PrismaService;

    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'USD', symbol: '$' }),
      convertToBase: jest.fn(async (amt: number | Decimal) => ({
        baseCurrency: 'USD',
        baseSymbol: '$',
        rate: new Decimal(1),
        baseAmount: new Decimal(amt),
      })),
    } as unknown as ExchangeRateResolverService;

    const glAccounting = {
      postJournalEntry,
      reverseBySource: jest.fn().mockResolvedValue([]),
      resolveGlAccount: jest.fn(),
    } as unknown as GlAccountingService;

    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as ApprovalsService,
      fxResolver,
      { allocateNextNumber: jest.fn().mockResolvedValue('BD-2026-0001') } as unknown as NumberSeriesGeneratorService,
      undefined,
      glAccounting,
    );

    // 1. listUnsettledCollections loads BOTH Submitted & Approved collections across outlets with matched Outlet Banks
    const unsettled = await service.listUnsettledCollections(adminUser, {});
    expect(unsettled).toHaveLength(2);
    expect(unsettled[0]).toMatchObject({
      docNo: 'CCD-2026-0001',
      sourceOutlet: 'Airport T2',
      outletBankAccountId: 11,
      outletBankAccountName: 'Airport T2 Outlet Bank',
      outletBankGlCode: '1041',
    });
    expect(unsettled[1]).toMatchObject({
      docNo: 'CCD-2026-0002',
      sourceOutlet: 'Hulhumale',
      outletBankAccountId: 12,
      outletBankAccountName: 'Hulhumale Outlet Bank',
      outletBankGlCode: '1042',
    });

    // 2. Blocks identical From Bank & To Bank
    (prisma.cashDeposit.findMany as jest.Mock).mockResolvedValueOnce([unsettledDeposits[0]]);
    await expect(
      service.createBankDeposit(adminUser, {
        docDate: '2026-12-15',
        companyId: 1,
        branchId: 1,
        outletId: 1,
        depositBankRefNo: 'REF-SAME',
        fromBankAccountId: 10,
        bankAccountId: 10,
        processFlowDecision: 'bank',
        cashDepositIds: [101],
      }),
    ).rejects.toThrow(/cannot be the same/i);

    // 3. Bank-to-Bank specific To Bank: Dr To Bank GL (401) / Cr From Bank GL (400)
    (prisma.cashDeposit.findMany as jest.Mock).mockResolvedValueOnce([unsettledDeposits[0]]);
    await service.createBankDeposit(adminUser, {
      docDate: '2026-12-15',
      companyId: 1,
      branchId: 1,
      outletId: 1,
      depositBankRefNo: 'REF-B2B',
      fromBankAccountId: 10,
      bankAccountId: 11,
      processFlowDecision: 'bank',
      cashDepositIds: [101],
    });
    expect(postJournalEntry).toHaveBeenCalledTimes(1);
    const b2bLines = postJournalEntry.mock.calls[0][0].lines;
    expect(b2bLines[0].glAccountId).toBe(401); // Dr Airport T2 Bank GL
    expect(b2bLines[0].debitAmount.toNumber()).toBe(400);
    expect(b2bLines[1].glAccountId).toBe(400); // Cr Corporate Common Bank GL
    expect(b2bLines[1].creditAmount.toNumber()).toBe(400);

    // 4. Outlet-Wise Auto Routing: routes Airport T2 ($400 -> GL 401) and Hulhumale ($600 -> GL 402), Cr From Bank (GL 400)
    postJournalEntry.mockClear();
    (prisma.cashDeposit.findMany as jest.Mock).mockResolvedValueOnce(unsettledDeposits);
    await service.createBankDeposit(adminUser, {
      docDate: '2026-12-15',
      companyId: 1,
      branchId: 1,
      outletId: 1,
      depositBankRefNo: 'REF-OUTLET-WISE',
      fromBankAccountId: 10,
      useOutletWiseBank: true,
      processFlowDecision: 'bank',
      cashDepositIds: [101, 102],
    });
    expect(postJournalEntry).toHaveBeenCalledTimes(1);
    const owLines = postJournalEntry.mock.calls[0][0].lines;
    expect(owLines).toHaveLength(4);
    expect(owLines[0]).toMatchObject({ glAccountId: 401, outletId: 2, bankAccountId: 11 });
    expect(owLines[0].debitAmount.toNumber()).toBe(400);
    expect(owLines[1]).toMatchObject({ glAccountId: 400, bankAccountId: 10 });
    expect(owLines[1].creditAmount.toNumber()).toBe(400);
    expect(owLines[2]).toMatchObject({ glAccountId: 402, outletId: 3, bankAccountId: 12 });
    expect(owLines[2].debitAmount.toNumber()).toBe(600);
    expect(owLines[3]).toMatchObject({ glAccountId: 400, bankAccountId: 10 });
    expect(owLines[3].creditAmount.toNumber()).toBe(600);
  });

  it('TC-CC-17: Cashier Payment & Cashier Settlement sum Balance in Hand across ALL companies for the cashier (not restricted to a single company)', async () => {
    const usd = { id: 1, code: 'USD', name: 'US Dollar', symbol: '$', isBase: true };
    const mvr = { id: 2, code: 'MVR', name: 'Maldivian Rufiyaa', symbol: 'Rf', isBase: false };

    const cashDepositFindMany = jest.fn().mockResolvedValue([
      // Collection under Company 1 (BFM): $500 USD
      {
        id: 101,
        companyId: 1,
        collectionDate: new Date('2026-12-15T00:00:00Z'),
        currencies: [{ currency: usd, amount: new Prisma.Decimal(500) }],
        denominations: [],
      },
      // Collection under Company 2 (SUB): $300 USD
      {
        id: 102,
        companyId: 2,
        collectionDate: new Date('2026-12-15T00:00:00Z'),
        currencies: [{ currency: usd, amount: new Prisma.Decimal(300) }],
        denominations: [],
      },
    ]);
    const cashierPaymentFindMany = jest.fn().mockResolvedValue([
      // Payment under Company 2 (SUB): $100 USD
      {
        id: 201,
        companyId: 2,
        paymentDate: new Date('2026-12-15T00:00:00Z'),
        floatAccountId: null,
        isReimbursed: false,
        currency: usd,
        amount: new Prisma.Decimal(100),
      },
    ]);
    const cashierSettlementFindMany = jest.fn().mockResolvedValue([]);
    const floatAccountFindMany = jest.fn().mockResolvedValue([
      // Float in Company 1 (BFM): $50 USD
      {
        id: 11,
        name: 'BFM Assistant Float',
        currencyId: 1,
        assignedEmployeeId: 2,
        baseLimit: new Prisma.Decimal(50),
        currentBalance: new Prisma.Decimal(50),
        currency: usd,
        outlet: { id: 1, branch: { id: 1, companyId: 1 } },
      },
      // Float in Company 2 (SUB): $75 USD
      {
        id: 12,
        name: 'SUB Assistant Float',
        currencyId: 1,
        assignedEmployeeId: 2,
        baseLimit: new Prisma.Decimal(75),
        currentBalance: new Prisma.Decimal(75),
        currency: usd,
        outlet: { id: 2, branch: { id: 2, companyId: 2 } },
      },
    ]);

    const receiptFindMany = jest.fn().mockResolvedValue([
      {
        id: 301,
        companyId: 1,
        receiptDate: new Date('2026-12-15T00:00:00Z'),
        lines: [{ currency: usd, receiptAmount: new Prisma.Decimal(1000), denominations: {} }],
      },
      {
        id: 302,
        companyId: 2,
        receiptDate: new Date('2026-12-15T00:00:00Z'),
        lines: [{ currency: usd, receiptAmount: new Prisma.Decimal(500), denominations: {} }],
      },
    ]);
    const mainPaymentFindMany = jest.fn().mockResolvedValue([
      {
        id: 401,
        companyId: 6,
        paymentDate: new Date('2026-12-15T00:00:00Z'),
        floatAccountId: null,
        isReimbursed: false,
        currency: usd,
        amount: new Prisma.Decimal(200),
      },
    ]);
    const mainSettlementFindMany = jest.fn().mockResolvedValue([]);

    const prisma = {
      ...makeScopeMocks(),
      outlet: {
        ...makeScopeMocks().outlet,
        findFirst: jest.fn().mockResolvedValue({ id: 1, branchId: 1 }),
      },
      employee: {
        findUnique: jest.fn(({ where }: { where: { id: number } }) =>
          Promise.resolve(
            where.id === 3
              ? { id: 3, name: 'Main Cashier', empNo: 'EMP-03', glAccountId: 102 }
              : { id: 2, name: 'Assistant Cashier', empNo: 'EMP-02', glAccountId: 101 },
          ),
        ),
      },
      user: { findMany: jest.fn().mockResolvedValue([{ id: 6 }]) },
      currency: { findMany: jest.fn().mockResolvedValue([usd, mvr]) },
      floatAccount: { findMany: floatAccountFindMany },
      cashierSettlement: { findMany: cashierSettlementFindMany },
      cashDeposit: { findMany: cashDepositFindMany },
      cashierPayment: { findMany: cashierPaymentFindMany },
      mainCashierSettlement: { findMany: mainSettlementFindMany },
      cashCollectionReceipt: { findMany: receiptFindMany },
      mainCashierPayment: { findMany: mainPaymentFindMany },
    } as unknown as PrismaService;

    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({
        code: 'USD',
        symbol: '$',
        operationalCurrency: 'MVR',
        operationalSymbol: 'Rf',
      }),
      convertToBase: jest.fn(async (amt: Decimal) => ({ rate: new Decimal(1), baseAmount: amt })),
      resolveRate: jest.fn().mockResolvedValue(new Decimal('15.42')),
    } as unknown as ExchangeRateResolverService;

    const getAccountBalance = jest.fn().mockResolvedValue({
      glAccountId: 101,
      code: 'ASAC-01',
      name: 'Assistant Cashier Cash',
      netBalance: 825,
      netBalanceBase: 825,
    });
    const glAccounting = {
      resolveGlAccount: jest.fn().mockResolvedValue({
        id: 101,
        code: 'ASAC-01',
        name: 'Assistant Cashier Cash',
        allowNegativeBalance: false,
      }),
      getAccountBalance,
    } as unknown as GlAccountingService;

    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as ApprovalsService,
      fxResolver,
      {} as NumberSeriesGeneratorService,
      undefined,
      glAccounting,
    );

    // 1. Assistant Cashier Settlement auto-load opened under Company 6 (Head Office) MUST NOT filter by companyId=6
    const assistSet = await service.getSettlementAutoLoad(outletCashier, {
      companyId: 6,
      fromCashierId: 2,
      fromDate: '2026-12-15',
      toDate: '2026-12-15',
      cashierLevel: 'Assistant Cashier',
    });
    // Ensure Prisma queries omitted single-company filter
    expect(cashDepositFindMany.mock.calls[0][0].where.companyId).toBeUndefined();
    expect(cashierPaymentFindMany.mock.calls[0][0].where.companyId).toBeUndefined();
    expect(cashierSettlementFindMany.mock.calls[0][0].where.companyId).toBeUndefined();
    const assistUsd = assistSet.rows.find((r) => r.currency === 'USD');
    // Floats ($50 + $75 = $125 opening) + Collections ($500 + $300 = $800) - CashOut ($100) = $825 closing
    expect(assistUsd).toEqual(
      expect.objectContaining({
        currency: 'USD',
        openingBalance: 125,
        collection: 800,
        cashOut: 100,
        closingBalance: 825,
      }),
    );

    // 2. Assistant Cashier Balance in Hand (for Cashier Payment) opened under Company 6 MUST return $825 and cross-company GL balance
    const assistBal = await service.getBalanceInHand(outletCashier, {
      currency: 'USD',
      companyId: 6,
      cashierId: 2,
      cashierName: 'Assistant Cashier',
      cashierLevel: 'Assistant Cashier',
    });
    expect(assistBal.balanceInHand).toBe(825);
    expect(assistBal.glAccount?.glBalanceInCurrency).toBe(825);
    // GL balance query MUST NOT restrict by single companyId
    expect(getAccountBalance).toHaveBeenCalledWith(
      expect.objectContaining({ glAccountId: 101, currencyCode: 'USD' }),
    );
    expect(getAccountBalance.mock.calls[0][0].companyId).toBeUndefined();

    // 3. Main Cashier Settlement auto-load opened under Company 6 MUST sum all companies ($1000 + $500 - $200 = $1300)
    floatAccountFindMany.mockResolvedValueOnce([]);
    const mainSet = await service.getSettlementAutoLoad(outletCashier, {
      companyId: 6,
      fromCashierId: 3,
      fromCashier: 'Main Cashier',
      fromDate: '2026-12-15',
      toDate: '2026-12-15',
      cashierLevel: 'Main Cashier',
    });
    expect(receiptFindMany.mock.calls[0][0].where.companyId).toBeUndefined();
    expect(mainPaymentFindMany.mock.calls[0][0].where.companyId).toBeUndefined();
    expect(mainSettlementFindMany.mock.calls[0][0].where.companyId).toBeUndefined();
    const mainUsd = mainSet.rows.find((r) => r.currency === 'USD');
    expect(mainUsd).toEqual(
      expect.objectContaining({
        currency: 'USD',
        openingBalance: 0,
        collection: 1500,
        cashOut: 200,
        closingBalance: 1300,
      }),
    );
  });

  it('TC-CC-18: Pending / Unapproved transactions NEVER post to Journal or General Ledger (Deposit, Payments, Settlements, Receipt, Bank Deposit, Payout Reimbursement)', async () => {
    const usdCur = { id: 1, code: 'USD', name: 'US Dollar', symbol: '$' };
    const postJournalEntry = jest.fn().mockResolvedValue({ entry: { id: 1, entryNo: 'JE-1' }, lines: [] });
    const resolveGlAccount = jest.fn().mockResolvedValue({ id: 10, code: 'ASAC', name: 'Cash' });
    const pendingApproval = {
      initiateApproval: jest.fn().mockResolvedValue({
        triggered: true,
        autoApproved: false,
        instance: { id: 999, docNo: 'DOC', status: 'Pending', currentStageOrder: 1, totalStages: 1, templateId: 1, triggerSummary: 'Requires Approval' },
        templateName: 'Approval Policy',
        totalStages: 1,
        triggerSummary: 'Requires Approval',
      }),
    } as unknown as ApprovalsService;

    const bankReconCreate = jest.fn();
    const cashierPaymentUpdateMany = jest.fn().mockResolvedValue({ count: 1 });
    const settlementUpdate = jest.fn().mockResolvedValue({ id: 30, status: 'Pending Approval' });
    const receiptUpdate = jest.fn().mockResolvedValue({ id: 40, postedStatus: 'Pending Approval' });
    const reimbUpdate = jest.fn().mockResolvedValue({ id: 70, status: 'Pending Approval' });

    const depRecord = {
      id: 10,
      docNo: 'CCD-2026-9010',
      docDate: new Date('2026-12-15T00:00:00Z'),
      collectionDate: new Date('2026-12-15T00:00:00Z'),
      collectionTime: '10:00 AM',
      companyId: 1,
      branchId: 1,
      outletId: 1,
      fromOutletId: 1,
      cashierId: 2,
      cashCollectorId: 3,
      paymentTypeId: 1,
      envelopeNo: 'ENV-PEND-1',
      collectionMode: 'manual',
      baseCurrencyCode: 'USD',
      totalSubmittedBase: new Prisma.Decimal(500),
      totalBaseAmount: new Prisma.Decimal(500),
      totalDifferenceBase: new Prisma.Decimal(0),
      status: 'Submitted',
      remark: '',
      company: { name: 'BFM' },
      branch: { name: 'HO' },
      outlet: { id: 1, name: 'Outlet 1' },
      fromOutlet: { id: 1, name: 'Outlet 1' },
      cashier: { id: 2, name: 'Assistant Cashier', empNo: 'AC-1' },
      cashCollector: { id: 3, name: 'Outlet Cashier', empNo: 'OC-1' },
      paymentType: { id: 1, name: 'Cash', glAccountId: null },
      currencies: [{ id: 1, currency: usdCur, submittedAmount: new Prisma.Decimal(500), amount: new Prisma.Decimal(500), difference: new Prisma.Decimal(0), exRate: new Prisma.Decimal(1), baseAmount: new Prisma.Decimal(500) }],
      denominations: [],
    };

    const txMock = {
      cashDeposit: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue(depRecord),
        update: jest.fn().mockResolvedValue(depRecord),
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      cashDepositCurrency: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
      cashierPayment: {
        findUnique: jest.fn(({ where }: { where: { id?: number } }) =>
          where.id === 20
            ? Promise.resolve({
              id: 20,
              docNo: 'CPAY-2026-9020',
              paymentVoucherNo: 'PV-9020',
              paymentDate: new Date('2026-12-15T00:00:00Z'),
              companyId: 1,
              branchId: 1,
              outletId: 1,
              toOutletId: 1,
              cashierId: 2,
              cashierName: 'Assistant Cashier',
              floatAccountId: null,
              floatAccountName: 'Primary Float',
              cashAdvanceType: 'Gen Purchase',
              amount: new Prisma.Decimal(100),
              isReimbursed: false,
              narration: '',
              currency: usdCur,
            })
            : Promise.resolve(null),
        ),
        create: jest.fn().mockResolvedValue({
          id: 20,
          docNo: 'CPAY-2026-9020',
          docDate: new Date('2026-12-15T00:00:00Z'),
          paymentVoucherNo: 'PV-9020',
          paymentDate: new Date('2026-12-15T00:00:00Z'),
          companyId: 1,
          branchId: 1,
          outletId: 1,
          toOutletId: 1,
          cashierId: 2,
          cashierName: 'Assistant Cashier',
          cashierLevel: 'Assistant Cashier',
          payeeType: 'Vendor',
          vendorName: 'Supplier A',
          cashAdvanceType: 'Gen Purchase',
          departmentName: 'Ops',
          requesterName: 'Assistant Cashier',
          floatAccountName: 'Primary Float',
          amount: new Prisma.Decimal(100),
          totalBalanceInHand: new Prisma.Decimal(400),
          approvalStatus: 'Submitted',
          approvedByName: 'Pending Checker Audit',
          receiptNumber: 'RCT-1',
          narration: '',
          denominations: {},
          company: { name: 'BFM' },
          branch: { name: 'HO' },
          outlet: { name: 'Outlet 1' },
          currency: usdCur,
        }),
        update: jest.fn(),
        updateMany: cashierPaymentUpdateMany,
      },
      mainCashierPayment: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({
          id: 25,
          docNo: 'MPAY-2026-9025',
          docDate: new Date('2026-12-15T00:00:00Z'),
          paymentVoucherNo: 'MPV-9025',
          paymentDate: new Date('2026-12-15T00:00:00Z'),
          companyId: 1,
          branchId: 1,
          outletId: 1,
          toOutletId: 1,
          cashierId: 3,
          cashierName: 'Main Cashier',
          vendorName: 'Supplier B',
          cashAdvanceType: 'Gen Purchase',
          departmentName: 'Treasury',
          approvalStatus: 'Submitted',
        }),
        update: jest.fn(),
      },
      cashierSettlement: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({
          id: 30,
          docNo: 'CST-2026-9030',
          docDate: new Date('2026-12-15T00:00:00Z'),
          status: 'Pending Acceptance',
        }),
        update: settlementUpdate,
      },
      cashierSettlementLine: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
      cashCollectionReceipt: {
        findUnique: jest.fn().mockResolvedValue(null),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn().mockResolvedValue({
          id: 40,
          docNo: 'REC-2026-9040',
          receiptVoucherNo: 'RV-9040',
          receiptDate: new Date('2026-12-15T00:00:00Z'),
          postedStatus: 'Posted to General Ledger',
        }),
        update: receiptUpdate,
      },
      cashCollectionReceiptLine: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
      mainCashierSettlement: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({
          id: 50,
          docNo: 'MSET-2026-9050',
          docDate: new Date('2026-12-15T00:00:00Z'),
          status: 'Submitted',
        }),
        update: jest.fn(),
      },
      mainCashierSettlementLine: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
      bankAccount: {
        findUnique: jest.fn().mockResolvedValue({ id: 10, name: 'BML Main', glAccountId: 401, outletId: null, isActive: true }),
      },
      outletBankDeposit: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({
          id: 60,
          docNo: 'BD-2026-9060',
          depositDate: new Date('2026-12-15T00:00:00Z'),
          depositBankRefNo: 'REF-9060',
          settledAmount: new Prisma.Decimal(400),
          status: 'Completed Deposit',
        }),
        update: jest.fn().mockResolvedValue({ id: 60, status: 'Pending Approval' }),
      },
      outletBankDepositItem: { createMany: jest.fn().mockResolvedValue({ count: 0 }) },
      bankReconciliation: { create: bankReconCreate },
      cashierPayoutReimbursement: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({
          id: 70,
          docNo: 'PRD-2026-9070',
          docDate: new Date('2026-12-15T00:00:00Z'),
          status: 'Completed',
        }),
        update: reimbUpdate,
      },
      cashierPayoutReimbursementItem: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
      floatAccount: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null) },
      employee: { findUnique: jest.fn().mockResolvedValue({ id: 2, glAccountId: 101 }), findFirst: jest.fn().mockResolvedValue({ id: 3 }) },
      outlet: { findUnique: jest.fn().mockResolvedValue({ id: 1, glAccountId: 301 }) },
    };

    const prisma = {
      ...makeScopeMocks(),
      outlet: {
        ...makeScopeMocks().outlet,
        findFirst: jest.fn().mockResolvedValue({ id: 1, branchId: 1 }),
      },
      employee: {
        findUnique: jest.fn(({ where }: { where: { id: number } }) =>
          Promise.resolve({ id: where.id, name: `Emp ${where.id}`, empNo: `E-${where.id}`, glAccountId: 101 }),
        ),
        findFirst: jest.fn().mockResolvedValue({ id: 3, name: 'Main Cashier' }),
      },
      paymentType: { findUnique: jest.fn().mockResolvedValue({ id: 1, name: 'Cash', glAccountId: null }) },
      currency: { findUnique: jest.fn().mockResolvedValue(usdCur) },
      cashDeposit: { findUnique: jest.fn().mockResolvedValue(depRecord) },
      mainCashierPayment: { findMany: jest.fn().mockResolvedValue([]) },
      cashierSettlement: { findMany: jest.fn().mockResolvedValue([]) },
      cashCollectionReceipt: { findMany: jest.fn().mockResolvedValue([]) },
      mainCashierSettlement: { findMany: jest.fn().mockResolvedValue([]) },
      outletBankDeposit: { findMany: jest.fn().mockResolvedValue([]) },
      cashierPayoutReimbursement: { findMany: jest.fn().mockResolvedValue([]) },
      documentAttachment: { findMany: jest.fn().mockResolvedValue([]) },
      auditLog: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn(async (cb: (tx: typeof txMock) => Promise<unknown>) => cb(txMock)),
    } as unknown as PrismaService;

    const fxResolver = {
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'USD', symbol: '$', operationalCurrency: 'MVR', operationalSymbol: 'Rf' }),
      resolveRate: jest.fn().mockResolvedValue(new Decimal(1)),
      convertToBase: jest.fn(async (amt: number | Decimal) => ({
        baseCurrency: 'USD',
        baseSymbol: '$',
        rate: new Decimal(1),
        baseAmount: new Decimal(amt),
      })),
    } as unknown as ExchangeRateResolverService;

    const glAccounting = {
      postJournalEntry,
      reverseBySource: jest.fn().mockResolvedValue([]),
      resolveGlAccount,
      getAccountBalance: jest.fn().mockResolvedValue({ netBalance: 500, netBalanceBase: 500 }),
    } as unknown as GlAccountingService;

    const service = new CashDepositService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      pendingApproval,
      fxResolver,
      { allocateNextNumber: jest.fn().mockResolvedValue('DOC-9001') } as unknown as NumberSeriesGeneratorService,
      undefined,
      glAccounting,
    );

    jest.spyOn(service, 'getBalanceInHand').mockResolvedValue({
      balanceInHand: 500,
      currency: 'USD',
      rows: [{ currency: 'USD', closingBalance: 500 }],
    } as any);

    // 1. Pending Outlet Cash Collection -> ZERO GL
    await service.createDeposit(outletCashier, {
      docDate: '2026-12-15',
      collectionMode: 'manual',
      companyId: 1,
      branchId: 1,
      outletId: 1,
      cashierId: 2,
      cashCollectorId: 3,
      paymentTypeId: 1,
      envelopeNo: 'ENV-PEND-1',
      status: 'Submitted',
      currencies: [{ currency: 'USD', amount: 500 }],
    });

    // 2. Pending Assistant Cashier Payment -> ZERO GL
    await service.createCashierPayment(outletCashier, {
      docDate: '2026-12-15',
      companyId: 1,
      branchId: 1,
      outletId: 1,
      cashierId: 2,
      cashierName: 'Assistant Cashier',
      vendor: 'Supplier A',
      cashAdvanceType: 'Gen Purchase',
      transactionCurrency: 'USD',
      amount: 100,
      approvalStatus: 'Submitted',
    });

    // 3. Pending Main Cashier Payment -> ZERO GL
    await service.saveMainCashierPayment(outletCashier, {
      docDate: '2026-12-15',
      companyId: 1,
      branchId: 1,
      outletId: 1,
      vendor: 'Supplier B',
      cashAdvanceType: 'Gen Purchase',
      transactionCurrency: 'USD',
      amount: 100,
      approvalStatus: 'Submitted',
    });

    // 4. Pending Cashier Settlement -> status 'Pending Approval' & ZERO GL
    await service.createSettlement(outletCashier, {
      docDate: '2026-12-15',
      fromDate: '2026-12-15',
      toDate: '2026-12-15',
      companyId: 1,
      branchId: 1,
      outletId: 1,
      fromCashierId: 2,
      fromCashier: 'Assistant Cashier',
      toCashierId: 3,
      toCashier: 'Main Cashier',
      lines: [{ currency: 'USD', openingBalance: 0, collection: 500, cashOut: 0, transferAmount: 300 }],
    });
    expect(settlementUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'Pending Approval' }) }),
    );

    // 5. Pending Main Cash Collection Receipt -> postedStatus 'Pending Approval' & ZERO GL
    await service.createReceipt(outletCashier, {
      docDate: '2026-12-15',
      companyId: 1,
      branchId: 1,
      outletId: 1,
      receivedFrom: 'Assistant Cashier',
      lines: [{ currency: 'USD', settlementAmount: 300, receiptAmount: 300 }],
    });
    expect(receiptUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ postedStatus: 'Pending Approval' }) }),
    );

    // 6. Pending Main Cashier Settlement -> ZERO GL
    await service.saveMainCashierSettlement(outletCashier, {
      docDate: '2026-12-15',
      fromDate: '2026-12-15',
      toDate: '2026-12-15',
      companyId: 1,
      branchId: 1,
      outletId: 1,
      fromCashierId: 3,
      fromCashier: 'Main Cashier',
      toBank: 'BML Main',
      rows: [{ currency: 'USD', openingBalance: 0, collection: 300, cashOut: 0, transferAmount: 200 }],
    });

    // 7. Pending Outlet Bank Deposit -> ZERO GL & NO BankReconciliation
    await service.createBankDeposit(outletCashier, {
      docDate: '2026-12-15',
      companyId: 1,
      branchId: 1,
      outletId: 1,
      depositBankRefNo: 'REF-9060',
      bankAccountId: 10,
      processFlowDecision: 'bank',
      totalCollectionAmount: 400,
    });
    expect(bankReconCreate).not.toHaveBeenCalled();

    // 8. Pending Payout Reimbursement -> status 'Pending Approval', child NOT marked reimbursed & ZERO GL
    await service.createPayoutReimbursement(outletCashier, {
      docDate: '2026-12-15',
      fromDate: '2026-12-15',
      toDate: '2026-12-15',
      companyId: 1,
      branchId: 1,
      bankAccountName: 'BML Main',
      items: [{ sourceTable: 'cashier_payment', sourcePaymentId: 20, settleAmount: 100 }],
    });
    expect(reimbUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'Pending Approval' }) }),
    );
    expect(cashierPaymentUpdateMany).not.toHaveBeenCalled();

    // GRAND INVARIANT: Across all 8 pending/unapproved transactions, ZERO journal entries were posted!
    expect(postJournalEntry).not.toHaveBeenCalled();
  });
});
