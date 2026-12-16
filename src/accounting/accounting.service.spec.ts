import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AccountingService } from './accounting.service';
import { PrismaService } from '../database/prisma.service';
import { AuditService } from '../audit/audit.service';
import { ExchangeRateResolverService } from '../common/services/exchange-rate-resolver.service';
import { NumberSeriesGeneratorService } from '../common/services/number-series-generator.service';
import { GlAccountingService } from '../common/services/gl-accounting.service';
import { AuthenticatedUser } from '../common/interfaces/authenticated-user.interface';

describe('AccountingService (COA, Determination, Manual Journals, Periods, Opening Balances)', () => {
  const fullPerm = { read: true, create: true, update: true, delete: true, approve: true, unblock: true };
  const readCreatePerm = { read: true, create: true, update: false, delete: false, approve: false, unblock: false };
  const approvePerm = { read: true, create: false, update: false, delete: false, approve: true, unblock: false };

  const adminUser = {
    id: 1,
    username: 'superadmin',
    fullName: 'Super Admin',
    email: 'admin@bnf.local',
    empNo: 'EMP-001',
    designation: 'Administrator',
    employeeId: 1,
    roleId: 1,
    roleCode: 'ADM',
    roleName: 'Super Admin',
    permissions: { accounting: fullPerm },
    companyIds: [],
    branchIds: [],
    outletIds: [],
  } as unknown as AuthenticatedUser;

  const financeClerk = {
    id: 5,
    username: 'clerk',
    fullName: 'Finance Clerk',
    email: 'clerk@bnf.local',
    empNo: 'EMP-005',
    designation: 'Finance Clerk',
    employeeId: 5,
    roleId: 3,
    roleCode: 'FIN',
    roleName: 'Finance Clerk',
    permissions: { accounting: readCreatePerm },
    companyIds: [1],
    branchIds: [1],
    outletIds: [1],
  } as unknown as AuthenticatedUser;

  const scopeMocks = () => ({
    company: {
      findUnique: jest.fn().mockResolvedValue({ id: 1, name: 'BFM' }),
      findMany: jest.fn().mockResolvedValue([{ id: 1 }]),
    },
    branch: {
      findUnique: jest.fn().mockResolvedValue({ id: 1, companyId: 1 }),
      findFirst: jest.fn().mockResolvedValue({ id: 1, companyId: 1 }),
      findMany: jest.fn().mockResolvedValue([{ id: 1, companyId: 1 }]),
    },
    outlet: {
      findUnique: jest.fn().mockResolvedValue({ id: 1, branchId: 1, branch: { id: 1, companyId: 1 } }),
      findFirst: jest.fn().mockResolvedValue({ id: 1, branchId: 1 }),
      findMany: jest.fn().mockResolvedValue([{ id: 1, branchId: 1 }]),
    },
  });

  const makeAudit = () =>
    ({
      log: jest.fn().mockResolvedValue(undefined),
    }) as unknown as AuditService;

  const makeFx = () =>
    ({
      getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'MVR', symbol: 'Rf' }),
      convertToBase: jest.fn(async (amount: unknown, cur: string) => {
        const n = Number(amount);
        const rate = String(cur).toUpperCase() === 'USD' ? 15.41 : 1;
        return {
          baseCurrency: 'MVR',
          rate: new Prisma.Decimal(rate),
          baseAmount: new Prisma.Decimal(Number((n * rate).toFixed(2))),
        };
      }),
    }) as unknown as ExchangeRateResolverService;

  const makeNumberSeries = () =>
    ({
      allocateNextNumber: jest.fn().mockResolvedValue('MJE-2026-0001'),
    }) as unknown as NumberSeriesGeneratorService;

  const makeGl = () =>
    ({
      assertOpenAccountingPeriod: jest.fn().mockResolvedValue({ id: 12, periodCode: '2026-12', status: 'Open' }),
      postJournalEntry: jest.fn().mockResolvedValue({ entry: { id: 99, entryNo: 'GLJ-2026-0099' }, lines: [] }),
      getTrialBalance: jest.fn().mockResolvedValue({
        baseCurrency: 'MVR',
        isBalanced: true,
        totalOpeningDebit: 0,
        totalOpeningCredit: 0,
        totalPeriodDebit: 1000,
        totalPeriodCredit: 1000,
        totalClosingDebit: 1000,
        totalClosingCredit: 1000,
        accounts: [],
      }),
      resolveGlAccount: jest.fn().mockResolvedValue({
        id: 10,
        code: '1040',
        name: 'Corporate Main Bank A/C',
        isActive: true,
        isHeader: false,
      }),
    }) as unknown as GlAccountingService;

  const makeService = (prisma: PrismaService, gl = makeGl()) =>
    new AccountingService(prisma, gl, makeFx(), makeNumberSeries(), makeAudit());

  it('rejects circular parent hierarchy in Chart of Accounts', async () => {
    const prisma = {
      ...scopeMocks(),
      glAccount: {
        findUnique: jest
          .fn()
          .mockResolvedValueOnce({
            id: 1,
            code: '1000',
            name: 'Assets',
            accountType: 'Asset',
            normalBalance: 'Debit',
            isHeader: true,
            _count: { journalLines: 0 },
          })
          .mockResolvedValueOnce({ id: 2, code: '1010', name: 'Cash', parentAccountId: 1 })
          .mockResolvedValueOnce({ parentAccountId: 1 }),
      },
    } as unknown as PrismaService;

    const service = makeService(prisma);

    await expect(
      service.updateCoaAccount(adminUser, 1, {
        code: '1000',
        name: 'Assets',
        parentAccountId: 2,
        accountType: 'Asset',
        normalBalance: 'Debit',
        isHeader: true,
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('locks accountType, normalBalance, and isHeader once an account has posted journal lines', async () => {
    const prisma = {
      ...scopeMocks(),
      glAccount: {
        findUnique: jest.fn().mockResolvedValue({
          id: 10,
          code: '1040',
          name: 'Corporate Bank',
          accountType: 'Asset',
          normalBalance: 'Debit',
          isHeader: false,
          _count: { journalLines: 4 },
        }),
      },
    } as unknown as PrismaService;

    const service = makeService(prisma);

    await expect(
      service.updateCoaAccount(adminUser, 10, {
        code: '1040',
        name: 'Corporate Bank',
        accountType: 'Liability',
        normalBalance: 'Debit',
        isHeader: false,
      }),
    ).rejects.toThrow(/Cannot change Account Type/i);

    await expect(
      service.updateCoaAccount(adminUser, 10, {
        code: '1040',
        name: 'Corporate Bank',
        accountType: 'Asset',
        normalBalance: 'Credit',
        isHeader: false,
      }),
    ).rejects.toThrow(/Cannot change Normal Balance/i);
  });

  it('blocks deactivating a GL Account linked to an active Account Determination rule', async () => {
    const prisma = {
      ...scopeMocks(),
      glAccount: {
        findUnique: jest.fn().mockResolvedValue({ id: 10, code: '1040', name: 'Bank', isActive: true }),
      },
      glAccountMapping: { count: jest.fn().mockResolvedValue(1) },
    } as unknown as PrismaService;

    const service = makeService(prisma);
    await expect(service.toggleCoaStatus(adminUser, 10)).rejects.toThrow(/active Account Determination/);
  });

  it('blocks mapping Account Determination to a Header or Inactive account', async () => {
    const prisma = {
      ...scopeMocks(),
      glAccount: {
        findUnique: jest
          .fn()
          .mockResolvedValueOnce({ id: 99, code: '1000', name: 'Assets Header', isActive: true, isHeader: true })
          .mockResolvedValueOnce({ id: 98, code: '5999', name: 'Old Expense', isActive: false, isHeader: false }),
      },
    } as unknown as PrismaService;

    const service = makeService(prisma);

    await expect(
      service.upsertDeterminationRule(adminUser, {
        mappingKey: 'BANK_MAIN_ACCOUNT',
        glAccountId: 99,
      }),
    ).rejects.toThrow(/Header GL Account/);

    await expect(
      service.upsertDeterminationRule(adminUser, {
        mappingKey: 'BANK_MAIN_ACCOUNT',
        glAccountId: 98,
      }),
    ).rejects.toThrow(/inactive GL Account/);
  });

  it('isolates System Default rules from company overrides in listDeterminationRules', async () => {
    const prisma = {
      ...scopeMocks(),
      glAccountMapping: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 1,
            companyId: null,
            company: null,
            branchId: null,
            mappingKey: 'BANK_MAIN_ACCOUNT',
            sourceDocType: 'main_cashier_settlement',
            eventType: 'POST',
            debitOrCredit: 'Debit',
            glAccountId: 7,
            glAccount: { id: 7, code: '1040', name: 'Corporate Main Bank A/C', accountType: 'Asset', isActive: true, isHeader: false },
            allowManualOverride: false,
            effectiveFrom: null,
            effectiveTo: null,
            description: 'Default bank',
            isActive: true,
          },
          {
            id: 2,
            companyId: 1,
            company: { id: 1, code: 'BFM', name: 'BFM' },
            branchId: null,
            mappingKey: 'BANK_MAIN_ACCOUNT',
            sourceDocType: 'main_cashier_settlement',
            eventType: 'POST',
            debitOrCredit: 'Debit',
            glAccountId: 18,
            glAccount: { id: 18, code: '255556', name: 'Bank Account', accountType: 'Asset', isActive: true, isHeader: false },
            allowManualOverride: false,
            effectiveFrom: null,
            effectiveTo: null,
            description: 'BFM bank override',
            isActive: true,
          },
        ]),
      },
    } as unknown as PrismaService;

    const service = makeService(prisma);
    const defaultView = await service.listDeterminationRules(adminUser);
    const bankDefault = defaultView.standardKeys.find((k) => k.mappingKey === 'BANK_MAIN_ACCOUNT');
    expect(bankDefault?.effectiveGlCode).toBe('1040');
    expect(bankDefault?.ruleScope).toBe('default');
    expect(bankDefault?.companyOverrideCount).toBe(1);
    expect(defaultView.rules.every((r) => r.companyId === null)).toBe(true);

    const bfmView = await service.listDeterminationRules(adminUser, 1);
    const bankBfm = bfmView.standardKeys.find((k) => k.mappingKey === 'BANK_MAIN_ACCOUNT');
    expect(bankBfm?.effectiveGlCode).toBe('255556');
    expect(bankBfm?.ruleScope).toBe('override');
    expect(bankBfm?.overrideRuleId).toBe(2);
  });

  it('blocks deleting System Default determination rules but allows resetting a Company Override', async () => {
    const deleteMock = jest.fn().mockResolvedValue({ id: 2 });
    const prisma = {
      ...scopeMocks(),
      glAccountMapping: {
        findUnique: jest
          .fn()
          .mockResolvedValueOnce({ id: 1, companyId: null, mappingKey: 'BANK_MAIN_ACCOUNT' })
          .mockResolvedValueOnce({
            id: 2,
            companyId: 1,
            mappingKey: 'BANK_MAIN_ACCOUNT',
            company: { id: 1, name: 'BFM' },
            glAccount: { id: 18, code: '255556', name: 'Bank Account' },
          }),
        delete: deleteMock,
      },
      $transaction: jest.fn(async (cb) => cb({ glAccountMapping: { delete: deleteMock } })),
    } as unknown as PrismaService;

    const service = makeService(prisma);
    await expect(service.deleteDeterminationRule(adminUser, 1)).rejects.toThrow(/System Default/);

    const res = await service.deleteDeterminationRule(adminUser, 2);
    expect(res).toEqual({ deleted: true, id: 2, mappingKey: 'BANK_MAIN_ACCOUNT', companyId: 1 });
    expect(deleteMock).toHaveBeenCalledWith({ where: { id: 2 } });
  });

  it('rejects manual journal lines targeting system-controlled accounts for non-ADM users', async () => {
    const prisma = {
      ...scopeMocks(),
      glAccount: {
        findUnique: jest.fn().mockResolvedValue({
          id: 1,
          code: 'ASAC',
          name: 'Assistant Cashier Cash',
          isActive: true,
          isHeader: false,
          allowManualPosting: false,
        }),
      },
    } as unknown as PrismaService;

    const service = makeService(prisma);

    await expect(
      service.createManualJournal(financeClerk, {
        companyId: 1,
        postingDate: '2026-12-10',
        memo: 'Unauthorized control adjustment',
        lines: [
          { glAccountId: 1, debitAmount: 100, creditAmount: 0 },
          { glAccountId: 1, debitAmount: 0, creditAmount: 100 },
        ],
      }),
    ).rejects.toThrow(/disallows direct manual posting/);
  });

  it('enforces immutability: blocks editing Posted journals', async () => {
    const prisma = {
      ...scopeMocks(),
      glJournalEntry: {
        findUnique: jest.fn().mockResolvedValue({
          id: 42,
          entryNo: 'GLJ-2026-0042',
          companyId: 1,
          isManual: true,
          status: 'Posted',
          lines: [],
        }),
      },
    } as unknown as PrismaService;

    const service = makeService(prisma);

    await expect(
      service.updateManualJournal(adminUser, 42, {
        companyId: 1,
        postingDate: '2026-12-10',
        memo: 'Attempted tamper',
        lines: [
          { glAccountId: 1, debitAmount: 50, creditAmount: 0 },
          { glAccountId: 2, debitAmount: 0, creditAmount: 50 },
        ],
      }),
    ).rejects.toThrow(/is immutable/);
  });

  it('enforces Maker-Checker control on manual journal approval for non-ADM users', async () => {
    const approverWhoCreated = {
      ...financeClerk,
      permissions: { accounting: approvePerm },
    } as unknown as AuthenticatedUser;
    const prisma = {
      ...scopeMocks(),
      glJournalEntry: {
        findUnique: jest.fn().mockResolvedValue({
          id: 50,
          entryNo: 'MJE-2026-0050',
          companyId: 1,
          status: 'Pending Approval',
          createdById: 5,
        }),
      },
    } as unknown as PrismaService;

    const service = makeService(prisma);
    await expect(service.approveManualJournal(approverWhoCreated, 50)).rejects.toThrow(ForbiddenException);
  });

  it('blocks reversing a non-Posted journal or reversing without mandatory reason', async () => {
    const prisma = {
      ...scopeMocks(),
      glJournalEntry: {
        findUnique: jest.fn().mockResolvedValue({
          id: 60,
          entryNo: 'MJE-2026-0060',
          companyId: 1,
          status: 'Draft',
          reversedByEntryId: null,
          lines: [],
        }),
      },
    } as unknown as PrismaService;

    const service = makeService(prisma);

    await expect(service.reverseJournal(adminUser, 60, { reason: '' })).rejects.toThrow(
      /reason is required/,
    );
    await expect(service.reverseJournal(adminUser, 60, { reason: 'Duplicate check' })).rejects.toThrow(
      /Only Posted journal entries/,
    );
  });

  it('restricts reopening a closed accounting period to Finance Controller / Admin', async () => {
    const prisma = {
      ...scopeMocks(),
      accountingPeriod: {
        findUnique: jest.fn().mockResolvedValue({
          id: 1,
          companyId: 1,
          periodCode: '2026-11',
          status: 'Closed',
        }),
      },
    } as unknown as PrismaService;

    const service = makeService(prisma);

    await expect(
      service.reopenPeriod(financeClerk, 1, { reason: 'Need adjustment' }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('stages Opening Balance batch: rejects duplicate batch code and flags unbalanced lines', async () => {
    const createdBatch = {
      id: 7,
      batchCode: 'OB-UNBAL',
      companyId: 1,
      branchId: null,
      asOfDate: new Date('2026-01-01T00:00:00Z'),
      baseCurrencyCode: 'MVR',
      description: 'Test',
      sourceFileName: null,
      status: 'Validation Failed',
      totalDebitBase: new Prisma.Decimal(1000),
      totalCreditBase: new Prisma.Decimal(900),
      isBalanced: false,
      validationSummary: 'Unbalanced batch',
      journalEntryId: null,
      approvedByName: null,
      approvedAt: null,
      postedAt: null,
      company: { id: 1, name: 'BFM' },
      journalEntry: null,
      lines: [],
    };
    const createBatch = jest.fn().mockResolvedValue(createdBatch);

    const prisma = {
      ...scopeMocks(),
      openingBalanceBatch: {
        findUnique: jest
          .fn()
          .mockResolvedValueOnce({ id: 1, batchCode: 'OB-DUP' })
          .mockResolvedValueOnce(null),
        findMany: jest.fn().mockResolvedValue([createdBatch]),
        create: createBatch,
      },
      glAccount: {
        findMany: jest.fn().mockResolvedValue([
          { id: 10, code: '1040', name: 'Bank', isActive: true, isHeader: false },
          { id: 20, code: '3090', name: 'Opening Equity', isActive: true, isHeader: false },
        ]),
      },
      $transaction: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) =>
        cb({
          openingBalanceBatch: { create: createBatch },
        }),
      ),
    } as unknown as PrismaService;

    const service = makeService(prisma);

    await expect(
      service.createOpeningBatch(adminUser, {
        companyId: 1,
        asOfDate: '2026-01-01',
        batchCode: 'OB-DUP',
        lines: [
          { accountCode: '1040', debitAmount: 100, creditAmount: 0 },
          { accountCode: '3090', debitAmount: 0, creditAmount: 100 },
        ],
      }),
    ).rejects.toThrow(ConflictException);

    const staged = await service.createOpeningBatch(adminUser, {
      companyId: 1,
      asOfDate: '2026-01-01',
      batchCode: 'OB-UNBAL',
      lines: [
        { accountCode: '1040', debitAmount: 1000, creditAmount: 0 },
        { accountCode: '3090', debitAmount: 0, creditAmount: 900 },
      ],
    });
    expect(staged?.status).toBe('Validation Failed');
    expect(staged?.isBalanced).toBe(false);
  });

  it('blocks posting an Opening Balance batch that has not yet been Approved', async () => {
    const prisma = {
      ...scopeMocks(),
      openingBalanceBatch: {
        findUnique: jest.fn().mockResolvedValue({
          id: 9,
          batchCode: 'OB-2026-01',
          companyId: 1,
          status: 'Validated',
          isBalanced: true,
          lines: [],
        }),
      },
    } as unknown as PrismaService;

    const service = makeService(prisma);

    await expect(service.postOpeningBatch(adminUser, 9)).rejects.toThrow(/Finance-Approved/);
  });
});
