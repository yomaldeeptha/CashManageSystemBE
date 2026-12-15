import { BadRequestException } from '@nestjs/common';
import Decimal from 'decimal.js';
import { Prisma } from '@prisma/client';
import { GlAccountingService, GL_MAPPING_KEYS } from './gl-accounting.service';
import { PrismaService } from '../../database/prisma.service';
import { ExchangeRateResolverService } from './exchange-rate-resolver.service';
import { NumberSeriesGeneratorService } from './number-series-generator.service';

describe('GlAccountingService (Standard Double-Entry Accounting Engine)', () => {
  const makeFx = () =>
    ({
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'MVR', symbol: 'Rf' }),
      convertToBase: jest.fn(async (amount: Decimal | number, cur: string) => {
        const amt = new Decimal(amount);
        const rate = cur.toUpperCase() === 'USD' ? new Decimal('15.41') : new Decimal('1');
        return {
          baseCurrency: 'MVR',
          baseSymbol: 'Rf',
          rate,
          baseAmount: amt.times(rate).toDecimalPlaces(2),
        };
      }),
    }) as unknown as ExchangeRateResolverService;

  const makeNumberSeries = () =>
    ({
      allocateNextNumber: jest.fn().mockResolvedValue('GLJ-2026-0001'),
    }) as unknown as NumberSeriesGeneratorService;

  const asacAccount = {
    id: 1,
    code: 'ASAC',
    name: 'Assistant Cashier Cash A/C',
    category: 'Asset',
    normalBalance: 'Debit',
    isCashBank: true,
    allowNegativeBalance: false,
    isActive: true,
  };

  const clearingAccount = {
    id: 3,
    code: '1005',
    name: 'Outlet Cash Sales Clearing',
    category: 'Clearing',
    normalBalance: 'Credit',
    isCashBank: false,
    allowNegativeBalance: true,
    isActive: true,
  };

  const advanceAccount = {
    id: 8,
    code: '1210',
    name: 'Cashier Payout & Advance Clearing',
    category: 'Asset',
    normalBalance: 'Debit',
    isCashBank: false,
    allowNegativeBalance: true,
    isActive: true,
  };

  it('resolves GL Account using strict priority: explicit ID -> company mapping -> system default -> code fallback', async () => {
    const prisma = {
      glAccount: {
        findUnique: jest.fn().mockResolvedValue(asacAccount),
        findFirst: jest.fn().mockResolvedValue(clearingAccount),
      },
      glAccountMapping: {
        findFirst: jest
          .fn()
          .mockResolvedValueOnce({ id: 10, companyId: 1, mappingKey: GL_MAPPING_KEYS.ASSISTANT_CASHIER_CASH, glAccount: asacAccount })
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({ id: 11, companyId: null, mappingKey: GL_MAPPING_KEYS.OUTLET_CASH_CLEARING, glAccount: clearingAccount }),
      },
    } as unknown as PrismaService;

    const service = new GlAccountingService(prisma, makeFx(), makeNumberSeries());

    // 1. Explicit glAccountId takes top priority
    const explicit = await service.resolveGlAccount({ companyId: 1, explicitGlAccountId: 1, mappingKey: GL_MAPPING_KEYS.OUTLET_CASH_CLEARING });
    expect(explicit.code).toBe('ASAC');

    // 2. Company-specific mapping beats default mapping
    const byCompany = await service.resolveGlAccount({ companyId: 1, mappingKey: GL_MAPPING_KEYS.ASSISTANT_CASHIER_CASH });
    expect(byCompany.code).toBe('ASAC');

    // 3. Falls back to System Default mapping when no company override exists
    const byDefault = await service.resolveGlAccount({ companyId: 2, mappingKey: GL_MAPPING_KEYS.OUTLET_CASH_CLEARING });
    expect(byDefault.code).toBe('1005');
  });

  it('rejects unbalanced journal entries, negative line amounts, dual-sided lines, and <2 lines', async () => {
    const prisma = {
      glAccount: {
        findUnique: jest.fn(({ where }: { where: { id: number } }) =>
          Promise.resolve(where.id === 1 ? asacAccount : clearingAccount),
        ),
      },
      glJournalEntry: { create: jest.fn() },
      glJournalLine: { createMany: jest.fn(), aggregate: jest.fn().mockResolvedValue({ _sum: { debitAmount: 0, creditAmount: 0, debitBase: 0, creditBase: 0 }, _count: { id: 0 } }) },
    } as unknown as PrismaService;

    const service = new GlAccountingService(prisma, makeFx(), makeNumberSeries());

    // Unbalanced Dr 1000 vs Cr 900 -> must fail
    await expect(
      service.postJournalEntry({
        postingDate: '2026-12-09',
        companyId: 1,
        sourceEntityType: 'cash_deposit',
        sourceEntityId: 1,
        sourceDocNo: 'CCD-0001',
        lines: [
          { glAccountId: 1, currencyCode: 'MVR', debitAmount: 1000 },
          { glAccountId: 3, currencyCode: 'MVR', creditAmount: 900 },
        ],
      }),
    ).rejects.toThrow(BadRequestException);

    // Negative debit -> must fail
    await expect(
      service.postJournalEntry({
        postingDate: '2026-12-09',
        companyId: 1,
        sourceEntityType: 'cash_deposit',
        sourceEntityId: 1,
        sourceDocNo: 'CCD-0001',
        lines: [
          { glAccountId: 1, currencyCode: 'MVR', debitAmount: -50 },
          { glAccountId: 3, currencyCode: 'MVR', creditAmount: 50 },
        ],
      }),
    ).rejects.toThrow(BadRequestException);

    // Both Debit & Credit on single line -> must fail
    await expect(
      service.postJournalEntry({
        postingDate: '2026-12-09',
        companyId: 1,
        sourceEntityType: 'cash_deposit',
        sourceEntityId: 1,
        sourceDocNo: 'CCD-0001',
        lines: [
          { glAccountId: 1, currencyCode: 'MVR', debitAmount: 100, creditAmount: 100 },
          { glAccountId: 3, currencyCode: 'MVR', creditAmount: 100 },
        ],
      }),
    ).rejects.toThrow(BadRequestException);

    // Fewer than 2 lines -> must fail
    await expect(
      service.postJournalEntry({
        postingDate: '2026-12-09',
        companyId: 1,
        sourceEntityType: 'cash_deposit',
        sourceEntityId: 1,
        sourceDocNo: 'CCD-0001',
        lines: [{ glAccountId: 1, currencyCode: 'MVR', debitAmount: 100 }],
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('posts balanced multi-currency double-entry journals (MVR + USD @ 15.41)', async () => {
    const createEntry = jest.fn().mockResolvedValue({ id: 50, entryNo: 'GLJ-2026-0001' });
    const createLines = jest.fn().mockResolvedValue({ count: 4 });

    const prisma = {
      glAccount: {
        findUnique: jest.fn(({ where }: { where: { id: number } }) =>
          Promise.resolve(where.id === 1 ? asacAccount : clearingAccount),
        ),
      },
      glJournalEntry: { findUnique: jest.fn().mockResolvedValue(null), create: createEntry },
      glJournalLine: { createMany: createLines },
    } as unknown as PrismaService;

    const service = new GlAccountingService(prisma, makeFx(), makeNumberSeries());
    const result = await service.postJournalEntry({
      postingDate: '2026-12-09',
      companyId: 1,
      branchId: 1,
      outletId: 1,
      sourceEntityType: 'cash_deposit',
      sourceEntityId: 12,
      sourceDocNo: 'CCD-2026-0012',
      memo: 'Multi-currency collection',
      lines: [
        { glAccountId: 1, currencyCode: 'MVR', debitAmount: 5000 },
        { glAccountId: 3, currencyCode: 'MVR', creditAmount: 5000 },
        { glAccountId: 1, currencyCode: 'USD', debitAmount: 100 }, // 1541.00 MVR
        { glAccountId: 3, currencyCode: 'USD', creditAmount: 100 }, // 1541.00 MVR
      ],
    });

    expect(result?.entry).toEqual(
      expect.objectContaining({
        id: 50,
        entryNo: 'GLJ-2026-0001',
      }),
    );
    expect(result?.lines).toHaveLength(4);
    const drTotal = result!.lines.filter((l) => l.type.includes('Debit')).reduce((s, l) => s + l.baseAmount, 0);
    const crTotal = result!.lines.filter((l) => l.type.includes('Credit')).reduce((s, l) => s + l.baseAmount, 0);
    expect(drTotal).toBe(6541);
    expect(crTotal).toBe(6541);
    expect(createEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          totalDebitBase: new Prisma.Decimal(6541),
          totalCreditBase: new Prisma.Decimal(6541),
          status: 'Posted',
        }),
      }),
    );
    expect(createLines).toHaveBeenCalledTimes(1);
  });

  it('enforces non-negative Cash/Bank GL balance and blocks overdraft credits', async () => {
    const prisma = {
      glAccount: {
        findUnique: jest.fn(({ where }: { where: { id: number } }) => {
          if (where.id === 1) return Promise.resolve(asacAccount);
          if (where.id === 8) return Promise.resolve(advanceAccount);
          return Promise.resolve(clearingAccount);
        }),
      },
      glJournalEntry: { findUnique: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({ id: 51, entryNo: 'GLJ-2026-0002' }) },
      glJournalLine: {
        createMany: jest.fn().mockResolvedValue({ count: 2 }),
        // Existing ASAC MVR balance: Debit 1000 - Credit 200 = 800 MVR available
        aggregate: jest.fn().mockResolvedValue({
          _sum: {
            debitAmount: new Prisma.Decimal(1000),
            creditAmount: new Prisma.Decimal(200),
            debitBase: new Prisma.Decimal(1000),
            creditBase: new Prisma.Decimal(200),
          },
          _count: { id: 2 },
        }),
      },
    } as unknown as PrismaService;

    const service = new GlAccountingService(prisma, makeFx(), makeNumberSeries());

    // Attempting to disburse 950 MVR when ASAC only holds 800 MVR -> MUST THROW
    await expect(
      service.postJournalEntry({
        postingDate: '2026-12-09',
        companyId: 1,
        sourceEntityType: 'cashier_payment',
        sourceEntityId: 5,
        sourceDocNo: 'CPAY-0005',
        enforceCashGlBalance: true,
        lines: [
          { glAccountId: 8, currencyCode: 'MVR', debitAmount: 950 },
          { glAccountId: 1, currencyCode: 'MVR', creditAmount: 950 },
        ],
      }),
    ).rejects.toThrow(BadRequestException);

    // Disbursing 800 MVR (exact available GL balance) -> MUST SUCCEED
    const ok = await service.postJournalEntry({
      postingDate: '2026-12-09',
      companyId: 1,
      sourceEntityType: 'cashier_payment',
      sourceEntityId: 6,
      sourceDocNo: 'CPAY-0006',
      enforceCashGlBalance: true,
      lines: [
        { glAccountId: 8, currencyCode: 'MVR', debitAmount: 800 },
        { glAccountId: 1, currencyCode: 'MVR', creditAmount: 800 },
      ],
    });
    expect(ok?.entry.entryNo).toBe('GLJ-2026-0002');
    expect(ok?.lines).toHaveLength(2);
    expect(ok?.lines[0].baseAmount).toBe(800);
    expect(ok?.lines[1].baseAmount).toBe(800);
  });

  it('reverses posted journal entries with exact opposite Dr/Cr lines and marks originals Reversed', async () => {
    const createdRevEntry = { id: 77, entryNo: 'GLJ-2026-0002' };
    const createEntry = jest.fn().mockResolvedValue(createdRevEntry);
    const createLines = jest.fn().mockResolvedValue({ count: 2 });
    const updateOriginal = jest.fn().mockResolvedValue({ id: 50, status: 'Reversed', reversedByEntryId: 77 });

    const prisma = {
      glJournalEntry: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 50,
            entryNo: 'GLJ-2026-0001',
            companyId: 1,
            branchId: 1,
            outletId: 1,
            sourceEntityType: 'cashier_payment',
            sourceEntityId: 6,
            sourceDocNo: 'CPAY-0006',
            baseCurrencyCode: 'MVR',
            totalDebitBase: new Prisma.Decimal(800),
            totalCreditBase: new Prisma.Decimal(800),
            status: 'Posted',
            lines: [
              {
                lineNo: 1,
                glAccountId: 8,
                currencyCode: 'MVR',
                exRate: new Prisma.Decimal(1),
                debitAmount: new Prisma.Decimal(800),
                creditAmount: new Prisma.Decimal(0),
                debitBase: new Prisma.Decimal(800),
                creditBase: new Prisma.Decimal(0),
                cashierId: 2,
                floatAccountId: 1,
                bankAccountId: null,
                description: 'Payout advance',
              },
              {
                lineNo: 2,
                glAccountId: 1,
                currencyCode: 'MVR',
                exRate: new Prisma.Decimal(1),
                debitAmount: new Prisma.Decimal(0),
                creditAmount: new Prisma.Decimal(800),
                debitBase: new Prisma.Decimal(0),
                creditBase: new Prisma.Decimal(800),
                cashierId: 2,
                floatAccountId: 1,
                bankAccountId: null,
                description: 'Cash disbursed',
              },
            ],
          },
        ]),
        create: createEntry,
        update: updateOriginal,
      },
      glJournalLine: { createMany: createLines },
    } as unknown as PrismaService;

    const service = new GlAccountingService(prisma, makeFx(), makeNumberSeries());
    const revIds = await service.reverseBySource({
      sourceEntityType: 'cashier_payment',
      sourceEntityId: 6,
      reason: 'Rejected by Finance Manager',
      userId: 1,
    });

    expect(revIds).toEqual([77]);
    expect(updateOriginal).toHaveBeenCalledWith({
      where: { id: 50 },
      data: expect.objectContaining({ status: 'Reversed', reversedByEntryId: 77 }),
    });
    const insertedLines = createLines.mock.calls[0][0].data;
    // Original Dr 800 on GL#8 becomes Cr 800 on GL#8; Original Cr 800 on GL#1 becomes Dr 800 on GL#1
    expect(insertedLines[0].glAccountId).toBe(8);
    expect(Number(insertedLines[0].debitAmount)).toBe(0);
    expect(Number(insertedLines[0].creditAmount)).toBe(800);
    expect(insertedLines[1].glAccountId).toBe(1);
    expect(Number(insertedLines[1].debitAmount)).toBe(800);
    expect(Number(insertedLines[1].creditAmount)).toBe(0);
  });

  it('computes balanced Trial Balance across Debit-normal and Credit-normal accounts with currency breakdown', async () => {
    const prisma = {
      glAccount: {
        findMany: jest.fn().mockResolvedValue([asacAccount, clearingAccount, advanceAccount]),
      },
      glJournalLine: {
        findMany: jest.fn().mockResolvedValue([
          // Collection: Dr ASAC 5000 MVR / Cr 1005 5000 MVR
          { glAccountId: 1, currencyCode: 'MVR', debitAmount: new Prisma.Decimal(5000), creditAmount: new Prisma.Decimal(0), debitBase: new Prisma.Decimal(5000), creditBase: new Prisma.Decimal(0) },
          { glAccountId: 3, currencyCode: 'MVR', debitAmount: new Prisma.Decimal(0), creditAmount: new Prisma.Decimal(5000), debitBase: new Prisma.Decimal(0), creditBase: new Prisma.Decimal(5000) },
          // Payment: Dr 1210 100 USD (1541 MVR) / Cr ASAC 100 USD (1541 MVR)
          { glAccountId: 8, currencyCode: 'USD', debitAmount: new Prisma.Decimal(100), creditAmount: new Prisma.Decimal(0), debitBase: new Prisma.Decimal(1541), creditBase: new Prisma.Decimal(0) },
          { glAccountId: 1, currencyCode: 'USD', debitAmount: new Prisma.Decimal(0), creditAmount: new Prisma.Decimal(100), debitBase: new Prisma.Decimal(0), creditBase: new Prisma.Decimal(1541) },
        ]),
      },
    } as unknown as PrismaService;

    const service = new GlAccountingService(prisma, makeFx(), makeNumberSeries());
    const tb = await service.getTrialBalance({ companyId: 1 });

    expect(tb.isBalanced).toBe(true);
    expect(tb.differenceBase).toBe(0);
    expect(tb.totalDebitBase).toBe(6541);
    expect(tb.totalCreditBase).toBe(6541);

    const asacRow = tb.accounts.find((a) => a.code === 'ASAC');
    expect(asacRow?.netBalanceBase).toBe(3459); // 5000 - 1541
    const clearingRow = tb.accounts.find((a) => a.code === '1005');
    expect(clearingRow?.netBalanceBase).toBe(5000); // Credit-normal: Cr 5000 - Dr 0 = +5000
  });

  it('enforces idempotency via sourceEventKey and replays existing journal without duplicating', async () => {
    const existingEntry = {
      id: 88,
      entryNo: 'GLJ-2026-0088',
      lines: [
        {
          glAccountId: 1,
          currencyCode: 'MVR',
          debitAmount: new Prisma.Decimal(500),
          creditAmount: new Prisma.Decimal(0),
          debitBase: new Prisma.Decimal(500),
          creditBase: new Prisma.Decimal(0),
          glAccount: asacAccount,
        },
        {
          glAccountId: 3,
          currencyCode: 'MVR',
          debitAmount: new Prisma.Decimal(0),
          creditAmount: new Prisma.Decimal(500),
          debitBase: new Prisma.Decimal(0),
          creditBase: new Prisma.Decimal(500),
          glAccount: clearingAccount,
        },
      ],
    };
    const createEntry = jest.fn();
    const prisma = {
      glJournalEntry: {
        findUnique: jest.fn().mockResolvedValue(existingEntry),
        create: createEntry,
      },
      glJournalLine: { createMany: jest.fn() },
      accountingPostingEvent: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    } as unknown as PrismaService;

    const service = new GlAccountingService(prisma, makeFx(), makeNumberSeries());
    const res = await service.postJournalEntry({
      postingDate: '2026-12-10',
      companyId: 1,
      sourceEntityType: 'cash_deposit',
      sourceEntityId: 12,
      sourceDocNo: 'CCD-0012',
      sourceEventKey: 'cash_deposit:12:POST',
      lines: [
        { glAccountId: 1, currencyCode: 'MVR', debitAmount: 500 },
        { glAccountId: 3, currencyCode: 'MVR', creditAmount: 500 },
      ],
    });

    expect(res?.replayed).toBe(true);
    expect(res?.entry.id).toBe(88);
    expect(createEntry).not.toHaveBeenCalled();
  });

  it('blocks posting into a Closed Accounting Period and rejects Header/Inactive accounts', async () => {
    const prismaClosed = {
      accountingPeriod: {
        findFirst: jest.fn().mockResolvedValue({
          id: 5,
          periodCode: '2026-11',
          name: 'November 2026',
          status: 'Closed',
        }),
      },
      glAccount: { findUnique: jest.fn().mockResolvedValue(asacAccount) },
      glJournalEntry: { findUnique: jest.fn().mockResolvedValue(null), create: jest.fn() },
      glJournalLine: { createMany: jest.fn() },
    } as unknown as PrismaService;

    const svcClosed = new GlAccountingService(prismaClosed, makeFx(), makeNumberSeries());
    await expect(
      svcClosed.postJournalEntry({
        postingDate: '2026-11-15',
        companyId: 1,
        sourceEntityType: 'cash_deposit',
        sourceEntityId: 1,
        sourceDocNo: 'CCD-1',
        lines: [
          { glAccountId: 1, currencyCode: 'MVR', debitAmount: 100 },
          { glAccountId: 3, currencyCode: 'MVR', creditAmount: 100 },
        ],
      }),
    ).rejects.toThrow(/is Closed/);

    const prismaHeader = {
      glAccount: {
        findUnique: jest.fn().mockResolvedValue({ ...asacAccount, isHeader: true }),
      },
      glJournalEntry: { findUnique: jest.fn().mockResolvedValue(null), create: jest.fn() },
      glJournalLine: { createMany: jest.fn() },
    } as unknown as PrismaService;

    const svcHeader = new GlAccountingService(prismaHeader, makeFx(), makeNumberSeries());
    await expect(
      svcHeader.postJournalEntry({
        postingDate: '2026-12-10',
        companyId: 1,
        sourceEntityType: 'manual_journal',
        sourceEntityId: 1,
        sourceDocNo: 'MJE-1',
        lines: [
          { glAccountId: 1, currencyCode: 'MVR', debitAmount: 100 },
          { glAccountId: 3, currencyCode: 'MVR', creditAmount: 100 },
        ],
      }),
    ).rejects.toThrow(/header\/parent account/);
  });

  it('computes 6-column SAP B1 Trial Balance (Opening, Period, Closing Dr/Cr) with exact balance proofs', async () => {
    const prisma = {
      glAccount: {
        findMany: jest.fn().mockResolvedValue([asacAccount, clearingAccount]),
      },
      glJournalLine: {
        findMany: jest.fn().mockResolvedValue([
          // Opening balance posted on 2026-01-01 (isOpeningBalance = true): Dr ASAC 2000 / Cr 1005 2000
          {
            glAccountId: 1,
            currencyCode: 'MVR',
            debitAmount: new Prisma.Decimal(2000),
            creditAmount: new Prisma.Decimal(0),
            debitBase: new Prisma.Decimal(2000),
            creditBase: new Prisma.Decimal(0),
            journalEntry: { postingDate: new Date('2026-01-01T00:00:00Z'), isOpeningBalance: true, isYearEndClosing: false },
          },
          {
            glAccountId: 3,
            currencyCode: 'MVR',
            debitAmount: new Prisma.Decimal(0),
            creditAmount: new Prisma.Decimal(2000),
            debitBase: new Prisma.Decimal(0),
            creditBase: new Prisma.Decimal(2000),
            journalEntry: { postingDate: new Date('2026-01-01T00:00:00Z'), isOpeningBalance: true, isYearEndClosing: false },
          },
          // Period transaction posted on 2026-06-15: Dr ASAC 500 / Cr 1005 500
          {
            glAccountId: 1,
            currencyCode: 'MVR',
            debitAmount: new Prisma.Decimal(500),
            creditAmount: new Prisma.Decimal(0),
            debitBase: new Prisma.Decimal(500),
            creditBase: new Prisma.Decimal(0),
            journalEntry: { postingDate: new Date('2026-06-15T00:00:00Z'), isOpeningBalance: false, isYearEndClosing: false },
          },
          {
            glAccountId: 3,
            currencyCode: 'MVR',
            debitAmount: new Prisma.Decimal(0),
            creditAmount: new Prisma.Decimal(500),
            debitBase: new Prisma.Decimal(0),
            creditBase: new Prisma.Decimal(500),
            journalEntry: { postingDate: new Date('2026-06-15T00:00:00Z'), isOpeningBalance: false, isYearEndClosing: false },
          },
        ]),
      },
    } as unknown as PrismaService;

    const service = new GlAccountingService(prisma, makeFx(), makeNumberSeries());
    const tb = await service.getTrialBalance({
      companyId: 1,
      fromDate: '2026-01-01',
      toDate: '2026-12-31',
    });

    expect(tb.openingBalanced).toBe(true);
    expect(tb.periodBalanced).toBe(true);
    expect(tb.closingBalanced).toBe(true);
    expect(tb.totalOpeningDebit).toBe(2000);
    expect(tb.totalOpeningCredit).toBe(2000);
    expect(tb.totalPeriodDebit).toBe(500);
    expect(tb.totalPeriodCredit).toBe(500);
    expect(tb.totalClosingDebit).toBe(2500);
    expect(tb.totalClosingCredit).toBe(2500);
  });

  it('evaluates Cash GL balance across ALL companies when checkCashGlAcrossCompanies is true', async () => {
    const aggregate = jest.fn(({ where }: { where: { journalEntry?: { companyId?: number } } }) => {
      // Company 6 alone has 0, but across all companies (companyId omitted) the cashier holds 800 USD
      const amt = where.journalEntry?.companyId === 6 ? 0 : 800;
      return Promise.resolve({
        _sum: { debitAmount: amt, creditAmount: 0, debitBase: amt * 15.41, creditBase: 0 },
        _count: { id: amt > 0 ? 2 : 0 },
      });
    });

    const prisma = {
      glAccount: {
        findUnique: jest.fn(({ where }: { where: { id: number } }) =>
          Promise.resolve(where.id === 1 ? asacAccount : advanceAccount),
        ),
      },
      accountingPeriod: { findFirst: jest.fn().mockResolvedValue(null) },
      glJournalEntry: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 901, entryNo: 'GLJ-2026-0001' }),
      },
      glJournalLine: {
        aggregate,
        createMany: jest.fn().mockResolvedValue({ count: 2 }),
      },
    } as unknown as PrismaService;

    const service = new GlAccountingService(prisma, makeFx(), makeNumberSeries());

    // Without checkCashGlAcrossCompanies -> blocked because Company 6 alone has 0
    await expect(
      service.postJournalEntry({
        postingDate: '2026-12-15',
        companyId: 6,
        sourceEntityType: 'cashier_payment',
        sourceEntityId: 1,
        sourceDocNo: 'CPAY-001',
        enforceCashGlBalance: true,
        lines: [
          { glAccountId: 8, currencyCode: 'USD', debitAmount: 650 },
          { glAccountId: 1, currencyCode: 'USD', creditAmount: 650 },
        ],
      }),
    ).rejects.toThrow(/Insufficient GL balance/i);

    // With checkCashGlAcrossCompanies: true -> queries without companyId filter and allows $650 <= $800
    aggregate.mockClear();
    const posted = await service.postJournalEntry({
      postingDate: '2026-12-15',
      companyId: 6,
      sourceEntityType: 'cashier_payment',
      sourceEntityId: 1,
      sourceDocNo: 'CPAY-001',
      enforceCashGlBalance: true,
      checkCashGlAcrossCompanies: true,
      lines: [
        { glAccountId: 8, currencyCode: 'USD', debitAmount: 650 },
        { glAccountId: 1, currencyCode: 'USD', creditAmount: 650 },
      ],
    });
    expect(posted?.entry.id).toBe(901);
    expect(aggregate).toHaveBeenCalledTimes(1);
    expect(aggregate.mock.calls[0]?.[0]?.where?.journalEntry?.companyId).toBeUndefined();
  });
});
