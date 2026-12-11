import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import * as crypto from 'crypto';
import Decimal from 'decimal.js';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { AuditService } from '../audit/audit.service';
import { ChangeLogService } from '../common/audit/audit.service';
import { ApprovalsService } from '../approvals/approvals.service';
import {
  DEFAULT_GL_CATALOG,
  GL_MAPPING_KEYS,
  GlAccountingService,
  GlMappingKey,
} from '../common/services/gl-accounting.service';
import { ExchangeRateResolverService } from '../common/services/exchange-rate-resolver.service';
import { NumberSeriesGeneratorService } from '../common/services/number-series-generator.service';
import { AuthenticatedUser } from '../common/interfaces/authenticated-user.interface';
import {
  assertEntityScope,
  getEffectiveScope,
  isUnrestrictedAdmin,
} from '../common/utils/scope.util';
import {
  formatIsoDate,
  parseDateOnly,
  roundMoney,
  toDecimal,
  toNumber,
  toPrismaDecimal,
  toPrismaRate,
} from '../common/utils/decimal.util';
import {
  CreateFiscalYearPeriodsDto,
  CreateOpeningBalanceBatchDto,
  JournalActionReasonDto,
  PeriodStatusChangeDto,
  SaveCoaAccountDto,
  SaveManualJournalDto,
  UpsertDeterminationRuleDto,
} from './dto/accounting.dto';

const POSTED_STATUSES = ['Posted', 'Reversed'];

@Injectable()
export class AccountingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly glAccounting: GlAccountingService,
    private readonly fxResolver: ExchangeRateResolverService,
    private readonly numberSeries: NumberSeriesGeneratorService,
    private readonly auditService: AuditService,
    @Optional() private readonly changeLogService?: ChangeLogService,
    @Optional() private readonly approvalsService?: ApprovalsService,
  ) {}

  private assertFinanceAdminOrApprover(user: AuthenticatedUser, actionLabel: string) {
    if (
      user.roleCode === 'ADM' ||
      user.permissions?.accounting?.approve ||
      user.permissions?.approvals?.approve ||
      user.permissions?.businessConfig?.update
    ) {
      return;
    }
    throw new ForbiddenException(
      `Insufficient Finance/Controller authorization to ${actionLabel}.`,
    );
  }

  private async resolveScopedCompanyIds(
    user: AuthenticatedUser,
    requestedCompanyId?: number,
  ): Promise<{ companyId?: number; companyIds?: number[] }> {
    const scope = await getEffectiveScope(this.prisma, user);
    if (requestedCompanyId) {
      if (!scope.unrestricted && scope.companyIds.length > 0 && !scope.companyIds.includes(requestedCompanyId)) {
        throw new ForbiddenException('You are not authorized to access accounting records for this Company.');
      }
      return { companyId: requestedCompanyId };
    }
    if (!scope.unrestricted && scope.companyIds.length > 0) {
      return { companyIds: scope.companyIds };
    }
    return {};
  }

  // ==========================================================================
  // 1. CHART OF ACCOUNTS (COA) — HIERARCHY, CONTROLS & LIVE LEDGER BALANCES
  // ==========================================================================

  async listCoa(
    user: AuthenticatedUser,
    query?: {
      companyId?: number;
      accountType?: string;
      status?: 'all' | 'active' | 'inactive';
      fromDate?: string;
      toDate?: string;
      search?: string;
    },
  ) {
    const compFilter = await this.resolveScopedCompanyIds(user, query?.companyId);

    const where: Prisma.GlAccountWhereInput = {};
    if (query?.status === 'active') where.isActive = true;
    else if (query?.status === 'inactive') where.isActive = false;
    if (query?.accountType && query.accountType !== 'all') {
      where.accountType = { equals: query.accountType, mode: 'insensitive' };
    }
    if (query?.search?.trim()) {
      const q = query.search.trim();
      where.OR = [
        { code: { contains: q, mode: 'insensitive' } },
        { name: { contains: q, mode: 'insensitive' } },
        { accountSubType: { contains: q, mode: 'insensitive' } },
        { description: { contains: q, mode: 'insensitive' } },
      ];
    }

    const [accounts, tb, counts] = await Promise.all([
      this.prisma.glAccount.findMany({
        where,
        include: {
          parentAccount: { select: { id: true, code: true, name: true } },
          company: { select: { id: true, code: true, name: true } },
          _count: { select: { journalLines: true, accountMappings: true, childAccounts: true } },
        },
        orderBy: [{ code: 'asc' }],
      }),
      this.glAccounting.getTrialBalance({
        companyId: compFilter.companyId,
        companyIds: compFilter.companyIds,
        fromDate: query?.fromDate,
        toDate: query?.toDate,
        accountStatus: 'all',
        includeZeroBalances: true,
      }),
      this.prisma.glAccount.count(),
    ]);

    const tbMap = new Map(tb.accounts.map((a) => [a.glAccountId, a]));

    return {
      baseCurrency: tb.baseCurrency,
      totalAccounts: counts,
      items: accounts.map((acc) => {
        const bal = tbMap.get(acc.id);
        return {
          id: acc.id,
          companyId: acc.companyId,
          companyName: acc.company?.name || 'All Companies (Shared)',
          code: acc.code,
          name: acc.name,
          parentAccountId: acc.parentAccountId,
          parentCode: acc.parentAccount?.code || null,
          parentName: acc.parentAccount?.name || null,
          isHeader: acc.isHeader,
          accountType: acc.accountType,
          accountSubType: acc.accountSubType || acc.category,
          category: acc.category,
          normalBalance: acc.normalBalance,
          isControlAccount: acc.isControlAccount,
          isCashBank: acc.isCashBank,
          isBankAccount: acc.isBankAccount,
          isReconciliationAccount: acc.isReconciliationAccount,
          allowManualPosting: acc.allowManualPosting,
          allowNegativeBalance: acc.allowNegativeBalance,
          currencyCode: acc.currencyCode || null,
          effectiveFrom: formatIsoDate(acc.effectiveFrom),
          effectiveTo: formatIsoDate(acc.effectiveTo),
          description: acc.description || '',
          isActive: acc.isActive,
          journalLineCount: acc._count.journalLines,
          mappingCount: acc._count.accountMappings,
          childCount: acc._count.childAccounts,
          openingDebit: bal?.openingDebit ?? 0,
          openingCredit: bal?.openingCredit ?? 0,
          periodDebit: bal?.periodDebit ?? 0,
          periodCredit: bal?.periodCredit ?? 0,
          closingDebit: bal?.closingDebit ?? 0,
          closingCredit: bal?.closingCredit ?? 0,
          netBalanceBase: bal?.netBalanceBase ?? 0,
        };
      }),
    };
  }

  private async assertNoCircularParent(accountId: number, parentAccountId?: number | null) {
    if (!parentAccountId) return;
    if (parentAccountId === accountId) {
      throw new BadRequestException('An account cannot be its own parent.');
    }
    const visited = new Set<number>([accountId]);
    let cursor: number | null = parentAccountId;
    while (cursor) {
      if (visited.has(cursor)) {
        throw new BadRequestException('Circular parent-child hierarchy detected in Chart of Accounts.');
      }
      visited.add(cursor);
      const parent: { parentAccountId: number | null } | null = await this.prisma.glAccount.findUnique({
        where: { id: cursor },
        select: { parentAccountId: true },
      });
      cursor = parent?.parentAccountId ?? null;
    }
  }

  async createCoaAccount(user: AuthenticatedUser, dto: SaveCoaAccountDto) {
    const code = dto.code.trim().toUpperCase();
    const existing = await this.prisma.glAccount.findUnique({ where: { code } });
    if (existing) {
      throw new ConflictException(`GL Account code "${code}" already exists.`);
    }
    if (dto.companyId) {
      await assertEntityScope(this.prisma, user, { companyId: dto.companyId });
    }
    if (dto.parentAccountId) {
      const parent = await this.prisma.glAccount.findUnique({ where: { id: dto.parentAccountId } });
      if (!parent) throw new NotFoundException(`Parent account #${dto.parentAccountId} not found.`);
    }

    const created = await this.prisma.$transaction(async (tx) => {
      const row = await tx.glAccount.create({
        data: {
          companyId: dto.companyId ?? null,
          code,
          name: dto.name.trim(),
          parentAccountId: dto.parentAccountId ?? null,
          isHeader: Boolean(dto.isHeader),
          accountType: dto.accountType,
          accountSubType: dto.accountSubType?.trim() || dto.category?.trim() || dto.accountType,
          category: dto.category?.trim() || dto.accountSubType?.trim() || dto.accountType,
          normalBalance: dto.normalBalance,
          isControlAccount: Boolean(dto.isControlAccount),
          isCashBank: Boolean(dto.isCashBank || dto.isBankAccount),
          isBankAccount: Boolean(dto.isBankAccount),
          isReconciliationAccount: Boolean(dto.isReconciliationAccount),
          allowManualPosting: dto.allowManualPosting !== undefined ? Boolean(dto.allowManualPosting) : !dto.isHeader,
          allowNegativeBalance: dto.allowNegativeBalance !== undefined ? Boolean(dto.allowNegativeBalance) : !dto.isCashBank,
          currencyCode: dto.currencyCode?.trim().toUpperCase() || null,
          effectiveFrom: dto.effectiveFrom ? parseDateOnly(dto.effectiveFrom) : null,
          effectiveTo: dto.effectiveTo ? parseDateOnly(dto.effectiveTo) : null,
          description: dto.description?.trim() || null,
          isActive: dto.isActive !== undefined ? Boolean(dto.isActive) : true,
          createUserId: user.id,
          updateUserId: user.id,
        },
      });
      if (this.changeLogService) {
        await this.changeLogService.logCreate({
          tableName: 'GlAccount',
          recordId: row.id,
          recordCode: row.code,
          newValues: row,
          actor: user,
          tx,
        });
      }
      await this.auditService.log({
        entityType: 'gl_account',
        entityId: row.id,
        docNo: row.code,
        action: 'CREATE',
        step: `Created Chart of Accounts entry ${row.code} - ${row.name} (${row.accountType})`,
        performedById: user.id,
        performedByName: user.fullName,
        tx,
      });
      return row;
    });

    return created;
  }

  async updateCoaAccount(user: AuthenticatedUser, id: number, dto: SaveCoaAccountDto) {
    const existing = await this.prisma.glAccount.findUnique({
      where: { id },
      include: { _count: { select: { journalLines: true, accountMappings: true } } },
    });
    if (!existing) throw new NotFoundException(`GL Account #${id} not found.`);

    const hasPostings = existing._count.journalLines > 0;
    if (hasPostings) {
      if (dto.accountType && dto.accountType !== existing.accountType) {
        throw new BadRequestException(
          `Cannot change Account Type of "${existing.code}" after journal postings exist (${existing._count.journalLines} lines).`,
        );
      }
      if (dto.normalBalance && dto.normalBalance !== existing.normalBalance) {
        throw new BadRequestException(
          `Cannot change Normal Balance of "${existing.code}" after journal postings exist.`,
        );
      }
      if (dto.isHeader === true && !existing.isHeader) {
        throw new BadRequestException(
          `Cannot convert "${existing.code}" into a non-posting Header account after journal postings exist.`,
        );
      }
    }

    if (dto.isActive === false && existing.isActive) {
      const activeRules = await this.prisma.glAccountMapping.count({
        where: { glAccountId: id, isActive: true },
      });
      if (activeRules > 0) {
        throw new BadRequestException(
          `Cannot deactivate "${existing.code} - ${existing.name}" while referenced by ${activeRules} active Account Determination rule(s). Replace the mapping first.`,
        );
      }
    }

    await this.assertNoCircularParent(id, dto.parentAccountId);

    const nextCode = dto.code.trim().toUpperCase();
    if (nextCode !== existing.code) {
      const dup = await this.prisma.glAccount.findUnique({ where: { code: nextCode } });
      if (dup) throw new ConflictException(`GL Account code "${nextCode}" already exists.`);
    }

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.glAccount.update({
        where: { id },
        data: {
          companyId: dto.companyId !== undefined ? dto.companyId : existing.companyId,
          code: nextCode,
          name: dto.name.trim(),
          parentAccountId: dto.parentAccountId !== undefined ? dto.parentAccountId : existing.parentAccountId,
          isHeader: dto.isHeader !== undefined ? Boolean(dto.isHeader) : existing.isHeader,
          accountType: dto.accountType || existing.accountType,
          accountSubType: dto.accountSubType !== undefined ? dto.accountSubType : existing.accountSubType,
          category: dto.category?.trim() || existing.category,
          normalBalance: dto.normalBalance || existing.normalBalance,
          isControlAccount: dto.isControlAccount !== undefined ? Boolean(dto.isControlAccount) : existing.isControlAccount,
          isCashBank: dto.isCashBank !== undefined ? Boolean(dto.isCashBank) : existing.isCashBank,
          isBankAccount: dto.isBankAccount !== undefined ? Boolean(dto.isBankAccount) : existing.isBankAccount,
          isReconciliationAccount:
            dto.isReconciliationAccount !== undefined
              ? Boolean(dto.isReconciliationAccount)
              : existing.isReconciliationAccount,
          allowManualPosting:
            dto.allowManualPosting !== undefined ? Boolean(dto.allowManualPosting) : existing.allowManualPosting,
          allowNegativeBalance:
            dto.allowNegativeBalance !== undefined ? Boolean(dto.allowNegativeBalance) : existing.allowNegativeBalance,
          currencyCode:
            dto.currencyCode !== undefined
              ? dto.currencyCode?.trim().toUpperCase() || null
              : existing.currencyCode,
          effectiveFrom:
            dto.effectiveFrom !== undefined
              ? dto.effectiveFrom
                ? parseDateOnly(dto.effectiveFrom)
                : null
              : existing.effectiveFrom,
          effectiveTo:
            dto.effectiveTo !== undefined
              ? dto.effectiveTo
                ? parseDateOnly(dto.effectiveTo)
                : null
              : existing.effectiveTo,
          description: dto.description !== undefined ? dto.description : existing.description,
          isActive: dto.isActive !== undefined ? Boolean(dto.isActive) : existing.isActive,
          updateUserId: user.id,
        },
      });
      if (this.changeLogService) {
        await this.changeLogService.logUpdate({
          tableName: 'GlAccount',
          recordId: id,
          recordCode: updated.code,
          oldValues: existing,
          newValues: updated,
          actor: user,
          tx,
        });
      }
      await this.auditService.log({
        entityType: 'gl_account',
        entityId: id,
        docNo: updated.code,
        action: 'UPDATE',
        step: `Updated COA account ${updated.code} - ${updated.name}`,
        performedById: user.id,
        performedByName: user.fullName,
        tx,
      });
      return updated;
    });
  }

  async toggleCoaStatus(user: AuthenticatedUser, id: number) {
    const existing = await this.prisma.glAccount.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`GL Account #${id} not found.`);
    const nextActive = !existing.isActive;
    if (!nextActive) {
      const activeRules = await this.prisma.glAccountMapping.count({
        where: { glAccountId: id, isActive: true },
      });
      if (activeRules > 0) {
        throw new BadRequestException(
          `Cannot deactivate "${existing.code} - ${existing.name}" because it is linked to ${activeRules} active Account Determination rule(s).`,
        );
      }
    }
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.glAccount.update({
        where: { id },
        data: { isActive: nextActive, updateUserId: user.id },
      });
      await this.auditService.log({
        entityType: 'gl_account',
        entityId: id,
        docNo: updated.code,
        action: nextActive ? 'ACTIVATE' : 'DEACTIVATE',
        step: `${nextActive ? 'Activated' : 'Deactivated'} GL Account ${updated.code} - ${updated.name}`,
        performedById: user.id,
        performedByName: user.fullName,
        tx,
      });
      return updated;
    });
  }

  // ==========================================================================
  // 2. ACCOUNT DETERMINATION & POSTING RULES
  // ==========================================================================

  async listDeterminationRules(user: AuthenticatedUser, companyId?: number) {
    if (companyId) {
      await assertEntityScope(this.prisma, user, { companyId });
    }
    const rules = await this.prisma.glAccountMapping.findMany({
      where: companyId ? { OR: [{ companyId }, { companyId: null }] } : {},
      include: {
        glAccount: true,
        company: { select: { id: true, code: true, name: true } },
      },
      orderBy: [{ mappingKey: 'asc' }, { companyId: 'asc' }],
    });

    const mappedKeys = new Set(rules.filter((r) => r.isActive).map((r) => r.mappingKey));
    const missingRequiredKeys = (Object.keys(GL_MAPPING_KEYS) as GlMappingKey[]).filter(
      (k) => !mappedKeys.has(k),
    );

    return {
      standardKeys: (Object.keys(DEFAULT_GL_CATALOG) as GlMappingKey[]).map((key) => ({
        mappingKey: key,
        defaultCode: DEFAULT_GL_CATALOG[key].code,
        defaultName: DEFAULT_GL_CATALOG[key].name,
        accountType: DEFAULT_GL_CATALOG[key].accountType,
        normalBalance: DEFAULT_GL_CATALOG[key].normalBalance,
        description: DEFAULT_GL_CATALOG[key].description,
        isConfigured: mappedKeys.has(key),
      })),
      missingRequiredKeys,
      rules: rules.map((m) => ({
        id: m.id,
        companyId: m.companyId,
        company: m.company?.name || 'System Default (All Companies)',
        branchId: m.branchId,
        mappingKey: m.mappingKey,
        sourceDocType: m.sourceDocType || '',
        eventType: m.eventType || 'POST',
        debitOrCredit: m.debitOrCredit || 'Both',
        glAccountId: m.glAccountId,
        glCode: m.glAccount.code,
        glName: m.glAccount.name,
        accountType: m.glAccount.accountType,
        glIsActive: m.glAccount.isActive,
        glIsHeader: m.glAccount.isHeader,
        allowManualOverride: m.allowManualOverride,
        effectiveFrom: formatIsoDate(m.effectiveFrom),
        effectiveTo: formatIsoDate(m.effectiveTo),
        description: m.description || '',
        isActive: m.isActive,
      })),
    };
  }

  async upsertDeterminationRule(user: AuthenticatedUser, dto: UpsertDeterminationRuleDto) {
    if (dto.companyId) {
      await assertEntityScope(this.prisma, user, { companyId: dto.companyId });
    }
    const account = await this.prisma.glAccount.findUnique({ where: { id: dto.glAccountId } });
    if (!account) throw new NotFoundException(`GL Account #${dto.glAccountId} not found.`);
    if (!account.isActive) {
      throw new BadRequestException(`Cannot map to inactive GL Account "${account.code} - ${account.name}".`);
    }
    if (account.isHeader) {
      throw new BadRequestException(`Cannot map to Header GL Account "${account.code} - ${account.name}". Select a posting-level account.`);
    }

    const key = dto.mappingKey.trim().toUpperCase();
    const existing = await this.prisma.glAccountMapping.findFirst({
      where: { companyId: dto.companyId ?? null, mappingKey: key },
    });

    return this.prisma.$transaction(async (tx) => {
      const saved = existing
        ? await tx.glAccountMapping.update({
            where: { id: existing.id },
            data: {
              branchId: dto.branchId !== undefined ? dto.branchId : existing.branchId,
              sourceDocType: dto.sourceDocType !== undefined ? dto.sourceDocType : existing.sourceDocType,
              eventType: dto.eventType !== undefined ? dto.eventType : existing.eventType,
              debitOrCredit: dto.debitOrCredit !== undefined ? dto.debitOrCredit : existing.debitOrCredit,
              glAccountId: dto.glAccountId,
              allowManualOverride:
                dto.allowManualOverride !== undefined
                  ? Boolean(dto.allowManualOverride)
                  : existing.allowManualOverride,
              effectiveFrom:
                dto.effectiveFrom !== undefined
                  ? dto.effectiveFrom
                    ? parseDateOnly(dto.effectiveFrom)
                    : null
                  : existing.effectiveFrom,
              effectiveTo:
                dto.effectiveTo !== undefined
                  ? dto.effectiveTo
                    ? parseDateOnly(dto.effectiveTo)
                    : null
                  : existing.effectiveTo,
              description: dto.description !== undefined ? dto.description : existing.description,
              isActive: true,
              updateUserId: user.id,
            },
            include: { glAccount: true },
          })
        : await tx.glAccountMapping.create({
            data: {
              companyId: dto.companyId ?? null,
              branchId: dto.branchId ?? null,
              mappingKey: key,
              sourceDocType: dto.sourceDocType || null,
              eventType: dto.eventType || 'POST',
              debitOrCredit: dto.debitOrCredit || 'Both',
              glAccountId: dto.glAccountId,
              allowManualOverride: Boolean(dto.allowManualOverride),
              effectiveFrom: dto.effectiveFrom ? parseDateOnly(dto.effectiveFrom) : null,
              effectiveTo: dto.effectiveTo ? parseDateOnly(dto.effectiveTo) : null,
              description: dto.description || '',
              isActive: true,
              createUserId: user.id,
              updateUserId: user.id,
            },
            include: { glAccount: true },
          });

      if (this.changeLogService) {
        if (existing) {
          await this.changeLogService.logUpdate({
            tableName: 'GlAccountMapping',
            recordId: saved.id,
            recordCode: key,
            oldValues: existing,
            newValues: saved,
            actor: user,
            tx,
          });
        } else {
          await this.changeLogService.logCreate({
            tableName: 'GlAccountMapping',
            recordId: saved.id,
            recordCode: key,
            newValues: saved,
            actor: user,
            tx,
          });
        }
      }
      await this.auditService.log({
        entityType: 'gl_account_mapping',
        entityId: saved.id,
        docNo: key,
        action: existing ? 'UPDATE' : 'CREATE',
        step: `Configured Account Determination ${key} -> ${account.code} - ${account.name}`,
        performedById: user.id,
        performedByName: user.fullName,
        tx,
      });
      return saved;
    });
  }

  async previewDetermination(
    user: AuthenticatedUser,
    query: { companyId?: number; sourceDocType: string },
  ) {
    if (query.companyId) {
      await assertEntityScope(this.prisma, user, { companyId: query.companyId });
    }
    const doc = query.sourceDocType;
    const scenarioMap: Record<string, { label: string; debitKey: GlMappingKey; creditKey: GlMappingKey }> = {
      cash_deposit: {
        label: 'Outlet Cash Collection',
        debitKey: GL_MAPPING_KEYS.ASSISTANT_CASHIER_CASH,
        creditKey: GL_MAPPING_KEYS.OUTLET_CASH_CLEARING,
      },
      cashier_payment: {
        label: 'Assistant Cashier Payment',
        debitKey: GL_MAPPING_KEYS.CASHIER_ADVANCE_CLEARING,
        creditKey: GL_MAPPING_KEYS.ASSISTANT_CASHIER_CASH,
      },
      cashier_settlement: {
        label: 'Assistant Cashier Settlement Handover',
        debitKey: GL_MAPPING_KEYS.CASH_IN_TRANSIT,
        creditKey: GL_MAPPING_KEYS.ASSISTANT_CASHIER_CASH,
      },
      cash_collection_receipt: {
        label: 'Main Cash Collection Receipt',
        debitKey: GL_MAPPING_KEYS.MAIN_CASHIER_CASH,
        creditKey: GL_MAPPING_KEYS.CASH_IN_TRANSIT,
      },
      main_cashier_payment: {
        label: 'Main Cashier Payment',
        debitKey: GL_MAPPING_KEYS.CASHIER_ADVANCE_CLEARING,
        creditKey: GL_MAPPING_KEYS.MAIN_CASHIER_CASH,
      },
      main_cashier_settlement: {
        label: 'Main Cashier Bank Settlement',
        debitKey: GL_MAPPING_KEYS.BANK_MAIN_ACCOUNT,
        creditKey: GL_MAPPING_KEYS.MAIN_CASHIER_CASH,
      },
      outlet_bank_deposit: {
        label: 'Outlet Bank Deposit',
        debitKey: GL_MAPPING_KEYS.BANK_MAIN_ACCOUNT,
        creditKey: GL_MAPPING_KEYS.DEPOSIT_CONTROL_CLEARING,
      },
      petty_cash_advance_payment: {
        label: 'Petty Cash Advance Payment',
        debitKey: GL_MAPPING_KEYS.EMPLOYEE_PETTY_CASH_ADVANCE,
        creditKey: GL_MAPPING_KEYS.PETTY_CASH_FLOAT,
      },
      petty_cash_bill: {
        label: 'Petty Cash Bill Settlement (Against Advance)',
        debitKey: GL_MAPPING_KEYS.PETTY_CASH_EXPENSE_DEFAULT,
        creditKey: GL_MAPPING_KEYS.EMPLOYEE_PETTY_CASH_ADVANCE,
      },
      petty_cash_return: {
        label: 'Petty Cash Unused Return',
        debitKey: GL_MAPPING_KEYS.PETTY_CASH_FLOAT,
        creditKey: GL_MAPPING_KEYS.EMPLOYEE_PETTY_CASH_ADVANCE,
      },
      float_reimbursement: {
        label: 'Petty Cash Float Reimbursement',
        debitKey: GL_MAPPING_KEYS.PETTY_CASH_FLOAT,
        creditKey: GL_MAPPING_KEYS.BANK_MAIN_ACCOUNT,
      },
    };
    const spec = scenarioMap[doc];
    if (!spec) {
      throw new BadRequestException(`Unknown source document type "${doc}" for mapping preview.`);
    }
    const [dr, cr] = await Promise.all([
      this.glAccounting.resolveGlAccount({ companyId: query.companyId, mappingKey: spec.debitKey }),
      this.glAccounting.resolveGlAccount({ companyId: query.companyId, mappingKey: spec.creditKey }),
    ]);
    return {
      sourceDocType: doc,
      label: spec.label,
      debit: { mappingKey: spec.debitKey, id: dr.id, code: dr.code, name: dr.name, isActive: dr.isActive, isHeader: dr.isHeader },
      credit: { mappingKey: spec.creditKey, id: cr.id, code: cr.code, name: cr.name, isActive: cr.isActive, isHeader: cr.isHeader },
      readyToPost: dr.isActive && !dr.isHeader && cr.isActive && !cr.isHeader,
    };
  }

  // ==========================================================================
  // 3. MANUAL & SYSTEM JOURNAL ENTRIES MODULE
  // ==========================================================================

  private serializeJournal(e: {
    id: number;
    entryNo: string;
    postingDate: Date;
    documentDate: Date | null;
    periodId: number | null;
    companyId: number;
    branchId: number | null;
    outletId: number | null;
    sourceEntityType: string;
    sourceEntityId: number;
    sourceDocNo: string;
    sourceEventKey: string | null;
    externalRef: string | null;
    memo: string | null;
    baseCurrencyCode: string;
    totalDebitBase: Prisma.Decimal;
    totalCreditBase: Prisma.Decimal;
    status: string;
    isManual: boolean;
    isOpeningBalance: boolean;
    isYearEndClosing: boolean;
    reversedByEntryId: number | null;
    reversesEntryId: number | null;
    postedById: number | null;
    postedAt: Date | null;
    approvedById: number | null;
    approvedAt: Date | null;
    rejectionReason: string | null;
    version: number;
    createdById: number | null;
    createdAt: Date;
    company?: { id: number; name: string } | null;
    period?: { id: number; periodCode: string; name: string; status: string } | null;
    lines?: Array<{
      id: number;
      lineNo: number;
      glAccountId: number;
      currencyCode: string;
      exRate: Prisma.Decimal;
      rateDate: Date | null;
      debitAmount: Prisma.Decimal;
      creditAmount: Prisma.Decimal;
      debitBase: Prisma.Decimal;
      creditBase: Prisma.Decimal;
      branchId: number | null;
      outletId: number | null;
      departmentId: number | null;
      costCenter: string | null;
      cashierId: number | null;
      floatAccountId: number | null;
      bankAccountId: number | null;
      sourceLineRef: string | null;
      reconcileRef: string | null;
      description: string | null;
      glAccount?: { id: number; code: string; name: string; accountType: string; category: string } | null;
    }>;
  }) {
    const totalDr = toNumber(e.totalDebitBase);
    const totalCr = toNumber(e.totalCreditBase);
    return {
      id: e.id,
      entryNo: e.entryNo,
      postingDate: formatIsoDate(e.postingDate),
      documentDate: formatIsoDate(e.documentDate || e.postingDate),
      periodId: e.periodId,
      periodCode: e.period?.periodCode || null,
      periodName: e.period?.name || null,
      periodStatus: e.period?.status || null,
      companyId: e.companyId,
      company: e.company?.name || '',
      branchId: e.branchId,
      outletId: e.outletId,
      sourceEntityType: e.sourceEntityType,
      sourceEntityId: e.sourceEntityId,
      sourceDocNo: e.sourceDocNo,
      sourceEventKey: e.sourceEventKey,
      externalRef: e.externalRef || '',
      memo: e.memo || '',
      baseCurrency: e.baseCurrencyCode,
      totalDebitBase: totalDr,
      totalCreditBase: totalCr,
      differenceBase: toNumber(roundMoney(toDecimal(totalDr).minus(toDecimal(totalCr)))),
      isBalanced: Math.abs(totalDr - totalCr) < 0.01,
      status: e.status,
      isManual: e.isManual,
      isOpeningBalance: e.isOpeningBalance,
      isYearEndClosing: e.isYearEndClosing,
      reversedByEntryId: e.reversedByEntryId,
      reversesEntryId: e.reversesEntryId,
      postedById: e.postedById,
      postedAt: e.postedAt ? e.postedAt.toISOString() : null,
      approvedById: e.approvedById,
      approvedAt: e.approvedAt ? e.approvedAt.toISOString() : null,
      rejectionReason: e.rejectionReason || '',
      version: e.version,
      createdById: e.createdById,
      createdAt: e.createdAt.toISOString(),
      lines: (e.lines || []).map((l) => ({
        id: l.id,
        lineNo: l.lineNo,
        glAccountId: l.glAccountId,
        glCode: l.glAccount?.code || '',
        glName: l.glAccount?.name || '',
        accountType: l.glAccount?.accountType || '',
        category: l.glAccount?.category || '',
        currencyCode: l.currencyCode,
        exRate: toNumber(l.exRate, 6),
        rateDate: formatIsoDate(l.rateDate),
        debitAmount: toNumber(l.debitAmount),
        creditAmount: toNumber(l.creditAmount),
        debitBase: toNumber(l.debitBase),
        creditBase: toNumber(l.creditBase),
        branchId: l.branchId,
        outletId: l.outletId,
        departmentId: l.departmentId,
        costCenter: l.costCenter || '',
        cashierId: l.cashierId,
        floatAccountId: l.floatAccountId,
        bankAccountId: l.bankAccountId,
        sourceLineRef: l.sourceLineRef || '',
        reconcileRef: l.reconcileRef || '',
        description: l.description || '',
      })),
    };
  }

  async listJournals(
    user: AuthenticatedUser,
    query?: {
      companyId?: number;
      branchId?: number;
      status?: string;
      sourceEntityType?: string;
      isManual?: boolean;
      fromDate?: string;
      toDate?: string;
      search?: string;
      page?: number;
      limit?: number;
    },
  ) {
    const compFilter = await this.resolveScopedCompanyIds(user, query?.companyId);
    const where: Prisma.GlJournalEntryWhereInput = {};
    if (compFilter.companyId) where.companyId = compFilter.companyId;
    else if (compFilter.companyIds) where.companyId = { in: compFilter.companyIds };
    if (query?.branchId) where.branchId = query.branchId;
    if (query?.status && query.status !== 'all') {
      where.status = { equals: query.status, mode: 'insensitive' };
    }
    if (query?.sourceEntityType && query.sourceEntityType !== 'all') {
      where.sourceEntityType = query.sourceEntityType;
    }
    if (query?.isManual !== undefined) {
      where.isManual = query.isManual;
    }
    if (query?.fromDate || query?.toDate) {
      where.postingDate = {};
      if (query.fromDate) where.postingDate.gte = parseDateOnly(query.fromDate);
      if (query.toDate) where.postingDate.lte = parseDateOnly(query.toDate);
    }
    if (query?.search?.trim()) {
      const q = query.search.trim();
      where.OR = [
        { entryNo: { contains: q, mode: 'insensitive' } },
        { sourceDocNo: { contains: q, mode: 'insensitive' } },
        { externalRef: { contains: q, mode: 'insensitive' } },
        { memo: { contains: q, mode: 'insensitive' } },
      ];
    }

    const page = Math.max(1, Number(query?.page) || 1);
    const limit = Math.min(200, Math.max(1, Number(query?.limit) || 50));

    const [total, entries] = await Promise.all([
      this.prisma.glJournalEntry.count({ where }),
      this.prisma.glJournalEntry.findMany({
        where,
        include: {
          company: { select: { id: true, name: true } },
          period: { select: { id: true, periodCode: true, name: true, status: true } },
          lines: {
            include: { glAccount: { select: { id: true, code: true, name: true, accountType: true, category: true } } },
            orderBy: { lineNo: 'asc' },
          },
        },
        orderBy: [{ postingDate: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    return {
      items: entries.map((e) => this.serializeJournal(e)),
      meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    };
  }

  async getJournalById(user: AuthenticatedUser, id: number) {
    const entry = await this.prisma.glJournalEntry.findUnique({
      where: { id },
      include: {
        company: { select: { id: true, name: true } },
        period: { select: { id: true, periodCode: true, name: true, status: true } },
        lines: {
          include: { glAccount: { select: { id: true, code: true, name: true, accountType: true, category: true } } },
          orderBy: { lineNo: 'asc' },
        },
      },
    });
    if (!entry) throw new NotFoundException(`Journal Entry #${id} not found.`);
    await assertEntityScope(this.prisma, user, {
      companyId: entry.companyId,
      branchId: entry.branchId,
      outletId: entry.outletId,
    });

    const [auditTrail, relatedReversal, relatedOriginal] = await Promise.all([
      this.prisma.auditLog.findMany({
        where: { entityType: 'gl_journal_entry', entityId: id },
        orderBy: { createdAt: 'asc' },
      }),
      entry.reversedByEntryId
        ? this.prisma.glJournalEntry.findUnique({
            where: { id: entry.reversedByEntryId },
            select: { id: true, entryNo: true, postingDate: true, status: true },
          })
        : null,
      entry.reversesEntryId
        ? this.prisma.glJournalEntry.findUnique({
            where: { id: entry.reversesEntryId },
            select: { id: true, entryNo: true, postingDate: true, status: true },
          })
        : null,
    ]);

    return {
      ...this.serializeJournal(entry),
      relatedReversal: relatedReversal
        ? { ...relatedReversal, postingDate: formatIsoDate(relatedReversal.postingDate) }
        : null,
      relatedOriginal: relatedOriginal
        ? { ...relatedOriginal, postingDate: formatIsoDate(relatedOriginal.postingDate) }
        : null,
      auditTrail: auditTrail.map((a) => ({
        step: a.step,
        action: a.action,
        user: a.performedByName,
        remarks: a.remarks || '',
        time: a.createdAt.toISOString(),
      })),
    };
  }

  private async prepareAndValidateManualLines(
    dto: SaveManualJournalDto,
    allowControlOverride: boolean,
  ) {
    if (!dto.lines || dto.lines.length < 2) {
      throw new BadRequestException('A Manual Journal Entry requires at least 2 lines.');
    }
    const baseInfo = await this.fxResolver.getSystemBaseCurrency();
    const postingDateObj = parseDateOnly(dto.postingDate);
    let totalDebitBase = new Decimal(0);
    let totalCreditBase = new Decimal(0);
    const prepared: Array<{
      lineNo: number;
      glAccountId: number;
      currencyCode: string;
      exRate: Decimal;
      rateDate: Date;
      debitAmount: Decimal;
      creditAmount: Decimal;
      debitBase: Decimal;
      creditBase: Decimal;
      branchId: number | null;
      outletId: number | null;
      departmentId: number | null;
      costCenter: string | null;
      cashierId: number | null;
      floatAccountId: number | null;
      bankAccountId: number | null;
      sourceLineRef: string | null;
      description: string;
    }> = [];

    for (const raw of dto.lines) {
      const dr = roundMoney(toDecimal(raw.debitAmount ?? 0));
      const cr = roundMoney(toDecimal(raw.creditAmount ?? 0));
      if (dr.lt(0) || cr.lt(0)) {
        throw new BadRequestException('Journal line amounts cannot be negative.');
      }
      if (dr.gt(0) && cr.gt(0)) {
        throw new BadRequestException('A journal line must have either a Debit or a Credit, never both.');
      }
      if (dr.eq(0) && cr.eq(0)) {
        throw new BadRequestException('Zero-value journal lines are not allowed.');
      }

      const acc = await this.prisma.glAccount.findUnique({ where: { id: raw.glAccountId } });
      if (!acc) throw new BadRequestException(`GL Account #${raw.glAccountId} not found.`);
      if (!acc.isActive) {
        throw new BadRequestException(`GL Account "${acc.code} - ${acc.name}" is inactive.`);
      }
      if (acc.isHeader) {
        throw new BadRequestException(`GL Account "${acc.code} - ${acc.name}" is a header account and cannot be posted.`);
      }
      if (!acc.allowManualPosting && !allowControlOverride) {
        throw new BadRequestException(
          `GL Account "${acc.code} - ${acc.name}" is system-controlled and disallows direct manual posting.`,
        );
      }

      const curCode = (raw.currencyCode || baseInfo.code).trim().toUpperCase();
      let rate: Decimal;
      let drBase: Decimal;
      let crBase: Decimal;
      if (raw.exRate !== undefined && toDecimal(raw.exRate).gt(0)) {
        rate = toDecimal(raw.exRate);
        drBase = roundMoney(dr.times(rate));
        crBase = roundMoney(cr.times(rate));
      } else {
        const fx = await this.fxResolver.convertToBase(dr.gt(0) ? dr : cr, curCode);
        rate = fx.rate;
        drBase = dr.gt(0) ? roundMoney(fx.baseAmount) : new Decimal(0);
        crBase = cr.gt(0) ? roundMoney(fx.baseAmount) : new Decimal(0);
      }

      totalDebitBase = totalDebitBase.plus(drBase);
      totalCreditBase = totalCreditBase.plus(crBase);
      prepared.push({
        lineNo: prepared.length + 1,
        glAccountId: acc.id,
        currencyCode: curCode,
        exRate: rate,
        rateDate: raw.rateDate ? parseDateOnly(raw.rateDate) : postingDateObj,
        debitAmount: dr,
        creditAmount: cr,
        debitBase: drBase,
        creditBase: crBase,
        branchId: raw.branchId ?? dto.branchId ?? null,
        outletId: raw.outletId ?? dto.outletId ?? null,
        departmentId: raw.departmentId ?? null,
        costCenter: raw.costCenter?.trim() || null,
        cashierId: raw.cashierId ?? null,
        floatAccountId: raw.floatAccountId ?? null,
        bankAccountId: raw.bankAccountId ?? null,
        sourceLineRef: raw.sourceLineRef?.trim() || null,
        description: raw.description?.trim() || dto.memo.trim(),
      });
    }

    return {
      baseCurrencyCode: baseInfo.code,
      postingDateObj,
      documentDateObj: dto.documentDate ? parseDateOnly(dto.documentDate) : postingDateObj,
      totalDebitBase: roundMoney(totalDebitBase),
      totalCreditBase: roundMoney(totalCreditBase),
      isBalanced: roundMoney(totalDebitBase.minus(totalCreditBase)).abs().lt(0.01),
      prepared,
    };
  }

  async createManualJournal(user: AuthenticatedUser, dto: SaveManualJournalDto) {
    await assertEntityScope(this.prisma, user, {
      companyId: dto.companyId,
      branchId: dto.branchId,
      outletId: dto.outletId,
    });
    const allowOverride = user.roleCode === 'ADM';
    const { baseCurrencyCode, postingDateObj, documentDateObj, totalDebitBase, totalCreditBase, prepared } =
      await this.prepareAndValidateManualLines(dto, allowOverride);

    const entryId = await this.prisma.$transaction(async (tx) => {
      let entryNo: string;
      try {
        entryNo = await this.numberSeries.allocateNextNumber('FRM-GL-MJE', {
          branchId: dto.branchId ?? undefined,
          tx,
          fallbackPrefix: `MJE-${new Date().getUTCFullYear()}-`,
        });
      } catch {
        entryNo = `MJE-${new Date().getUTCFullYear()}-${Date.now().toString().slice(-5)}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
      }

      const period = await tx.accountingPeriod.findFirst({
        where: {
          companyId: dto.companyId,
          startDate: { lte: postingDateObj },
          endDate: { gte: postingDateObj },
        },
      });

      const created = await tx.glJournalEntry.create({
        data: {
          entryNo,
          postingDate: postingDateObj,
          documentDate: documentDateObj,
          periodId: period?.id ?? null,
          companyId: dto.companyId,
          branchId: dto.branchId ?? null,
          outletId: dto.outletId ?? null,
          sourceEntityType: 'manual_journal',
          sourceEntityId: 0,
          sourceDocNo: entryNo,
          externalRef: dto.externalRef?.trim() || null,
          memo: dto.memo.trim(),
          baseCurrencyCode,
          totalDebitBase: toPrismaDecimal(totalDebitBase),
          totalCreditBase: toPrismaDecimal(totalCreditBase),
          status: 'Draft',
          isManual: true,
          isYearEndClosing: Boolean(dto.isYearEndClosing),
          createdById: user.id,
          createUserId: user.id,
          updateUserId: user.id,
        },
      });

      await tx.glJournalEntry.update({
        where: { id: created.id },
        data: { sourceEntityId: created.id },
      });

      await tx.glJournalLine.createMany({
        data: prepared.map((l) => ({
          journalEntryId: created.id,
          lineNo: l.lineNo,
          glAccountId: l.glAccountId,
          currencyCode: l.currencyCode,
          exRate: toPrismaRate(l.exRate),
          rateDate: l.rateDate,
          debitAmount: toPrismaDecimal(l.debitAmount),
          creditAmount: toPrismaDecimal(l.creditAmount),
          debitBase: toPrismaDecimal(l.debitBase),
          creditBase: toPrismaDecimal(l.creditBase),
          branchId: l.branchId,
          outletId: l.outletId,
          departmentId: l.departmentId,
          costCenter: l.costCenter,
          cashierId: l.cashierId,
          floatAccountId: l.floatAccountId,
          bankAccountId: l.bankAccountId,
          sourceLineRef: l.sourceLineRef,
          description: l.description,
        })),
      });

      await this.auditService.log({
        entityType: 'gl_journal_entry',
        entityId: created.id,
        docNo: created.entryNo,
        action: 'CREATE_DRAFT',
        step: `Created Manual Journal Draft ${created.entryNo} (${baseCurrencyCode} ${toNumber(totalDebitBase).toFixed(2)})`,
        toStatus: 'Draft',
        performedById: user.id,
        performedByName: user.fullName,
        tx,
      });

      return created.id;
    });

    return this.getJournalById(user, entryId);
  }

  async updateManualJournal(user: AuthenticatedUser, id: number, dto: SaveManualJournalDto) {
    const existing = await this.prisma.glJournalEntry.findUnique({
      where: { id },
      include: { lines: true },
    });
    if (!existing) throw new NotFoundException(`Journal Entry #${id} not found.`);
    await assertEntityScope(this.prisma, user, {
      companyId: existing.companyId,
      branchId: existing.branchId,
      outletId: existing.outletId,
    });
    if (!existing.isManual || existing.status !== 'Draft') {
      throw new ForbiddenException(
        `Journal Entry ${existing.entryNo} is immutable (status: "${existing.status}"). Only Draft manual journals can be edited.`,
      );
    }
    if (dto.version !== undefined && dto.version !== existing.version) {
      throw new ConflictException('Journal Draft was modified concurrently. Refresh and try again.');
    }

    const allowOverride = user.roleCode === 'ADM';
    const { baseCurrencyCode, postingDateObj, documentDateObj, totalDebitBase, totalCreditBase, prepared } =
      await this.prepareAndValidateManualLines(dto, allowOverride);

    await this.prisma.$transaction(async (tx) => {
      const period = await tx.accountingPeriod.findFirst({
        where: {
          companyId: dto.companyId,
          startDate: { lte: postingDateObj },
          endDate: { gte: postingDateObj },
        },
      });
      const updated = await tx.glJournalEntry.update({
        where: { id },
        data: {
          postingDate: postingDateObj,
          documentDate: documentDateObj,
          periodId: period?.id ?? null,
          branchId: dto.branchId ?? null,
          outletId: dto.outletId ?? null,
          externalRef: dto.externalRef?.trim() || null,
          memo: dto.memo.trim(),
          baseCurrencyCode,
          totalDebitBase: toPrismaDecimal(totalDebitBase),
          totalCreditBase: toPrismaDecimal(totalCreditBase),
          isYearEndClosing: Boolean(dto.isYearEndClosing),
          version: { increment: 1 },
          updateUserId: user.id,
        },
      });
      await tx.glJournalLine.deleteMany({ where: { journalEntryId: id } });
      await tx.glJournalLine.createMany({
        data: prepared.map((l) => ({
          journalEntryId: id,
          lineNo: l.lineNo,
          glAccountId: l.glAccountId,
          currencyCode: l.currencyCode,
          exRate: toPrismaRate(l.exRate),
          rateDate: l.rateDate,
          debitAmount: toPrismaDecimal(l.debitAmount),
          creditAmount: toPrismaDecimal(l.creditAmount),
          debitBase: toPrismaDecimal(l.debitBase),
          creditBase: toPrismaDecimal(l.creditBase),
          branchId: l.branchId,
          outletId: l.outletId,
          departmentId: l.departmentId,
          costCenter: l.costCenter,
          cashierId: l.cashierId,
          floatAccountId: l.floatAccountId,
          bankAccountId: l.bankAccountId,
          sourceLineRef: l.sourceLineRef,
          description: l.description,
        })),
      });
      if (this.changeLogService) {
        await this.changeLogService.logUpdate({
          tableName: 'GlJournalEntry',
          recordId: id,
          recordCode: existing.entryNo,
          oldValues: existing,
          newValues: updated,
          actor: user,
          tx,
        });
      }
      await this.auditService.log({
        entityType: 'gl_journal_entry',
        entityId: id,
        docNo: existing.entryNo,
        action: 'UPDATE_DRAFT',
        step: `Updated Manual Journal Draft ${existing.entryNo}`,
        performedById: user.id,
        performedByName: user.fullName,
        tx,
      });
    });

    return this.getJournalById(user, id);
  }

  async previewManualJournal(user: AuthenticatedUser, id: number) {
    const journal = await this.getJournalById(user, id);
    const errors: string[] = [];
    if (journal.lines.length < 2) errors.push('Journal must have at least 2 lines.');
    if (!journal.isBalanced) {
      errors.push(
        `Journal is unbalanced: Debit (${journal.totalDebitBase.toFixed(2)}) != Credit (${journal.totalCreditBase.toFixed(2)}).`,
      );
    }
    try {
      await this.glAccounting.assertOpenAccountingPeriod(
        journal.companyId,
        parseDateOnly(journal.postingDate || ''),
      );
    } catch (err) {
      errors.push(err instanceof Error ? err.message : 'Accounting period is closed.');
    }
    for (const ln of journal.lines) {
      const acc = await this.prisma.glAccount.findUnique({ where: { id: ln.glAccountId } });
      if (!acc || !acc.isActive) errors.push(`Line ${ln.lineNo}: Account ${ln.glCode} is inactive.`);
      if (acc?.isHeader) errors.push(`Line ${ln.lineNo}: Account ${ln.glCode} is a header account.`);
    }
    return {
      journal,
      canPost: errors.length === 0,
      validationErrors: errors,
    };
  }

  async submitManualJournal(user: AuthenticatedUser, id: number) {
    const entry = await this.prisma.glJournalEntry.findUnique({
      where: { id },
      include: { lines: { include: { glAccount: true } } },
    });
    if (!entry) throw new NotFoundException(`Journal Entry #${id} not found.`);
    await assertEntityScope(this.prisma, user, { companyId: entry.companyId });
    if (!entry.isManual || entry.status !== 'Draft') {
      throw new BadRequestException(`Only Draft manual journals can be submitted (current: "${entry.status}").`);
    }
    if (entry.lines.length < 2) {
      throw new BadRequestException('Manual journal requires at least 2 lines before submission.');
    }
    const diff = roundMoney(toDecimal(entry.totalDebitBase).minus(toDecimal(entry.totalCreditBase)));
    if (diff.abs().gt(0.01)) {
      throw new BadRequestException(
        `Cannot submit unbalanced journal: Debit (${toNumber(entry.totalDebitBase).toFixed(2)}) != Credit (${toNumber(entry.totalCreditBase).toFixed(2)}).`,
      );
    }
    await this.glAccounting.assertOpenAccountingPeriod(entry.companyId, entry.postingDate);

    await this.prisma.$transaction(async (tx) => {
      let nextStatus = 'Pending Approval';
      if (this.approvalsService) {
        const appr = await this.approvalsService.initiateApproval({
          entityType: 'manual_journal',
          documentKey: 'manualJournal',
          entityId: entry.id,
          docNo: entry.entryNo,
          title: `Manual Journal: ${entry.memo || entry.entryNo}`,
          companyId: entry.companyId,
          branchId: entry.branchId,
          outletId: entry.outletId,
          submittedById: user.id,
          amountBase: toNumber(entry.totalDebitBase),
          baseCurrencyCode: entry.baseCurrencyCode,
          originatorRemarks: entry.memo || undefined,
          tx,
        }).catch(() => null);
        if (appr?.autoApproved) {
          nextStatus = 'Approved';
        }
      }
      await tx.glJournalEntry.update({
        where: { id },
        data: {
          status: nextStatus,
          ...(nextStatus === 'Approved' ? { approvedById: user.id, approvedAt: new Date() } : {}),
          updateUserId: user.id,
        },
      });
      await this.auditService.log({
        entityType: 'gl_journal_entry',
        entityId: id,
        docNo: entry.entryNo,
        action: 'SUBMIT',
        step: `Submitted Manual Journal ${entry.entryNo} -> ${nextStatus}`,
        fromStatus: 'Draft',
        toStatus: nextStatus,
        performedById: user.id,
        performedByName: user.fullName,
        tx,
      });
    });

    return this.getJournalById(user, id);
  }

  async approveManualJournal(user: AuthenticatedUser, id: number, dto?: JournalActionReasonDto) {
    this.assertFinanceAdminOrApprover(user, 'approve manual journals');
    const entry = await this.prisma.glJournalEntry.findUnique({ where: { id } });
    if (!entry) throw new NotFoundException(`Journal Entry #${id} not found.`);
    await assertEntityScope(this.prisma, user, { companyId: entry.companyId });
    if (!['Pending Approval', 'Draft'].includes(entry.status)) {
      throw new BadRequestException(`Journal ${entry.entryNo} cannot be approved from status "${entry.status}".`);
    }
    if (entry.createdById && entry.createdById === user.id && user.roleCode !== 'ADM') {
      throw new ForbiddenException('Maker-Checker control: you cannot approve your own manual journal entry.');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.glJournalEntry.update({
        where: { id },
        data: {
          status: 'Approved',
          approvedById: user.id,
          approvedAt: new Date(),
          updateUserId: user.id,
        },
      });
      await this.auditService.log({
        entityType: 'gl_journal_entry',
        entityId: id,
        docNo: entry.entryNo,
        action: 'APPROVE',
        step: `Approved Manual Journal ${entry.entryNo}`,
        fromStatus: entry.status,
        toStatus: 'Approved',
        performedById: user.id,
        performedByName: user.fullName,
        remarks: dto?.comment || dto?.reason || null,
        tx,
      });
    });
    return this.getJournalById(user, id);
  }

  async rejectManualJournal(user: AuthenticatedUser, id: number, dto: JournalActionReasonDto) {
    this.assertFinanceAdminOrApprover(user, 'reject manual journals');
    const reason = dto?.reason?.trim() || dto?.comment?.trim();
    if (!reason) throw new BadRequestException('A rejection reason is required.');

    const entry = await this.prisma.glJournalEntry.findUnique({ where: { id } });
    if (!entry) throw new NotFoundException(`Journal Entry #${id} not found.`);
    await assertEntityScope(this.prisma, user, { companyId: entry.companyId });
    if (['Posted', 'Reversed'].includes(entry.status)) {
      throw new BadRequestException(`Posted/Reversed journal ${entry.entryNo} cannot be rejected. Use Reverse instead.`);
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.glJournalEntry.update({
        where: { id },
        data: {
          status: 'Rejected',
          rejectionReason: reason,
          updateUserId: user.id,
        },
      });
      await this.auditService.log({
        entityType: 'gl_journal_entry',
        entityId: id,
        docNo: entry.entryNo,
        action: 'REJECT',
        step: `Rejected Manual Journal ${entry.entryNo}: ${reason}`,
        fromStatus: entry.status,
        toStatus: 'Rejected',
        performedById: user.id,
        performedByName: user.fullName,
        remarks: reason,
        tx,
      });
    });
    return this.getJournalById(user, id);
  }

  async postManualJournal(user: AuthenticatedUser, id: number) {
    this.assertFinanceAdminOrApprover(user, 'post manual journals to the General Ledger');
    const entry = await this.prisma.glJournalEntry.findUnique({
      where: { id },
      include: { lines: { include: { glAccount: true }, orderBy: { lineNo: 'asc' } } },
    });
    if (!entry) throw new NotFoundException(`Journal Entry #${id} not found.`);
    await assertEntityScope(this.prisma, user, { companyId: entry.companyId });

    // Idempotent retry: already Posted -> return existing journal without error or duplicate!
    if (entry.status === 'Posted') {
      return this.getJournalById(user, id);
    }
    if (!entry.isManual || !['Approved', 'Draft'].includes(entry.status)) {
      throw new BadRequestException(
        `Manual Journal ${entry.entryNo} must be Approved (or Draft by authorized Finance Admin) before posting (current: "${entry.status}").`,
      );
    }
    if (entry.status === 'Draft' && user.roleCode !== 'ADM') {
      throw new ForbiddenException('Manual journal must be submitted and approved before posting.');
    }
    if (entry.lines.length < 2) {
      throw new BadRequestException('Journal must have at least 2 lines.');
    }
    const diff = roundMoney(toDecimal(entry.totalDebitBase).minus(toDecimal(entry.totalCreditBase)));
    if (diff.abs().gt(0.01)) {
      throw new BadRequestException(
        `Unbalanced journal cannot be posted: Debit (${toNumber(entry.totalDebitBase).toFixed(2)}) != Credit (${toNumber(entry.totalCreditBase).toFixed(2)}).`,
      );
    }
    for (const ln of entry.lines) {
      if (!ln.glAccount.isActive) {
        throw new BadRequestException(`Cannot post to inactive GL Account "${ln.glAccount.code}".`);
      }
      if (ln.glAccount.isHeader) {
        throw new BadRequestException(`Cannot post to header GL Account "${ln.glAccount.code}".`);
      }
      if (!ln.glAccount.allowManualPosting && user.roleCode !== 'ADM') {
        throw new BadRequestException(`Account "${ln.glAccount.code}" does not permit manual posting.`);
      }
    }

    await this.prisma.$transaction(async (tx) => {
      const period = await this.glAccounting.assertOpenAccountingPeriod(entry.companyId, entry.postingDate, tx);
      const now = new Date();
      const eventKey = `manual_journal:${entry.id}:POST`;
      const claimed = await tx.glJournalEntry.updateMany({
        where: { id, version: entry.version, status: entry.status },
        data: {
          status: 'Posted',
          periodId: period?.id ?? entry.periodId,
          sourceEventKey: eventKey,
          postedById: user.id,
          postedAt: now,
          approvedById: entry.approvedById ?? user.id,
          approvedAt: entry.approvedAt ?? now,
          version: { increment: 1 },
          updateUserId: user.id,
        },
      });
      if (claimed.count === 0) {
        throw new ConflictException('Journal entry was modified concurrently during posting. Please refresh.');
      }

      await tx.accountingPostingEvent.upsert({
        where: { eventKey },
        create: {
          eventKey,
          companyId: entry.companyId,
          sourceEntityType: 'manual_journal',
          sourceEntityId: entry.id,
          sourceDocNo: entry.entryNo,
          eventType: 'POST',
          status: 'Posted',
          journalEntryId: entry.id,
          attemptCount: 1,
          lastAttemptAt: now,
          createdById: user.id,
        },
        update: {
          status: 'Replayed',
          attemptCount: { increment: 1 },
          lastAttemptAt: now,
        },
      });

      await this.auditService.log({
        entityType: 'gl_journal_entry',
        entityId: id,
        docNo: entry.entryNo,
        action: 'POST',
        step: `Posted Manual Journal ${entry.entryNo} to General Ledger (${entry.baseCurrencyCode} ${toNumber(entry.totalDebitBase).toFixed(2)})`,
        fromStatus: entry.status,
        toStatus: 'Posted',
        performedById: user.id,
        performedByName: user.fullName,
        tx,
      });
    });

    return this.getJournalById(user, id);
  }

  async reverseJournal(user: AuthenticatedUser, id: number, dto: JournalActionReasonDto) {
    this.assertFinanceAdminOrApprover(user, 'reverse posted journal entries');
    const reason = dto?.reason?.trim() || dto?.comment?.trim();
    if (!reason) throw new BadRequestException('A reason is required to reverse a posted journal entry.');

    const orig = await this.prisma.glJournalEntry.findUnique({
      where: { id },
      include: { lines: { orderBy: { lineNo: 'asc' } } },
    });
    if (!orig) throw new NotFoundException(`Journal Entry #${id} not found.`);
    await assertEntityScope(this.prisma, user, { companyId: orig.companyId });

    // Idempotent check: if already reversed, return the existing reversal journal
    if (orig.status === 'Reversed' && orig.reversedByEntryId) {
      return this.getJournalById(user, orig.reversedByEntryId);
    }
    if (orig.status !== 'Posted') {
      throw new BadRequestException(`Only Posted journal entries can be reversed (current: "${orig.status}").`);
    }

    const revDate = dto?.postingDate ? parseDateOnly(dto.postingDate) : new Date();

    const reversalId = await this.prisma.$transaction(async (tx) => {
      const period = await this.glAccounting.assertOpenAccountingPeriod(orig.companyId, revDate, tx);
      const revEventKey = `journal_reversal:${orig.id}`;
      const existingRev = await tx.glJournalEntry.findUnique({ where: { sourceEventKey: revEventKey } });
      if (existingRev) return existingRev.id;

      const revEntryNo = `REV-${orig.entryNo}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
      const now = new Date();
      const rev = await tx.glJournalEntry.create({
        data: {
          entryNo: revEntryNo,
          postingDate: revDate,
          documentDate: revDate,
          periodId: period?.id ?? orig.periodId,
          companyId: orig.companyId,
          branchId: orig.branchId,
          outletId: orig.outletId,
          sourceEntityType: `${orig.sourceEntityType}_reversal`,
          sourceEntityId: orig.sourceEntityId,
          sourceDocNo: orig.sourceDocNo,
          sourceEventKey: revEventKey,
          externalRef: orig.externalRef,
          memo: `Reversal of ${orig.entryNo} (${orig.sourceDocNo}): ${reason}`,
          baseCurrencyCode: orig.baseCurrencyCode,
          totalDebitBase: orig.totalCreditBase,
          totalCreditBase: orig.totalDebitBase,
          status: 'Posted',
          isManual: orig.isManual,
          reversesEntryId: orig.id,
          postedById: user.id,
          postedAt: now,
          approvedById: user.id,
          approvedAt: now,
          createdById: user.id,
          createUserId: user.id,
          updateUserId: user.id,
        },
      });

      await tx.glJournalLine.createMany({
        data: orig.lines.map((l, idx) => ({
          journalEntryId: rev.id,
          lineNo: idx + 1,
          glAccountId: l.glAccountId,
          currencyCode: l.currencyCode,
          exRate: l.exRate,
          rateDate: l.rateDate ?? revDate,
          debitAmount: l.creditAmount,
          creditAmount: l.debitAmount,
          debitBase: l.creditBase,
          creditBase: l.debitBase,
          branchId: l.branchId,
          outletId: l.outletId,
          departmentId: l.departmentId,
          costCenter: l.costCenter,
          cashierId: l.cashierId,
          floatAccountId: l.floatAccountId,
          bankAccountId: l.bankAccountId,
          sourceLineRef: l.sourceLineRef,
          reconcileRef: l.reconcileRef,
          description: `Reversal: ${l.description || orig.sourceDocNo}`,
        })),
      });

      await tx.glJournalEntry.update({
        where: { id: orig.id },
        data: {
          status: 'Reversed',
          reversedByEntryId: rev.id,
          version: { increment: 1 },
          updateUserId: user.id,
        },
      });

      await tx.accountingPostingEvent.upsert({
        where: { eventKey: revEventKey },
        create: {
          eventKey: revEventKey,
          companyId: orig.companyId,
          sourceEntityType: `${orig.sourceEntityType}_reversal`,
          sourceEntityId: orig.sourceEntityId,
          sourceDocNo: orig.sourceDocNo,
          eventType: 'REVERSE',
          status: 'Posted',
          journalEntryId: rev.id,
          attemptCount: 1,
          lastAttemptAt: now,
          createdById: user.id,
        },
        update: {
          status: 'Replayed',
          attemptCount: { increment: 1 },
          lastAttemptAt: now,
        },
      });

      await this.auditService.log({
        entityType: 'gl_journal_entry',
        entityId: orig.id,
        docNo: orig.entryNo,
        action: 'REVERSE',
        step: `Reversed Journal ${orig.entryNo} via ${rev.entryNo}`,
        fromStatus: 'Posted',
        toStatus: 'Reversed',
        performedById: user.id,
        performedByName: user.fullName,
        remarks: reason,
        tx,
      });

      return rev.id;
    });

    return this.getJournalById(user, reversalId);
  }

  async duplicateManualJournal(user: AuthenticatedUser, id: number) {
    const src = await this.getJournalById(user, id);
    return this.createManualJournal(user, {
      companyId: src.companyId,
      branchId: src.branchId,
      outletId: src.outletId,
      postingDate: formatIsoDate(new Date()) || src.postingDate || '',
      documentDate: formatIsoDate(new Date()) || src.documentDate || '',
      externalRef: src.externalRef || undefined,
      memo: `Copy of ${src.entryNo}: ${src.memo}`,
      isYearEndClosing: false,
      lines: src.lines.map((l) => ({
        glAccountId: l.glAccountId,
        currencyCode: l.currencyCode,
        exRate: l.exRate,
        debitAmount: l.debitAmount,
        creditAmount: l.creditAmount,
        branchId: l.branchId,
        outletId: l.outletId,
        departmentId: l.departmentId,
        costCenter: l.costCenter || undefined,
        description: l.description || undefined,
      })),
    });
  }

  // ==========================================================================
  // 4. GENERAL LEDGER (SAME POSTED FACTS AS TRIAL BALANCE)
  // ==========================================================================

  async getGeneralLedger(
    user: AuthenticatedUser,
    query: {
      companyId?: number;
      branchId?: number;
      outletId?: number;
      glAccountId?: number;
      fromDate?: string;
      toDate?: string;
      sourceEntityType?: string;
      sourceDocNo?: string;
      currencyCode?: string;
      cashierId?: number;
      departmentId?: number;
      page?: number;
      limit?: number;
    },
  ) {
    const compFilter = await this.resolveScopedCompanyIds(user, query.companyId);
    const baseInfo = await this.fxResolver.getSystemBaseCurrency();

    let account = null as null | {
      id: number;
      code: string;
      name: string;
      accountType: string;
      normalBalance: string;
    };
    if (query.glAccountId) {
      account = await this.prisma.glAccount.findUnique({
        where: { id: query.glAccountId },
        select: { id: true, code: true, name: true, accountType: true, normalBalance: true },
      });
      if (!account) throw new NotFoundException(`GL Account #${query.glAccountId} not found.`);
    }

    const baseEntryWhere: Prisma.GlJournalEntryWhereInput = {
      status: { in: POSTED_STATUSES },
      ...(compFilter.companyId ? { companyId: compFilter.companyId } : {}),
      ...(compFilter.companyIds ? { companyId: { in: compFilter.companyIds } } : {}),
      ...(query.branchId ? { branchId: query.branchId } : {}),
      ...(query.outletId ? { outletId: query.outletId } : {}),
      ...(query.sourceEntityType && query.sourceEntityType !== 'all'
        ? { sourceEntityType: query.sourceEntityType }
        : {}),
      ...(query.sourceDocNo?.trim()
        ? { sourceDocNo: { contains: query.sourceDocNo.trim(), mode: 'insensitive' } }
        : {}),
    };

    const baseLineFilter: Prisma.GlJournalLineWhereInput = {
      ...(query.glAccountId ? { glAccountId: query.glAccountId } : {}),
      ...(query.currencyCode && query.currencyCode !== 'all'
        ? { currencyCode: query.currencyCode.trim().toUpperCase() }
        : {}),
      ...(query.cashierId ? { cashierId: query.cashierId } : {}),
      ...(query.departmentId ? { departmentId: query.departmentId } : {}),
    };

    // Compute exact opening balance prior to fromDate (matching Trial Balance formula!)
    let openingNet = new Decimal(0);
    if (query.fromDate) {
      const fromDt = parseDateOnly(query.fromDate);
      const openAgg = await this.prisma.glJournalLine.aggregate({
        where: {
          ...baseLineFilter,
          journalEntry: {
            ...baseEntryWhere,
            OR: [
              { postingDate: { lt: fromDt } },
              { postingDate: fromDt, isOpeningBalance: true },
            ],
          },
        },
        _sum: { debitBase: true, creditBase: true },
      });
      openingNet = roundMoney(
        toDecimal(openAgg._sum?.debitBase ?? 0).minus(toDecimal(openAgg._sum?.creditBase ?? 0)),
      );
    }

    const periodDateFilter: Prisma.DateTimeFilter = {};
    if (query.fromDate) periodDateFilter.gte = parseDateOnly(query.fromDate);
    if (query.toDate) periodDateFilter.lte = parseDateOnly(query.toDate);

    const periodEntryWhere: Prisma.GlJournalEntryWhereInput = {
      ...baseEntryWhere,
      ...(Object.keys(periodDateFilter).length > 0 ? { postingDate: periodDateFilter } : {}),
      ...(query.fromDate
        ? {
            NOT: {
              postingDate: parseDateOnly(query.fromDate),
              isOpeningBalance: true,
            },
          }
        : {}),
    };

    const lines = await this.prisma.glJournalLine.findMany({
      where: {
        ...baseLineFilter,
        journalEntry: periodEntryWhere,
      },
      include: {
        glAccount: { select: { id: true, code: true, name: true, accountType: true, normalBalance: true } },
        journalEntry: {
          select: {
            id: true,
            entryNo: true,
            postingDate: true,
            documentDate: true,
            companyId: true,
            branchId: true,
            outletId: true,
            sourceEntityType: true,
            sourceEntityId: true,
            sourceDocNo: true,
            memo: true,
            status: true,
            isManual: true,
            isOpeningBalance: true,
            reversedByEntryId: true,
            reversesEntryId: true,
            postedAt: true,
            createdAt: true,
            company: { select: { name: true } },
          },
        },
      },
      orderBy: [{ journalEntry: { postingDate: 'asc' } }, { journalEntryId: 'asc' }, { lineNo: 'asc' }],
      take: Math.min(1000, Math.max(1, Number(query.limit) || 500)),
    });

    let running = openingNet;
    let periodDebitTotal = new Decimal(0);
    let periodCreditTotal = new Decimal(0);

    const rows = lines.map((l) => {
      const drBase = roundMoney(toDecimal(l.debitBase));
      const crBase = roundMoney(toDecimal(l.creditBase));
      periodDebitTotal = periodDebitTotal.plus(drBase);
      periodCreditTotal = periodCreditTotal.plus(crBase);
      running = roundMoney(running.plus(drBase).minus(crBase));

      return {
        lineId: l.id,
        journalEntryId: l.journalEntryId,
        entryNo: l.journalEntry.entryNo,
        postingDate: formatIsoDate(l.journalEntry.postingDate),
        companyId: l.journalEntry.companyId,
        company: l.journalEntry.company?.name || '',
        branchId: l.branchId ?? l.journalEntry.branchId,
        outletId: l.outletId ?? l.journalEntry.outletId,
        glAccountId: l.glAccountId,
        glCode: l.glAccount.code,
        glName: l.glAccount.name,
        sourceEntityType: l.journalEntry.sourceEntityType,
        sourceEntityId: l.journalEntry.sourceEntityId,
        sourceDocNo: l.journalEntry.sourceDocNo,
        memo: l.description || l.journalEntry.memo || '',
        currencyCode: l.currencyCode,
        exRate: toNumber(l.exRate, 6),
        debitAmount: toNumber(l.debitAmount),
        creditAmount: toNumber(l.creditAmount),
        debitBase: toNumber(drBase),
        creditBase: toNumber(crBase),
        runningBalanceBase: toNumber(running),
        status: l.journalEntry.status,
        reversedByEntryId: l.journalEntry.reversedByEntryId,
        reversesEntryId: l.journalEntry.reversesEntryId,
        postedAt: (l.journalEntry.postedAt || l.journalEntry.createdAt).toISOString(),
      };
    });

    return {
      baseCurrency: baseInfo.code,
      account,
      fromDate: query.fromDate || null,
      toDate: query.toDate || null,
      openingBalanceBase: toNumber(openingNet),
      periodDebitBase: toNumber(roundMoney(periodDebitTotal)),
      periodCreditBase: toNumber(roundMoney(periodCreditTotal)),
      closingBalanceBase: toNumber(running),
      items: rows,
    };
  }

  // ==========================================================================
  // 5. TRIAL BALANCE (PERMISSION-ENFORCED WRAPPER)
  // ==========================================================================

  async getTrialBalance(
    user: AuthenticatedUser,
    query?: {
      companyId?: number;
      branchId?: number;
      outletId?: number;
      fiscalYear?: number;
      fromDate?: string;
      toDate?: string;
      fromAccountCode?: string;
      toAccountCode?: string;
      accountType?: string;
      accountStatus?: 'all' | 'active' | 'inactive';
      includeZeroBalances?: boolean;
      includeYearEndClosing?: boolean;
    },
  ) {
    const compFilter = await this.resolveScopedCompanyIds(user, query?.companyId);
    return this.glAccounting.getTrialBalance({
      ...query,
      companyId: compFilter.companyId,
      companyIds: compFilter.companyIds,
    });
  }

  // ==========================================================================
  // 6. ACCOUNTING PERIODS & CLOSE / REOPEN CONTROLS
  // ==========================================================================

  async listPeriods(
    user: AuthenticatedUser,
    query?: { companyId?: number; fiscalYear?: number },
  ) {
    const compFilter = await this.resolveScopedCompanyIds(user, query?.companyId);
    const where: Prisma.AccountingPeriodWhereInput = {
      ...(compFilter.companyId ? { companyId: compFilter.companyId } : {}),
      ...(compFilter.companyIds ? { companyId: { in: compFilter.companyIds } } : {}),
      ...(query?.fiscalYear ? { fiscalYear: query.fiscalYear } : {}),
    };

    const periods = await this.prisma.accountingPeriod.findMany({
      where,
      include: {
        company: { select: { id: true, code: true, name: true } },
        _count: { select: { journalEntries: true } },
      },
      orderBy: [{ companyId: 'asc' }, { startDate: 'asc' }],
    });

    return periods.map((p) => ({
      id: p.id,
      companyId: p.companyId,
      company: p.company.name,
      fiscalYear: p.fiscalYear,
      periodCode: p.periodCode,
      name: p.name,
      startDate: formatIsoDate(p.startDate),
      endDate: formatIsoDate(p.endDate),
      status: p.status,
      journalCount: p._count.journalEntries,
      closedByName: p.closedByName || '',
      closedAt: p.closedAt ? p.closedAt.toISOString() : null,
      closeReason: p.closeReason || '',
      reopenedByName: p.reopenedByName || '',
      reopenedAt: p.reopenedAt ? p.reopenedAt.toISOString() : null,
      reopenReason: p.reopenReason || '',
    }));
  }

  async createFiscalYearPeriods(user: AuthenticatedUser, dto: CreateFiscalYearPeriodsDto) {
    this.assertFinanceAdminOrApprover(user, 'create fiscal year accounting periods');
    await assertEntityScope(this.prisma, user, { companyId: dto.companyId });

    const monthNames = [
      'January', 'February', 'March', 'April', 'May', 'June',
      'July', 'August', 'September', 'October', 'November', 'December',
    ];
    let createdCount = 0;

    await this.prisma.$transaction(async (tx) => {
      for (let m = 1; m <= 12; m++) {
        const periodCode = `${dto.fiscalYear}-${String(m).padStart(2, '0')}`;
        const startDate = new Date(Date.UTC(dto.fiscalYear, m - 1, 1));
        const endDate = new Date(Date.UTC(dto.fiscalYear, m, 0));
        const existing = await tx.accountingPeriod.findUnique({
          where: { companyId_periodCode: { companyId: dto.companyId, periodCode } },
        });
        if (!existing) {
          await tx.accountingPeriod.create({
            data: {
              companyId: dto.companyId,
              fiscalYear: dto.fiscalYear,
              periodCode,
              name: `${monthNames[m - 1]} ${dto.fiscalYear}`,
              startDate,
              endDate,
              status: 'Open',
              createUserId: user.id,
              updateUserId: user.id,
            },
          });
          createdCount++;
        }
      }
      await this.auditService.log({
        entityType: 'accounting_period',
        entityId: dto.companyId,
        docNo: `FY-${dto.fiscalYear}`,
        action: 'CREATE',
        step: `Generated ${createdCount} monthly Open accounting periods for FY ${dto.fiscalYear}`,
        performedById: user.id,
        performedByName: user.fullName,
        tx,
      });
    });

    return { createdCount, periods: await this.listPeriods(user, { companyId: dto.companyId, fiscalYear: dto.fiscalYear }) };
  }

  async closePeriod(user: AuthenticatedUser, id: number, dto: PeriodStatusChangeDto) {
    this.assertFinanceAdminOrApprover(user, 'close an accounting period');
    const period = await this.prisma.accountingPeriod.findUnique({ where: { id } });
    if (!period) throw new NotFoundException(`Accounting Period #${id} not found.`);
    await assertEntityScope(this.prisma, user, { companyId: period.companyId });
    if (period.status === 'Closed') {
      throw new BadRequestException(`Period ${period.periodCode} is already Closed.`);
    }

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.accountingPeriod.update({
        where: { id },
        data: {
          status: 'Closed',
          closedById: user.id,
          closedByName: user.fullName,
          closedAt: new Date(),
          closeReason: dto.reason.trim(),
          updateUserId: user.id,
        },
      });
      if (this.changeLogService) {
        await this.changeLogService.logUpdate({
          tableName: 'AccountingPeriod',
          recordId: id,
          recordCode: period.periodCode,
          oldValues: period,
          newValues: updated,
          actor: user,
          tx,
        });
      }
      await this.auditService.log({
        entityType: 'accounting_period',
        entityId: id,
        docNo: period.periodCode,
        action: 'CLOSE_PERIOD',
        step: `Closed accounting period ${period.periodCode} (${period.name})`,
        fromStatus: period.status,
        toStatus: 'Closed',
        performedById: user.id,
        performedByName: user.fullName,
        remarks: dto.reason.trim(),
        tx,
      });
      return updated;
    });
  }

  async reopenPeriod(user: AuthenticatedUser, id: number, dto: PeriodStatusChangeDto) {
    if (!isUnrestrictedAdmin(user) && !user.permissions?.accounting?.approve) {
      throw new ForbiddenException('Only Finance Controller / System Administrator can reopen a closed period.');
    }
    const period = await this.prisma.accountingPeriod.findUnique({ where: { id } });
    if (!period) throw new NotFoundException(`Accounting Period #${id} not found.`);
    await assertEntityScope(this.prisma, user, { companyId: period.companyId });
    if (period.status === 'Open') {
      throw new BadRequestException(`Period ${period.periodCode} is already Open.`);
    }

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.accountingPeriod.update({
        where: { id },
        data: {
          status: 'Open',
          reopenedById: user.id,
          reopenedByName: user.fullName,
          reopenedAt: new Date(),
          reopenReason: dto.reason.trim(),
          updateUserId: user.id,
        },
      });
      if (this.changeLogService) {
        await this.changeLogService.logUpdate({
          tableName: 'AccountingPeriod',
          recordId: id,
          recordCode: period.periodCode,
          oldValues: period,
          newValues: updated,
          actor: user,
          tx,
        });
      }
      await this.auditService.log({
        entityType: 'accounting_period',
        entityId: id,
        docNo: period.periodCode,
        action: 'REOPEN_PERIOD',
        step: `Reopened accounting period ${period.periodCode} (${period.name})`,
        fromStatus: period.status,
        toStatus: 'Open',
        performedById: user.id,
        performedByName: user.fullName,
        remarks: dto.reason.trim(),
        tx,
      });
      return updated;
    });
  }

  // ==========================================================================
  // 7. CONTROLLED OPENING BALANCES & MIGRATION BATCHES
  // ==========================================================================

  async listOpeningBatches(user: AuthenticatedUser, companyId?: number) {
    const compFilter = await this.resolveScopedCompanyIds(user, companyId);
    const batches = await this.prisma.openingBalanceBatch.findMany({
      where: {
        ...(compFilter.companyId ? { companyId: compFilter.companyId } : {}),
        ...(compFilter.companyIds ? { companyId: { in: compFilter.companyIds } } : {}),
      },
      include: {
        company: { select: { id: true, name: true } },
        journalEntry: { select: { id: true, entryNo: true, status: true } },
        lines: { orderBy: { rowNo: 'asc' } },
      },
      orderBy: [{ createdAt: 'desc' }],
    });

    return batches.map((b) => ({
      id: b.id,
      batchCode: b.batchCode,
      companyId: b.companyId,
      company: b.company.name,
      branchId: b.branchId,
      asOfDate: formatIsoDate(b.asOfDate),
      baseCurrency: b.baseCurrencyCode,
      description: b.description || '',
      sourceFileName: b.sourceFileName || '',
      status: b.status,
      totalDebitBase: toNumber(b.totalDebitBase),
      totalCreditBase: toNumber(b.totalCreditBase),
      isBalanced: b.isBalanced,
      validationSummary: b.validationSummary || null,
      journalEntryId: b.journalEntryId,
      journalEntryNo: b.journalEntry?.entryNo || null,
      approvedByName: b.approvedByName || '',
      approvedAt: b.approvedAt ? b.approvedAt.toISOString() : null,
      postedAt: b.postedAt ? b.postedAt.toISOString() : null,
      lines: b.lines.map((l) => ({
        id: l.id,
        rowNo: l.rowNo,
        glAccountId: l.glAccountId,
        accountCode: l.accountCode,
        accountName: l.accountName || '',
        currencyCode: l.currencyCode,
        exRate: toNumber(l.exRate, 6),
        debitAmount: toNumber(l.debitAmount),
        creditAmount: toNumber(l.creditAmount),
        debitBase: toNumber(l.debitBase),
        creditBase: toNumber(l.creditBase),
        narration: l.narration || '',
        validationError: l.validationError || null,
      })),
    }));
  }

  async createOpeningBatch(user: AuthenticatedUser, dto: CreateOpeningBalanceBatchDto) {
    await assertEntityScope(this.prisma, user, { companyId: dto.companyId, branchId: dto.branchId });
    if (!dto.lines || dto.lines.length < 2) {
      throw new BadRequestException('An Opening Balance batch requires at least 2 balanced lines.');
    }

    const batchCode =
      dto.batchCode?.trim().toUpperCase() ||
      `OB-${dto.companyId}-${dto.asOfDate}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

    const duplicateBatch = await this.prisma.openingBalanceBatch.findUnique({ where: { batchCode } });
    if (duplicateBatch) {
      throw new ConflictException(`Opening Balance batch "${batchCode}" already exists (re-import blocked).`);
    }

    const baseInfo = await this.fxResolver.getSystemBaseCurrency();
    const allAccounts = await this.prisma.glAccount.findMany();
    const accByCode = new Map(allAccounts.map((a) => [a.code.toUpperCase(), a]));

    let totalDr = new Decimal(0);
    let totalCr = new Decimal(0);
    let errorCount = 0;
    const seenKeys = new Set<string>();
    const validatedLines: Array<{
      rowNo: number;
      glAccountId: number | null;
      accountCode: string;
      accountName: string | null;
      currencyCode: string;
      exRate: Decimal;
      debitAmount: Decimal;
      creditAmount: Decimal;
      debitBase: Decimal;
      creditBase: Decimal;
      branchId: number | null;
      outletId: number | null;
      departmentId: number | null;
      narration: string | null;
      validationError: string | null;
    }> = [];

    for (let i = 0; i < dto.lines.length; i++) {
      const raw = dto.lines[i];
      const code = raw.accountCode.trim().toUpperCase();
      const curCode = (raw.currencyCode || baseInfo.code).trim().toUpperCase();
      const acc = accByCode.get(code) || null;
      const dr = roundMoney(toDecimal(raw.debitAmount ?? 0));
      const cr = roundMoney(toDecimal(raw.creditAmount ?? 0));
      const errs: string[] = [];

      if (!acc) errs.push(`Account code "${code}" not found in Chart of Accounts.`);
      else {
        if (!acc.isActive) errs.push(`Account "${code}" is inactive.`);
        if (acc.isHeader) errs.push(`Account "${code}" is a header account.`);
      }
      if (dr.gt(0) && cr.gt(0)) errs.push('Row cannot have both Debit and Credit.');
      if (dr.eq(0) && cr.eq(0)) errs.push('Row must have a positive Debit or Credit.');
      const dupKey = `${code}:${curCode}:${raw.branchId || ''}:${raw.outletId || ''}`;
      if (seenKeys.has(dupKey)) errs.push(`Duplicate account/currency row "${code} (${curCode})".`);
      seenKeys.add(dupKey);

      let rate = new Decimal(1);
      let drBase = dr;
      let crBase = cr;
      if (raw.exRate && toDecimal(raw.exRate).gt(0)) {
        rate = toDecimal(raw.exRate);
        drBase = roundMoney(dr.times(rate));
        crBase = roundMoney(cr.times(rate));
      } else if (curCode !== baseInfo.code) {
        try {
          const fx = await this.fxResolver.convertToBase(dr.gt(0) ? dr : cr, curCode);
          rate = fx.rate;
          drBase = dr.gt(0) ? roundMoney(fx.baseAmount) : new Decimal(0);
          crBase = cr.gt(0) ? roundMoney(fx.baseAmount) : new Decimal(0);
        } catch {
          errs.push(`Missing active exchange rate for ${curCode}.`);
        }
      }

      totalDr = totalDr.plus(drBase);
      totalCr = totalCr.plus(crBase);
      if (errs.length > 0) errorCount++;

      validatedLines.push({
        rowNo: i + 1,
        glAccountId: acc?.id ?? null,
        accountCode: code,
        accountName: acc?.name ?? null,
        currencyCode: curCode,
        exRate: rate,
        debitAmount: dr,
        creditAmount: cr,
        debitBase: drBase,
        creditBase: crBase,
        branchId: raw.branchId ?? dto.branchId ?? null,
        outletId: raw.outletId ?? null,
        departmentId: raw.departmentId ?? null,
        narration: raw.narration?.trim() || null,
        validationError: errs.length > 0 ? errs.join(' ') : null,
      });
    }

    const diff = roundMoney(totalDr.minus(totalCr));
    const isBalanced = diff.abs().lt(0.01);
    const status = errorCount === 0 && isBalanced ? 'Validated' : 'Draft';

    const created = await this.prisma.openingBalanceBatch.create({
      data: {
        batchCode,
        companyId: dto.companyId,
        branchId: dto.branchId ?? null,
        asOfDate: parseDateOnly(dto.asOfDate),
        baseCurrencyCode: baseInfo.code,
        description: dto.description?.trim() || `Opening Balances as of ${dto.asOfDate}`,
        sourceFileName: dto.sourceFileName?.trim() || null,
        status,
        totalDebitBase: toPrismaDecimal(roundMoney(totalDr)),
        totalCreditBase: toPrismaDecimal(roundMoney(totalCr)),
        isBalanced,
        validationSummary: {
          rowCount: validatedLines.length,
          errorCount,
          differenceBase: toNumber(diff),
          isBalanced,
          readyForApproval: errorCount === 0 && isBalanced,
        } as Prisma.InputJsonValue,
        createdById: user.id,
        createUserId: user.id,
        updateUserId: user.id,
        lines: {
          create: validatedLines.map((l) => ({
            rowNo: l.rowNo,
            glAccountId: l.glAccountId,
            accountCode: l.accountCode,
            accountName: l.accountName,
            currencyCode: l.currencyCode,
            exRate: toPrismaRate(l.exRate),
            debitAmount: toPrismaDecimal(l.debitAmount),
            creditAmount: toPrismaDecimal(l.creditAmount),
            debitBase: toPrismaDecimal(l.debitBase),
            creditBase: toPrismaDecimal(l.creditBase),
            branchId: l.branchId,
            outletId: l.outletId,
            departmentId: l.departmentId,
            narration: l.narration,
            validationError: l.validationError,
          })),
        },
      },
    });

    const list = await this.listOpeningBatches(user, dto.companyId);
    return list.find((b) => b.id === created.id);
  }

  async approveOpeningBatch(user: AuthenticatedUser, id: number) {
    this.assertFinanceAdminOrApprover(user, 'approve opening balance batches');
    const batch = await this.prisma.openingBalanceBatch.findUnique({
      where: { id },
      include: { lines: true },
    });
    if (!batch) throw new NotFoundException(`Opening Balance Batch #${id} not found.`);
    await assertEntityScope(this.prisma, user, { companyId: batch.companyId });
    if (batch.status === 'Posted') {
      throw new BadRequestException(`Batch ${batch.batchCode} is already Posted.`);
    }
    const invalidRows = batch.lines.filter((l) => l.validationError || !l.glAccountId);
    if (invalidRows.length > 0 || !batch.isBalanced) {
      throw new BadRequestException(
        `Cannot approve Opening Balance batch ${batch.batchCode}: ${invalidRows.length} invalid row(s), balanced=${batch.isBalanced}.`,
      );
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.openingBalanceBatch.update({
        where: { id },
        data: {
          status: 'Approved',
          approvedById: user.id,
          approvedByName: user.fullName,
          approvedAt: new Date(),
          updateUserId: user.id,
        },
      });
      await this.auditService.log({
        entityType: 'opening_balance_batch',
        entityId: id,
        docNo: batch.batchCode,
        action: 'APPROVE',
        step: `Approved Opening Balance Batch ${batch.batchCode}`,
        fromStatus: batch.status,
        toStatus: 'Approved',
        performedById: user.id,
        performedByName: user.fullName,
        tx,
      });
    });

    const list = await this.listOpeningBatches(user, batch.companyId);
    return list.find((b) => b.id === id);
  }

  async postOpeningBatch(user: AuthenticatedUser, id: number) {
    this.assertFinanceAdminOrApprover(user, 'post opening balance batches to GL');
    const batch = await this.prisma.openingBalanceBatch.findUnique({
      where: { id },
      include: { lines: { orderBy: { rowNo: 'asc' } } },
    });
    if (!batch) throw new NotFoundException(`Opening Balance Batch #${id} not found.`);
    await assertEntityScope(this.prisma, user, { companyId: batch.companyId });

    // Idempotent replay protection
    if (batch.status === 'Posted' && batch.journalEntryId) {
      const list = await this.listOpeningBatches(user, batch.companyId);
      return list.find((b) => b.id === id);
    }
    if (batch.status !== 'Approved') {
      throw new BadRequestException(
        `Opening Balance Batch ${batch.batchCode} must be Finance-Approved before posting (current: "${batch.status}").`,
      );
    }

    await this.prisma.$transaction(async (tx) => {
      const posted = await this.glAccounting.postJournalEntry({
        postingDate: batch.asOfDate,
        documentDate: batch.asOfDate,
        companyId: batch.companyId,
        branchId: batch.branchId,
        sourceEntityType: 'opening_balance',
        sourceEntityId: batch.id,
        sourceDocNo: batch.batchCode,
        sourceEventKey: `opening_balance_batch:${batch.id}:POST`,
        memo: batch.description || `Opening Balance Migration (${batch.batchCode})`,
        userId: user.id,
        isOpeningBalance: true,
        enforceCashGlBalance: false,
        allowControlAccountOverride: true,
        lines: batch.lines.map((l) => ({
          glAccountId: l.glAccountId,
          currencyCode: l.currencyCode,
          exRate: toDecimal(l.exRate),
          debitAmount: toDecimal(l.debitAmount),
          creditAmount: toDecimal(l.creditAmount),
          branchId: l.branchId,
          outletId: l.outletId,
          departmentId: l.departmentId,
          description: l.narration || `Opening Balance: ${l.accountCode}`,
        })),
        tx,
      });

      await tx.openingBalanceBatch.update({
        where: { id },
        data: {
          status: 'Posted',
          journalEntryId: posted?.entry?.id ?? null,
          postedById: user.id,
          postedAt: new Date(),
          updateUserId: user.id,
        },
      });

      await this.auditService.log({
        entityType: 'opening_balance_batch',
        entityId: id,
        docNo: batch.batchCode,
        action: 'POST',
        step: `Posted Opening Balance Batch ${batch.batchCode} -> JE ${posted?.entry?.entryNo || ''}`,
        fromStatus: 'Approved',
        toStatus: 'Posted',
        performedById: user.id,
        performedByName: user.fullName,
        tx,
      });
    });

    const list = await this.listOpeningBatches(user, batch.companyId);
    return list.find((b) => b.id === id);
  }

  // ==========================================================================
  // 8. OPERATIONAL-TO-GL RECONCILIATION WORKSPACE (SPEC §15)
  // ==========================================================================

  async getReconciliation(user: AuthenticatedUser, companyId?: number) {
    const compFilter = await this.resolveScopedCompanyIds(user, companyId);
    const baseInfo = await this.fxResolver.getSystemBaseCurrency();
    const companyWhere = compFilter.companyId
      ? { companyId: compFilter.companyId }
      : compFilter.companyIds
        ? { companyId: { in: compFilter.companyIds } }
        : {};

    const [
      tb,
      deposits,
      cashierPays,
      mainPays,
      settlements,
      receipts,
      mainSettlements,
      payoutReimbs,
      bankDeposits,
      pettyAdvances,
      pettyBills,
      pettyReturns,
      floatReimbs,
      postedJournals,
      postingEvents,
    ] = await Promise.all([
      this.glAccounting.getTrialBalance({
        companyId: compFilter.companyId,
        companyIds: compFilter.companyIds,
        includeZeroBalances: true,
      }),
      this.prisma.cashDeposit.findMany({ where: { ...companyWhere, status: { notIn: ['Draft', 'Rejected', 'Cancelled', 'Reversed'] } }, select: { id: true, docNo: true, totalBaseAmount: true, status: true } }),
      this.prisma.cashierPayment.findMany({ where: { ...companyWhere, approvalStatus: { notIn: ['Draft', 'Rejected', 'Cancelled'] } }, select: { id: true, docNo: true, baseAmount: true, isReimbursed: true, approvalStatus: true } }),
      this.prisma.mainCashierPayment.findMany({ where: { ...companyWhere, approvalStatus: { notIn: ['Draft', 'Rejected', 'Cancelled'] } }, select: { id: true, docNo: true, baseAmount: true, isReimbursed: true, approvalStatus: true } }),
      this.prisma.cashierSettlement.findMany({ where: { ...companyWhere, status: { notIn: ['Draft', 'Rejected', 'Cancelled'] } }, select: { id: true, docNo: true, totalTransferBase: true, status: true, receipts: { select: { id: true } } } }),
      this.prisma.cashCollectionReceipt.findMany({ where: { ...companyWhere, postedStatus: { notIn: ['Draft', 'Rejected', 'Cancelled'] } }, select: { id: true, docNo: true, receiptBaseAmt: true, postedStatus: true } }),
      this.prisma.mainCashierSettlement.findMany({ where: { ...companyWhere, status: { notIn: ['Draft', 'Rejected', 'Cancelled'] } }, select: { id: true, docNo: true, totalTransferBase: true, status: true } }),
      this.prisma.cashierPayoutReimbursement.findMany({ where: { ...companyWhere, status: { notIn: ['Draft', 'Rejected', 'Cancelled'] } }, select: { id: true, docNo: true, totalSettledAmount: true, status: true } }),
      this.prisma.outletBankDeposit.findMany({ where: { ...companyWhere, status: { notIn: ['Draft', 'Rejected', 'Cancelled'] } }, select: { id: true, docNo: true, settledAmount: true, status: true } }),
      this.prisma.pettyCashAdvance.findMany({ where: { ...companyWhere, status: { notIn: ['Draft', 'Rejected', 'Cancelled'] } }, select: { id: true, docNo: true, baseAmountPaid: true, balanceDue: true, status: true } }),
      this.prisma.pettyCashBillSubmission.findMany({ where: { ...companyWhere, status: { in: ['Verified & Settled', 'Verified', 'Approved', 'Settled', 'Posted'] } }, select: { id: true, docNo: true, totalBillAmount: true, status: true } }),
      this.prisma.pettyCashReturn.findMany({ where: { ...companyWhere, status: { notIn: ['Draft', 'Rejected', 'Cancelled'] } }, select: { id: true, docNo: true, returnAmount: true, status: true } }),
      this.prisma.floatReimbursement.findMany({ where: { ...companyWhere, status: { in: ['Approved', 'Approved for Bank Transfer', 'Posted', 'Reimbursed'] } }, select: { id: true, docNo: true, reimburseAmount: true, status: true } }),
      this.prisma.glJournalEntry.findMany({
        where: { ...companyWhere, status: 'Posted' },
        select: { id: true, entryNo: true, sourceEntityType: true, sourceEntityId: true, sourceDocNo: true },
      }),
      this.prisma.accountingPostingEvent.findMany({
        where: companyWhere,
        orderBy: { lastAttemptAt: 'desc' },
        take: 100,
      }),
    ]);

    const glByKey = new Map<string, { code: string; name: string; balance: number }>();
    const tbByAccId = new Map(tb.accounts.map((a) => [a.glAccountId, a]));

    const keysToCheck: GlMappingKey[] = [
      GL_MAPPING_KEYS.ASSISTANT_CASHIER_CASH,
      GL_MAPPING_KEYS.MAIN_CASHIER_CASH,
      GL_MAPPING_KEYS.CASH_IN_TRANSIT,
      GL_MAPPING_KEYS.OUTLET_CASH_CLEARING,
      GL_MAPPING_KEYS.CASHIER_ADVANCE_CLEARING,
      GL_MAPPING_KEYS.DEPOSIT_CONTROL_CLEARING,
      GL_MAPPING_KEYS.BANK_MAIN_ACCOUNT,
      GL_MAPPING_KEYS.EMPLOYEE_PETTY_CASH_ADVANCE,
      GL_MAPPING_KEYS.PETTY_CASH_FLOAT,
    ];

    for (const key of keysToCheck) {
      try {
        const acc = await this.glAccounting.resolveGlAccount({ companyId: compFilter.companyId, mappingKey: key });
        const row = tbByAccId.get(acc.id);
        glByKey.set(key, {
          code: acc.code,
          name: acc.name,
          balance: row ? row.netBalanceBase : 0,
        });
      } catch {
        glByKey.set(key, { code: '-', name: `Unmapped (${key})`, balance: 0 });
      }
    }

    // Operational subledger totals (strictly Decimal math)
    const opCollected = deposits.reduce((s, d) => s.plus(toDecimal(d.totalBaseAmount)), new Decimal(0));
    const opAsstPaid = cashierPays.reduce((s, p) => s.plus(toDecimal(p.baseAmount)), new Decimal(0));
    const opAsstSettled = settlements.reduce((s, x) => s.plus(toDecimal(x.totalTransferBase)), new Decimal(0));
    const opAsstCashOnHand = roundMoney(opCollected.minus(opAsstPaid).minus(opAsstSettled));

    const opMainReceived = receipts.reduce((s, r) => s.plus(toDecimal(r.receiptBaseAmt)), new Decimal(0));
    const opMainPaid = mainPays.reduce((s, p) => s.plus(toDecimal(p.baseAmount)), new Decimal(0));
    const opMainBankSettled = mainSettlements.reduce((s, x) => s.plus(toDecimal(x.totalTransferBase)), new Decimal(0));
    const opMainCashOnHand = roundMoney(opMainReceived.minus(opMainPaid).minus(opMainBankSettled));

    const opCashInTransit = roundMoney(
      settlements
        .filter((s) => !s.receipts || s.receipts.length === 0)
        .reduce((sum, s) => sum.plus(toDecimal(s.totalTransferBase)), new Decimal(0)),
    );

    const opUnreimbursedPayouts = roundMoney(
      [...cashierPays, ...mainPays]
        .filter((p) => !p.isReimbursed)
        .reduce((sum, p) => sum.plus(toDecimal(p.baseAmount)), new Decimal(0)),
    );

    const opPettyAdvanceOutstanding = roundMoney(
      pettyAdvances.reduce((sum, a) => sum.plus(toDecimal(a.balanceDue)), new Decimal(0)),
    );

    const opPayoutReimbTotal = roundMoney(
      payoutReimbs.reduce((sum, r) => sum.plus(toDecimal(r.totalSettledAmount)), new Decimal(0)),
    );
    const opOutletBankDepositsTotal = roundMoney(
      bankDeposits.reduce((sum, d) => sum.plus(toDecimal(d.settledAmount)), new Decimal(0)),
    );
    const opDepositControlClearing = roundMoney(
      opMainBankSettled.plus(opPayoutReimbTotal).minus(opOutletBankDepositsTotal),
    );
    const glBankAccountsTotal = roundMoney(
      tb.accounts
        .filter((a) => a.category === 'Bank' || a.accountSubType === 'Bank')
        .reduce((sum, a) => sum.plus(toDecimal(a.netBalanceBase)), new Decimal(0)),
    );

    const buildCompareRow = (
      domain: string,
      key: GlMappingKey,
      opBal: Decimal,
      notes: string,
      overrideGl?: { code: string; name: string; balance: number },
    ) => {
      const gl = overrideGl || glByKey.get(key) || { code: '-', name: key, balance: 0 };
      const opNum = toNumber(opBal);
      const diff = toNumber(roundMoney(opBal.minus(toDecimal(gl.balance))));
      return {
        domain,
        mappingKey: key,
        glAccountCode: gl.code,
        glAccountName: gl.name,
        operationalBalance: opNum,
        glBalance: gl.balance,
        difference: diff,
        isMatched: Math.abs(diff) < 0.01,
        notes,
      };
    };

    const comparisons = [
      buildCompareRow(
        'Assistant Cashier Cash on Hand',
        GL_MAPPING_KEYS.ASSISTANT_CASHIER_CASH,
        opAsstCashOnHand,
        'Outlet Collections minus Asst Payments minus Asst Settlements',
      ),
      buildCompareRow(
        'Main Cashier Vault Cash on Hand',
        GL_MAPPING_KEYS.MAIN_CASHIER_CASH,
        opMainCashOnHand,
        'Main Receipts minus Main Payments minus Main Bank Settlements',
      ),
      buildCompareRow(
        'Cash in Transit (Pending Handovers)',
        GL_MAPPING_KEYS.CASH_IN_TRANSIT,
        opCashInTransit,
        'Unreceipted Assistant Cashier Settlements awaiting Main Collection',
      ),
      buildCompareRow(
        'Outlet Cash Collection Clearing',
        GL_MAPPING_KEYS.OUTLET_CASH_CLEARING,
        roundMoney(opCollected),
        'Cumulative Outlet Cash Sales Collections recognized into cash custody',
      ),
      buildCompareRow(
        'Unreimbursed Cashier Payouts',
        GL_MAPPING_KEYS.CASHIER_ADVANCE_CLEARING,
        opUnreimbursedPayouts,
        'Pending Assistant + Main Cashier Payouts awaiting Payout Reimbursement',
      ),
      buildCompareRow(
        'Employee Petty Cash Advances Outstanding',
        GL_MAPPING_KEYS.EMPLOYEE_PETTY_CASH_ADVANCE,
        opPettyAdvanceOutstanding,
        'Open employee petty cash IOU advances pending bill settlement or return',
      ),
      buildCompareRow(
        'Deposit Control Clearing (Bank Settlement Queue)',
        GL_MAPPING_KEYS.DEPOSIT_CONTROL_CLEARING,
        opDepositControlClearing,
        'Main Cashier Bank Settlements + Payout Reimbursements minus Outlet Bank Deposits',
      ),
      buildCompareRow(
        'Bank Ledger Accounts (Confirmed Deposits)',
        GL_MAPPING_KEYS.BANK_MAIN_ACCOUNT,
        opOutletBankDepositsTotal,
        'Outlet Bank Deposits reconciled against all Bank-type GL accounts',
        {
          code: glByKey.get(GL_MAPPING_KEYS.BANK_MAIN_ACCOUNT)?.code || '1040',
          name: 'All Bank Ledger Accounts',
          balance: toNumber(glBankAccountsTotal),
        },
      ),
    ];

    // Check for unposted eligible source transactions
    const postedSet = new Set(postedJournals.map((j) => `${j.sourceEntityType}:${j.sourceEntityId}`));
    const unpostedTransactions: Array<{
      sourceEntityType: string;
      sourceEntityId: number;
      docNo: string;
      status: string;
      amountBase: number;
    }> = [];

    const checkPosted = (
      sourceEntityType: string,
      list: Array<{ id: number; docNo: string; status?: string; approvalStatus?: string; postedStatus?: string; amount: number }>,
    ) => {
      for (const item of list) {
        if (!postedSet.has(`${sourceEntityType}:${item.id}`)) {
          unpostedTransactions.push({
            sourceEntityType,
            sourceEntityId: item.id,
            docNo: item.docNo,
            status: item.status || item.approvalStatus || item.postedStatus || 'Posted',
            amountBase: item.amount,
          });
        }
      }
    };

    checkPosted('cash_deposit', deposits.map((d) => ({ id: d.id, docNo: d.docNo, status: d.status, amount: toNumber(d.totalBaseAmount) })));
    checkPosted('cashier_payment', cashierPays.map((p) => ({ id: p.id, docNo: p.docNo, approvalStatus: p.approvalStatus, amount: toNumber(p.baseAmount) })));
    checkPosted('main_cashier_payment', mainPays.map((p) => ({ id: p.id, docNo: p.docNo, approvalStatus: p.approvalStatus, amount: toNumber(p.baseAmount) })));
    checkPosted('cashier_settlement', settlements.map((s) => ({ id: s.id, docNo: s.docNo, status: s.status, amount: toNumber(s.totalTransferBase) })));
    checkPosted('cash_collection_receipt', receipts.map((r) => ({ id: r.id, docNo: r.docNo, postedStatus: r.postedStatus, amount: toNumber(r.receiptBaseAmt) })));
    checkPosted('main_cashier_settlement', mainSettlements.map((s) => ({ id: s.id, docNo: s.docNo, status: s.status, amount: toNumber(s.totalTransferBase) })));
    checkPosted('cashier_payout_reimbursement', payoutReimbs.map((r) => ({ id: r.id, docNo: r.docNo, status: r.status, amount: toNumber(r.totalSettledAmount) })));
    checkPosted('outlet_bank_deposit', bankDeposits.map((d) => ({ id: d.id, docNo: d.docNo, status: d.status, amount: toNumber(d.settledAmount) })));
    checkPosted('petty_cash_advance_payment', pettyAdvances.map((a) => ({ id: a.id, docNo: a.docNo, status: a.status, amount: toNumber(a.baseAmountPaid) })));
    checkPosted('petty_cash_bill', pettyBills.map((b) => ({ id: b.id, docNo: b.docNo, status: b.status, amount: toNumber(b.totalBillAmount) })));
    checkPosted('petty_cash_return', pettyReturns.map((r) => ({ id: r.id, docNo: r.docNo, status: r.status, amount: toNumber(r.returnAmount) })));
    checkPosted('float_reimbursement', floatReimbs.map((r) => ({ id: r.id, docNo: r.docNo, status: r.status, amount: toNumber(r.reimburseAmount) })));

    const failedEvents = postingEvents.filter((e) => e.status === 'Failed');
    const replayedEvents = postingEvents.filter((e) => e.status === 'Replayed' || e.attemptCount > 1);

    return {
      baseCurrency: baseInfo.code,
      trialBalanceBalanced: tb.isBalanced,
      trialBalanceTotalDebit: tb.totalClosingDebit,
      trialBalanceTotalCredit: tb.totalClosingCredit,
      totalPostedJournals: postedJournals.length,
      comparisons,
      unpostedTransactions,
      failedPostingEvents: failedEvents.map((e) => ({
        id: e.id,
        eventKey: e.eventKey,
        sourceEntityType: e.sourceEntityType,
        sourceEntityId: e.sourceEntityId,
        sourceDocNo: e.sourceDocNo,
        eventType: e.eventType,
        errorMessage: e.errorMessage || '',
        attemptCount: e.attemptCount,
        lastAttemptAt: e.lastAttemptAt.toISOString(),
      })),
      replayedPostingEvents: replayedEvents.map((e) => ({
        id: e.id,
        eventKey: e.eventKey,
        sourceEntityType: e.sourceEntityType,
        sourceEntityId: e.sourceEntityId,
        sourceDocNo: e.sourceDocNo,
        journalEntryId: e.journalEntryId,
        attemptCount: e.attemptCount,
        lastAttemptAt: e.lastAttemptAt.toISOString(),
      })),
    };
  }
}
