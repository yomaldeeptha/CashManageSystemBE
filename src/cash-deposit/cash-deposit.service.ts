import {
  BadRequestException,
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
  resolveApprovalStatusMap,
  resolveSingleApprovalStatus,
  ResolvedApprovalMeta,
} from '../approvals/approval-status.util';
import { ExchangeRateResolverService } from '../common/services/exchange-rate-resolver.service';
import { NumberSeriesGeneratorService } from '../common/services/number-series-generator.service';
import {
  GL_MAPPING_KEYS,
  GlAccountingService,
  GlMappingKey,
} from '../common/services/gl-accounting.service';
import {
  postApprovedCashDepositGl,
  postApprovedCashierSettlementGl,
} from '../common/services/document-gl-posting.helper';
import { AuthenticatedUser } from '../common/interfaces/authenticated-user.interface';
import {
  applyEntityScopeToWhere,
  assertEntityScope,
  getEffectiveScope,
} from '../common/utils/scope.util';
import {
  DecimalInput,
  formatIsoDate,
  parseDateOnly,
  roundMoney,
  toDecimal,
  toNumber,
  toPrismaDecimal,
  toPrismaRate,
} from '../common/utils/decimal.util';
import {
  CreateCashDepositDto,
  CreateCashierPaymentDto,
  CreateCashierSettlementDto,
  CreateCollectionReceiptDto,
  CreateMainCashierSettlementDto,
  CreateOutletBankDepositDto,
  CreatePayoutReimbursementDto,
  ExecuteDepositControlReconciliationDto,
  ImportBankStatementDto,
  UpsertGlMappingDto,
} from './dto/cash-deposit.dto';
import { ApprovalDecisionDto } from '../approvals/dto/approvals.dto';

@Injectable()
export class CashDepositService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    private readonly approvalsService: ApprovalsService,
    private readonly fxResolver: ExchangeRateResolverService,
    private readonly numberSeries: NumberSeriesGeneratorService,
    @Optional() private readonly changeLogService?: ChangeLogService,
    @Optional() private readonly glAccounting?: GlAccountingService,
  ) { }

  /**
   * Resolves an Employee / Cashier's linked Chart of Account (GL) ID if assigned.
   */
  private async resolveEmployeeGlAccountId(
    db: PrismaService | Prisma.TransactionClient,
    employeeId?: number | null,
  ): Promise<number | null> {
    if (!employeeId || !db.employee?.findUnique) return null;
    const emp = await db.employee.findUnique({
      where: { id: employeeId },
      select: { glAccountId: true },
    });
    return emp?.glAccountId ?? null;
  }

  /**
   * Resolves an Outlet's linked Chart of Account (GL) ID, checking primary outlet first
   * (e.g. From Outlet or To Outlet) and optionally falling back to operating outlet.
   */
  private async resolveOutletGlAccountId(
    db: PrismaService | Prisma.TransactionClient,
    primaryOutletId?: number | null,
    fallbackOutletId?: number | null,
  ): Promise<number | null> {
    if (!db.outlet?.findUnique) return null;
    if (primaryOutletId) {
      const primary = await db.outlet.findUnique({
        where: { id: primaryOutletId },
        select: { glAccountId: true },
      });
      if (primary?.glAccountId) return primary.glAccountId;
    }
    if (fallbackOutletId && fallbackOutletId !== primaryOutletId) {
      const fallback = await db.outlet.findUnique({
        where: { id: fallbackOutletId },
        select: { glAccountId: true },
      });
      if (fallback?.glAccountId) return fallback.glAccountId;
    }
    return null;
  }

  /**
   * Standard Accounting Helper: Posts balanced double-entry GL for Outlet Cash Collection (Step 1).
   * Dr Receiving Collector / Assistant Cashier GL (Employee GL -> Payment Type GL -> ASSISTANT_CASHIER_CASH)
   * Dr/Cr Cash Over/Short Variance GL (if submitted != receipt in envelope mode)
   * Cr Submitted Cashier / From Outlet GL (Submitted Cashier GL -> From Outlet GL -> Operating Outlet GL -> OUTLET_CASH_CLEARING)
   */
  private async postCashDepositGl(
    tx: Prisma.TransactionClient,
    params: {
      depositId: number;
      docNo: string;
      postingDate: Date;
      companyId: number;
      branchId: number;
      outletId: number;
      fromOutletId?: number | null;
      cashierId: number;
      cashierGlAccountId?: number | null;
      submittedCashierId?: number | null;
      submittedCashierGlAccountId?: number | null;
      fromOutletGlAccountId?: number | null;
      outletGlAccountId?: number | null;
      paymentTypeGlAccountId?: number | null;
      isEnvelopeMode: boolean;
      envelopeNo: string;
      userId: number;
      lines: Array<{
        currencyCode: string;
        submittedAmount: Decimal;
        amount: Decimal;
        difference: Decimal;
        rate: Decimal;
      }>;
    },
  ) {
    if (!this.glAccounting) return;
    await this.glAccounting.reverseBySource(
      {
        sourceEntityType: 'cash_deposit',
        sourceEntityId: params.depositId,
        reason: 'Superseded by updated posting',
        userId: params.userId,
        postingDate: params.postingDate,
      },
      tx,
    );

    const debitCollectorGlId =
      params.cashierGlAccountId ??
      (await this.resolveEmployeeGlAccountId(tx, params.cashierId)) ??
      params.paymentTypeGlAccountId ??
      undefined;

    const creditSourceGlId =
      params.submittedCashierGlAccountId ??
      (await this.resolveEmployeeGlAccountId(tx, params.submittedCashierId)) ??
      params.fromOutletGlAccountId ??
      params.outletGlAccountId ??
      (await this.resolveOutletGlAccountId(tx, params.fromOutletId, params.outletId)) ??
      undefined;

    const glLines: Array<{
      glAccountId?: number | null;
      mappingKey?: GlMappingKey;
      currencyCode: string;
      exRate: Decimal;
      debitAmount?: Decimal;
      creditAmount?: Decimal;
      outletId?: number | null;
      cashierId?: number | null;
      description: string;
    }> = [];

    for (const l of params.lines) {
      if (l.amount.lte(0) && l.submittedAmount.lte(0)) continue;
      if (l.amount.gt(0)) {
        glLines.push({
          glAccountId: debitCollectorGlId,
          mappingKey: GL_MAPPING_KEYS.ASSISTANT_CASHIER_CASH,
          currencyCode: l.currencyCode,
          exRate: l.rate,
          debitAmount: l.amount,
          outletId: params.outletId,
          cashierId: params.cashierId,
          description: `Outlet Cash Collection ${params.docNo} (${params.envelopeNo})`,
        });
      }
      const clearingCredit = params.isEnvelopeMode && l.submittedAmount.gt(0) ? l.submittedAmount : l.amount;
      if (params.isEnvelopeMode && l.difference.abs().gt(0.009)) {
        if (l.difference.gt(0)) {
          // Shortage: submitted > actual receipt -> Dr Cash Over/Short Expense
          glLines.push({
            mappingKey: GL_MAPPING_KEYS.CASH_OVER_SHORT_VARIANCE,
            currencyCode: l.currencyCode,
            exRate: l.rate,
            debitAmount: l.difference,
            outletId: params.fromOutletId ?? params.outletId,
            cashierId: params.submittedCashierId ?? params.cashierId,
            description: `Collection Shortage Variance (${params.docNo})`,
          });
        } else {
          // Overage: actual receipt > submitted -> Cr Cash Over/Short
          glLines.push({
            mappingKey: GL_MAPPING_KEYS.CASH_OVER_SHORT_VARIANCE,
            currencyCode: l.currencyCode,
            exRate: l.rate,
            creditAmount: l.difference.abs(),
            outletId: params.fromOutletId ?? params.outletId,
            cashierId: params.submittedCashierId ?? params.cashierId,
            description: `Collection Overage Variance (${params.docNo})`,
          });
        }
      }
      if (clearingCredit.gt(0)) {
        glLines.push({
          glAccountId: creditSourceGlId,
          mappingKey: GL_MAPPING_KEYS.OUTLET_CASH_CLEARING,
          currencyCode: l.currencyCode,
          exRate: l.rate,
          creditAmount: clearingCredit,
          outletId: params.fromOutletId ?? params.outletId,
          cashierId: params.submittedCashierId ?? params.cashierId,
          description: `Submitted Outlet Cash Handover (${params.docNo})`,
        });
      }
    }

    if (glLines.length >= 2) {
      await this.glAccounting.postJournalEntry({
        postingDate: params.postingDate,
        companyId: params.companyId,
        branchId: params.branchId,
        outletId: params.outletId,
        sourceEntityType: 'cash_deposit',
        sourceEntityId: params.depositId,
        sourceDocNo: params.docNo,
        memo: `Outlet Cash Collection ${params.docNo} (${params.envelopeNo})`,
        userId: params.userId,
        enforceCashGlBalance: false,
        lines: glLines,
        tx,
      });
    }
  }

  private async getCurrencyByCode(code: string) {
    const cur = await this.prisma.currency.findUnique({
      where: { code: code.trim().toUpperCase() },
    });
    if (!cur) {
      throw new BadRequestException(`Currency "${code}" is not registered in Currency Master.`);
    }
    return cur;
  }

  /**
   * Resolves company/branch/outlet safely when Outlet or Branch fields are hidden on the UI.
   */
  private async resolveScopeWithFallback(
    user: AuthenticatedUser,
    input: { companyId: number; branchId?: number; outletId?: number },
  ) {
    let resolvedBranchId = input.branchId;
    let resolvedOutletId = input.outletId;

    // When Outlet is provided and Branch is hidden/omitted (or stale), derive Branch from Outlet
    if (resolvedOutletId && !resolvedBranchId) {
      const outletRec = await this.prisma.outlet.findUnique({
        where: { id: resolvedOutletId },
        select: { id: true, branchId: true },
      });
      if (outletRec) {
        resolvedBranchId = outletRec.branchId;
      }
    }

    if (!resolvedOutletId) {
      const outletWhere: Prisma.OutletWhereInput = {
        isActive: true,
        branch: { companyId: input.companyId },
      };
      if (resolvedBranchId) {
        outletWhere.branchId = resolvedBranchId;
      }
      const firstOutlet = await this.prisma.outlet.findFirst({
        where: outletWhere,
        orderBy: { id: 'asc' },
      });
      if (firstOutlet) {
        resolvedOutletId = firstOutlet.id;
        resolvedBranchId = resolvedBranchId || firstOutlet.branchId;
      }
    }

    if (!resolvedBranchId) {
      const firstBranch = await this.prisma.branch.findFirst({
        where: { companyId: input.companyId },
        orderBy: { id: 'asc' },
      });
      if (firstBranch) resolvedBranchId = firstBranch.id;
    }

    const scope = await assertEntityScope(this.prisma, user, {
      companyId: input.companyId,
      branchId: resolvedBranchId,
      outletId: resolvedOutletId,
    });

    return {
      companyId: scope.companyId,
      branchId: scope.branchId,
      outletId: scope.outletId || resolvedOutletId || 1,
    };
  }

  // ============================================================================
  // PROCESS 1 HELPERS: PENDING SECURITY ENVELOPES & LIVE BALANCE IN HAND
  // ============================================================================

  async listPendingEnvelopes(
    user: AuthenticatedUser,
    query?: { companyId?: number; outletId?: string },
  ) {
    const scope = await getEffectiveScope(this.prisma, user);
    const where: Prisma.SalesReconciliationWhereInput = {
      linkedCashDepositId: null,
      status: { notIn: ['Cancelled', 'Reversed'] },
    };
    applyEntityScopeToWhere(
      where as Record<string, unknown>,
      scope,
      { companyId: query?.companyId, outletId: query?.outletId },
      { includeBranch: true, includeOutlet: true },
    );

    const recons = await this.prisma.salesReconciliation.findMany({
      where,
      include: {
        company: true,
        branch: true,
        outlet: true,
        cashier: true,
        shift: true,
        lines: { include: { currency: true, paymentType: true } },
      },
      orderBy: [{ docDate: 'desc' }, { id: 'desc' }],
      take: 100,
    });

    const baseInfo = await this.fxResolver.getSystemBaseCurrency();
    const localCurrencyCode = baseInfo.operationalCurrency || 'MVR';
    const baseToLocalRate = await this.fxResolver.resolveRate(baseInfo.code, localCurrencyCode);

    const envelopes = await Promise.all(
      recons.map(async (r) => {
        const cashLines = r.lines.filter((l) =>
          String(l.paymentTypeName || l.paymentType?.name || '').toLowerCase().includes('cash'),
        );
        const effectiveLines = cashLines.length > 0 ? cashLines : r.lines;

        const byCurrency = new Map<
          string,
          { currency: string; submittedAmount: Decimal; exRate: Decimal; baseAmount: Decimal }
        >();

        for (const line of effectiveLines) {
          const code = line.currency?.code || r.baseCurrencyCode || baseInfo.code;
          const amt = toDecimal(line.amount);
          const { rate, baseAmount } = await this.fxResolver.convertToBase(amt, code);
          const cur = byCurrency.get(code);
          if (cur) {
            cur.submittedAmount = cur.submittedAmount.plus(amt);
            cur.baseAmount = cur.baseAmount.plus(baseAmount);
          } else {
            byCurrency.set(code, {
              currency: code,
              submittedAmount: amt,
              exRate: rate,
              baseAmount,
            });
          }
        }

        if (byCurrency.size === 0) {
          const fallbackCode = r.baseCurrencyCode || baseInfo.code;
          const fallbackAmt = toDecimal(r.totalCollectionBase || r.netSales || 0);
          const { rate, baseAmount } = await this.fxResolver.convertToBase(fallbackAmt, fallbackCode);
          byCurrency.set(fallbackCode, {
            currency: fallbackCode,
            submittedAmount: fallbackAmt,
            exRate: rate,
            baseAmount,
          });
        }

        const currencies = Array.from(byCurrency.values()).map((c) => ({
          currency: c.currency,
          submittedAmount: toNumber(c.submittedAmount),
          exRate: toNumber(c.exRate, 6),
          baseAmount: toNumber(c.baseAmount),
        }));

        const totalSubmittedBase = currencies.reduce((s, c) => s + c.baseAmount, 0);

        // Compute suggested default denomination breakdown per currency for quick verification
        const denomSteps: Record<string, number[]> = {
          USD: [100, 50, 20, 10, 5, 1],
          EUR: [100, 50, 20, 10, 5],
          MVR: [1000, 500, 100, 50, 20, 10, 5],
          LKR: [5000, 1000, 500, 100, 50, 20],
        };
        const denominations: Record<string, Record<string, number>> = {};
        for (const c of currencies) {
          const steps = denomSteps[c.currency] || [100, 50, 20, 10, 5, 1];
          let rem = Math.floor(c.submittedAmount);
          const counts: Record<string, number> = {};
          for (const d of steps) {
            if (rem >= d) {
              counts[String(d)] = Math.floor(rem / d);
              rem = rem % d;
            }
          }
          denominations[c.currency] = counts;
        }

        return {
          envelopeNo: `ENV-${r.docNo}`,
          sourceReconId: r.id,
          reconDocNo: r.docNo,
          docDate: formatIsoDate(r.docDate),
          shiftName: r.shift?.name || r.shiftStatus || 'Day-End Closing',
          companyId: r.companyId,
          company: r.company.name,
          branchId: r.branchId,
          branch: r.branch.name,
          outletId: r.outletId,
          outlet: r.outlet.name,
          submittedCashierId: r.cashierId || null,
          submittedCashier: r.cashier?.name || r.lines[0]?.cashierName || 'Outlet Cashier',
          submittedCashierEmpNo: r.cashier?.empNo || '',
          totalSubmittedBase: toNumber(totalSubmittedBase),
          totalSubmittedLocal: toNumber(new Decimal(totalSubmittedBase).times(baseToLocalRate)),
          localCurrencyCode,
          baseCurrency: baseInfo.code,
          currencies,
          denominations,
        };
      }),
    );

    return envelopes;
  }

  async getBalanceInHand(
    user: AuthenticatedUser,
    query?: {
      currency?: string;
      companyId?: number;
      companyOnly?: boolean;
      floatAccountId?: number;
      cashierLevel?: string;
      cashierId?: number;
      cashierName?: string;
    },
  ) {
    const baseInfo = await this.fxResolver.getSystemBaseCurrency();
    const requestedCurrency = (query?.currency || baseInfo.code).trim().toUpperCase();
    const localCurrencyCode = baseInfo.operationalCurrency || 'MVR';
    const localSymbol = baseInfo.operationalSymbol || 'Rf';
    const baseToLocalRate = await this.fxResolver.resolveRate(baseInfo.code, localCurrencyCode);
    const isMain = String(query?.cashierLevel || '').toLowerCase().includes('main');

    // When a specific cashier is identified OR when computing Main Cashier level balance,
    // compute exact live balance across ALL companies (prior settlements, assigned floats,
    // collections/receipts, and payments) via getSettlementAutoLoad.
    const hasCashierTarget = Boolean(
      (query?.cashierId && Number.isFinite(query.cashierId)) ||
      (query?.cashierName && query.cashierName.trim()),
    );
    const restrictToSingleCompany = Boolean(query?.companyOnly && query?.companyId);
    if (hasCashierTarget || isMain) {
      const todayIso = formatIsoDate(new Date()) || undefined;
      let auto = await this.getSettlementAutoLoad(user, {
        ...(restrictToSingleCompany ? { companyId: query?.companyId, companyOnly: true } : {}),
        fromCashierId: hasCashierTarget ? query?.cashierId : undefined,
        fromCashier: hasCashierTarget ? query?.cashierName?.trim() : undefined,
        fromDate: todayIso,
        toDate: todayIso,
        cashierLevel: query?.cashierLevel,
        ...(!hasCashierTarget && isMain ? { companyWideMainVault: true } : {}),
      });

      // For Main Cashier Payments: if the targeted user (e.g. an Admin or unlinked employee)
      // has zero personal rows/balance, fall back to the consolidated Main Cashier vault balance
      // across all companies (Main Cash Collection Receipts + Main Floats - Main Cashier Payments - Main Settlements).
      if (isMain && hasCashierTarget) {
        const hasAnyPositiveRow = (auto.rows || []).some((r) => toDecimal(r.closingBalance).gt(0));
        if (!hasAnyPositiveRow) {
          const vaultAuto = await this.getSettlementAutoLoad(user, {
            ...(restrictToSingleCompany ? { companyId: query?.companyId, companyOnly: true } : {}),
            fromDate: todayIso,
            toDate: todayIso,
            cashierLevel: 'Main Cashier',
            companyWideMainVault: true,
          });
          if ((vaultAuto.rows || []).some((r) => toDecimal(r.closingBalance).gt(0))) {
            auto = vaultAuto;
          }
        }
      }

      // getSettlementAutoLoad already deducts same-day/in-range settlements for both Assistant & Main Cashiers
      const adjustedRows = (auto.rows || []).map((r) => ({ ...r }));

      const matchedRow = adjustedRows.find(
        (r) => String(r.currency || '').toUpperCase() === requestedCurrency,
      );
      let balanceInCurrency = matchedRow ? toDecimal(matchedRow.closingBalance) : new Decimal(0);

      // If no movement row in requestedCurrency yet, check explicitly chosen float account if owned/unassigned
      let explicitFloatGlAccountId: number | null = null;
      if (query?.floatAccountId && this.prisma.floatAccount?.findUnique) {
        const exactFloat = await this.prisma.floatAccount.findUnique({
          where: { id: query.floatAccountId },
          include: { currency: true },
        });
        if (exactFloat) {
          explicitFloatGlAccountId = exactFloat.glAccountId ?? null;
          if (
            !matchedRow &&
            exactFloat.isActive &&
            exactFloat.currency.code.toUpperCase() === requestedCurrency &&
            (!exactFloat.assignedEmployeeId ||
              !auto.fromCashierId ||
              exactFloat.assignedEmployeeId === auto.fromCashierId)
          ) {
            balanceInCurrency = toDecimal(exactFloat.currentBalance);
          }
        }
      }

      const totalBase = toDecimal(auto.totalClosingBase ?? 0);
      const totalLocal = toDecimal(auto.totalClosingLocal ?? roundMoney(totalBase.times(baseToLocalRate)));

      // Attach live Standard Accounting GL Balance for the relevant Cash GL account (summed across all companies by default)
      let glSummary: {
        glAccountId: number;
        glAccountCode: string;
        glAccountName: string;
        glBalanceInCurrency: number;
        glBalanceBase: number;
      } | null = null;
      if (this.glAccounting) {
        try {
          const employeeGlAccountId = await this.resolveEmployeeGlAccountId(this.prisma, auto.fromCashierId);
          const glAcc = await this.glAccounting.resolveGlAccount({
            companyId: query?.companyId ?? null,
            explicitGlAccountId: employeeGlAccountId ?? explicitFloatGlAccountId,
            mappingKey: isMain ? GL_MAPPING_KEYS.MAIN_CASHIER_CASH : GL_MAPPING_KEYS.ASSISTANT_CASHIER_CASH,
          });
          const glBal = await this.glAccounting.getAccountBalance({
            glAccountId: glAcc.id,
            ...(restrictToSingleCompany ? { companyId: query?.companyId } : {}),
            currencyCode: requestedCurrency,
          });
          glSummary = {
            glAccountId: glAcc.id,
            glAccountCode: glAcc.code,
            glAccountName: glAcc.name,
            glBalanceInCurrency: glBal.netBalance,
            glBalanceBase: glBal.netBalanceBase,
          };
        } catch {
          // Non-blocking when GL catalog is unavailable in isolated unit tests
        }
      }

      return {
        currency: requestedCurrency,
        balanceInHand: toNumber(roundMoney(balanceInCurrency)),
        cashierId: auto.fromCashierId,
        cashierName: auto.fromCashier,
        baseCurrency: baseInfo.code,
        totalBalanceBase: toNumber(roundMoney(totalBase)),
        totalBalanceBaseUSD: toNumber(roundMoney(totalBase)),
        localCurrencyCode: auto.localCurrencyCode || localCurrencyCode,
        localCurrencySymbol: auto.localCurrencySymbol || localSymbol,
        totalBalanceLocal: toNumber(roundMoney(totalLocal)),
        totalBalanceLocalMVR: toNumber(roundMoney(totalLocal)),
        baseToLocalRate: toNumber(baseToLocalRate, 6),
        usdToLocalRate: toNumber(baseToLocalRate, 6),
        glAccount: glSummary,
        rows: adjustedRows,
      };
    }

    // Exclude Petty Cash imprest floats (mapped to PETTY_CASH_FLOAT, e.g. 1020) from Cash Collection balances
    const pettyCashFloatGlIds = new Set<number>();
    if (typeof this.prisma.glAccountMapping?.findMany === 'function') {
      const pcMappings = await this.prisma.glAccountMapping.findMany({
        where: { isActive: true, mappingKey: GL_MAPPING_KEYS.PETTY_CASH_FLOAT },
        select: { glAccountId: true },
      });
      for (const m of pcMappings) {
        if (m.glAccountId) pettyCashFloatGlIds.add(m.glAccountId);
      }
    }

    const cur = await this.prisma.currency.findUnique({ where: { code: requestedCurrency } });
    const floats = (
      await this.prisma.floatAccount.findMany({
        where: { isActive: true },
        include: { currency: true },
      })
    ).filter((f) => !(f.glAccountId && pettyCashFloatGlIds.has(f.glAccountId)));

    // Currency-wise available balance in hand
    let matchingFloats = floats.filter((f) => f.currency.code.toUpperCase() === requestedCurrency);
    if (query?.floatAccountId) {
      const exact = floats.find((f) => f.id === query.floatAccountId);
      if (exact && exact.currency.code.toUpperCase() === requestedCurrency) {
        matchingFloats = [exact];
      }
    } else if (matchingFloats.length > 1) {
      const levelFiltered = matchingFloats.filter((f) => {
        const name = f.name.toLowerCase();
        return isMain ? name.includes('main') || name.includes('central') || name.includes('treasury') : !name.includes('central');
      });
      if (levelFiltered.length > 0) matchingFloats = levelFiltered;
    }

    let balanceInCurrency = matchingFloats.reduce(
      (sum, f) => sum.plus(toDecimal(f.currentBalance)),
      new Decimal(0),
    );

    // If no float account exists for this currency, compute net cash collections minus payments in this currency
    if (matchingFloats.length === 0 && cur) {
      const [colAgg, payAgg, mainPayAgg] = await Promise.all([
        this.prisma.cashDepositCurrency.aggregate({
          where: {
            currencyId: cur.id,
            cashDeposit: { status: { in: ['Approved', 'Submitted', 'Posted'] } },
          },
          _sum: { amount: true },
        }),
        this.prisma.cashierPayment.aggregate({
          where: { currencyId: cur.id, approvalStatus: { notIn: ['Rejected', 'Cancelled'] } },
          _sum: { amount: true },
        }),
        this.prisma.mainCashierPayment.aggregate({
          where: { currencyId: cur.id, approvalStatus: { notIn: ['Rejected', 'Cancelled'] } },
          _sum: { amount: true },
        }),
      ]);
      balanceInCurrency = toDecimal(colAgg._sum.amount ?? 0)
        .minus(toDecimal(payAgg._sum.amount ?? 0))
        .minus(toDecimal(mainPayAgg._sum.amount ?? 0));
      if (balanceInCurrency.lt(0)) balanceInCurrency = new Decimal(0);
    }

    // Total across all float accounts converted to System Base Currency and Local Operational Currency
    let totalBase = new Decimal(0);
    for (const f of floats) {
      const { baseAmount } = await this.fxResolver.convertToBase(toDecimal(f.currentBalance), f.currency.code);
      totalBase = totalBase.plus(baseAmount);
    }

    const totalLocal = roundMoney(totalBase.times(baseToLocalRate));

    return {
      currency: requestedCurrency,
      balanceInHand: toNumber(roundMoney(balanceInCurrency)),
      cashierId: null as number | null,
      cashierName: '',
      baseCurrency: baseInfo.code,
      totalBalanceBase: toNumber(roundMoney(totalBase)),
      totalBalanceBaseUSD: toNumber(roundMoney(totalBase)),
      localCurrencyCode,
      localCurrencySymbol: localSymbol,
      totalBalanceLocal: toNumber(totalLocal),
      totalBalanceLocalMVR: toNumber(totalLocal),
      baseToLocalRate: toNumber(baseToLocalRate, 6),
      usdToLocalRate: toNumber(baseToLocalRate, 6),
      glAccount: null as {
        glAccountId: number;
        glAccountCode: string;
        glAccountName: string;
        glBalanceInCurrency: number;
        glBalanceBase: number;
      } | null,
      rows: [] as Array<{
        currency: string;
        currencyName: string;
        symbol: string;
        exRate: number;
        openingBalance: number;
        collection: number;
        cashOut: number;
        closingBalance: number;
        transferAmount: number;
        denominations: Record<string, number>;
        suggestedDenominations: Record<string, number>;
      }>,
    };
  }

  // ============================================================================
  // TAB 1: OUTLET CASH COLLECTION (SCREEN 01)
  // ============================================================================

  private async serializeDeposit(
    d: Prisma.CashDepositGetPayload<{
      include: {
        company: true;
        branch: true;
        outlet: true;
        fromOutlet: true;
        cashier: true;
        cashCollector: true;
        paymentType: true;
        currencies: { include: { currency: true } };
        denominations: { include: { currency: true } };
      };
    }>,
    preloaded?: {
      attachments?: Array<{ id: number; fileName: string; fileSizeLabel: string; docType: string; remark: string | null; createdAt: Date; uploadedByName: string }>;
      auditLogs?: Array<{ step: string; performedByName: string; createdAt: Date; toStatus: string | null; action: string }>;
      approvalMeta?: ResolvedApprovalMeta;
    },
  ) {
    const [attachments, auditLogs, approvalMeta] = preloaded
      ? [
        preloaded.attachments || [],
        preloaded.auditLogs || [],
        preloaded.approvalMeta || (await resolveSingleApprovalStatus(this.prisma, 'cash_deposit', d.id)),
      ]
      : await Promise.all([
        this.prisma.documentAttachment.findMany({
          where: { entityType: 'cash_deposit', entityId: d.id },
          orderBy: { createdAt: 'desc' },
        }),
        this.prisma.auditLog.findMany({
          where: { entityType: 'cash_deposit', entityId: d.id },
          orderBy: { createdAt: 'asc' },
        }),
        resolveSingleApprovalStatus(this.prisma, 'cash_deposit', d.id),
      ]);

    const denomMap: Record<string, Record<string, number>> = {};
    for (const dn of d.denominations) {
      const code = dn.currency.code;
      if (!denomMap[code]) denomMap[code] = {};
      const val = toNumber(dn.denominationValue, 2);
      denomMap[code][Number.isInteger(val) ? String(val) : String(val)] = dn.noteCount;
    }

    return {
      id: d.id,
      docNo: d.docNo,
      docDate: formatIsoDate(d.docDate),
      collectionDate: formatIsoDate(d.collectionDate),
      collectionTime: d.collectionTime,
      companyId: d.companyId,
      company: d.company.name,
      branchId: d.branchId,
      branch: d.branch.name,
      outletId: d.outletId,
      outlet: d.outlet.name,
      fromOutletId: d.fromOutletId ?? null,
      fromOutlet: d.fromOutlet?.name || '',
      fromOutletCode: d.fromOutlet?.code || '',
      cashierId: d.cashierId,
      cashier: d.cashier.name,
      cashierEmpNo: d.cashier.empNo,
      cashCollectorId: d.cashCollectorId,
      cashCollector: d.cashCollector.name,
      cashCollectorEmpNo: d.cashCollector.empNo,
      createdById: d.createdById ?? d.createUserId ?? null,
      paymentTypeId: d.paymentTypeId,
      collectionType: d.paymentType.name,
      envelopeNo: d.envelopeNo,
      collectionMode: d.collectionMode || 'envelope',
      sourceReconId: d.sourceReconId || null,
      receiveFrom: d.receiveFrom || '',
      baseCurrency: d.baseCurrencyCode,
      totalSubmittedBase: toNumber(d.totalSubmittedBase),
      totalBaseUSD: toNumber(d.totalBaseAmount),
      totalBaseAmount: toNumber(d.totalBaseAmount),
      totalDifferenceBase: toNumber(d.totalDifferenceBase),
      differenceNarration: d.differenceNarration || '',
      isReconciled: d.isReconciled || false,
      status: d.status,
      approvalStatus: approvalMeta.approvalStatus,
      approvalInstanceId: approvalMeta.approvalInstanceId,
      approvalStageName: approvalMeta.approvalStageName,
      remark: d.remark || '',
      currencies: d.currencies.map((c) => ({
        id: c.id,
        currency: c.currency.code,
        submittedAmount: toNumber(c.submittedAmount),
        amount: toNumber(c.amount),
        difference: toNumber(c.difference),
        exRate: toNumber(c.exRate, 6),
        baseAmount: toNumber(c.baseAmount),
      })),
      denominations: denomMap,
      hasAttachment: attachments.length > 0,
      attachmentName: attachments[0]?.fileName || null,
      attachments: attachments.map((a) => ({
        id: a.id,
        fileName: a.fileName,
        fileSize: a.fileSizeLabel,
        type: a.docType,
        docType: a.docType,
        remark: a.remark,
        uploadDate: formatIsoDate(a.createdAt),
        uploadedBy: a.uploadedByName,
        downloadUrl: `/api/v1/attachments/${a.id}/download`,
      })),
      auditTrail: auditLogs.map((log) => ({
        step: log.step,
        user: log.performedByName,
        time: log.createdAt.toISOString(),
        status: log.toStatus || log.action,
      })),
    };
  }

  async listDeposits(
    user: AuthenticatedUser,
    query?: {
      companyId?: number;
      outletId?: string;
      status?: string;
      search?: string;
      page?: number;
      limit?: number;
    },
  ) {
    const scope = await getEffectiveScope(this.prisma, user);
    const page = Math.max(1, Number(query?.page) || 1);
    const limit = Math.min(200, Math.max(1, Number(query?.limit) || 100));

    const where: Prisma.CashDepositWhereInput = {};
    applyEntityScopeToWhere(
      where as Record<string, unknown>,
      scope,
      { companyId: query?.companyId, outletId: query?.outletId },
      { includeBranch: true, includeOutlet: true },
    );
    if (query?.status && query.status !== 'all') {
      where.status = { equals: query.status, mode: 'insensitive' };
    }
    if (query?.search) {
      where.OR = [
        { docNo: { contains: query.search, mode: 'insensitive' } },
        { envelopeNo: { contains: query.search, mode: 'insensitive' } },
        { outlet: { name: { contains: query.search, mode: 'insensitive' } } },
        { cashier: { name: { contains: query.search, mode: 'insensitive' } } },
      ];
    }

    const [total, rows] = await Promise.all([
      this.prisma.cashDeposit.count({ where }),
      this.prisma.cashDeposit.findMany({
        where,
        include: {
          company: true,
          branch: true,
          outlet: true,
          fromOutlet: true,
          cashier: true,
          cashCollector: true,
          paymentType: true,
          currencies: { include: { currency: true } },
          denominations: { include: { currency: true } },
        },
        orderBy: [{ collectionDate: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    const ids = rows.map((r) => r.id);
    const [allAttachments, allLogs, approvalMap] =
      ids.length > 0
        ? await Promise.all([
          this.prisma.documentAttachment.findMany({
            where: { entityType: 'cash_deposit', entityId: { in: ids } },
            orderBy: { createdAt: 'desc' },
          }),
          this.prisma.auditLog.findMany({
            where: { entityType: 'cash_deposit', entityId: { in: ids } },
            orderBy: { createdAt: 'asc' },
          }),
          resolveApprovalStatusMap(this.prisma, 'cash_deposit', ids),
        ])
        : [[], [], new Map<number, ResolvedApprovalMeta>()];

    const attById = new Map<number, typeof allAttachments>();
    for (const a of allAttachments) {
      const bucket = attById.get(a.entityId) || [];
      bucket.push(a);
      attById.set(a.entityId, bucket);
    }
    const logById = new Map<number, typeof allLogs>();
    for (const l of allLogs) {
      const bucket = logById.get(l.entityId) || [];
      bucket.push(l);
      logById.set(l.entityId, bucket);
    }

    const items = await Promise.all(
      rows.map((r) =>
        this.serializeDeposit(r, {
          attachments: attById.get(r.id) || [],
          auditLogs: logById.get(r.id) || [],
          approvalMeta: approvalMap.get(r.id),
        }),
      ),
    );
    return {
      items,
      meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    };
  }

  async getDeposit(user: AuthenticatedUser, id: number) {
    const deposit = await this.prisma.cashDeposit.findUnique({
      where: { id },
      include: {
        company: true,
        branch: true,
        outlet: true,
        fromOutlet: true,
        cashier: true,
        cashCollector: true,
        paymentType: true,
        currencies: { include: { currency: true } },
        denominations: { include: { currency: true } },
      },
    });
    if (!deposit) throw new NotFoundException(`Cash Deposit #${id} not found.`);
    await assertEntityScope(this.prisma, user, {
      companyId: deposit.companyId,
      branchId: deposit.branchId,
      outletId: deposit.outletId,
    });
    return this.serializeDeposit(deposit);
  }

  async createDeposit(user: AuthenticatedUser, dto: CreateCashDepositDto) {
    const scope = await assertEntityScope(this.prisma, user, {
      companyId: dto.companyId,
      branchId: dto.branchId,
      outletId: dto.outletId,
    });
    if (!scope.outletId) {
      throw new BadRequestException('Outlet is required for Outlet Cash Collection.');
    }
    if (!dto.currencies || dto.currencies.length === 0) {
      throw new BadRequestException('At least one currency line is required.');
    }

    const [cashier, collector, paymentType, baseInfo, fromOutletRec, operatingOutletRec] = await Promise.all([
      this.prisma.employee.findUnique({ where: { id: dto.cashierId } }),
      this.prisma.employee.findUnique({ where: { id: dto.cashCollectorId } }),
      this.prisma.paymentType.findUnique({ where: { id: dto.paymentTypeId || 1 } }),
      this.fxResolver.getSystemBaseCurrency(),
      dto.fromOutletId && this.prisma.outlet?.findUnique
        ? this.prisma.outlet.findUnique({ where: { id: dto.fromOutletId } })
        : Promise.resolve(null),
      this.prisma.outlet?.findUnique
        ? this.prisma.outlet.findUnique({ where: { id: scope.outletId! } })
        : Promise.resolve(null),
    ]);
    if (!cashier) throw new BadRequestException(`Cashier Employee ID ${dto.cashierId} does not exist.`);
    if (!collector) throw new BadRequestException(`Cash Collector Employee ID ${dto.cashCollectorId} does not exist.`);
    if (!paymentType) throw new BadRequestException(`Payment Type ID ${dto.paymentTypeId || 1} does not exist.`);
    if (dto.fromOutletId && typeof this.prisma.outlet?.findUnique === 'function' && !fromOutletRec) {
      throw new BadRequestException(`From Outlet ID ${dto.fromOutletId} does not exist.`);
    }

    const resolvedLines: Array<{
      currencyId: number;
      currencyCode: string;
      submittedAmount: Decimal;
      amount: Decimal;
      difference: Decimal;
      rate: Decimal;
      baseAmount: Decimal;
      submittedBaseAmount: Decimal;
    }> = [];

    let totalBase = new Decimal(0);
    let totalSubmittedBase = new Decimal(0);
    let hasRowDifference = false;
    const isEnvelopeMode = (dto.collectionMode || 'envelope') === 'envelope';

    // Resolve all unique currencies in parallel rather than sequentially per line
    const uniqueCodes = Array.from(
      new Set(dto.currencies.map((l) => String(l.currency || '').trim().toUpperCase())),
    );
    const resolvedCurrencies = await Promise.all(uniqueCodes.map((code) => this.getCurrencyByCode(code)));
    const currencyByCode = new Map(resolvedCurrencies.map((c) => [c.code.toUpperCase(), c]));

    for (const line of dto.currencies) {
      const cur = currencyByCode.get(String(line.currency || '').trim().toUpperCase())!;
      const amount = toDecimal(line.amount);
      const submittedAmount =
        line.submittedAmount !== undefined
          ? toDecimal(line.submittedAmount)
          : isEnvelopeMode
            ? amount
            : new Decimal(0);
      if (amount.lt(0) || submittedAmount.lt(0)) {
        throw new BadRequestException(`Amount for ${cur.code} cannot be negative.`);
      }
      // Difference = Submitted Amount - Receipt Amount (per Process 1 spec)
      const difference = isEnvelopeMode ? roundMoney(submittedAmount.minus(amount)) : new Decimal(0);
      if (difference.abs().gt(0.009)) {
        hasRowDifference = true;
      }
      const { rate, baseAmount } = await this.fxResolver.convertToBase(amount, cur.code);
      const submittedBaseAmount = roundMoney(submittedAmount.times(rate));
      totalBase = totalBase.plus(baseAmount);
      totalSubmittedBase = totalSubmittedBase.plus(submittedBaseAmount);
      resolvedLines.push({
        currencyId: cur.id,
        currencyCode: cur.code,
        submittedAmount,
        amount,
        difference,
        rate,
        baseAmount,
        submittedBaseAmount,
      });
    }

    if (totalBase.lte(0)) {
      throw new BadRequestException('Cash Deposit total amount must be greater than zero.');
    }

    const totalDifferenceBase = isEnvelopeMode
      ? roundMoney(totalSubmittedBase.minus(totalBase))
      : new Decimal(0);
    const hasDifference = hasRowDifference || totalDifferenceBase.abs().gt(0.009);

    if (hasDifference) {
      if (!dto.differenceNarration || !dto.differenceNarration.trim()) {
        throw new BadRequestException(
          'Difference Narration is mandatory when there is a difference between Submitted Amount and Receipt Amount.',
        );
      }
      if (dto.status === 'Handover Verified') {
        throw new BadRequestException(
          'Transactions with a difference cannot be saved directly. Save as Draft or Submit for review and approval.',
        );
      }
    }

    // Prevent client-side status spoofing; newly created deposits may only be Draft or Submitted
    const status = dto.status === 'Draft' ? 'Draft' : 'Submitted';

    // Pre-resolve denomination rows BEFORE opening the interactive DB transaction
    // to minimize round-trips inside $transaction over remote Neon connections.
    const preResolvedDenoms: Array<{
      currencyId: number;
      denominationValue: Prisma.Decimal;
      noteCount: number;
    }> = [];
    if (dto.denominations && Object.keys(dto.denominations).length > 0) {
      const resolvedByCode = new Map(resolvedLines.map((l) => [l.currencyCode.toUpperCase(), l.currencyId]));
      const missingCodes = Object.keys(dto.denominations)
        .map((c) => c.toUpperCase())
        .filter((code) => !resolvedByCode.has(code));
      if (missingCodes.length > 0) {
        const extraCurrencies = await this.prisma.currency.findMany({
          where: { code: { in: missingCodes } },
          select: { id: true, code: true },
        });
        for (const c of extraCurrencies) {
          resolvedByCode.set(c.code.toUpperCase(), c.id);
        }
      }
      for (const [curCode, counts] of Object.entries(dto.denominations)) {
        const currencyId = resolvedByCode.get(curCode.toUpperCase());
        if (!currencyId || !counts) continue;
        for (const [denomVal, qty] of Object.entries(counts)) {
          const count = Math.max(0, Math.floor(Number(qty) || 0));
          const numericDenom = Number(denomVal);
          if (count > 0 && Number.isFinite(numericDenom) && numericDenom > 0) {
            preResolvedDenoms.push({
              currencyId,
              denominationValue: toPrismaDecimal(numericDenom),
              noteCount: count,
            });
          }
        }
      }
    }

    const createdId = await this.prisma.$transaction(async (tx) => {

      const docNo =
        typeof this.numberSeries.resolveDocumentNumber === 'function'
          ? await this.numberSeries.resolveDocumentNumber('FRM-CCD-COLLECT', {
            branchId: scope.branchId,
            seriesId: dto.seriesId,
            manualDocNo: dto.docNo,
            tx,
            fallbackPrefix: 'CCD-2026-',
            existsFn: async (candidate) =>
              Boolean(await tx.cashDeposit.findUnique({ where: { docNo: candidate } })),
          })
          : (() => {
            return null;
          })() ||
          (await (async () => {
            const suppliedDocNo = dto.docNo && dto.docNo !== 'AUTO' ? dto.docNo.trim() : '';
            return suppliedDocNo &&
              !(await tx.cashDeposit.findUnique({ where: { docNo: suppliedDocNo } }))
              ? suppliedDocNo
              : this.numberSeries.allocateNextNumber('FRM-CCD-COLLECT', {
                branchId: scope.branchId,
                tx,
                fallbackPrefix: 'CCD-2026-',
              });
          })());

      const dep = await tx.cashDeposit.create({
        data: {
          docNo,
          docDate: parseDateOnly(dto.docDate),
          collectionDate: parseDateOnly(dto.collectionDate || dto.docDate),
          collectionTime: dto.collectionTime || '10:00 AM',
          companyId: scope.companyId,
          branchId: scope.branchId,
          outletId: scope.outletId!,
          fromOutletId: dto.fromOutletId || null,
          cashierId: cashier.id,
          cashCollectorId: collector.id,
          paymentTypeId: paymentType.id,
          envelopeNo: dto.envelopeNo.trim(),
          collectionMode: dto.collectionMode || 'envelope',
          sourceReconId: dto.sourceReconId || null,
          receiveFrom: dto.receiveFrom || `${cashier.name} (${cashier.empNo})`,
          baseCurrencyCode: baseInfo.code,
          totalSubmittedBase: toPrismaDecimal(totalSubmittedBase),
          totalBaseAmount: toPrismaDecimal(totalBase),
          totalDifferenceBase: toPrismaDecimal(totalDifferenceBase),
          differenceNarration: dto.differenceNarration?.trim() || null,
          status,
          remark: dto.remark || '',
          createdById: user.id,
          updatedById: user.id,
          createUserId: user.id,
          updateUserId: user.id,
        },
      });

      await tx.cashDepositCurrency.createMany({
        data: resolvedLines.map((l) => ({
          cashDepositId: dep.id,
          currencyId: l.currencyId,
          submittedAmount: toPrismaDecimal(l.submittedAmount),
          amount: toPrismaDecimal(l.amount),
          difference: toPrismaDecimal(l.difference),
          exRate: toPrismaRate(l.rate),
          baseAmount: toPrismaDecimal(l.baseAmount),
          createUserId: user.id,
          updateUserId: user.id,
        })),
      });

      if (dto.sourceReconId) {
        const linked = await tx.salesReconciliation.updateMany({
          where: {
            id: dto.sourceReconId,
            linkedCashDepositId: null,
            status: { notIn: ['Cancelled', 'Reversed'] },
          },
          data: { linkedCashDepositId: dep.id, updateUserId: user.id },
        });
        if (linked.count === 0) {
          throw new BadRequestException(
            'Selected Sales Reconciliation envelope is already linked to another Cash Collection or is no longer active.',
          );
        }
      }

      if (preResolvedDenoms.length > 0) {
        await tx.cashDepositDenomination.createMany({
          data: preResolvedDenoms.map((d) => ({
            cashDepositId: dep.id,
            currencyId: d.currencyId,
            denominationValue: d.denominationValue,
            noteCount: d.noteCount,
            createUserId: user.id,
            updateUserId: user.id,
          })),
        });
      }

      if (this.changeLogService) {
        await this.changeLogService.logCreate({
          tableName: 'CashDeposit',
          recordId: dep.id,
          recordCode: dep.docNo,
          newValues: { ...dep, currencies: resolvedLines },
          actor: user,
          tx,
        });
      }

      let effectiveStatus = status;
      let approvalNote = '';
      if (status === 'Submitted') {
        const approvalRes = await this.approvalsService.initiateApproval({
          entityType: 'cash_deposit',
          documentKey: 'cashCollectionDeposit',
          entityId: dep.id,
          docNo: dep.docNo,
          title: `Cash Handover: ${dep.envelopeNo}`,
          companyId: scope.companyId,
          branchId: scope.branchId,
          outletId: scope.outletId,
          submittedById: user.id,
          amountBase: toNumber(totalBase),
          baseCurrencyCode: baseInfo.code,
          varianceBase: toNumber(totalDifferenceBase),
          currency: resolvedLines[0]?.currencyCode,
          forceApproval: hasDifference,
          originatorRemarks: dto.remark || undefined,
          tx,
        });
        if (approvalRes?.autoApproved) {
          effectiveStatus = 'Approved';
          approvalNote = ` — ${approvalRes.triggerSummary}`;
          await tx.cashDeposit.update({
            where: { id: dep.id },
            data: {
              status: 'Approved',
              approvedById: user.id,
              approvedAt: new Date(),
              updateUserId: user.id,
            },
          });
        }
        // Only post accounting entries to Journal / General Ledger once Approved (never while Pending Approval)
        if (effectiveStatus === 'Approved') {
          await this.postCashDepositGl(tx, {
            depositId: dep.id,
            docNo: dep.docNo,
            postingDate: dep.collectionDate,
            companyId: scope.companyId,
            branchId: scope.branchId,
            outletId: scope.outletId!,
            fromOutletId: dep.fromOutletId,
            cashierId: cashier.id,
            cashierGlAccountId: (cashier as { glAccountId?: number | null }).glAccountId ?? null,
            submittedCashierId: collector.id,
            submittedCashierGlAccountId: (collector as { glAccountId?: number | null }).glAccountId ?? null,
            fromOutletGlAccountId: (fromOutletRec as { glAccountId?: number | null } | null)?.glAccountId ?? null,
            outletGlAccountId: (operatingOutletRec as { glAccountId?: number | null } | null)?.glAccountId ?? null,
            paymentTypeGlAccountId: paymentType.glAccountId,
            isEnvelopeMode,
            envelopeNo: dep.envelopeNo,
            userId: user.id,
            lines: resolvedLines,
          });
        }
      }

      await this.auditService.log({
        entityType: 'cash_deposit',
        entityId: dep.id,
        docNo: dep.docNo,
        action: effectiveStatus === 'Draft' ? 'SAVE_DRAFT' : effectiveStatus === 'Approved' ? 'AUTO_APPROVE' : 'SUBMIT',
        step:
          effectiveStatus === 'Draft'
            ? 'Created & Saved Draft'
            : `Submitted Cash Collection Slip (${dep.envelopeNo})${approvalNote}`,
        toStatus: effectiveStatus,
        performedById: user.id,
        performedByName: `${user.fullName}${user.empNo ? ` (${user.empNo})` : ''}`,
        remarks: dto.remark || null,
        tx,
      });

      return dep.id;
    });

    return this.getDeposit(user, createdId);
  }

  async updateDeposit(user: AuthenticatedUser, id: number, dto: CreateCashDepositDto) {
    const existing = await this.prisma.cashDeposit.findUnique({
      where: { id },
      include: { currencies: true, denominations: true },
    });
    if (!existing) throw new NotFoundException(`Cash Deposit #${id} not found.`);
    await assertEntityScope(this.prisma, user, existing);
    if (!['Draft', 'Rejected'].includes(existing.status)) {
      throw new BadRequestException(
        `Only Draft or Rejected Cash Deposits can be edited (current: "${existing.status}").`,
      );
    }

    const scope = await assertEntityScope(this.prisma, user, {
      companyId: dto.companyId,
      branchId: dto.branchId,
      outletId: dto.outletId,
    });
    if (!scope.outletId) {
      throw new BadRequestException('Outlet is required for Outlet Cash Collection.');
    }

    const resolvedFromOutletId =
      dto.fromOutletId !== undefined ? dto.fromOutletId || null : existing.fromOutletId ?? null;
    const [cashier, collector, paymentType, fromOutletRec, operatingOutletRec] = await Promise.all([
      this.prisma.employee.findUnique({ where: { id: dto.cashierId } }),
      this.prisma.employee.findUnique({ where: { id: dto.cashCollectorId } }),
      this.prisma.paymentType.findUnique({ where: { id: dto.paymentTypeId || existing.paymentTypeId } }),
      resolvedFromOutletId && this.prisma.outlet?.findUnique
        ? this.prisma.outlet.findUnique({ where: { id: resolvedFromOutletId } })
        : Promise.resolve(null),
      this.prisma.outlet?.findUnique
        ? this.prisma.outlet.findUnique({ where: { id: scope.outletId! } })
        : Promise.resolve(null),
    ]);
    if (!cashier) throw new BadRequestException(`Cashier Employee ID ${dto.cashierId} does not exist.`);
    if (!collector) throw new BadRequestException(`Cash Collector Employee ID ${dto.cashCollectorId} does not exist.`);
    if (!paymentType) throw new BadRequestException(`Payment Type ID ${dto.paymentTypeId || existing.paymentTypeId} does not exist.`);
    if (resolvedFromOutletId && typeof this.prisma.outlet?.findUnique === 'function' && !fromOutletRec) {
      throw new BadRequestException(`From Outlet ID ${resolvedFromOutletId} does not exist.`);
    }
    if (!dto.currencies || dto.currencies.length === 0) {
      throw new BadRequestException('At least one currency line is required.');
    }

    const baseInfo = await this.fxResolver.getSystemBaseCurrency();
    const resolvedLines: Array<{
      currencyId: number;
      currencyCode: string;
      submittedAmount: Decimal;
      amount: Decimal;
      difference: Decimal;
      rate: Decimal;
      baseAmount: Decimal;
      submittedBaseAmount: Decimal;
    }> = [];

    let totalBase = new Decimal(0);
    let totalSubmittedBase = new Decimal(0);
    let hasRowDifference = false;
    const isEnvelopeMode = (dto.collectionMode || existing.collectionMode || 'envelope') === 'envelope';

    for (const line of dto.currencies) {
      const cur = await this.getCurrencyByCode(line.currency);
      const amount = toDecimal(line.amount);
      const submittedAmount =
        line.submittedAmount !== undefined
          ? toDecimal(line.submittedAmount)
          : isEnvelopeMode
            ? amount
            : new Decimal(0);
      if (amount.lt(0) || submittedAmount.lt(0)) {
        throw new BadRequestException(`Amount for ${cur.code} cannot be negative.`);
      }
      const difference = isEnvelopeMode ? roundMoney(submittedAmount.minus(amount)) : new Decimal(0);
      if (difference.abs().gt(0.009)) hasRowDifference = true;
      const { rate, baseAmount } = await this.fxResolver.convertToBase(amount, cur.code);
      const submittedBaseAmount = roundMoney(submittedAmount.times(rate));
      totalBase = totalBase.plus(baseAmount);
      totalSubmittedBase = totalSubmittedBase.plus(submittedBaseAmount);
      resolvedLines.push({
        currencyId: cur.id,
        currencyCode: cur.code,
        submittedAmount,
        amount,
        difference,
        rate,
        baseAmount,
        submittedBaseAmount,
      });
    }

    if (totalBase.lte(0)) {
      throw new BadRequestException('Cash Deposit total amount must be greater than zero.');
    }

    const totalDifferenceBase = isEnvelopeMode
      ? roundMoney(totalSubmittedBase.minus(totalBase))
      : new Decimal(0);
    const hasDifference = hasRowDifference || totalDifferenceBase.abs().gt(0.009);
    if (hasDifference && (!dto.differenceNarration || !dto.differenceNarration.trim())) {
      throw new BadRequestException(
        'Difference Narration is mandatory when there is a difference between Submitted Amount and Receipt Amount.',
      );
    }

    const nextStatus = dto.status === 'Submitted' ? 'Submitted' : 'Draft';

    const preResolvedDenoms: Array<{
      currencyId: number;
      denominationValue: Prisma.Decimal;
      noteCount: number;
    }> = [];
    if (dto.denominations && Object.keys(dto.denominations).length > 0) {
      const resolvedByCode = new Map(resolvedLines.map((l) => [l.currencyCode.toUpperCase(), l.currencyId]));
      const missingCodes = Object.keys(dto.denominations)
        .map((c) => c.toUpperCase())
        .filter((code) => !resolvedByCode.has(code));
      if (missingCodes.length > 0) {
        const extraCurrencies = await this.prisma.currency.findMany({
          where: { code: { in: missingCodes } },
          select: { id: true, code: true },
        });
        for (const c of extraCurrencies) resolvedByCode.set(c.code.toUpperCase(), c.id);
      }
      for (const [curCode, counts] of Object.entries(dto.denominations)) {
        const currencyId = resolvedByCode.get(curCode.toUpperCase());
        if (!currencyId || !counts) continue;
        for (const [denomVal, qty] of Object.entries(counts)) {
          const count = Math.max(0, Math.floor(Number(qty) || 0));
          const numericDenom = Number(denomVal);
          if (count > 0 && Number.isFinite(numericDenom) && numericDenom > 0) {
            preResolvedDenoms.push({
              currencyId,
              denominationValue: toPrismaDecimal(numericDenom),
              noteCount: count,
            });
          }
        }
      }
    }

    await this.prisma.$transaction(async (tx) => {
      const nextSourceReconId =
        dto.sourceReconId !== undefined ? dto.sourceReconId || null : existing.sourceReconId;

      if (nextSourceReconId !== existing.sourceReconId) {
        if (existing.sourceReconId) {
          await tx.salesReconciliation.updateMany({
            where: { id: existing.sourceReconId, linkedCashDepositId: id },
            data: { linkedCashDepositId: null, updateUserId: user.id },
          });
        }
        if (nextSourceReconId) {
          const linked = await tx.salesReconciliation.updateMany({
            where: {
              id: nextSourceReconId,
              linkedCashDepositId: null,
              status: { notIn: ['Cancelled', 'Reversed'] },
            },
            data: { linkedCashDepositId: id, updateUserId: user.id },
          });
          if (linked.count === 0) {
            throw new BadRequestException(
              'Selected Sales Reconciliation envelope is already linked to another Cash Collection or is no longer active.',
            );
          }
        }
      }

      const updated = await tx.cashDeposit.update({
        where: { id },
        data: {
          docDate: parseDateOnly(dto.docDate),
          collectionDate: parseDateOnly(dto.collectionDate || dto.docDate),
          collectionTime: dto.collectionTime || existing.collectionTime || '10:00 AM',
          companyId: scope.companyId,
          branchId: scope.branchId,
          outletId: scope.outletId!,
          fromOutletId: resolvedFromOutletId,
          cashierId: cashier.id,
          cashCollectorId: collector.id,
          paymentTypeId: paymentType.id,
          envelopeNo: dto.envelopeNo.trim(),
          collectionMode: dto.collectionMode || existing.collectionMode || 'envelope',
          sourceReconId: nextSourceReconId,
          receiveFrom: dto.receiveFrom !== undefined ? dto.receiveFrom : existing.receiveFrom,
          baseCurrencyCode: baseInfo.code,
          totalSubmittedBase: toPrismaDecimal(totalSubmittedBase),
          totalBaseAmount: toPrismaDecimal(totalBase),
          totalDifferenceBase: toPrismaDecimal(totalDifferenceBase),
          differenceNarration: dto.differenceNarration?.trim() || null,
          status: nextStatus,
          remark: dto.remark ?? '',
          updatedById: user.id,
          updateUserId: user.id,
        },
      });

      await tx.cashDepositCurrency.deleteMany({ where: { cashDepositId: id } });
      await tx.cashDepositCurrency.createMany({
        data: resolvedLines.map((l) => ({
          cashDepositId: id,
          currencyId: l.currencyId,
          submittedAmount: toPrismaDecimal(l.submittedAmount),
          amount: toPrismaDecimal(l.amount),
          difference: toPrismaDecimal(l.difference),
          exRate: toPrismaRate(l.rate),
          baseAmount: toPrismaDecimal(l.baseAmount),
          createUserId: user.id,
          updateUserId: user.id,
        })),
      });

      if (dto.denominations !== undefined) {
        await tx.cashDepositDenomination.deleteMany({ where: { cashDepositId: id } });
        if (preResolvedDenoms.length > 0) {
          await tx.cashDepositDenomination.createMany({
            data: preResolvedDenoms.map((d) => ({
              cashDepositId: id,
              currencyId: d.currencyId,
              denominationValue: d.denominationValue,
              noteCount: d.noteCount,
              createUserId: user.id,
              updateUserId: user.id,
            })),
          });
        }
      }

      if (this.changeLogService) {
        await this.changeLogService.logUpdate({
          tableName: 'CashDeposit',
          recordId: id,
          recordCode: updated.docNo,
          oldValues: existing,
          newValues: { ...updated, currencies: resolvedLines },
          actor: user,
          tx,
        });
      }

      let effectiveStatus = nextStatus;
      let approvalNote = '';
      if (nextStatus === 'Submitted') {
        const approvalRes = await this.approvalsService.initiateApproval({
          entityType: 'cash_deposit',
          documentKey: 'cashCollectionDeposit',
          entityId: id,
          docNo: updated.docNo,
          title: `Cash Handover: ${updated.envelopeNo}`,
          companyId: scope.companyId,
          branchId: scope.branchId,
          outletId: scope.outletId,
          submittedById: user.id,
          amountBase: toNumber(totalBase),
          baseCurrencyCode: baseInfo.code,
          varianceBase: toNumber(totalDifferenceBase),
          currency: resolvedLines[0]?.currencyCode,
          isUpdate: existing.status !== 'Draft',
          isResubmission: existing.status === 'Rejected',
          forceApproval: hasDifference,
          originatorRemarks: dto.remark || undefined,
          tx,
        });
        if (approvalRes?.autoApproved) {
          effectiveStatus = 'Approved';
          approvalNote = ` — ${approvalRes.triggerSummary}`;
          await tx.cashDeposit.update({
            where: { id },
            data: {
              status: 'Approved',
              approvedById: user.id,
              approvedAt: new Date(),
              updateUserId: user.id,
            },
          });
        }
        // Only post accounting entries to Journal / General Ledger once Approved (never while Pending Approval)
        if (effectiveStatus === 'Approved') {
          await this.postCashDepositGl(tx, {
            depositId: id,
            docNo: updated.docNo,
            postingDate: updated.collectionDate,
            companyId: scope.companyId,
            branchId: scope.branchId,
            outletId: scope.outletId!,
            fromOutletId: updated.fromOutletId,
            cashierId: cashier.id,
            cashierGlAccountId: (cashier as { glAccountId?: number | null }).glAccountId ?? null,
            submittedCashierId: collector.id,
            submittedCashierGlAccountId: (collector as { glAccountId?: number | null }).glAccountId ?? null,
            fromOutletGlAccountId: (fromOutletRec as { glAccountId?: number | null } | null)?.glAccountId ?? null,
            outletGlAccountId: (operatingOutletRec as { glAccountId?: number | null } | null)?.glAccountId ?? null,
            paymentTypeGlAccountId: paymentType.glAccountId,
            isEnvelopeMode,
            envelopeNo: updated.envelopeNo,
            userId: user.id,
            lines: resolvedLines,
          });
        }
      }

      await this.auditService.log({
        entityType: 'cash_deposit',
        entityId: id,
        docNo: updated.docNo,
        action: effectiveStatus === 'Approved' ? 'AUTO_APPROVE' : nextStatus === 'Submitted' ? 'UPDATE_AND_SUBMIT' : 'UPDATE_DRAFT',
        step:
          nextStatus === 'Submitted'
            ? `Updated & Submitted Cash Collection Slip (${updated.envelopeNo})${approvalNote}`
            : 'Updated Cash Collection Draft',
        fromStatus: existing.status,
        toStatus: effectiveStatus,
        performedById: user.id,
        performedByName: `${user.fullName}${user.empNo ? ` (${user.empNo})` : ''}`,
        remarks: dto.remark || null,
        tx,
      });
    });

    return this.getDeposit(user, id);
  }

  async submitDeposit(user: AuthenticatedUser, id: number) {
    const dep = await this.prisma.cashDeposit.findUnique({
      where: { id },
      include: {
        paymentType: true,
        cashier: true,
        cashCollector: true,
        fromOutlet: true,
        outlet: true,
        currencies: { include: { currency: true } },
      },
    });
    if (!dep) throw new NotFoundException(`Cash Deposit #${id} not found.`);
    await assertEntityScope(this.prisma, user, dep);
    if (!['Draft', 'Rejected'].includes(dep.status)) {
      throw new BadRequestException(`Cannot submit Cash Deposit in status "${dep.status}".`);
    }

    await this.prisma.$transaction(async (tx) => {
      const next = await tx.cashDeposit.update({
        where: { id },
        data: { status: 'Submitted', updatedById: user.id, updateUserId: user.id },
      });
      if (this.changeLogService) {
        await this.changeLogService.logAction({
          action: 'STATUS_CHANGE',
          tableName: 'CashDeposit',
          recordId: id,
          recordCode: dep.docNo,
          oldValues: dep,
          newValues: next,
          description: `Submitted Cash Collection Slip ${dep.docNo} for Maker-Checker Review`,
          actor: user,
          tx,
        });
      }
      const hasVariance = toDecimal(dep.totalDifferenceBase || 0).abs().gt(0.009);
      const approvalRes = await this.approvalsService.initiateApproval({
        entityType: 'cash_deposit',
        documentKey: 'cashCollectionDeposit',
        entityId: dep.id,
        docNo: dep.docNo,
        title: `Cash Handover: ${dep.envelopeNo}`,
        companyId: dep.companyId,
        branchId: dep.branchId,
        outletId: dep.outletId,
        submittedById: user.id,
        amountBase: toNumber(dep.totalBaseAmount),
        baseCurrencyCode: dep.baseCurrencyCode,
        varianceBase: toNumber(dep.totalDifferenceBase || 0),
        isResubmission: dep.status === 'Rejected',
        forceApproval: hasVariance,
        tx,
      });
      let effectiveStatus = 'Submitted';
      let stepNote = 'Submitted Cash Collection Slip for Maker-Checker Review';
      if (approvalRes?.autoApproved) {
        effectiveStatus = 'Approved';
        stepNote = `Submitted Cash Collection Slip — ${approvalRes.triggerSummary}`;
        await tx.cashDeposit.update({
          where: { id },
          data: { status: 'Approved', approvedById: user.id, approvedAt: new Date(), updateUserId: user.id },
        });
      }
      // Only post accounting entries to Journal / General Ledger once Approved (never while Pending Approval)
      if (effectiveStatus === 'Approved' && Array.isArray(dep.currencies) && dep.currencies.length > 0) {
        await this.postCashDepositGl(tx, {
          depositId: dep.id,
          docNo: dep.docNo,
          postingDate: dep.collectionDate,
          companyId: dep.companyId,
          branchId: dep.branchId,
          outletId: dep.outletId,
          fromOutletId: dep.fromOutletId,
          cashierId: dep.cashierId,
          cashierGlAccountId: (dep.cashier as { glAccountId?: number | null } | null)?.glAccountId ?? null,
          submittedCashierId: dep.cashCollectorId,
          submittedCashierGlAccountId:
            (dep.cashCollector as { glAccountId?: number | null } | null)?.glAccountId ?? null,
          fromOutletGlAccountId: (dep.fromOutlet as { glAccountId?: number | null } | null)?.glAccountId ?? null,
          outletGlAccountId: (dep.outlet as { glAccountId?: number | null } | null)?.glAccountId ?? null,
          paymentTypeGlAccountId: dep.paymentType?.glAccountId,
          isEnvelopeMode: (dep.collectionMode || 'envelope') === 'envelope',
          envelopeNo: dep.envelopeNo,
          userId: user.id,
          lines: dep.currencies.map((c) => ({
            currencyCode: c.currency.code,
            submittedAmount: toDecimal(c.submittedAmount),
            amount: toDecimal(c.amount),
            difference: toDecimal(c.difference),
            rate: toDecimal(c.exRate),
          })),
        });
      }
      await this.auditService.log({
        entityType: 'cash_deposit',
        entityId: id,
        docNo: dep.docNo,
        action: effectiveStatus === 'Approved' ? 'AUTO_APPROVE' : 'SUBMIT',
        step: stepNote,
        fromStatus: dep.status,
        toStatus: effectiveStatus,
        performedById: user.id,
        performedByName: user.fullName,
        tx,
      });
    });

    return this.getDeposit(user, id);
  }

  async cancelDeposit(user: AuthenticatedUser, id: number, reason?: string) {
    const dep = await this.prisma.cashDeposit.findUnique({ where: { id } });
    if (!dep) throw new NotFoundException(`Cash Deposit #${id} not found.`);
    await assertEntityScope(this.prisma, user, dep);
    if (['Approved', 'Posted', 'Cancelled', 'Reversed'].includes(dep.status)) {
      throw new BadRequestException(`Cannot cancel Cash Deposit in status "${dep.status}".`);
    }
    const note = reason?.trim() || 'Cancelled by authorized user';
    await this.prisma.$transaction(async (tx) => {
      const next = await tx.cashDeposit.update({
        where: { id },
        data: {
          status: 'Cancelled',
          remark: `${dep.remark ? `${dep.remark} | ` : ''}Cancelled: ${note}`,
          updatedById: user.id,
          updateUserId: user.id,
        },
      });
      await tx.salesReconciliation.updateMany({
        where: { linkedCashDepositId: id },
        data: { linkedCashDepositId: null, updateUserId: user.id },
      });
      await tx.approvalInstance.updateMany({
        where: {
          entityType: 'cash_deposit',
          entityId: id,
          status: { in: ['Pending', 'In Review'] },
        },
        data: { status: 'Cancelled', completedAt: new Date(), updateUserId: user.id },
      });
      if (this.glAccounting) {
        await this.glAccounting.reverseBySource(
          {
            sourceEntityType: 'cash_deposit',
            sourceEntityId: id,
            reason: note,
            userId: user.id,
          },
          tx,
        );
      }
      if (this.changeLogService) {
        await this.changeLogService.logAction({
          action: 'CANCEL',
          tableName: 'CashDeposit',
          recordId: id,
          recordCode: dep.docNo,
          oldValues: dep,
          newValues: next,
          description: `Cancelled Cash Deposit ${dep.docNo}: ${note}`,
          actor: user,
          tx,
        });
      }
      await this.auditService.log({
        entityType: 'cash_deposit',
        entityId: id,
        docNo: dep.docNo,
        action: 'CANCEL',
        step: `Cancelled Cash Deposit ${dep.docNo}`,
        fromStatus: dep.status,
        toStatus: 'Cancelled',
        performedById: user.id,
        performedByName: user.fullName,
        remarks: note,
        tx,
      });
    });
    return this.getDeposit(user, id);
  }

  async postDeposit(user: AuthenticatedUser, id: number) {
    const dep = await this.prisma.cashDeposit.findUnique({ where: { id } });
    if (!dep) throw new NotFoundException(`Cash Deposit #${id} not found.`);
    await assertEntityScope(this.prisma, user, dep);
    if (dep.status !== 'Approved') {
      throw new BadRequestException(`Only Approved Cash Deposits can be posted (current: "${dep.status}").`);
    }
    await this.prisma.$transaction(async (tx) => {
      const next = await tx.cashDeposit.update({
        where: { id },
        data: { status: 'Posted', updatedById: user.id, updateUserId: user.id },
      });
      await postApprovedCashDepositGl(tx, this.glAccounting, id, user.id);
      if (this.changeLogService) {
        await this.changeLogService.logAction({
          action: 'POST',
          tableName: 'CashDeposit',
          recordId: id,
          recordCode: dep.docNo,
          oldValues: dep,
          newValues: next,
          description: `Posted Cash Deposit ${dep.docNo} to General Ledger`,
          actor: user,
          tx,
        });
      }
      await this.auditService.log({
        entityType: 'cash_deposit',
        entityId: id,
        docNo: dep.docNo,
        action: 'POST',
        step: `Posted Cash Deposit ${dep.docNo} to General Ledger`,
        fromStatus: dep.status,
        toStatus: 'Posted',
        performedById: user.id,
        performedByName: user.fullName,
        tx,
      });
    });
    return this.getDeposit(user, id);
  }

  async reverseDeposit(user: AuthenticatedUser, id: number, reason?: string) {
    const dep = await this.prisma.cashDeposit.findUnique({ where: { id } });
    if (!dep) throw new NotFoundException(`Cash Deposit #${id} not found.`);
    await assertEntityScope(this.prisma, user, dep);
    if (dep.status !== 'Posted') {
      throw new BadRequestException(`Only Posted Cash Deposits can be reversed (current: "${dep.status}").`);
    }
    const linkedBankCount = await this.prisma.outletBankDepositItem.count({
      where: { cashDepositId: id },
    });
    if (linkedBankCount > 0) {
      throw new BadRequestException(
        `Cannot reverse Cash Deposit ${dep.docNo} because it is already included in a posted Bank Deposit batch.`,
      );
    }
    const note = reason?.trim() || 'Reversed by Finance Controller';
    await this.prisma.$transaction(async (tx) => {
      const next = await tx.cashDeposit.update({
        where: { id },
        data: {
          status: 'Reversed',
          remark: `${dep.remark ? `${dep.remark} | ` : ''}Reversed: ${note}`,
          updatedById: user.id,
          updateUserId: user.id,
        },
      });
      await tx.salesReconciliation.updateMany({
        where: { linkedCashDepositId: id },
        data: { linkedCashDepositId: null, updateUserId: user.id },
      });
      if (this.glAccounting) {
        await this.glAccounting.reverseBySource(
          {
            sourceEntityType: 'cash_deposit',
            sourceEntityId: id,
            reason: note,
            userId: user.id,
          },
          tx,
        );
      }
      if (this.changeLogService) {
        await this.changeLogService.logAction({
          action: 'REVERSE',
          tableName: 'CashDeposit',
          recordId: id,
          recordCode: dep.docNo,
          oldValues: dep,
          newValues: next,
          description: `Reversed Posted Cash Deposit ${dep.docNo}: ${note}`,
          actor: user,
          tx,
        });
      }
      await this.auditService.log({
        entityType: 'cash_deposit',
        entityId: id,
        docNo: dep.docNo,
        action: 'REVERSE',
        step: `Reversed Cash Deposit ${dep.docNo}`,
        fromStatus: dep.status,
        toStatus: 'Reversed',
        performedById: user.id,
        performedByName: user.fullName,
        remarks: note,
        tx,
      });
    });
    return this.getDeposit(user, id);
  }

  async decideDeposit(user: AuthenticatedUser, id: number, dto: ApprovalDecisionDto) {
    const dep = await this.prisma.cashDeposit.findUnique({ where: { id } });
    if (!dep) throw new NotFoundException(`Cash Deposit #${id} not found.`);
    await assertEntityScope(this.prisma, user, dep);
    return this.approvalsService.decideByEntity(user, 'cash_deposit', id, dto);
  }

  // ============================================================================
  // TAB 2: CASHIER PAYMENT / SPENDING VOUCHER (CONSOLIDATED ASSISTANT & MAIN)
  // ============================================================================

  async listConsolidatedPayments(
    user: AuthenticatedUser,
    query?: {
      companyId?: number;
      outletId?: string;
      cashierLevel?: string;
      pendingOnly?: boolean;
      status?: string;
      type?: string;
      search?: string;
    },
  ) {
    const [assistantList, mainList] = await Promise.all([
      this.listCashierPayments(user, {
        companyId: query?.companyId,
        outletId: query?.outletId,
        status: query?.status,
        type: query?.type,
        search: query?.search,
      }),
      this.listMainCashierPayments(user, {
        companyId: query?.companyId,
        outletId: query?.outletId,
        search: query?.search,
      }),
    ]);

    let merged = [
      ...assistantList.map((p) => ({
        ...p,
        sourceTable: 'cashier_payment' as const,
        cashierLevel: p.cashierLevel || 'Assistant Cashier',
      })),
      ...mainList.map((p) => ({
        ...p,
        sourceTable: 'main_cashier_payment' as const,
        cashierLevel: p.cashierLevel || 'Main Cashier',
      })),
    ];

    if (query?.cashierLevel && query.cashierLevel !== 'all') {
      const targetLevel = query.cashierLevel.toLowerCase();
      merged = merged.filter((p) => String(p.cashierLevel || '').toLowerCase() === targetLevel);
    }
    if (query?.type && query.type !== 'all') {
      const targetType = query.type.toLowerCase();
      merged = merged.filter((p) => String(p.cashAdvanceType || '').toLowerCase() === targetType);
    }
    if (query?.status && query.status !== 'all') {
      const targetStatus = query.status.toLowerCase();
      merged = merged.filter(
        (p) =>
          String(p.approvalStatus || '').toLowerCase() === targetStatus ||
          String(p.documentStatus || '').toLowerCase() === targetStatus,
      );
    }
    if (query?.pendingOnly) {
      merged = merged.filter(
        (p) =>
          !p.isReimbursed &&
          (['draft', 'submitted', 'pending', 'in review'].includes(
            String(p.documentStatus || '').toLowerCase(),
          ) ||
            ['pending', 'hold'].includes(String(p.approvalStatus || '').toLowerCase())),
      );
    }

    merged.sort((a, b) => {
      const da = String(a.paymentDate || a.docDate || '');
      const db = String(b.paymentDate || b.docDate || '');
      if (db !== da) return db.localeCompare(da);
      return Number(b.id) - Number(a.id);
    });

    return merged;
  }

  async listCashierPayments(
    user: AuthenticatedUser,
    query?: { companyId?: number; outletId?: string; status?: string; type?: string; search?: string },
  ) {
    const scope = await getEffectiveScope(this.prisma, user);
    const where: Prisma.CashierPaymentWhereInput = {};
    applyEntityScopeToWhere(
      where as Record<string, unknown>,
      scope,
      { companyId: query?.companyId, outletId: query?.outletId },
      { includeOutlet: true },
    );
    if (query?.status && query.status !== 'all') {
      where.approvalStatus = { equals: query.status, mode: 'insensitive' };
    }
    if (query?.type && query.type !== 'all') {
      where.cashAdvanceType = { equals: query.type, mode: 'insensitive' };
    }
    if (query?.search) {
      where.OR = [
        { docNo: { contains: query.search, mode: 'insensitive' } },
        { paymentVoucherNo: { contains: query.search, mode: 'insensitive' } },
        { vendorName: { contains: query.search, mode: 'insensitive' } },
        { requesterName: { contains: query.search, mode: 'insensitive' } },
      ];
    }

    const rows = await this.prisma.cashierPayment.findMany({
      where,
      include: { company: true, branch: true, outlet: true, toOutlet: true, currency: true },
      orderBy: [{ paymentDate: 'desc' }, { id: 'desc' }],
    });

    const approvalMap = await resolveApprovalStatusMap(
      this.prisma,
      'cashier_payment',
      rows.map((p) => p.id),
    );

    return rows.map((p) => {
      const meta = approvalMap.get(p.id);
      const docStatus = p.isReimbursed ? 'Reimbursed' : p.approvalStatus;
      return {
        id: p.id,
        sourceTable: 'cashier_payment' as const,
        docNo: p.docNo,
        docDate: formatIsoDate(p.docDate),
        paymentVoucherNo: p.paymentVoucherNo,
        paymentDate: formatIsoDate(p.paymentDate),
        companyId: p.companyId,
        company: p.company.name,
        branchId: p.branchId,
        branch: p.branch.name,
        outletId: p.outletId,
        outlet: p.outlet.name,
        toOutletId: p.toOutletId ?? null,
        toOutlet: p.toOutlet?.name || '',
        toOutletCode: p.toOutlet?.code || '',
        cashierLevel: p.cashierLevel || 'Assistant Cashier',
        payeeType: p.payeeType || 'Vendor',
        payeeEmployeeId: p.payeeEmployeeId || null,
        isReimbursed: p.isReimbursed || false,
        reimbursedAmount: toNumber(p.reimbursedAmount),
        cashierId: p.cashierId || null,
        cashier: p.cashierName,
        requester: p.requesterName,
        vendor: p.vendorName,
        department: p.departmentName,
        floatAccountId: p.floatAccountId || null,
        floatAccount: p.floatAccountName,
        transactionCurrency: p.currency.code,
        cashAdvanceType: p.cashAdvanceType,
        amount: toNumber(p.amount),
        baseCurrency: p.baseCurrencyCode,
        baseAmount: toNumber(p.baseAmount),
        totalBalanceInHand: toNumber(p.totalBalanceInHand),
        balanceCurrency: p.currency.code,
        receiptNumber: p.receiptNumber || '',
        narration: p.narration || '',
        denominations: p.denominations || {},
        status: docStatus,
        documentStatus: docStatus,
        approvalStatus: meta?.approvalStatus || 'Approved',
        approvalInstanceId: meta?.approvalInstanceId ?? null,
        approvalStageName: meta?.approvalStageName ?? null,
        approvedBy: p.approvedByName || 'Pending Checker Audit',
      };
    });
  }

  async createCashierPayment(user: AuthenticatedUser, dto: CreateCashierPaymentDto) {
    const scope = await this.resolveScopeWithFallback(user, {
      companyId: dto.companyId,
      branchId: dto.branchId,
      outletId: dto.outletId,
    });
    const cur = await this.getCurrencyByCode(dto.transactionCurrency);
    const { baseCurrency, baseAmount, rate: fxRate } = await this.fxResolver.convertToBase(dto.amount, cur.code);
    const isDraft = dto.approvalStatus === 'Draft';
    const resolvedCashierId = dto.cashierId || user.employeeId || null;
    const resolvedCashierName = dto.cashierName || user.fullName;

    // Pre-check live Cashier Balance in Hand (when live GL / ledger context exists)
    // Enforced for BOTH Draft and Submitted payments so a payment can never be raised above available cash in hand.
    let liveAvailableInCurrency: Decimal | null = null;
    if (this.glAccounting) {
      const liveBal = await this.getBalanceInHand(user, {
        currency: cur.code,
        companyId: scope.companyId,
        floatAccountId: dto.floatAccountId,
        cashierLevel: dto.cashierLevel || 'Assistant Cashier',
        cashierId: resolvedCashierId || undefined,
        cashierName: resolvedCashierName || undefined,
      });
      liveAvailableInCurrency = toDecimal(liveBal.balanceInHand ?? 0);
    }

    const created = await this.prisma.$transaction(async (tx) => {
      let floatAcc = dto.floatAccountId
        ? await tx.floatAccount.findUnique({ where: { id: dto.floatAccountId } })
        : dto.floatAccount
          ? await tx.floatAccount.findFirst({ where: { name: { equals: dto.floatAccount, mode: 'insensitive' } } })
          : null;

      // If selected float account currency differs, find an active float account matching transaction currency for this cashier
      if (floatAcc && floatAcc.currencyId !== cur.id) {
        const currencyFloat = await tx.floatAccount.findFirst({
          where: {
            currencyId: cur.id,
            isActive: true,
            ...(resolvedCashierId ? { assignedEmployeeId: resolvedCashierId } : {}),
          },
          orderBy: { id: 'asc' },
        });
        floatAcc = currencyFloat;
      }

      const deductAmt = toPrismaDecimal(dto.amount);
      const deductDec = toDecimal(dto.amount);
      let balanceAfter = new Decimal(0);
      let openingFloatFallback = new Decimal(0);

      if (!isDraft) {
        if (floatAcc) {
          const floatCurDec = toDecimal(floatAcc.currentBalance);
          openingFloatFallback = floatCurDec;
          if (floatCurDec.gte(deductDec)) {
            const debited = await tx.floatAccount.updateMany({
              where: { id: floatAcc.id, currentBalance: { gte: deductAmt } },
              data: { currentBalance: { decrement: deductAmt }, updateUserId: user.id },
            });
            if (debited.count === 0) {
              throw new BadRequestException(
                `Insufficient float balance in "${floatAcc.name}". Available: ${toNumber(floatAcc.currentBalance)}, Requested: ${dto.amount}.`,
              );
            }
            const updatedFloat = await tx.floatAccount.findUnique({ where: { id: floatAcc.id } });
            balanceAfter =
              liveAvailableInCurrency !== null
                ? Decimal.max(0, liveAvailableInCurrency.minus(deductDec))
                : toDecimal(updatedFloat?.currentBalance ?? 0);
            if (this.changeLogService && updatedFloat) {
              await this.changeLogService.logUpdate({
                tableName: 'FloatAccount',
                recordId: floatAcc.id,
                recordCode: floatAcc.code,
                oldValues: floatAcc,
                newValues: updatedFloat,
                description: `Deducted ${cur.code} ${dto.amount} for Cashier Payment`,
                actor: user,
                tx,
              });
            }
          } else if (liveAvailableInCurrency !== null && liveAvailableInCurrency.plus(0.009).gte(deductDec)) {
            // Funded from collected outlet cash in hand (when float imprest balance is 0 or smaller than collected cash)
            if (floatCurDec.gt(0)) {
              await tx.floatAccount.updateMany({
                where: { id: floatAcc.id, currentBalance: { gte: toPrismaDecimal(floatCurDec) } },
                data: { currentBalance: { decrement: toPrismaDecimal(floatCurDec) }, updateUserId: user.id },
              });
            }
            balanceAfter = Decimal.max(0, liveAvailableInCurrency.minus(deductDec));
          } else {
            const availDisplay =
              liveAvailableInCurrency !== null
                ? toNumber(Decimal.max(floatCurDec, liveAvailableInCurrency))
                : toNumber(floatCurDec);
            throw new BadRequestException(
              `Insufficient cash/float balance in "${floatAcc.name}" for ${cur.code}. Available: ${availDisplay.toFixed(2)}, Requested: ${Number(dto.amount).toFixed(2)}.`,
            );
          }
        } else if (liveAvailableInCurrency !== null) {
          if (liveAvailableInCurrency.plus(0.009).lt(deductDec)) {
            throw new BadRequestException(
              `Insufficient Cashier Balance in Hand for ${cur.code}. Available: ${toNumber(liveAvailableInCurrency).toFixed(2)}, Requested: ${Number(dto.amount).toFixed(2)}.`,
            );
          }
          balanceAfter = Decimal.max(0, liveAvailableInCurrency.minus(deductDec));
        }
      } else {
        if (liveAvailableInCurrency !== null) {
          const maxAvail = floatAcc
            ? Decimal.max(toDecimal(floatAcc.currentBalance), liveAvailableInCurrency)
            : liveAvailableInCurrency;
          if (maxAvail.plus(0.009).lt(deductDec)) {
            throw new BadRequestException(
              `Insufficient Cashier Balance in Hand for ${cur.code}. Available: ${toNumber(maxAvail).toFixed(2)}, Requested: ${Number(dto.amount).toFixed(2)}.`,
            );
          }
        }
        balanceAfter = liveAvailableInCurrency ?? toDecimal(floatAcc?.currentBalance ?? 0);
      }


      const docNo =
        typeof this.numberSeries.resolveDocumentNumber === 'function'
          ? await this.numberSeries.resolveDocumentNumber('FRM-CCD-PAY', {
            branchId: scope.branchId,
            seriesId: dto.seriesId,
            manualDocNo: dto.docNo,
            tx,
            fallbackPrefix: 'CPAY-2026-',
            existsFn: async (candidate) =>
              Boolean(await tx.cashierPayment.findUnique({ where: { docNo: candidate } })),
          })
          : dto.docNo && dto.docNo !== 'AUTO' && !(await tx.cashierPayment.findUnique({ where: { docNo: dto.docNo } }))
            ? dto.docNo
            : await this.numberSeries.allocateNextNumber('FRM-CCD-PAY', {
              branchId: scope.branchId,
              tx,
              fallbackPrefix: 'CPAY-2026-',
            });

      const voucherNo =
        dto.paymentVoucherNo &&
          !(await tx.cashierPayment.findUnique({ where: { paymentVoucherNo: dto.paymentVoucherNo } }))
          ? dto.paymentVoucherNo
          : `PV-${Date.now().toString().slice(-6)}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

      const resolvedPayeeType =
        dto.payeeType ||
        (String(dto.cashAdvanceType || '').toLowerCase().includes('employee') ? 'Employee' : 'Vendor');

      if (dto.toOutletId && tx.outlet?.findUnique) {
        const toOutExists = await tx.outlet.findUnique({ where: { id: dto.toOutletId }, select: { id: true } });
        if (!toOutExists) {
          throw new BadRequestException(`To Outlet ID ${dto.toOutletId} does not exist.`);
        }
      }

      const payment = await tx.cashierPayment.create({
        data: {
          docNo,
          docDate: parseDateOnly(dto.docDate),
          paymentVoucherNo: voucherNo,
          paymentDate: parseDateOnly(dto.paymentDate || dto.docDate),
          companyId: scope.companyId,
          branchId: scope.branchId,
          outletId: scope.outletId,
          toOutletId: dto.toOutletId || null,
          cashierLevel: dto.cashierLevel || 'Assistant Cashier',
          payeeType: resolvedPayeeType,
          payeeEmployeeId: dto.payeeEmployeeId || null,
          cashierId: resolvedCashierId,
          cashierName: resolvedCashierName,
          requesterId: dto.requesterId || null,
          requesterName: dto.requester || user.fullName,
          vendorId: resolvedPayeeType === 'Vendor' ? dto.vendorId || null : null,
          vendorName: dto.vendor,
          departmentId: dto.departmentId || null,
          departmentName: dto.department || 'Operations',
          floatAccountId: floatAcc?.id || null,
          floatAccountName: floatAcc?.name || dto.floatAccount || 'Primary Float',
          currencyId: cur.id,
          cashAdvanceType: dto.cashAdvanceType,
          amount: toPrismaDecimal(dto.amount),
          baseCurrencyCode: baseCurrency,
          baseAmount: toPrismaDecimal(baseAmount),
          totalBalanceInHand: toPrismaDecimal(balanceAfter),
          receiptNumber: dto.receiptNumber || null,
          narration: dto.narration || '',
          denominations: (dto.denominations || {}) as Prisma.InputJsonValue,
          approvalStatus: isDraft ? 'Draft' : 'Submitted',
          approvedByName: 'Pending Checker Audit',
          createdById: user.id,
          createUserId: user.id,
          updateUserId: user.id,
        },
        include: { company: true, branch: true, outlet: true, currency: true },
      });

      if (this.changeLogService) {
        await this.changeLogService.logCreate({
          tableName: 'CashierPayment',
          recordId: payment.id,
          recordCode: payment.docNo,
          newValues: payment,
          actor: user,
          tx,
        });
      }

      let isPaymentApproved = false;
      if (payment.approvalStatus === 'Submitted') {
        if (typeof this.approvalsService?.initiateApproval === 'function') {
          const approvalRes = await this.approvalsService.initiateApproval({
            entityType: 'cashier_payment',
            documentKey: 'cashierPayment',
            entityId: payment.id,
            docNo: payment.docNo,
            title: `Cashier Payment: ${payment.vendorName}`,
            companyId: scope.companyId,
            branchId: scope.branchId,
            outletId: scope.outletId,
            submittedById: user.id,
            amountBase: toNumber(baseAmount),
            baseCurrencyCode: baseCurrency,
            department: payment.departmentName,
            currency: cur.code,
            originatorRemarks: dto.narration || undefined,
            tx,
          });
          if (approvalRes?.autoApproved) {
            isPaymentApproved = true;
            payment.approvalStatus = 'Approved';
            payment.approvedByName = 'Auto-Approved (Policy)';
            if (typeof tx.cashierPayment?.update === 'function') {
              await tx.cashierPayment.update({
                where: { id: payment.id },
                data: { approvalStatus: 'Approved', approvedByName: 'Auto-Approved (Policy)', updateUserId: user.id },
              });
            }
          }
        } else {
          isPaymentApproved = true;
        }
      }

      // Standard Accounting Double-Entry GL Posting & GL Balance Verification
      // ONLY hit Journal / General Ledger once Approved (never while Draft or Pending Approval)
      // Dr Target To Outlet GL (To Outlet GL -> Operating Outlet GL -> CASHIER_ADVANCE_CLEARING)
      // Cr Assistant Cashier GL (Cashier Employee GL -> Float Account GL -> ASSISTANT_CASHIER_CASH)
      if (!isDraft && isPaymentApproved && this.glAccounting) {
        const [cashierEmpGlId, targetOutletGlId] = await Promise.all([
          this.resolveEmployeeGlAccountId(tx, resolvedCashierId),
          this.resolveOutletGlAccountId(tx, payment.toOutletId, scope.outletId),
        ]);
        const cashGl = await this.glAccounting.resolveGlAccount(
          {
            companyId: scope.companyId,
            explicitGlAccountId: cashierEmpGlId ?? floatAcc?.glAccountId ?? null,
            mappingKey: GL_MAPPING_KEYS.ASSISTANT_CASHIER_CASH,
          },
          tx,
        );
        const openingMap = new Map<string, Decimal>();
        if (openingFloatFallback.gt(0)) {
          openingMap.set(`${cashGl.id}:${cur.code.toUpperCase()}`, openingFloatFallback);
        }
        await this.glAccounting.postJournalEntry({
          postingDate: payment.paymentDate,
          companyId: scope.companyId,
          branchId: scope.branchId,
          outletId: scope.outletId,
          sourceEntityType: 'cashier_payment',
          sourceEntityId: payment.id,
          sourceDocNo: payment.docNo,
          memo: `Assistant Cashier Payment ${payment.paymentVoucherNo} — ${payment.vendorName} (${payment.cashAdvanceType})`,
          userId: user.id,
          enforceCashGlBalance: true,
          checkCashGlAcrossCompanies: true,
          openingFallbackByGlCurrency: openingMap,
          lines: [
            {
              glAccountId: targetOutletGlId ?? undefined,
              mappingKey: GL_MAPPING_KEYS.CASHIER_ADVANCE_CLEARING,
              currencyCode: cur.code,
              exRate: fxRate,
              debitAmount: deductDec,
              outletId: payment.toOutletId ?? scope.outletId,
              cashierId: resolvedCashierId,
              floatAccountId: floatAcc?.id ?? null,
              description: `Payout to ${payment.vendorName} (${payment.paymentVoucherNo})`,
            },
            {
              glAccountId: cashGl.id,
              currencyCode: cur.code,
              exRate: fxRate,
              creditAmount: deductDec,
              outletId: scope.outletId,
              cashierId: resolvedCashierId,
              floatAccountId: floatAcc?.id ?? null,
              description: `Cash disbursed from ${cashGl.code} (${payment.paymentVoucherNo})`,
            },
          ],
          tx,
        });
      }

      await this.auditService.log({
        entityType: 'cashier_payment',
        entityId: payment.id,
        docNo: payment.docNo,
        action: payment.approvalStatus === 'Approved' ? 'AUTO_APPROVE' : 'CREATE',
        step: `Created Cashier Payment Voucher ${payment.paymentVoucherNo} (${cur.code} ${dto.amount})`,
        toStatus: payment.approvalStatus,
        performedById: user.id,
        performedByName: user.fullName,
        tx,
      });

      return payment;
    });

    const approvalMeta = await resolveSingleApprovalStatus(this.prisma, 'cashier_payment', created.id);
    return {
      id: created.id,
      docNo: created.docNo,
      docDate: formatIsoDate(created.docDate),
      paymentVoucherNo: created.paymentVoucherNo,
      paymentDate: formatIsoDate(created.paymentDate),
      company: created.company.name,
      branch: created.branch.name,
      outlet: created.outlet.name,
      vendor: created.vendorName,
      cashAdvanceType: created.cashAdvanceType,
      department: created.departmentName,
      requester: created.requesterName,
      floatAccount: created.floatAccountName,
      transactionCurrency: created.currency.code,
      amount: toNumber(created.amount),
      totalBalanceInHand: toNumber(created.totalBalanceInHand),
      status: created.approvalStatus,
      documentStatus: created.approvalStatus,
      approvalStatus: approvalMeta.approvalStatus,
      approvalInstanceId: approvalMeta.approvalInstanceId,
      approvalStageName: approvalMeta.approvalStageName,
      approvedBy: created.approvedByName,
      receiptNumber: created.receiptNumber || '',
      narration: created.narration,
      denominations: created.denominations,
    };
  }

  async updateCashierPayment(
    user: AuthenticatedUser,
    editId: number,
    dto: CreateCashierPaymentDto,
  ) {
    const scope = await this.resolveScopeWithFallback(user, {
      companyId: dto.companyId,
      branchId: dto.branchId,
      outletId: dto.outletId,
    });
    const cur = await this.getCurrencyByCode(dto.transactionCurrency);
    const { baseCurrency, baseAmount } = await this.fxResolver.convertToBase(dto.amount, cur.code);
    const resolvedPayeeType =
      dto.payeeType ||
      (String(dto.cashAdvanceType || '').toLowerCase().includes('employee') ? 'Employee' : 'Vendor');

    // Pre-check live Cashier Balance in Hand for edits as well
    let liveAvailableInCurrency: Decimal | null = null;
    if (this.glAccounting) {
      const existingMeta = await this.prisma.cashierPayment.findUnique({
        where: { id: editId },
        select: { cashierId: true, cashierName: true, cashierLevel: true, floatAccountId: true },
      });
      const liveBal = await this.getBalanceInHand(user, {
        currency: cur.code,
        companyId: scope.companyId,
        floatAccountId: dto.floatAccountId ?? existingMeta?.floatAccountId ?? undefined,
        cashierLevel: dto.cashierLevel || existingMeta?.cashierLevel || 'Assistant Cashier',
        cashierId: dto.cashierId ?? existingMeta?.cashierId ?? user.employeeId ?? undefined,
        cashierName: dto.cashierName || existingMeta?.cashierName || user.fullName || undefined,
      });
      liveAvailableInCurrency = toDecimal(liveBal.balanceInHand ?? 0);
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.cashierPayment.findUnique({ where: { id: editId } });
      if (!existing) {
        throw new NotFoundException(`Cashier Payment #${editId} not found.`);
      }
      await assertEntityScope(this.prisma, user, existing);
      if (
        existing.isReimbursed ||
        ['Approved', 'Posted', 'Locked', 'Reimbursed'].includes(existing.approvalStatus)
      ) {
        throw new ForbiddenException(
          `Cannot modify Cashier Payment ${existing.docNo} once status is "${existing.isReimbursed ? 'Reimbursed' : existing.approvalStatus}".`,
        );
      }

      let floatAcc = dto.floatAccountId
        ? await tx.floatAccount.findUnique({ where: { id: dto.floatAccountId } })
        : dto.floatAccount
          ? await tx.floatAccount.findFirst({ where: { name: { equals: dto.floatAccount, mode: 'insensitive' } } })
          : existing.floatAccountId
            ? await tx.floatAccount.findUnique({ where: { id: existing.floatAccountId } })
            : null;

      if (floatAcc && floatAcc.currencyId !== cur.id) {
        const ownerId = dto.cashierId || existing.cashierId || undefined;
        floatAcc = await tx.floatAccount.findFirst({
          where: {
            currencyId: cur.id,
            isActive: true,
            ...(ownerId ? { assignedEmployeeId: ownerId } : {}),
          },
          orderBy: { id: 'asc' },
        });
      }

      const oldFloatId = existing.floatAccountId ?? null;
      const newFloatId = floatAcc?.id ?? null;
      const isNextDraft = dto.approvalStatus === 'Draft';
      const wasPriorDeducted =
        !this.glAccounting || !['Draft', 'Rejected', 'Cancelled'].includes(existing.approvalStatus);
      let balanceAfter = toDecimal(floatAcc?.currentBalance ?? existing.totalBalanceInHand ?? 0);

      // Enforce Balance in Hand limit on edits (add back existing payment amount if it was already deducted in this currency)
      if (liveAvailableInCurrency !== null) {
        const oldCountedInSameCurrency =
          existing.currencyId === cur.id &&
          !['Draft', 'Rejected', 'Cancelled'].includes(existing.approvalStatus);
        const effectiveAvailable = oldCountedInSameCurrency
          ? liveAvailableInCurrency.plus(toDecimal(existing.amount))
          : liveAvailableInCurrency;
        const maxAvail = floatAcc
          ? Decimal.max(toDecimal(floatAcc.currentBalance), effectiveAvailable)
          : effectiveAvailable;
        if (maxAvail.plus(0.009).lt(toDecimal(dto.amount))) {
          throw new BadRequestException(
            `Insufficient Cashier Balance in Hand for ${cur.code}. Available: ${toNumber(maxAvail).toFixed(2)}, Requested: ${Number(dto.amount).toFixed(2)}.`,
          );
        }
        balanceAfter = isNextDraft
          ? effectiveAvailable
          : Decimal.max(0, effectiveAvailable.minus(toDecimal(dto.amount)));
      }

      if (!isNextDraft || !this.glAccounting) {
        if (oldFloatId && oldFloatId !== newFloatId) {
          if (wasPriorDeducted) {
            await tx.floatAccount.update({
              where: { id: oldFloatId },
              data: { currentBalance: { increment: toPrismaDecimal(existing.amount) }, updateUserId: user.id },
            });
          }
          if (floatAcc) {
            const fullDeduct = toPrismaDecimal(dto.amount);
            const debited = await tx.floatAccount.updateMany({
              where: { id: floatAcc.id, currentBalance: { gte: fullDeduct } },
              data: { currentBalance: { decrement: fullDeduct }, updateUserId: user.id },
            });
            if (debited.count === 0 && !this.glAccounting) {
              throw new BadRequestException(
                `Insufficient float balance in "${floatAcc.name}". Available: ${toNumber(floatAcc.currentBalance)}, Requested: ${dto.amount}.`,
              );
            }
            const refreshedFloat = await tx.floatAccount.findUnique({ where: { id: floatAcc.id } });
            balanceAfter = toDecimal(refreshedFloat?.currentBalance ?? 0);
          }
        } else if ((!oldFloatId || !wasPriorDeducted) && floatAcc) {
          const fullDeduct = toPrismaDecimal(dto.amount);
          const debited = await tx.floatAccount.updateMany({
            where: { id: floatAcc.id, currentBalance: { gte: fullDeduct } },
            data: { currentBalance: { decrement: fullDeduct }, updateUserId: user.id },
          });
          if (debited.count === 0 && !this.glAccounting) {
            throw new BadRequestException(
              `Insufficient float balance in "${floatAcc.name}". Available: ${toNumber(floatAcc.currentBalance)}, Requested: ${dto.amount}.`,
            );
          }
          const refreshedFloat = await tx.floatAccount.findUnique({ where: { id: floatAcc.id } });
          balanceAfter = toDecimal(refreshedFloat?.currentBalance ?? 0);
        } else if (floatAcc) {
          const delta = toDecimal(dto.amount).minus(toDecimal(existing.amount));
          if (!delta.eq(0)) {
            if (delta.gt(0)) {
              const debited = await tx.floatAccount.updateMany({
                where: { id: floatAcc.id, currentBalance: { gte: toPrismaDecimal(delta) } },
                data: { currentBalance: { decrement: toPrismaDecimal(delta) }, updateUserId: user.id },
              });
              if (debited.count === 0 && !this.glAccounting) {
                throw new BadRequestException(
                  `Insufficient float balance in "${floatAcc.name}" for increased payment amount.`,
                );
              }
            } else {
              await tx.floatAccount.update({
                where: { id: floatAcc.id },
                data: { currentBalance: { increment: toPrismaDecimal(delta.abs()) }, updateUserId: user.id },
              });
            }
            const refreshedFloat = await tx.floatAccount.findUnique({ where: { id: floatAcc.id } });
            balanceAfter = toDecimal(refreshedFloat?.currentBalance ?? 0);
          }
        }
      }

      const resolvedToOutletId =
        dto.toOutletId !== undefined ? dto.toOutletId || null : existing.toOutletId ?? null;
      if (resolvedToOutletId && tx.outlet?.findUnique) {
        const toOutExists = await tx.outlet.findUnique({ where: { id: resolvedToOutletId }, select: { id: true } });
        if (!toOutExists) {
          throw new BadRequestException(`To Outlet ID ${resolvedToOutletId} does not exist.`);
        }
      }

      const saved = await tx.cashierPayment.update({
        where: { id: editId },
        data: {
          docDate: parseDateOnly(dto.docDate),
          paymentVoucherNo: dto.paymentVoucherNo !== undefined ? dto.paymentVoucherNo : existing.paymentVoucherNo,
          paymentDate: parseDateOnly(dto.paymentDate || dto.docDate),
          companyId: scope.companyId,
          branchId: scope.branchId,
          outletId: scope.outletId,
          toOutletId: resolvedToOutletId,
          cashierLevel: dto.cashierLevel || existing.cashierLevel || 'Assistant Cashier',
          cashierId: dto.cashierId !== undefined ? (dto.cashierId || null) : existing.cashierId,
          cashierName: dto.cashierName || existing.cashierName || user.fullName,
          payeeType: resolvedPayeeType,
          payeeEmployeeId: dto.payeeEmployeeId || null,
          requesterId: dto.requesterId || existing.requesterId || null,
          requesterName: dto.requester || existing.requesterName || user.fullName,
          vendorId: resolvedPayeeType === 'Vendor' ? dto.vendorId || null : null,
          vendorName: dto.vendor,
          departmentId: dto.departmentId || null,
          departmentName: dto.department || 'Operations',
          floatAccountId: floatAcc?.id || null,
          floatAccountName: floatAcc?.name || dto.floatAccount || 'Primary Float',
          currencyId: cur.id,
          cashAdvanceType: dto.cashAdvanceType,
          amount: toPrismaDecimal(dto.amount),
          baseCurrencyCode: baseCurrency,
          baseAmount: toPrismaDecimal(baseAmount),
          totalBalanceInHand: toPrismaDecimal(balanceAfter),
          receiptNumber: dto.receiptNumber !== undefined ? (dto.receiptNumber || null) : existing.receiptNumber,
          narration: dto.narration ?? existing.narration ?? '',
          denominations: (dto.denominations || existing.denominations || {}) as Prisma.InputJsonValue,
          approvalStatus: dto.approvalStatus === 'Draft' ? 'Draft' : 'Submitted',
          updateUserId: user.id,
        },
        include: { company: true, branch: true, outlet: true, currency: true },
      });

      if (this.changeLogService) {
        await this.changeLogService.logUpdate({
          tableName: 'CashierPayment',
          recordId: saved.id,
          recordCode: saved.docNo,
          oldValues: existing,
          newValues: saved,
          actor: user,
          tx,
        });
      }

      let isUpdatedPaymentApproved = false;
      if (saved.approvalStatus === 'Submitted') {
        if (typeof this.approvalsService?.initiateApproval === 'function') {
          const approvalRes = await this.approvalsService.initiateApproval({
            entityType: 'cashier_payment',
            documentKey: 'cashierPayment',
            entityId: saved.id,
            docNo: saved.docNo,
            title: `Cashier Payment: ${saved.vendorName}`,
            companyId: scope.companyId,
            branchId: scope.branchId,
            outletId: scope.outletId,
            submittedById: user.id,
            amountBase: toNumber(baseAmount),
            baseCurrencyCode: baseCurrency,
            department: saved.departmentName,
            currency: cur.code,
            isUpdate: existing.approvalStatus !== 'Draft',
            isResubmission: existing.approvalStatus === 'Rejected',
            originatorRemarks: dto.narration || undefined,
            tx,
          });
          if (approvalRes?.autoApproved) {
            isUpdatedPaymentApproved = true;
            saved.approvalStatus = 'Approved';
            saved.approvedByName = 'Auto-Approved (Policy)';
            if (typeof tx.cashierPayment?.update === 'function') {
              await tx.cashierPayment.update({
                where: { id: saved.id },
                data: { approvalStatus: 'Approved', approvedByName: 'Auto-Approved (Policy)', updateUserId: user.id },
              });
            }
          }
        } else {
          isUpdatedPaymentApproved = true;
        }
      }

      if (this.glAccounting) {
        await this.glAccounting.reverseBySource(
          {
            sourceEntityType: 'cashier_payment',
            sourceEntityId: saved.id,
            reason: 'Updated payment voucher',
            userId: user.id,
            postingDate: saved.paymentDate,
          },
          tx,
        );
        // Only post GL once Approved (never while Draft or Pending Approval)
        if (saved.approvalStatus !== 'Draft' && isUpdatedPaymentApproved) {
          const [cashierEmpGlId, targetOutletGlId] = await Promise.all([
            this.resolveEmployeeGlAccountId(tx, saved.cashierId),
            this.resolveOutletGlAccountId(tx, saved.toOutletId, scope.outletId),
          ]);
          const cashGl = await this.glAccounting.resolveGlAccount(
            {
              companyId: scope.companyId,
              explicitGlAccountId: cashierEmpGlId ?? floatAcc?.glAccountId ?? null,
              mappingKey: GL_MAPPING_KEYS.ASSISTANT_CASHIER_CASH,
            },
            tx,
          );
          await this.glAccounting.postJournalEntry({
            postingDate: saved.paymentDate,
            companyId: scope.companyId,
            branchId: scope.branchId,
            outletId: scope.outletId,
            sourceEntityType: 'cashier_payment',
            sourceEntityId: saved.id,
            sourceDocNo: saved.docNo,
            memo: `Updated Assistant Cashier Payment ${saved.paymentVoucherNo} — ${saved.vendorName}`,
            userId: user.id,
            enforceCashGlBalance: true,
            checkCashGlAcrossCompanies: true,
            lines: [
              {
                glAccountId: targetOutletGlId ?? undefined,
                mappingKey: GL_MAPPING_KEYS.CASHIER_ADVANCE_CLEARING,
                currencyCode: cur.code,
                debitAmount: toDecimal(dto.amount),
                outletId: saved.toOutletId ?? scope.outletId,
                cashierId: saved.cashierId,
                floatAccountId: floatAcc?.id ?? null,
                description: `Payout to ${saved.vendorName} (${saved.paymentVoucherNo})`,
              },
              {
                glAccountId: cashGl.id,
                currencyCode: cur.code,
                creditAmount: toDecimal(dto.amount),
                outletId: scope.outletId,
                cashierId: saved.cashierId,
                floatAccountId: floatAcc?.id ?? null,
                description: `Cash disbursed from ${cashGl.code} (${saved.paymentVoucherNo})`,
              },
            ],
            tx,
          });
        }
      }

      await this.auditService.log({
        entityType: 'cashier_payment',
        entityId: saved.id,
        docNo: saved.docNo,
        action: saved.approvalStatus === 'Approved' ? 'AUTO_APPROVE' : 'UPDATE',
        step: `Updated Cashier Payment ${saved.docNo} (${cur.code} ${dto.amount})`,
        toStatus: saved.approvalStatus,
        performedById: user.id,
        performedByName: user.fullName,
        tx,
      });

      return saved;
    });

    const approvalMeta = await resolveSingleApprovalStatus(this.prisma, 'cashier_payment', updated.id);
    return {
      id: updated.id,
      sourceTable: 'cashier_payment' as const,
      docNo: updated.docNo,
      docDate: formatIsoDate(updated.docDate),
      paymentVoucherNo: updated.paymentVoucherNo,
      paymentDate: formatIsoDate(updated.paymentDate),
      company: updated.company.name,
      branch: updated.branch.name,
      outlet: updated.outlet.name,
      cashierLevel: updated.cashierLevel,
      payeeType: updated.payeeType,
      vendor: updated.vendorName,
      cashAdvanceType: updated.cashAdvanceType,
      department: updated.departmentName,
      requester: updated.requesterName,
      floatAccount: updated.floatAccountName,
      transactionCurrency: updated.currency.code,
      amount: toNumber(updated.amount),
      baseCurrency: updated.baseCurrencyCode,
      baseAmount: toNumber(updated.baseAmount),
      totalBalanceInHand: toNumber(updated.totalBalanceInHand),
      status: updated.approvalStatus,
      documentStatus: updated.approvalStatus,
      approvalStatus: approvalMeta.approvalStatus,
      approvalInstanceId: approvalMeta.approvalInstanceId,
      approvalStageName: approvalMeta.approvalStageName,
      approvedBy: updated.approvedByName,
      receiptNumber: updated.receiptNumber || '',
      narration: updated.narration,
      denominations: updated.denominations,
    };
  }

  // ============================================================================
  // TAB 3 & 4: CASHIER SETTLEMENT & PENDING QUEUE (SCREENS 03 & 04)
  // ============================================================================

  private normalizeDenominationCounts(raw: unknown): Record<string, number> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return {};
    }
    const normalized: Record<string, number> = {};
    for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
      const denomNum = Number(key);
      const qty = Math.floor(Number(val) || 0);
      if (Number.isFinite(denomNum) && denomNum > 0 && qty > 0) {
        const canonicalKey = String(denomNum);
        normalized[canonicalKey] = (normalized[canonicalKey] || 0) + qty;
      }
    }
    return normalized;
  }

  private serializeSettlement(
    s: Prisma.CashierSettlementGetPayload<{
      include: {
        company: true;
        branch: true;
        outlet: true;
        lines: { include: { currency: true } };
        receipts: { select: { id: true; docNo: true } };
      };
    }>,
    todayMs: number,
    approvalMeta?: ResolvedApprovalMeta,
  ) {
    const primary = s.lines[0];
    const daysPending = Math.max(
      0,
      Math.floor((todayMs - s.docDate.getTime()) / (1000 * 60 * 60 * 24)),
    );
    const normalizedLines = s.lines.map((l) => {
      const denominations = this.normalizeDenominationCounts(l.denominations);
      const closingDec = toDecimal(l.closingBalance);
      const transferDec = toDecimal(l.transferAmount);
      const remainingDec = closingDec.minus(transferDec);
      const exRateDec = toDecimal(l.exRate);
      return {
        id: l.id,
        currency: l.currency.code,
        currencyName: l.currency.name,
        symbol: l.currency.symbol,
        openingBalance: toNumber(l.openingBalance),
        collection: toNumber(l.collection),
        cashOut: toNumber(l.cashOut),
        closingBalance: toNumber(l.closingBalance),
        transferAmount: toNumber(l.transferAmount),
        balanceAfterTransfer: toNumber(remainingDec),
        balanceAfterTransferBase: toNumber(remainingDec.times(exRateDec)),
        exRate: toNumber(l.exRate, 6),
        baseTransferAmt: toNumber(l.baseTransferAmt),
        denominations,
      };
    });
    const totalBalanceAfterTransferBase = normalizedLines.reduce(
      (acc, l) => acc.plus(toDecimal(l.balanceAfterTransferBase)),
      new Decimal(0),
    );
    const hasRemainingBalance = normalizedLines.some(
      (l) => Math.abs(Number(l.balanceAfterTransfer || 0)) > 0.0001,
    );
    const denomSummary = normalizedLines
      .map((l) => {
        const entries = Object.entries(l.denominations)
          .sort((a, b) => Number(b[0]) - Number(a[0]))
          .map(([d, q]) => `${d}x${q}`)
          .join(', ');
        return entries ? `${l.currency} ${entries}` : '';
      })
      .filter(Boolean)
      .join(' | ');

    return {
      id: s.id,
      docNo: s.docNo,
      settlementDocNo: s.docNo,
      docDate: formatIsoDate(s.docDate),
      settlementDate: formatIsoDate(s.docDate),
      fromDate: formatIsoDate(s.fromDate),
      toDate: formatIsoDate(s.toDate),
      companyId: s.companyId,
      company: s.company.name,
      branchId: s.branchId,
      branch: s.branch.name,
      outletId: s.outletId,
      outlet: s.outlet.name,
      fromCashierId: s.fromCashierId,
      fromCashier: s.fromCashierName,
      cashierName: s.fromCashierName,
      cashierId: s.fromCashierId ? `EMP-${s.fromCashierId}` : 'CSH',
      toCashierId: s.toCashierId,
      toCashier: s.toCashierName,
      floatAccountId: s.floatAccountId,
      floatAccountName: s.floatAccountName,
      currency: primary?.currency.code || s.baseCurrencyCode,
      openingBalance: primary ? toNumber(primary.openingBalance) : 0,
      collection: primary ? toNumber(primary.collection) : 0,
      cashOut: primary ? toNumber(primary.cashOut) : 0,
      closingBalance: primary ? toNumber(primary.closingBalance) : 0,
      transferAmount: toNumber(s.totalTransferBase),
      settlementAmount: toNumber(s.totalTransferBase),
      lineTransferAmount: primary ? toNumber(primary.transferAmount) : 0,
      balanceAfterTransfer: normalizedLines[0] ? normalizedLines[0].balanceAfterTransfer : 0,
      balanceAfterTransferBase: toNumber(totalBalanceAfterTransferBase),
      hasRemainingBalance,
      baseCurrency: s.baseCurrencyCode,
      localCurrencyCode: s.localCurrencyCode || 'MVR',
      currentBalanceLocal: toNumber(s.currentBalanceLocal),
      transferToValueLocal: toNumber(s.transferToValueLocal),
      hasReceipt: Array.isArray(s.receipts) && s.receipts.length > 0,
      denominationSummary: denomSummary || 'Verified Denominations',
      daysPending,
      narration: s.narration || '',
      remark: s.narration || '',
      status: s.status,
      approvalStatus: approvalMeta?.approvalStatus || 'Approved',
      approvalInstanceId: approvalMeta?.approvalInstanceId ?? null,
      approvalStageName: approvalMeta?.approvalStageName ?? null,
      createdById: s.createdById ?? s.createUserId ?? null,
      lines: normalizedLines,
    };
  }

  async getSettlementById(user: AuthenticatedUser, id: number) {
    const row = await this.prisma.cashierSettlement.findUnique({
      where: { id },
      include: {
        company: true,
        branch: true,
        outlet: true,
        lines: { include: { currency: true } },
        receipts: { select: { id: true, docNo: true } },
      },
    });
    if (!row) {
      throw new NotFoundException(`Cashier Settlement #${id} not found.`);
    }
    await assertEntityScope(this.prisma, user, row);
    const approvalMeta = await resolveSingleApprovalStatus(this.prisma, 'cashier_settlement', row.id);
    return this.serializeSettlement(row, Date.now(), approvalMeta);
  }

  /**
   * Auto-load currency-wise Opening Balance, Collection, Cash Out, and Closing Balance
   * for a Cashier Settlement (Assistant Cashier or Main Cashier) based on:
   * - Relevant From Cashier (assigned float balances & prior settlement carry-forwards)
   * - From Date .. To Date transaction range (Cash Collections & Cashier Payments for that cashier)
   */
  async getSettlementAutoLoad(
    user: AuthenticatedUser,
    query?: {
      companyId?: number;
      companyOnly?: boolean;
      fromCashierId?: number;
      fromCashier?: string;
      fromDate?: string;
      toDate?: string;
      cashierLevel?: string;
      companyWideMainVault?: boolean;
    },
  ) {
    const restrictToSingleCompany = Boolean(query?.companyOnly && query?.companyId);
    const scope = restrictToSingleCompany ? await getEffectiveScope(this.prisma, user) : null;
    const fromDate = parseDateOnly(query?.fromDate);
    const toDate = parseDateOnly(query?.toDate || query?.fromDate);
    if (toDate.getTime() < fromDate.getTime()) {
      throw new BadRequestException('To Date cannot be earlier than From Date.');
    }

    const isMainCashier = String(query?.cashierLevel || '').toLowerCase().includes('main');
    const baseInfo = await this.fxResolver.getSystemBaseCurrency();

    // 1. Resolve relevant From Cashier (Employee record + linked SystemUser IDs)
    let resolvedEmployee: { id: number; name: string; empNo: string } | null = null;
    if (query?.fromCashierId && Number.isInteger(Number(query.fromCashierId)) && Number(query.fromCashierId) > 0) {
      resolvedEmployee = await this.prisma.employee.findUnique({
        where: { id: Number(query.fromCashierId) },
        select: { id: true, name: true, empNo: true },
      });
    }
    if (!resolvedEmployee && query?.fromCashier?.trim()) {
      resolvedEmployee = await this.prisma.employee.findFirst({
        where: { name: { equals: query.fromCashier.trim(), mode: 'insensitive' } },
        select: { id: true, name: true, empNo: true },
      });
    }
    if (!resolvedEmployee && !query?.fromCashier?.trim() && user.employeeId) {
      resolvedEmployee = await this.prisma.employee.findUnique({
        where: { id: user.employeeId },
        select: { id: true, name: true, empNo: true },
      });
    }
    if (!resolvedEmployee && !query?.fromCashier?.trim() && user.fullName) {
      resolvedEmployee = await this.prisma.employee.findFirst({
        where: { name: { equals: user.fullName.trim(), mode: 'insensitive' } },
        select: { id: true, name: true, empNo: true },
      });
    }

    const resolvedCashierName = resolvedEmployee?.name || query?.fromCashier?.trim() || user.fullName || '';
    const userOrConditions: Prisma.UserWhereInput[] = [];
    if (resolvedEmployee) userOrConditions.push({ employeeId: resolvedEmployee.id });
    if (resolvedCashierName) {
      userOrConditions.push({ fullName: { equals: resolvedCashierName, mode: 'insensitive' } });
    }
    const linkedUsers =
      userOrConditions.length > 0
        ? await this.prisma.user.findMany({
          where: { OR: userOrConditions },
          select: { id: true },
        })
        : [];
    const matchedUserIds = linkedUsers.map((u) => u.id);

    // 2. Load currency catalog & cashier's assigned Float Accounts
    const allCurrencies = await this.prisma.currency.findMany({
      where: { isActive: true },
      orderBy: [{ isBase: 'desc' }, { code: 'asc' }],
    });
    const currencyById = new Map(allCurrencies.map((c) => [c.id, c]));
    const currencyByCode = new Map(allCurrencies.map((c) => [c.code.toUpperCase(), c]));

    type CurrencyBucket = {
      currencyId: number;
      code: string;
      name: string;
      symbol: string;
      assignedFloatIds: number[];
      floatCurrentBalance: Decimal;
      floatMaxAddBack: Decimal;
      unboundedFloatAddBack: boolean;
      priorSettlementDate: Date | null;
      priorSettlementCreatedAt: Date | null;
      priorSettlementCarryForward: Decimal;
      hasPriorSettlement: boolean;
      preCollections: Decimal;
      preCashOut: Decimal;
      preFloatCashOut: Decimal;
      postOrInRangeUnreimbursedFloatCashOut: Decimal;
      inRangeCollection: Decimal;
      inRangeCashOut: Decimal;
      inRangeSettled: Decimal;
      suggestedDenominations: Record<string, number>;
    };

    const buckets = new Map<string, CurrencyBucket>();
    const ensureBucket = (cur: { id: number; code: string; name: string; symbol: string }): CurrencyBucket => {
      const code = cur.code.toUpperCase();
      let b = buckets.get(code);
      if (!b) {
        b = {
          currencyId: cur.id,
          code,
          name: cur.name,
          symbol: cur.symbol,
          assignedFloatIds: [],
          floatCurrentBalance: new Decimal(0),
          floatMaxAddBack: new Decimal(0),
          unboundedFloatAddBack: false,
          priorSettlementDate: null,
          priorSettlementCreatedAt: null,
          priorSettlementCarryForward: new Decimal(0),
          hasPriorSettlement: false,
          preCollections: new Decimal(0),
          preCashOut: new Decimal(0),
          preFloatCashOut: new Decimal(0),
          postOrInRangeUnreimbursedFloatCashOut: new Decimal(0),
          inRangeCollection: new Decimal(0),
          inRangeCashOut: new Decimal(0),
          inRangeSettled: new Decimal(0),
          suggestedDenominations: {},
        };
        buckets.set(code, b);
      }
      return b;
    };

    // Load active Float Accounts assigned specifically to this From Cashier
    // (or central Main Cashier float accounts when computing companyWideMainVault)
    const companyWideMain = Boolean(isMainCashier && query?.companyWideMainVault);
    const assignedFloats = companyWideMain
      ? (
        await this.prisma.floatAccount.findMany({
          where: { isActive: true },
          include: {
            currency: true,
            outlet: { include: { branch: true } },
          },
        })
      ).filter((f) => {
        const name = String(f.name || '').toLowerCase();
        return (
          name.includes('main') ||
          name.includes('central') ||
          name.includes('treasury') ||
          f.assignedEmployeeId === null
        );
      })
      : resolvedEmployee
        ? await this.prisma.floatAccount.findMany({
          where: {
            isActive: true,
            assignedEmployeeId: resolvedEmployee.id,
          },
          include: {
            currency: true,
            outlet: { include: { branch: true } },
          },
        })
        : [];

    // Exclude Petty Cash imprest float accounts (mapped to PETTY_CASH_FLOAT, e.g. 1020)
    // so they never inflate Outlet Cash Collection / Cashier Settlement / Collector Current Balance.
    const pettyCashFloatGlIds = new Set<number>();
    if (typeof this.prisma.glAccountMapping?.findMany === 'function') {
      const pcMappings = await this.prisma.glAccountMapping.findMany({
        where: { isActive: true, mappingKey: GL_MAPPING_KEYS.PETTY_CASH_FLOAT },
        select: { glAccountId: true },
      });
      for (const m of pcMappings) {
        if (m.glAccountId) pettyCashFloatGlIds.add(m.glAccountId);
      }
    }

    const filteredAssignedFloats = assignedFloats.filter((f) => {
      if (f.glAccountId && pettyCashFloatGlIds.has(f.glAccountId)) {
        return false;
      }
      if (restrictToSingleCompany && query?.companyId && f.outlet?.branch?.companyId) {
        return f.outlet.branch.companyId === Number(query.companyId);
      }
      return true;
    });

    const assignedFloatIdSet = new Set<number>();
    const imprestFloatIdSet = new Set<number>();
    for (const f of filteredAssignedFloats) {
      const b = ensureBucket(f.currency);
      b.assignedFloatIds.push(f.id);
      assignedFloatIdSet.add(f.id);
      const curBal = toDecimal(f.currentBalance);
      b.floatCurrentBalance = b.floatCurrentBalance.plus(curBal);
      // Funded imprest floats (baseLimit > 0) vs zero-limit sales cash drawers (baseLimit=0, currentBalance=0).
      // Zero-limit cash drawers never decrement floatAccount.currentBalance, so float add-back & preFloatCashOut = 0.
      const rawLimit = (f as { baseLimit?: Prisma.Decimal | number | null }).baseLimit;
      if (rawLimit !== undefined && rawLimit !== null) {
        const limDec = toDecimal(rawLimit);
        if (limDec.gt(0)) {
          imprestFloatIdSet.add(f.id);
          if (limDec.gt(curBal)) {
            b.floatMaxAddBack = b.floatMaxAddBack.plus(limDec.minus(curBal));
          }
        }
      } else if (curBal.gt(0)) {
        imprestFloatIdSet.add(f.id);
        b.unboundedFloatAddBack = true;
      }
    }

    const isAfterPriorSettlement = (b: CurrencyBucket, txDateMs: number, txCreatedAt?: Date | null) => {
      if (!b.hasPriorSettlement) return true;
      if (!b.priorSettlementDate) return false;
      const priorMs = b.priorSettlementDate.getTime();
      if (txDateMs > priorMs) return true;
      if (txDateMs === priorMs && b.priorSettlementCreatedAt && txCreatedAt) {
        return txCreatedAt.getTime() > b.priorSettlementCreatedAt.getTime();
      }
      return false;
    };

    let collectionCount = 0;
    let paymentCount = 0;

    if (!isMainCashier) {
      // ---- ASSISTANT CASHIER SETTLEMENT (STEP 3) ----
      const fromMs = fromDate.getTime();
      const toMs = toDate.getTime();

      const settlementCashierOr: Prisma.CashierSettlementWhereInput[] = [];
      if (resolvedEmployee) settlementCashierOr.push({ fromCashierId: resolvedEmployee.id });
      if (resolvedCashierName) {
        settlementCashierOr.push({ fromCashierName: { equals: resolvedCashierName, mode: 'insensitive' } });
      }

      if (settlementCashierOr.length > 0) {
        const settlementWhere: Prisma.CashierSettlementWhereInput = {
          toDate: { lte: toDate },
          status: { notIn: ['Draft', 'Rejected', 'Cancelled'] },
          OR: settlementCashierOr,
        };
        if (restrictToSingleCompany && scope) {
          applyEntityScopeToWhere(
            settlementWhere as Record<string, unknown>,
            scope,
            { companyId: query?.companyId },
            { includeOutlet: true, allowNullOutlet: true },
          );
        }
        const settlements = await this.prisma.cashierSettlement.findMany({
          where: settlementWhere,
          include: { lines: { include: { currency: true } } },
          orderBy: [{ toDate: 'desc' }, { id: 'desc' }],
        });
        for (const s of settlements) {
          const sMs = s.toDate.getTime();
          if (sMs < fromMs) {
            for (const line of s.lines) {
              const b = ensureBucket(line.currency);
              if (!b.hasPriorSettlement) {
                b.hasPriorSettlement = true;
                b.priorSettlementDate = s.toDate;
                b.priorSettlementCreatedAt = (s as { createdAt?: Date | null }).createdAt ?? null;
                const remaining = toDecimal(line.closingBalance).minus(toDecimal(line.transferAmount));
                b.priorSettlementCarryForward = remaining.gt(0) ? roundMoney(remaining) : new Decimal(0);
              }
            }
          } else if (sMs >= fromMs && sMs <= toMs) {
            // Same-day / in-range handover already reduced physical cash in hand (prevents double-settlement)
            for (const line of s.lines) {
              const b = ensureBucket(line.currency);
              const xfer = toDecimal(line.transferAmount);
              if (xfer.gt(0)) {
                b.inRangeSettled = b.inRangeSettled.plus(xfer);
              }
            }
          }
        }
      }

      // Cash Collections (Step 1 CashDeposit) for this relevant From Cashier (exclude Draft/Void)
      const depositWhere: Prisma.CashDepositWhereInput = {
        collectionDate: { lte: toDate },
        status: { notIn: ['Draft', 'Rejected', 'Cancelled', 'Reversed'] },
      };
      if (restrictToSingleCompany && scope) {
        applyEntityScopeToWhere(
          depositWhere as Record<string, unknown>,
          scope,
          { companyId: query?.companyId },
          { includeOutlet: true },
        );
      }
      if (resolvedEmployee) {
        depositWhere.cashierId = resolvedEmployee.id;
      } else if (matchedUserIds.length > 0) {
        depositWhere.createdById = { in: matchedUserIds };
      } else {
        depositWhere.id = -1;
      }

      const deposits = await this.prisma.cashDeposit.findMany({
        where: depositWhere,
        include: {
          currencies: { include: { currency: true } },
          denominations: { include: { currency: true } },
        },
      });

      for (const dep of deposits) {
        const depMs = dep.collectionDate.getTime();
        const isInRange = depMs >= fromMs && depMs <= toMs;
        if (isInRange) collectionCount += 1;

        for (const cLine of dep.currencies) {
          const b = ensureBucket(cLine.currency);
          const amt = toDecimal(cLine.amount);
          if (isInRange) {
            b.inRangeCollection = b.inRangeCollection.plus(amt);
          } else if (depMs < fromMs) {
            if (isAfterPriorSettlement(b, depMs, (dep as { createdAt?: Date | null }).createdAt)) {
              b.preCollections = b.preCollections.plus(amt);
            }
          }
        }

        if (isInRange) {
          for (const dn of dep.denominations) {
            if (!dn.currency || dn.noteCount <= 0) continue;
            const b = ensureBucket(dn.currency);
            const valKey = String(toNumber(dn.denominationValue, 2));
            b.suggestedDenominations[valKey] = (b.suggestedDenominations[valKey] || 0) + dn.noteCount;
          }
        }
      }

      // Cashier Payments (Step 2 CashierPayment — Cash Out) for this relevant From Cashier (exclude Draft/Void)
      const paymentCashierOr: Prisma.CashierPaymentWhereInput[] = [];
      if (resolvedEmployee) {
        paymentCashierOr.push({ cashierId: resolvedEmployee.id });
        paymentCashierOr.push({ cashierName: { equals: resolvedEmployee.name, mode: 'insensitive' } });
        paymentCashierOr.push({
          AND: [{ cashierId: null }, { floatAccount: { assignedEmployeeId: resolvedEmployee.id } }],
        });
      } else if (resolvedCashierName) {
        paymentCashierOr.push({ cashierName: { equals: resolvedCashierName, mode: 'insensitive' } });
      }

      if (paymentCashierOr.length > 0) {
        const payWhere: Prisma.CashierPaymentWhereInput = {
          approvalStatus: { notIn: ['Draft', 'Rejected', 'Cancelled'] },
          OR: paymentCashierOr,
        };
        if (restrictToSingleCompany && scope) {
          applyEntityScopeToWhere(
            payWhere as Record<string, unknown>,
            scope,
            { companyId: query?.companyId },
            { includeOutlet: true, allowNullOutlet: true },
          );
        }

        const payments = await this.prisma.cashierPayment.findMany({
          where: payWhere,
          include: { currency: true },
        });

        for (const pay of payments) {
          const payMs = pay.paymentDate.getTime();
          const b = ensureBucket(pay.currency);
          const amt = toDecimal(pay.amount);
          const reimbAmt = pay.isReimbursed ? toDecimal(pay.reimbursedAmount ?? 0) : new Decimal(0);
          const deductedFromImprestFloat =
            pay.floatAccountId !== null && imprestFloatIdSet.has(pay.floatAccountId);

          if (payMs >= fromMs && payMs <= toMs) {
            paymentCount += 1;
            b.inRangeCashOut = b.inRangeCashOut.plus(amt);
            // Only count reimbursement as cashier cash inflow if it physically replenished a funded imprest float (baseLimit > 0).
            // For zero-limit sales cash drawers, Payout Reimbursement deposits into Deposit Control / Main Bank, NOT back into cashier cash on hand.
            if (deductedFromImprestFloat && reimbAmt.gt(0)) {
              b.inRangeCollection = b.inRangeCollection.plus(reimbAmt);
            }
          } else if (payMs < fromMs) {
            if (isAfterPriorSettlement(b, payMs, (pay as { createdAt?: Date | null }).createdAt)) {
              b.preCashOut = b.preCashOut.plus(amt);
              if (deductedFromImprestFloat && reimbAmt.gt(0)) {
                b.preCollections = b.preCollections.plus(reimbAmt);
              }
              if (deductedFromImprestFloat && !pay.isReimbursed) {
                b.preFloatCashOut = b.preFloatCashOut.plus(amt);
              }
            }
          }

          // Any unreimbursed payment on/after fromDate that actually decremented a funded imprest float
          // is added back when deriving Opening Float Balance as of start-of-fromDate so Cash Out is never double-subtracted.
          if (payMs >= fromMs && deductedFromImprestFloat && !pay.isReimbursed) {
            b.postOrInRangeUnreimbursedFloatCashOut = b.postOrInRangeUnreimbursedFloatCashOut.plus(amt);
          }
        }
      }
    } else {
      // ---- MAIN CASHIER SETTLEMENT (STEP 8) & MAIN CASHIER BALANCE IN HAND ----
      const fromMs = fromDate.getTime();
      const toMs = toDate.getTime();

      const mainSetOr: Prisma.MainCashierSettlementWhereInput[] = [];
      if (!companyWideMain) {
        if (resolvedEmployee) mainSetOr.push({ fromCashierId: resolvedEmployee.id });
        if (resolvedCashierName) {
          mainSetOr.push({ fromCashierName: { equals: resolvedCashierName, mode: 'insensitive' } });
        }
      }

      if (companyWideMain || mainSetOr.length > 0) {
        const mainSetWhere: Prisma.MainCashierSettlementWhereInput = {
          toDate: { lte: toDate },
          status: { notIn: ['Draft', 'Rejected', 'Cancelled'] },
          ...(mainSetOr.length > 0 ? { OR: mainSetOr } : {}),
        };
        if (restrictToSingleCompany && scope) {
          applyEntityScopeToWhere(
            mainSetWhere as Record<string, unknown>,
            scope,
            { companyId: query?.companyId },
            { includeOutlet: true, allowNullOutlet: true },
          );
        }
        const mainSettlements = await this.prisma.mainCashierSettlement.findMany({
          where: mainSetWhere,
          include: { lines: { include: { currency: true } } },
          orderBy: [{ toDate: 'desc' }, { id: 'desc' }],
        });
        for (const s of mainSettlements) {
          const sMs = s.toDate.getTime();
          if (sMs < fromMs) {
            for (const line of s.lines) {
              const b = ensureBucket(line.currency);
              if (!b.hasPriorSettlement) {
                b.hasPriorSettlement = true;
                b.priorSettlementDate = s.toDate;
                b.priorSettlementCreatedAt = (s as { createdAt?: Date | null }).createdAt ?? null;
                const remaining = toDecimal(line.closingBalance).minus(toDecimal(line.transferAmount));
                b.priorSettlementCarryForward = remaining.gt(0) ? roundMoney(remaining) : new Decimal(0);
              }
            }
          } else if (sMs >= fromMs && sMs <= toMs) {
            for (const line of s.lines) {
              const b = ensureBucket(line.currency);
              const xfer = toDecimal(line.transferAmount);
              if (xfer.gt(0)) {
                b.inRangeSettled = b.inRangeSettled.plus(xfer);
              }
            }
          }
        }
      }

      // Main Cash Collection Receipts received by this Main Cashier (exclude Draft/Void)
      // Match by postedBy/createdBy OR by the underlying settlement's toCashier (Main Cashier recipient)
      const receiptWhere: Prisma.CashCollectionReceiptWhereInput = {
        receiptDate: { lte: toDate },
        postedStatus: { notIn: ['Draft', 'Rejected', 'Cancelled'] },
      };
      if (restrictToSingleCompany && scope) {
        applyEntityScopeToWhere(
          receiptWhere as Record<string, unknown>,
          scope,
          { companyId: query?.companyId },
          { includeOutlet: true, allowNullOutlet: true },
        );
      }
      if (!companyWideMain) {
        const receiptCashierOr: Prisma.CashCollectionReceiptWhereInput[] = [];
        if (matchedUserIds.length > 0) {
          receiptCashierOr.push({ postedById: { in: matchedUserIds } });
          receiptCashierOr.push({ createdById: { in: matchedUserIds } });
        }
        if (resolvedEmployee) {
          receiptCashierOr.push({ settlement: { toCashierId: resolvedEmployee.id } });
          receiptCashierOr.push({
            settlement: { toCashierName: { equals: resolvedEmployee.name, mode: 'insensitive' } },
          });
        }
        if (resolvedCashierName) {
          receiptCashierOr.push({ postedByName: { equals: resolvedCashierName, mode: 'insensitive' } });
          receiptCashierOr.push({
            settlement: { toCashierName: { equals: resolvedCashierName, mode: 'insensitive' } },
          });
        }
        if (receiptCashierOr.length > 0) {
          receiptWhere.OR = receiptCashierOr;
        }
      }

      const receipts = await this.prisma.cashCollectionReceipt.findMany({
        where: receiptWhere,
        include: { lines: { include: { currency: true } } },
      });

      for (const rec of receipts) {
        const recMs = rec.receiptDate.getTime();
        const isInRange = recMs >= fromMs && recMs <= toMs;
        if (isInRange) collectionCount += 1;
        for (const line of rec.lines) {
          const b = ensureBucket(line.currency);
          const amt = toDecimal(line.receiptAmount);
          if (isInRange) {
            b.inRangeCollection = b.inRangeCollection.plus(amt);
            const lineDenoms = this.normalizeDenominationCounts(line.denominations);
            for (const [k, q] of Object.entries(lineDenoms)) {
              b.suggestedDenominations[k] = (b.suggestedDenominations[k] || 0) + q;
            }
          } else if (recMs < fromMs) {
            if (isAfterPriorSettlement(b, recMs, (rec as { createdAt?: Date | null }).createdAt)) {
              b.preCollections = b.preCollections.plus(amt);
            }
          }
        }
      }

      // Main Cashier Payments (Cash Out — exclude Draft/Void)
      const mainPayWhere: Prisma.MainCashierPaymentWhereInput = {
        approvalStatus: { notIn: ['Draft', 'Rejected', 'Cancelled'] },
      };
      if (restrictToSingleCompany && scope) {
        applyEntityScopeToWhere(
          mainPayWhere as Record<string, unknown>,
          scope,
          { companyId: query?.companyId },
          { includeOutlet: true, allowNullOutlet: true },
        );
      }
      if (!companyWideMain) {
        const mainPayOr: Prisma.MainCashierPaymentWhereInput[] = [];
        if (matchedUserIds.length > 0) {
          mainPayOr.push({ createdById: { in: matchedUserIds } });
        }
        if (resolvedEmployee) {
          mainPayOr.push({ cashierId: resolvedEmployee.id });
          mainPayOr.push({ cashierName: { equals: resolvedEmployee.name, mode: 'insensitive' } });
          mainPayOr.push({ floatAccount: { assignedEmployeeId: resolvedEmployee.id } });
          // Include central Main Cashier payments drawn on unassigned Main Cashier float accounts
          mainPayOr.push({ floatAccountId: null });
          mainPayOr.push({ floatAccount: { assignedEmployeeId: null } });
        } else if (resolvedCashierName) {
          mainPayOr.push({ cashierName: { equals: resolvedCashierName, mode: 'insensitive' } });
        }
        if (mainPayOr.length > 0) {
          mainPayWhere.OR = mainPayOr;
        }
      }

      const mainPayments = await this.prisma.mainCashierPayment.findMany({
        where: mainPayWhere,
        include: { currency: true },
      });

      for (const pay of mainPayments) {
        const payMs = pay.paymentDate.getTime();
        const b = ensureBucket(pay.currency);
        const amt = toDecimal(pay.amount);
        const reimbAmt = pay.isReimbursed ? toDecimal(pay.reimbursedAmount ?? 0) : new Decimal(0);
        const deductedFromImprestFloat =
          pay.floatAccountId !== null && imprestFloatIdSet.has(pay.floatAccountId);

        if (payMs >= fromMs && payMs <= toMs) {
          paymentCount += 1;
          b.inRangeCashOut = b.inRangeCashOut.plus(amt);
          if (deductedFromImprestFloat && reimbAmt.gt(0)) {
            b.inRangeCollection = b.inRangeCollection.plus(reimbAmt);
          }
        } else if (payMs < fromMs) {
          if (isAfterPriorSettlement(b, payMs, (pay as { createdAt?: Date | null }).createdAt)) {
            b.preCashOut = b.preCashOut.plus(amt);
            if (deductedFromImprestFloat && reimbAmt.gt(0)) {
              b.preCollections = b.preCollections.plus(reimbAmt);
            }
            if (deductedFromImprestFloat && !pay.isReimbursed) {
              b.preFloatCashOut = b.preFloatCashOut.plus(amt);
            }
          }
        }
        if (payMs >= fromMs && deductedFromImprestFloat && !pay.isReimbursed) {
          b.postOrInRangeUnreimbursedFloatCashOut = b.postOrInRangeUnreimbursedFloatCashOut.plus(amt);
        }
      }
    }

    // 3. Assemble final currency-wise rows
    let totalClosingBase = new Decimal(0);
    const computedRows: Array<{
      currency: string;
      currencyName: string;
      symbol: string;
      exRate: number;
      openingBalance: number;
      collection: number;
      cashOut: number;
      closingBalance: number;
      transferAmount: number;
      denominations: Record<string, number>;
      suggestedDenominations: Record<string, number>;
    }> = [];

    const orderedBuckets = Array.from(buckets.values()).sort((a, b) => {
      if (a.code === baseInfo.code) return -1;
      if (b.code === baseInfo.code) return 1;
      return a.code.localeCompare(b.code);
    });

    for (const b of orderedBuckets) {
      let openingDec: Decimal;
      if (b.hasPriorSettlement) {
        openingDec = b.priorSettlementCarryForward
          .plus(b.preCollections)
          .minus(b.preCashOut);
      } else if (b.assignedFloatIds.length > 0) {
        const effectiveFloatAddBack = b.unboundedFloatAddBack
          ? b.postOrInRangeUnreimbursedFloatCashOut
          : Decimal.min(b.postOrInRangeUnreimbursedFloatCashOut, b.floatMaxAddBack);
        const floatAtFromDate = b.floatCurrentBalance.plus(effectiveFloatAddBack);
        const remainingImprestDepletion = Decimal.max(0, b.floatMaxAddBack.minus(effectiveFloatAddBack));
        const effectivePreFloatOut = b.unboundedFloatAddBack
          ? b.preFloatCashOut
          : Decimal.min(b.preFloatCashOut, remainingImprestDepletion);
        const preNonFloatOut = Decimal.max(0, b.preCashOut.minus(effectivePreFloatOut));
        openingDec = floatAtFromDate.plus(b.preCollections).minus(preNonFloatOut);
      } else {
        openingDec = b.preCollections.minus(b.preCashOut);
      }
      if (openingDec.lt(0)) openingDec = new Decimal(0);
      openingDec = roundMoney(openingDec);

      const collectionDec = roundMoney(b.inRangeCollection);
      // Include any same-day/in-range handovers already settled in cashOut so Opening + Collection - CashOut === Closing invariant holds
      const cashOutDec = roundMoney(b.inRangeCashOut.plus(b.inRangeSettled));
      const closingDec = roundMoney(Decimal.max(0, openingDec.plus(collectionDec).minus(cashOutDec)));

      const hasActivityOrBalance =
        b.assignedFloatIds.length > 0 ||
        openingDec.gt(0) ||
        collectionDec.gt(0) ||
        cashOutDec.gt(0);

      if (!hasActivityOrBalance) continue;

      const { rate, baseAmount } = await this.fxResolver.convertToBase(closingDec, b.code);
      totalClosingBase = totalClosingBase.plus(baseAmount);

      computedRows.push({
        currency: b.code,
        currencyName: b.name,
        symbol: b.symbol,
        exRate: toNumber(rate, 6),
        openingBalance: toNumber(openingDec),
        collection: toNumber(collectionDec),
        cashOut: toNumber(cashOutDec),
        closingBalance: toNumber(closingDec),
        transferAmount: 0,
        denominations: {},
        suggestedDenominations: b.suggestedDenominations,
      });
    }

    // Ensure at least one default base-currency row is returned when cashier has zero balances/transactions
    if (computedRows.length === 0) {
      const baseCur = currencyByCode.get(baseInfo.code) || currencyById.values().next().value;
      computedRows.push({
        currency: baseCur?.code || baseInfo.code,
        currencyName: baseCur?.name || baseInfo.code,
        symbol: baseCur?.symbol || baseInfo.symbol || '$',
        exRate: 1,
        openingBalance: 0,
        collection: 0,
        cashOut: 0,
        closingBalance: 0,
        transferAmount: 0,
        denominations: {},
        suggestedDenominations: {},
      });
    }

    const localCurrencyCode = baseInfo.operationalCurrency || 'MVR';
    const localCurrencySymbol = baseInfo.operationalSymbol || 'Rf';
    const baseToLocalRate = await this.fxResolver.resolveRate(baseInfo.code, localCurrencyCode);
    const totalClosingLocal = roundMoney(totalClosingBase.times(baseToLocalRate));

    return {
      fromCashierId: resolvedEmployee?.id ?? null,
      fromCashier: resolvedCashierName,
      fromDate: formatIsoDate(fromDate),
      toDate: formatIsoDate(toDate),
      cashierLevel: isMainCashier ? 'Main Cashier' : 'Assistant Cashier',
      baseCurrency: baseInfo.code,
      localCurrencyCode,
      localCurrencySymbol,
      baseToLocalRate: toNumber(baseToLocalRate, 6),
      totalClosingBase: toNumber(roundMoney(totalClosingBase)),
      totalClosingLocal: toNumber(totalClosingLocal),
      collectionCount,
      paymentCount,
      rows: computedRows,
    };
  }

  async listSettlements(
    user: AuthenticatedUser,
    query?: {
      companyId?: number;
      outletId?: string;
      status?: string;
      pendingOnly?: boolean;
      pendingCollectionOnly?: boolean;
      search?: string;
    },
  ) {
    const scope = await getEffectiveScope(this.prisma, user);
    const where: Prisma.CashierSettlementWhereInput = {};
    applyEntityScopeToWhere(
      where as Record<string, unknown>,
      scope,
      { companyId: query?.companyId, outletId: query?.outletId },
      { includeOutlet: true },
    );
    if (query?.pendingCollectionOnly) {
      where.receipts = { none: {} };
      where.status = { notIn: ['Draft', 'Pending Approval', 'Rejected', 'Cancelled'] };
    } else if (query?.pendingOnly) {
      where.status = { in: ['Pending', 'Pending Acceptance', 'Submitted', 'Under Review'] };
    } else if (query?.status && query.status !== 'all') {
      where.status = { equals: query.status, mode: 'insensitive' };
    }
    if (query?.search) {
      where.OR = [
        { docNo: { contains: query.search, mode: 'insensitive' } },
        { fromCashierName: { contains: query.search, mode: 'insensitive' } },
        { toCashierName: { contains: query.search, mode: 'insensitive' } },
      ];
    }

    const rows = await this.prisma.cashierSettlement.findMany({
      where,
      include: {
        company: true,
        branch: true,
        outlet: true,
        lines: { include: { currency: true } },
        receipts: { select: { id: true, docNo: true } },
      },
      orderBy: [{ docDate: 'desc' }, { id: 'desc' }],
    });

    const todayMs = Date.now();
    const approvalMap = await resolveApprovalStatusMap(
      this.prisma,
      'cashier_settlement',
      rows.map((s) => s.id),
    );
    return rows.map((s) => this.serializeSettlement(s, todayMs, approvalMap.get(s.id)));
  }

  async createSettlement(user: AuthenticatedUser, dto: CreateCashierSettlementDto) {
    const scope = await this.resolveScopeWithFallback(user, {
      companyId: dto.companyId,
      branchId: dto.branchId,
      outletId: dto.outletId,
    });

    const fromDate = parseDateOnly(dto.fromDate);
    const toDate = parseDateOnly(dto.toDate);
    if (toDate.getTime() < fromDate.getTime()) {
      throw new BadRequestException('To Date cannot be earlier than From Date.');
    }
    const resolvedFromCashierId = dto.fromCashierId || user.employeeId || null;
    if (resolvedFromCashierId && dto.toCashierId && Number(resolvedFromCashierId) === Number(dto.toCashierId)) {
      throw new BadRequestException('From Cashier and To Cashier cannot be the same employee.');
    }

    const isDraft = dto.status === 'Draft';
    const baseInfo = await this.fxResolver.getSystemBaseCurrency();
    let totalTransferBase = new Decimal(0);
    const preparedLines: Array<{
      currencyId: number;
      currencyCode: string;
      opening: Decimal;
      collection: Decimal;
      cashOut: Decimal;
      closing: Decimal;
      transfer: Decimal;
      rate: Decimal;
      baseTransfer: Decimal;
      denominations: Prisma.InputJsonValue;
    }> = [];

    for (const row of dto.lines) {
      const cur = await this.getCurrencyByCode(row.currency);
      const opening = toDecimal(row.openingBalance);
      const collection = toDecimal(row.collection);
      const cashOut = toDecimal(row.cashOut);
      // Authoritative server-side closing balance calculation
      const closing = roundMoney(opening.plus(collection).minus(cashOut));
      const transfer = toDecimal(row.transferAmount);
      if (transfer.gt(closing) && closing.gte(0)) {
        throw new BadRequestException(
          `Transfer amount (${toNumber(transfer)} ${cur.code}) exceeds computed Closing Balance (${toNumber(closing)} ${cur.code}).`,
        );
      }
      const { rate, baseAmount } = await this.fxResolver.convertToBase(transfer, cur.code);
      totalTransferBase = totalTransferBase.plus(baseAmount);
      preparedLines.push({
        currencyId: cur.id,
        currencyCode: cur.code,
        opening,
        collection,
        cashOut,
        closing,
        transfer,
        rate,
        baseTransfer: baseAmount,
        denominations: this.normalizeDenominationCounts(row.denominations) as Prisma.InputJsonValue,
      });
    }

    if (!isDraft && totalTransferBase.lte(0)) {
      throw new BadRequestException('Cashier Settlement transfer amount must be greater than zero.');
    }

    const createdId = await this.prisma.$transaction(async (tx) => {

      const docNo =
        typeof this.numberSeries.resolveDocumentNumber === 'function'
          ? await this.numberSeries.resolveDocumentNumber('FRM-CCD-SETTLE', {
            branchId: scope.branchId,
            seriesId: dto.seriesId,
            manualDocNo: dto.docNo,
            tx,
            fallbackPrefix: 'CST-2026-',
            existsFn: async (candidate) =>
              Boolean(await tx.cashierSettlement.findUnique({ where: { docNo: candidate } })),
          })
          : dto.docNo && dto.docNo !== 'AUTO' && !(await tx.cashierSettlement.findUnique({ where: { docNo: dto.docNo } }))
            ? dto.docNo
            : await this.numberSeries.allocateNextNumber('FRM-CCD-SETTLE', {
              branchId: scope.branchId,
              tx,
              fallbackPrefix: 'CST-2026-',
            });

      const settlement = await tx.cashierSettlement.create({
        data: {
          docNo,
          docDate: parseDateOnly(dto.docDate),
          fromDate,
          toDate,
          companyId: scope.companyId,
          branchId: scope.branchId,
          outletId: scope.outletId,
          fromCashierId: resolvedFromCashierId,
          fromCashierName: dto.fromCashier,
          toCashierId: dto.toCashierId || null,
          toCashierName: dto.toCashier,
          floatAccountId: dto.floatAccountId || null,
          floatAccountName: dto.floatAccountName || 'Primary Float',
          baseCurrencyCode: baseInfo.code,
          localCurrencyCode: dto.localCurrencyCode || 'MVR',
          currentBalanceLocal: toPrismaDecimal(dto.currentBalanceLocal ?? 0),
          transferToValueLocal: toPrismaDecimal(dto.transferToValueLocal ?? 0),
          totalTransferBase: toPrismaDecimal(totalTransferBase),
          narration: dto.narration || '',
          status:
            isDraft
              ? 'Draft'
              : dto.status === 'Submitted' || dto.status === 'Finalized'
                ? 'Submitted'
                : dto.status || 'Pending Acceptance',
          createdById: user.id,
          createUserId: user.id,
          updateUserId: user.id,
        },
      });

      await tx.cashierSettlementLine.createMany({
        data: preparedLines.map((l) => ({
          settlementId: settlement.id,
          currencyId: l.currencyId,
          openingBalance: toPrismaDecimal(l.opening),
          collection: toPrismaDecimal(l.collection),
          cashOut: toPrismaDecimal(l.cashOut),
          closingBalance: toPrismaDecimal(l.closing),
          transferAmount: toPrismaDecimal(l.transfer),
          exRate: toPrismaRate(l.rate),
          baseTransferAmt: toPrismaDecimal(l.baseTransfer),
          denominations: l.denominations,
          createUserId: user.id,
          updateUserId: user.id,
        })),
      });

      // Initiate SAP B1 Approval Workflow when submitted (skip for Draft)
      let isSettlementApproved = !isDraft;
      let effectiveSettlementStatus = settlement.status;
      if (!isDraft && typeof this.approvalsService?.initiateApproval === 'function') {
        const approvalRes = await this.approvalsService.initiateApproval({
          entityType: 'cashier_settlement',
          documentKey: 'cashierSettlement',
          entityId: settlement.id,
          docNo: settlement.docNo,
          title: `Cashier Settlement: ${dto.fromCashier} -> ${dto.toCashier}`,
          companyId: scope.companyId,
          branchId: scope.branchId,
          outletId: scope.outletId,
          submittedById: user.id,
          amountBase: toNumber(totalTransferBase),
          baseCurrencyCode: baseInfo.code,
          currency: preparedLines[0]?.currencyCode || baseInfo.code,
          originatorRemarks: dto.narration || undefined,
          tx,
        });
        if (approvalRes?.autoApproved) {
          isSettlementApproved = true;
        } else {
          isSettlementApproved = false;
          effectiveSettlementStatus = 'Pending Approval';
          if (typeof tx.cashierSettlement?.update === 'function') {
            await tx.cashierSettlement.update({
              where: { id: settlement.id },
              data: { status: 'Pending Approval', updateUserId: user.id },
            });
          }
        }
      }

      // Standard Accounting Double-Entry GL Posting: Dr Cash in Transit (1015) / Cr From Cashier GL (Employee GL -> Float GL -> ASAC)
      // ONLY hit Journal / General Ledger once Approved (never while Draft or Pending Approval)
      if (!isDraft && isSettlementApproved && this.glAccounting) {
        const [floatRec, fromCashierGlId] = await Promise.all([
          dto.floatAccountId && tx.floatAccount?.findUnique
            ? tx.floatAccount.findUnique({ where: { id: dto.floatAccountId } })
            : Promise.resolve(null),
          this.resolveEmployeeGlAccountId(tx, resolvedFromCashierId),
        ]);
        const glLines = preparedLines
          .filter((l) => l.transfer.gt(0))
          .flatMap((l) => [
            {
              mappingKey: GL_MAPPING_KEYS.CASH_IN_TRANSIT,
              currencyCode: l.currencyCode,
              exRate: l.rate,
              debitAmount: l.transfer,
              cashierId: resolvedFromCashierId,
              floatAccountId: dto.floatAccountId ?? null,
              description: `Cash Handover in Transit (${settlement.docNo}: ${dto.fromCashier} -> ${dto.toCashier})`,
            },
            {
              glAccountId: fromCashierGlId ?? floatRec?.glAccountId ?? null,
              mappingKey: GL_MAPPING_KEYS.ASSISTANT_CASHIER_CASH,
              currencyCode: l.currencyCode,
              exRate: l.rate,
              creditAmount: l.transfer,
              cashierId: resolvedFromCashierId,
              floatAccountId: dto.floatAccountId ?? null,
              description: `Cash Settled Out (${settlement.docNo}: ${dto.fromCashier})`,
            },
          ]);
        if (glLines.length >= 2) {
          await this.glAccounting.postJournalEntry({
            postingDate: settlement.docDate,
            companyId: scope.companyId,
            branchId: scope.branchId,
            outletId: scope.outletId,
            sourceEntityType: 'cashier_settlement',
            sourceEntityId: settlement.id,
            sourceDocNo: settlement.docNo,
            memo: `Cashier Settlement ${settlement.docNo} (${dto.fromCashier} -> ${dto.toCashier})`,
            userId: user.id,
            enforceCashGlBalance: true,
            checkCashGlAcrossCompanies: true,
            lines: glLines,
            tx,
          });
        }
      }

      if (this.changeLogService) {
        await this.changeLogService.logCreate({
          tableName: 'CashierSettlement',
          recordId: settlement.id,
          recordCode: settlement.docNo,
          newValues: { ...settlement, status: effectiveSettlementStatus },
          actor: user,
          tx,
        });
      }

      await this.auditService.log({
        entityType: 'cashier_settlement',
        entityId: settlement.id,
        docNo: settlement.docNo,
        action: isSettlementApproved && !isDraft ? 'AUTO_APPROVE' : 'CREATE',
        step: `Created Cashier Settlement ${settlement.docNo} (${baseInfo.code} ${toNumber(totalTransferBase)})`,
        toStatus: effectiveSettlementStatus,
        performedById: user.id,
        performedByName: user.fullName,
        tx,
      });

      return settlement.id;
    });

    const list = await this.listSettlements(user);
    return list.find((s) => s.id === createdId);
  }

  async acceptSettlement(user: AuthenticatedUser, id: number) {
    const settlement = await this.prisma.cashierSettlement.findUnique({ where: { id } });
    if (!settlement) throw new NotFoundException(`Cashier Settlement #${id} not found.`);
    await assertEntityScope(this.prisma, user, settlement);
    if (settlement.createdById === user.id) {
      throw new ForbiddenException(
        'Maker-Checker control violation: the cashier who created a settlement cannot accept it.',
      );
    }
    if (settlement.status.includes('Accepted')) {
      throw new BadRequestException('Settlement has already been accepted.');
    }
    if (['Draft', 'Pending Approval', 'Rejected', 'Cancelled'].includes(settlement.status)) {
      throw new BadRequestException(
        settlement.status === 'Pending Approval'
          ? `Cashier Settlement ${settlement.docNo} is Pending Approval and must be approved in the Approval Workflow before acceptance.`
          : `Cannot accept Cashier Settlement ${settlement.docNo} in status "${settlement.status}".`,
      );
    }

    await this.prisma.$transaction(async (tx) => {
      const next = await tx.cashierSettlement.update({
        where: { id },
        data: {
          status: 'Accepted & Settled',
          acceptedById: user.id,
          acceptedAt: new Date(),
          updateUserId: user.id,
        },
      });
      await postApprovedCashierSettlementGl(tx, this.glAccounting, id, user.id);
      if (this.changeLogService) {
        await this.changeLogService.logAction({
          action: 'APPROVE',
          tableName: 'CashierSettlement',
          recordId: id,
          recordCode: settlement.docNo,
          oldValues: settlement,
          newValues: next,
          description: `Treasury accepted & settled handover ${settlement.docNo}`,
          actor: user,
          tx,
        });
      }
      await this.auditService.log({
        entityType: 'cashier_settlement',
        entityId: id,
        docNo: settlement.docNo,
        action: 'ACCEPT',
        step: `Treasury accepted & settled handover ${settlement.docNo}`,
        fromStatus: settlement.status,
        toStatus: 'Accepted & Settled',
        performedById: user.id,
        performedByName: user.fullName,
        tx,
      });
    });

    const list = await this.listSettlements(user);
    return list.find((s) => s.id === id);
  }

  // ============================================================================
  // TAB 5: MAIN CASH COLLECTION RECEIPT (SCREEN 05)
  // ============================================================================

  async listReceipts(user: AuthenticatedUser, query?: { companyId?: number; outletId?: string; search?: string }) {
    const scope = await getEffectiveScope(this.prisma, user);
    const where: Prisma.CashCollectionReceiptWhereInput = {};
    applyEntityScopeToWhere(
      where as Record<string, unknown>,
      scope,
      { companyId: query?.companyId, outletId: query?.outletId },
      { includeOutlet: true },
    );
    if (query?.search) {
      where.OR = [
        { docNo: { contains: query.search, mode: 'insensitive' } },
        { receiptVoucherNo: { contains: query.search, mode: 'insensitive' } },
        { receivedFromName: { contains: query.search, mode: 'insensitive' } },
        { settledDocNo: { contains: query.search, mode: 'insensitive' } },
      ];
    }

    const rows = await this.prisma.cashCollectionReceipt.findMany({
      where,
      include: { company: true, branch: true, outlet: true, lines: { include: { currency: true } } },
      orderBy: [{ receiptDate: 'desc' }, { id: 'desc' }],
    });

    const approvalMap = await resolveApprovalStatusMap(
      this.prisma,
      'main_cash_collection',
      rows.map((r) => r.id),
    );

    return rows.map((r) => {
      const meta = approvalMap.get(r.id);
      return {
        id: r.id,
        docNo: r.docNo,
        docDate: formatIsoDate(r.docDate),
        receiptVoucherNo: r.receiptVoucherNo,
        receiptDate: formatIsoDate(r.receiptDate),
        companyId: r.companyId,
        company: r.company.name,
        branchId: r.branchId,
        branch: r.branch.name,
        outletId: r.outletId,
        outlet: r.outlet.name,
        settledDocNo: r.settledDocNo || '',
        settledDocDate: formatIsoDate(r.settledDocDate),
        cashier: r.receivedFromName,
        receiptType: r.receiptType,
        collectionAccount: r.collectionAccount || '',
        bankAccount: r.bankAccountName,
        cashAccount: r.cashAccountName,
        baseCurrency: r.baseCurrencyCode,
        settlementAmount: toNumber(r.settlementBaseAmt),
        receiptAmount: toNumber(r.receiptBaseAmt),
        difference: toNumber(r.differenceBaseAmt),
        postedStatus: r.postedStatus,
        approvalStatus: meta?.approvalStatus || 'Approved',
        approvalInstanceId: meta?.approvalInstanceId ?? null,
        approvalStageName: meta?.approvalStageName ?? null,
        postedBy: r.postedByName || '',
        narration: r.narration || '',
        lines: r.lines.map((l) => ({
          id: l.id,
          currency: l.currency.code,
          currencyName: l.currency.name,
          symbol: l.currency.symbol,
          settlementAmount: toNumber(l.settlementAmount),
          receiptAmount: toNumber(l.receiptAmount),
          difference: toNumber(l.difference),
          exRate: toNumber(l.exRate, 6),
          remark: l.remark || '',
          denominations: this.normalizeDenominationCounts(l.denominations),
        })),
      };
    });
  }

  async createReceipt(user: AuthenticatedUser, dto: CreateCollectionReceiptDto) {
    const scope = await this.resolveScopeWithFallback(user, {
      companyId: dto.companyId,
      branchId: dto.branchId,
      outletId: dto.outletId,
    });
    const baseInfo = await this.fxResolver.getSystemBaseCurrency();

    let totalSettleBase = new Decimal(0);
    let totalReceiptBase = new Decimal(0);
    const preparedLines: Array<{
      currencyId: number;
      currencyCode: string;
      settlementAmount: Decimal;
      receiptAmount: Decimal;
      difference: Decimal;
      rate: Decimal;
      remark: string;
      denominations: Prisma.InputJsonValue;
    }> = [];

    for (const row of dto.lines) {
      const cur = await this.getCurrencyByCode(row.currency);
      const settle = toDecimal(row.settlementAmount);
      const rec = toDecimal(row.receiptAmount);
      const diff = roundMoney(rec.minus(settle));
      const rate = await this.fxResolver.resolveRate(cur.code, baseInfo.code);
      totalSettleBase = totalSettleBase.plus(roundMoney(settle.times(rate)));
      totalReceiptBase = totalReceiptBase.plus(roundMoney(rec.times(rate)));
      preparedLines.push({
        currencyId: cur.id,
        currencyCode: cur.code,
        settlementAmount: settle,
        receiptAmount: rec,
        difference: diff,
        rate,
        remark: row.remark || '',
        denominations: this.normalizeDenominationCounts(row.denominations) as Prisma.InputJsonValue,
      });
    }

    const totalDiffBase = roundMoney(totalReceiptBase.minus(totalSettleBase));
    if (totalReceiptBase.lte(0)) {
      throw new BadRequestException(
        'Main Cash Collection receipt amount must be greater than zero.',
      );
    }

    const createdId = await this.prisma.$transaction(async (tx) => {
      const resolvedSettlement = dto.settlementId
        ? await tx.cashierSettlement.findUnique({ where: { id: dto.settlementId } })
        : dto.settledDocNo
          ? await tx.cashierSettlement.findUnique({ where: { docNo: dto.settledDocNo.trim() } })
          : null;

      if (dto.settlementId && !resolvedSettlement) {
        throw new NotFoundException(`Cashier Settlement #${dto.settlementId} not found.`);
      }

      if (resolvedSettlement) {
        await assertEntityScope(this.prisma, user, resolvedSettlement);
        if (['Draft', 'Pending Approval', 'Rejected', 'Cancelled'].includes(resolvedSettlement.status)) {
          throw new BadRequestException(
            `Cashier Settlement ${resolvedSettlement.docNo} is ${resolvedSettlement.status} and cannot be collected in Main Cash Collection.`,
          );
        }
        const existingReceiptCount = await tx.cashCollectionReceipt.count({
          where: { settlementId: resolvedSettlement.id },
        });
        if (existingReceiptCount > 0) {
          throw new BadRequestException(
            `Cashier Settlement ${resolvedSettlement.docNo} already has a posted Main Cash Collection Receipt.`,
          );
        }
      }


      const docNo =
        typeof this.numberSeries.resolveDocumentNumber === 'function'
          ? await this.numberSeries.resolveDocumentNumber('FRM-MAIN-COLL', {
            branchId: scope.branchId,
            seriesId: dto.seriesId,
            manualDocNo: dto.docNo,
            tx,
            fallbackPrefix: 'MCR-2026-',
            existsFn: async (candidate) =>
              Boolean(await tx.cashCollectionReceipt.findUnique({ where: { docNo: candidate } })),
          })
          : dto.docNo && dto.docNo !== 'AUTO' && !(await tx.cashCollectionReceipt.findUnique({ where: { docNo: dto.docNo } }))
            ? dto.docNo
            : await this.numberSeries.allocateNextNumber('FRM-MAIN-COLL', {
              branchId: scope.branchId,
              tx,
              fallbackPrefix: 'MCR-2026-',
            });
      const voucherNo =
        dto.receiptVoucherNo &&
          !(await tx.cashCollectionReceipt.findUnique({ where: { receiptVoucherNo: dto.receiptVoucherNo } }))
          ? dto.receiptVoucherNo
          : `RV-BNF-${Date.now().toString().slice(-5)}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

      const isDraft = dto.status === 'Draft';
      const receipt = await tx.cashCollectionReceipt.create({
        data: {
          docNo,
          docDate: parseDateOnly(dto.docDate),
          receiptVoucherNo: voucherNo,
          receiptDate: parseDateOnly(dto.receiptDate || dto.docDate),
          companyId: scope.companyId,
          branchId: scope.branchId,
          outletId: scope.outletId!,
          settlementId: resolvedSettlement?.id ?? null,
          settledDocNo: resolvedSettlement?.docNo ?? dto.settledDocNo ?? null,
          settledDocDate: dto.settledDocDate
            ? parseDateOnly(dto.settledDocDate)
            : resolvedSettlement?.docDate ?? null,
          receivedFromName: dto.receivedFrom,
          receiptType: dto.receiptType || 'Main Cash Collection',
          collectionAccount: dto.collectionAccount || 'Outlet Cash Control Clearing A/C',
          bankAccountId: dto.bankAccountId || null,
          bankAccountName: dto.bankAccount || 'Deposit Control Account',
          cashAccountName: dto.cashAccount || 'Central Vault Physical Cash',
          baseCurrencyCode: baseInfo.code,
          settlementBaseAmt: toPrismaDecimal(totalSettleBase),
          receiptBaseAmt: toPrismaDecimal(totalReceiptBase),
          differenceBaseAmt: toPrismaDecimal(totalDiffBase),
          postedStatus: isDraft ? 'Draft' : 'Posted to General Ledger',
          postedById: user.id,
          postedByName: user.fullName,
          narration: dto.narration || '',
          createdById: user.id,
          createUserId: user.id,
          updateUserId: user.id,
        },
      });

      await tx.cashCollectionReceiptLine.createMany({
        data: preparedLines.map((l) => ({
          receiptId: receipt.id,
          currencyId: l.currencyId,
          settlementAmount: toPrismaDecimal(l.settlementAmount),
          receiptAmount: toPrismaDecimal(l.receiptAmount),
          difference: toPrismaDecimal(l.difference),
          exRate: toPrismaRate(l.rate),
          remark: l.remark,
          denominations: l.denominations,
          createUserId: user.id,
          updateUserId: user.id,
        })),
      });

      let isReceiptApproved = !isDraft;
      let effectiveReceiptStatus = receipt.postedStatus;
      if (!isDraft && typeof this.approvalsService?.initiateApproval === 'function') {
        const approvalRes = await this.approvalsService.initiateApproval({
          entityType: 'main_cash_collection',
          documentKey: 'mainCashCollection',
          entityId: receipt.id,
          docNo: receipt.docNo,
          title: `Main Cash Collection: ${receipt.receiptVoucherNo}`,
          companyId: scope.companyId,
          branchId: scope.branchId,
          outletId: scope.outletId,
          submittedById: user.id,
          amountBase: toNumber(totalReceiptBase),
          baseCurrencyCode: baseInfo.code,
          varianceBase: toNumber(totalDiffBase),
          currency: preparedLines[0]?.currencyCode || baseInfo.code,
          originatorRemarks: dto.narration || undefined,
          tx,
        });
        if (approvalRes?.autoApproved) {
          isReceiptApproved = true;
          effectiveReceiptStatus = 'Posted to General Ledger';
        } else {
          isReceiptApproved = false;
          effectiveReceiptStatus = 'Pending Approval';
          if (typeof tx.cashCollectionReceipt?.update === 'function') {
            await tx.cashCollectionReceipt.update({
              where: { id: receipt.id },
              data: { postedStatus: 'Pending Approval', updateUserId: user.id },
            });
          }
        }
      }

      if (
        !isDraft &&
        isReceiptApproved &&
        resolvedSettlement &&
        ['Pending', 'Pending Acceptance', 'Submitted', 'Under Review'].includes(resolvedSettlement.status)
      ) {
        await tx.cashierSettlement.update({
          where: { id: resolvedSettlement.id },
          data: {
            status: 'Accepted & Settled',
            acceptedById: user.id,
            acceptedAt: new Date(),
            updateUserId: user.id,
          },
        });
      }

      // Standard Accounting Double-Entry GL Posting for Main Cash Collection Receipt:
      // ONLY hit Journal / General Ledger once Approved (never while Draft or Pending Approval)
      // Linked to Settlement: Dr Main Cashier GL (Employee GL -> MCASH) [+ Dr/Cr Cash Over/Short (5190)] / Cr Cash in Transit (1015)
      // Direct Vault Receipt: Dr Main Cashier GL (Employee GL -> MCASH) / Cr Outlet GL (Outlet GL -> 1005)
      if (!isDraft && isReceiptApproved && this.glAccounting) {
        const receivingMainCashierId = resolvedSettlement?.toCashierId ?? user.employeeId ?? null;
        const [mainCashierGlId, directOutletGlId] = await Promise.all([
          this.resolveEmployeeGlAccountId(tx, receivingMainCashierId),
          !resolvedSettlement ? this.resolveOutletGlAccountId(tx, scope.outletId) : Promise.resolve(null),
        ]);
        const glLines: Array<{
          glAccountId?: number | null;
          mappingKey: GlMappingKey;
          currencyCode: string;
          exRate: Decimal;
          debitAmount?: Decimal;
          creditAmount?: Decimal;
          cashierId?: number | null;
          description: string;
        }> = [];
        const isLinkedSettlement = Boolean(resolvedSettlement);
        for (const l of preparedLines) {
          if (l.receiptAmount.lte(0) && l.settlementAmount.lte(0)) continue;
          if (l.receiptAmount.gt(0)) {
            glLines.push({
              glAccountId: mainCashierGlId ?? undefined,
              mappingKey: GL_MAPPING_KEYS.MAIN_CASHIER_CASH,
              currencyCode: l.currencyCode,
              exRate: l.rate,
              debitAmount: l.receiptAmount,
              cashierId: receivingMainCashierId,
              description: `Main Cash Collection Receipt ${receipt.receiptVoucherNo}`,
            });
          }
          if (isLinkedSettlement) {
            const creditTransit = l.settlementAmount.gt(0) ? l.settlementAmount : l.receiptAmount;
            if (l.difference.abs().gt(0.009)) {
              if (l.difference.lt(0)) {
                // Shortage: received < settled -> Dr Cash Over/Short Expense
                glLines.push({
                  mappingKey: GL_MAPPING_KEYS.CASH_OVER_SHORT_VARIANCE,
                  currencyCode: l.currencyCode,
                  exRate: l.rate,
                  debitAmount: l.difference.abs(),
                  description: `Receipt Shortage Variance (${receipt.receiptVoucherNo})`,
                });
              } else {
                // Overage: received > settled -> Cr Cash Over/Short
                glLines.push({
                  mappingKey: GL_MAPPING_KEYS.CASH_OVER_SHORT_VARIANCE,
                  currencyCode: l.currencyCode,
                  exRate: l.rate,
                  creditAmount: l.difference,
                  description: `Receipt Overage Variance (${receipt.receiptVoucherNo})`,
                });
              }
            }
            if (creditTransit.gt(0)) {
              glLines.push({
                mappingKey: GL_MAPPING_KEYS.CASH_IN_TRANSIT,
                currencyCode: l.currencyCode,
                exRate: l.rate,
                creditAmount: creditTransit,
                description: `Clear Cash in Transit for ${resolvedSettlement?.docNo || receipt.docNo}`,
              });
            }
          } else if (l.receiptAmount.gt(0)) {
            glLines.push({
              glAccountId: directOutletGlId ?? undefined,
              mappingKey: GL_MAPPING_KEYS.OUTLET_CASH_CLEARING,
              currencyCode: l.currencyCode,
              exRate: l.rate,
              creditAmount: l.receiptAmount,
              description: `Direct Vault Deposit Clearing (${receipt.receiptVoucherNo})`,
            });
          }
        }
        if (glLines.length >= 2) {
          await this.glAccounting.postJournalEntry({
            postingDate: receipt.receiptDate,
            companyId: scope.companyId,
            branchId: scope.branchId,
            outletId: scope.outletId!,
            sourceEntityType: 'cash_collection_receipt',
            sourceEntityId: receipt.id,
            sourceDocNo: receipt.docNo,
            memo: `Main Cash Collection Receipt ${receipt.receiptVoucherNo}${resolvedSettlement ? ` (Settlement ${resolvedSettlement.docNo})` : ''}`,
            userId: user.id,
            enforceCashGlBalance: isLinkedSettlement,
            checkCashGlAcrossCompanies: true,
            lines: glLines,
            tx,
          });
        }
      }

      if (this.changeLogService) {
        if (isDraft || !isReceiptApproved) {
          await this.changeLogService.logCreate({
            tableName: 'CashCollectionReceipt',
            recordId: receipt.id,
            recordCode: receipt.receiptVoucherNo,
            newValues: { ...receipt, postedStatus: effectiveReceiptStatus },
            description: `${isDraft ? 'Saved Draft' : 'Submitted (Pending Approval)'} Main Cash Collection Receipt ${receipt.receiptVoucherNo}`,
            actor: user,
            tx,
          });
        } else {
          await this.changeLogService.logAction({
            action: 'POST',
            tableName: 'CashCollectionReceipt',
            recordId: receipt.id,
            recordCode: receipt.receiptVoucherNo,
            newValues: { ...receipt, postedStatus: effectiveReceiptStatus },
            description: `Posted Main Cash Collection Receipt ${receipt.receiptVoucherNo}`,
            actor: user,
            tx,
          });
        }
      }

      await this.auditService.log({
        entityType: 'cash_collection_receipt',
        entityId: receipt.id,
        docNo: receipt.docNo,
        action: isDraft ? 'SAVE_DRAFT' : isReceiptApproved ? 'POST_RECEIPT' : 'SUBMIT',
        step: `${isDraft ? 'Saved Draft' : isReceiptApproved ? 'Posted' : 'Submitted (Pending Approval)'} Main Cash Collection Receipt ${receipt.receiptVoucherNo} (Variance: ${toNumber(totalDiffBase)} ${baseInfo.code})`,
        toStatus: effectiveReceiptStatus,
        performedById: user.id,
        performedByName: user.fullName,
        tx,
      });

      return receipt.id;
    });

    const list = await this.listReceipts(user);
    return list.find((r) => r.id === createdId);
  }

  // ============================================================================
  // TAB 6 (SCREEN 07): MAIN CASHIER PAYMENT
  // ============================================================================

  async listMainCashierPayments(
    user: AuthenticatedUser,
    query?: { companyId?: number; outletId?: string; pendingOnly?: boolean; search?: string },
  ) {
    const scope = await getEffectiveScope(this.prisma, user);
    const where: Prisma.MainCashierPaymentWhereInput = {};
    applyEntityScopeToWhere(
      where as Record<string, unknown>,
      scope,
      { companyId: query?.companyId, outletId: query?.outletId },
      { includeOutlet: true },
    );
    if (query?.pendingOnly) {
      where.isReimbursed = false;
      where.approvalStatus = { in: ['Draft', 'Submitted', 'Pending', 'In Review'] };
    }
    if (query?.search) {
      where.OR = [
        { docNo: { contains: query.search, mode: 'insensitive' } },
        { paymentVoucherNo: { contains: query.search, mode: 'insensitive' } },
        { vendorName: { contains: query.search, mode: 'insensitive' } },
      ];
    }

    const rows = await this.prisma.mainCashierPayment.findMany({
      where,
      include: {
        company: true,
        branch: true,
        outlet: true,
        toOutlet: true,
        cashier: true,
        currency: true,
        floatAccount: { include: { assignedEmployee: true } },
      },
      orderBy: [{ paymentDate: 'desc' }, { id: 'desc' }],
    });

    const approvalMap = await resolveApprovalStatusMap(
      this.prisma,
      'main_cashier_payment',
      rows.map((p) => p.id),
    );

    return rows.map((p) => {
      const meta = approvalMap.get(p.id);
      const docStatus = p.isReimbursed ? 'Reimbursed' : p.approvalStatus;
      return {
        id: p.id,
        sourceTable: 'main_cashier_payment' as const,
        docNo: p.docNo,
        docDate: formatIsoDate(p.docDate),
        paymentVoucherNo: p.paymentVoucherNo,
        paymentDate: formatIsoDate(p.paymentDate),
        companyId: p.companyId,
        company: p.company.name,
        branchId: p.branchId,
        branch: p.branch.name,
        outletId: p.outletId,
        outlet: p.outlet.name,
        toOutletId: p.toOutletId ?? null,
        toOutlet: p.toOutlet?.name || '',
        toOutletCode: p.toOutlet?.code || '',
        cashierLevel: p.cashierLevel || 'Main Cashier',
        cashierId: p.cashierId ?? p.floatAccount?.assignedEmployeeId ?? null,
        cashier: p.cashierName || p.cashier?.name || p.floatAccount?.assignedEmployee?.name || 'Main Cashier',
        payeeType: p.payeeType || 'Vendor',
        payeeEmployeeId: p.payeeEmployeeId || null,
        isReimbursed: p.isReimbursed || false,
        reimbursedAmount: toNumber(p.reimbursedAmount),
        transactionCurrency: p.currency.code,
        vendor: p.vendorName,
        cashAdvanceType: p.cashAdvanceType,
        pettyCashRequestId: p.pettyCashRequestId ?? null,
        pettyCashRequestNo: p.pettyCashRequestNo || '',
        pettyCashRequestAmount:
          p.pettyCashRequestAmount !== null && p.pettyCashRequestAmount !== undefined
            ? toNumber(p.pettyCashRequestAmount)
            : null,
        amount: toNumber(p.amount),
        baseCurrency: p.baseCurrencyCode,
        baseAmount: toNumber(p.baseAmount),
        department: p.departmentName,
        requester: p.requesterName,
        floatAccountId: p.floatAccountId || null,
        floatAccount: p.floatAccountName,
        totalBalanceInHand: toNumber(p.totalBalanceInHand),
        balanceCurrency: p.balanceCurrency,
        status: docStatus,
        documentStatus: docStatus,
        approvalStatus: meta?.approvalStatus || 'Approved',
        approvalInstanceId: meta?.approvalInstanceId ?? null,
        approvalStageName: meta?.approvalStageName ?? null,
        approvedBy: p.approvedByName || '',
        receiptNumber: p.receiptNumber || '',
        narration: p.narration || '',
        denominations: p.denominations || {},
      };
    });
  }

  async saveMainCashierPayment(
    user: AuthenticatedUser,
    dto: CreateCashierPaymentDto,
    editId?: number,
  ) {
    const scope = await this.resolveScopeWithFallback(user, {
      companyId: dto.companyId,
      branchId: dto.branchId,
      outletId: dto.outletId,
    });
    const cur = await this.getCurrencyByCode(dto.transactionCurrency);
    const { baseCurrency, baseAmount, rate: fxRate } = await this.fxResolver.convertToBase(dto.amount, cur.code);
    const resolvedPayeeType =
      dto.payeeType ||
      (String(dto.cashAdvanceType || '').toLowerCase().includes('employee') ? 'Employee' : 'Vendor');
    const isDraft = dto.approvalStatus === 'Draft';

    // Pre-check live Main Cashier Vault Balance in Hand for ALL creates and edits (both Draft and Submitted)
    let liveVaultAvailable: Decimal | null = null;
    if (this.glAccounting) {
      const liveBal = await this.getBalanceInHand(user, {
        currency: cur.code,
        companyId: scope.companyId,
        floatAccountId: dto.floatAccountId,
        cashierLevel: 'Main Cashier',
        cashierId: dto.cashierId || undefined,
        cashierName: dto.cashierName || undefined,
      });
      liveVaultAvailable = toDecimal(liveBal.balanceInHand ?? 0);
    }

    const savedId = await this.prisma.$transaction(async (tx) => {
      let floatAcc = dto.floatAccountId
        ? await tx.floatAccount.findUnique({ where: { id: dto.floatAccountId } })
        : dto.floatAccount
          ? await tx.floatAccount.findFirst({ where: { name: { equals: dto.floatAccount, mode: 'insensitive' } } })
          : null;

      if (floatAcc && floatAcc.currencyId !== cur.id) {
        const currencyFloat = await tx.floatAccount.findFirst({
          where: {
            currencyId: cur.id,
            isActive: true,
            OR: [
              ...(dto.cashierId ? [{ assignedEmployeeId: dto.cashierId }] : []),
              { assignedEmployeeId: null },
            ],
          },
          orderBy: { id: 'asc' },
        });
        floatAcc = currencyFloat;
      }

      const deductAmt = toPrismaDecimal(dto.amount);
      const deductDec = toDecimal(dto.amount);
      let balanceAfter = toDecimal(floatAcc?.currentBalance ?? 0);
      let openingFloatFallback = new Decimal(0);

      if (!editId && !isDraft) {
        if (floatAcc) {
          const floatCurDec = toDecimal(floatAcc.currentBalance);
          openingFloatFallback = floatCurDec;
          if (floatCurDec.gte(deductDec)) {
            const debited = await tx.floatAccount.updateMany({
              where: { id: floatAcc.id, currentBalance: { gte: deductAmt } },
              data: { currentBalance: { decrement: deductAmt }, updateUserId: user.id },
            });
            if (debited.count === 0) {
              throw new BadRequestException(
                `Insufficient vault float balance in "${floatAcc.name}". Available: ${toNumber(balanceAfter)}.`,
              );
            }
            const updatedFloat = await tx.floatAccount.findUnique({ where: { id: floatAcc.id } });
            balanceAfter =
              liveVaultAvailable !== null
                ? Decimal.max(0, liveVaultAvailable.minus(deductDec))
                : toDecimal(updatedFloat?.currentBalance ?? 0);
            if (this.changeLogService && updatedFloat) {
              await this.changeLogService.logUpdate({
                tableName: 'FloatAccount',
                recordId: floatAcc.id,
                recordCode: floatAcc.code,
                oldValues: floatAcc,
                newValues: updatedFloat,
                description: `Deducted ${cur.code} ${dto.amount} for Main Cashier Payment`,
                actor: user,
                tx,
              });
            }
          } else if (liveVaultAvailable !== null && liveVaultAvailable.plus(0.009).gte(deductDec)) {
            // Funded from Main Cashier Vault collections received via Main Cash Collection Receipts
            if (floatCurDec.gt(0)) {
              await tx.floatAccount.updateMany({
                where: { id: floatAcc.id, currentBalance: { gte: toPrismaDecimal(floatCurDec) } },
                data: { currentBalance: { decrement: toPrismaDecimal(floatCurDec) }, updateUserId: user.id },
              });
            }
            balanceAfter = Decimal.max(0, liveVaultAvailable.minus(deductDec));
          } else {
            const availDisplay =
              liveVaultAvailable !== null
                ? toNumber(Decimal.max(floatCurDec, liveVaultAvailable))
                : toNumber(floatCurDec);
            throw new BadRequestException(
              `Insufficient Main Cashier vault balance in "${floatAcc.name}" for ${cur.code}. Available: ${availDisplay.toFixed(2)}, Requested: ${Number(dto.amount).toFixed(2)}.`,
            );
          }
        } else if (liveVaultAvailable !== null) {
          if (liveVaultAvailable.plus(0.009).lt(deductDec)) {
            throw new BadRequestException(
              `Insufficient Main Cashier Balance in Hand for ${cur.code}. Available: ${toNumber(liveVaultAvailable).toFixed(2)}, Requested: ${Number(dto.amount).toFixed(2)}.`,
            );
          }
          balanceAfter = Decimal.max(0, liveVaultAvailable.minus(deductDec));
        }
      } else if (!editId) {
        if (liveVaultAvailable !== null) {
          const maxAvail = floatAcc
            ? Decimal.max(toDecimal(floatAcc.currentBalance), liveVaultAvailable)
            : liveVaultAvailable;
          if (maxAvail.plus(0.009).lt(deductDec)) {
            throw new BadRequestException(
              `Insufficient Main Cashier Balance in Hand for ${cur.code}. Available: ${toNumber(maxAvail).toFixed(2)}, Requested: ${Number(dto.amount).toFixed(2)}.`,
            );
          }
        }
        balanceAfter = liveVaultAvailable ?? toDecimal(floatAcc?.currentBalance ?? 0);
      }

      const isPettyCashAdvanceType =
        String(dto.cashAdvanceType || '').trim().toLowerCase() === 'petty cash';
      let linkedPcrId: number | null = null;
      let linkedPcrNo: string | null = null;
      let linkedPcrAmount: Decimal | null = null;
      if (isPettyCashAdvanceType && dto.pettyCashRequestId && tx.pettyCashRequest?.findUnique) {
        const pcr = await tx.pettyCashRequest.findUnique({
          where: { id: dto.pettyCashRequestId },
          select: { id: true, requestId: true, requestAmount: true, approvedAmount: true },
        });
        if (!pcr) {
          throw new BadRequestException(`Petty Cash Request ID ${dto.pettyCashRequestId} does not exist.`);
        }
        linkedPcrId = pcr.id;
        linkedPcrNo = pcr.requestId;
        linkedPcrAmount = toPrismaDecimal(pcr.approvedAmount ?? pcr.requestAmount);
      } else if (isPettyCashAdvanceType && dto.pettyCashRequestNo) {
        linkedPcrNo = dto.pettyCashRequestNo.trim() || null;
        linkedPcrAmount =
          dto.pettyCashRequestAmount !== undefined && dto.pettyCashRequestAmount !== null
            ? toPrismaDecimal(dto.pettyCashRequestAmount)
            : null;
      }

      if (editId) {
        const oldMainPay = await tx.mainCashierPayment.findUnique({ where: { id: editId } });
        if (!oldMainPay) {
          throw new NotFoundException(`Main Cashier Payment #${editId} not found.`);
        }
        await assertEntityScope(this.prisma, user, oldMainPay);
        if (
          oldMainPay.isReimbursed ||
          ['Approved', 'Posted', 'Locked', 'Reimbursed'].includes(oldMainPay.approvalStatus)
        ) {
          throw new ForbiddenException(
            `Cannot modify Main Cashier Payment ${oldMainPay.docNo} once status is "${oldMainPay.isReimbursed ? 'Reimbursed' : oldMainPay.approvalStatus}".`,
          );
        }
        const oldFloatId = oldMainPay.floatAccountId ?? null;
        const newFloatId = floatAcc?.id ?? null;
        const wasPriorDeducted =
          !this.glAccounting || !['Draft', 'Rejected', 'Cancelled'].includes(oldMainPay.approvalStatus);

        // Enforce Main Cashier Balance in Hand on edits (both Draft and Submitted, including foreign currency with no float)
        if (liveVaultAvailable !== null) {
          const oldCountedInSameCurrency =
            oldMainPay.currencyId === cur.id &&
            !['Draft', 'Rejected', 'Cancelled'].includes(oldMainPay.approvalStatus);
          const effectiveVaultAvailable = oldCountedInSameCurrency
            ? liveVaultAvailable.plus(toDecimal(oldMainPay.amount))
            : liveVaultAvailable;
          const maxAvail = floatAcc
            ? Decimal.max(toDecimal(floatAcc.currentBalance), effectiveVaultAvailable)
            : effectiveVaultAvailable;
          if (maxAvail.plus(0.009).lt(deductDec)) {
            throw new BadRequestException(
              `Insufficient Main Cashier Balance in Hand for ${cur.code}. Available: ${toNumber(maxAvail).toFixed(2)}, Requested: ${Number(dto.amount).toFixed(2)}.`,
            );
          }
          balanceAfter = isDraft
            ? effectiveVaultAvailable
            : Decimal.max(0, effectiveVaultAvailable.minus(deductDec));
        }
        if (!isDraft || !this.glAccounting) {
          if (oldFloatId && oldFloatId !== newFloatId) {
            if (wasPriorDeducted) {
              await tx.floatAccount.update({
                where: { id: oldFloatId },
                data: { currentBalance: { increment: toPrismaDecimal(oldMainPay.amount) }, updateUserId: user.id },
              });
            }
            if (floatAcc) {
              const debited = await tx.floatAccount.updateMany({
                where: { id: floatAcc.id, currentBalance: { gte: toPrismaDecimal(dto.amount) } },
                data: { currentBalance: { decrement: toPrismaDecimal(dto.amount) }, updateUserId: user.id },
              });
              if (debited.count === 0 && !this.glAccounting) {
                throw new BadRequestException(`Insufficient vault float balance in "${floatAcc.name}".`);
              }
            }
          } else if ((!oldFloatId || !wasPriorDeducted) && floatAcc) {
            const debited = await tx.floatAccount.updateMany({
              where: { id: floatAcc.id, currentBalance: { gte: toPrismaDecimal(dto.amount) } },
              data: { currentBalance: { decrement: toPrismaDecimal(dto.amount) }, updateUserId: user.id },
            });
            if (debited.count === 0 && !this.glAccounting) {
              throw new BadRequestException(`Insufficient vault float balance in "${floatAcc.name}".`);
            }
          } else if (floatAcc) {
            const delta = toDecimal(dto.amount).minus(toDecimal(oldMainPay.amount));
            if (!delta.eq(0)) {
              if (delta.gt(0)) {
                const debited = await tx.floatAccount.updateMany({
                  where: { id: floatAcc.id, currentBalance: { gte: toPrismaDecimal(delta) } },
                  data: { currentBalance: { decrement: toPrismaDecimal(delta) }, updateUserId: user.id },
                });
                if (debited.count === 0 && !this.glAccounting) {
                  throw new BadRequestException(`Insufficient vault float balance for increased payment amount.`);
                }
              } else {
                await tx.floatAccount.update({
                  where: { id: floatAcc.id },
                  data: { currentBalance: { increment: toPrismaDecimal(delta.abs()) }, updateUserId: user.id },
                });
              }
            }
          }
        }
        const resolvedMainToOutletId =
          dto.toOutletId !== undefined ? dto.toOutletId || null : oldMainPay.toOutletId ?? null;
        if (resolvedMainToOutletId && tx.outlet?.findUnique) {
          const toOutExists = await tx.outlet.findUnique({ where: { id: resolvedMainToOutletId }, select: { id: true } });
          if (!toOutExists) {
            throw new BadRequestException(`To Outlet ID ${resolvedMainToOutletId} does not exist.`);
          }
        }
        const resolvedEditMainCashierId =
          dto.cashierId !== undefined
            ? dto.cashierId || null
            : oldMainPay.cashierId ?? floatAcc?.assignedEmployeeId ?? null;
        const resolvedEditMainCashierName =
          dto.cashierName || oldMainPay.cashierName || null;
        const refreshedMainFloat = floatAcc
          ? await tx.floatAccount.findUnique({ where: { id: floatAcc.id } })
          : null;
        const updated = await tx.mainCashierPayment.update({
          where: { id: editId },
          data: {
            docDate: parseDateOnly(dto.docDate),
            paymentVoucherNo: dto.paymentVoucherNo !== undefined ? dto.paymentVoucherNo : oldMainPay?.paymentVoucherNo,
            paymentDate: parseDateOnly(dto.paymentDate || dto.docDate),
            companyId: scope.companyId,
            branchId: scope.branchId,
            outletId: scope.outletId,
            toOutletId: resolvedMainToOutletId,
            cashierId: resolvedEditMainCashierId,
            cashierName: resolvedEditMainCashierName,
            currencyId: cur.id,
            cashierLevel: dto.cashierLevel || 'Main Cashier',
            payeeType: resolvedPayeeType,
            payeeEmployeeId: dto.payeeEmployeeId || null,
            vendorId: resolvedPayeeType === 'Vendor' ? dto.vendorId || null : null,
            vendorName: dto.vendor,
            cashAdvanceType: dto.cashAdvanceType,
            pettyCashRequestId: linkedPcrId,
            pettyCashRequestNo: linkedPcrNo,
            pettyCashRequestAmount: linkedPcrAmount,
            amount: toPrismaDecimal(dto.amount),
            baseCurrencyCode: baseCurrency,
            baseAmount: toPrismaDecimal(baseAmount),
            departmentId: dto.departmentId !== undefined ? (dto.departmentId || null) : oldMainPay?.departmentId ?? null,
            departmentName: dto.department || 'Treasury Operations',
            requesterId: dto.requesterId !== undefined ? (dto.requesterId || null) : oldMainPay?.requesterId ?? null,
            requesterName: dto.requester || user.fullName,
            floatAccountId: floatAcc?.id || null,
            floatAccountName: floatAcc?.name || dto.floatAccount || 'Main Float',
            totalBalanceInHand: toPrismaDecimal(
              liveVaultAvailable !== null
                ? balanceAfter
                : refreshedMainFloat
                  ? refreshedMainFloat.currentBalance
                  : oldMainPay.totalBalanceInHand,
            ),
            balanceCurrency: cur.code,
            approvalStatus: dto.approvalStatus === 'Draft' ? 'Draft' : 'Submitted',
            receiptNumber: dto.receiptNumber !== undefined ? (dto.receiptNumber || null) : (oldMainPay?.receiptNumber ?? null),
            narration: dto.narration ?? '',
            denominations: (dto.denominations || {}) as Prisma.InputJsonValue,
            updateUserId: user.id,
          },
        });
        if (this.changeLogService && oldMainPay) {
          await this.changeLogService.logUpdate({
            tableName: 'MainCashierPayment',
            recordId: updated.id,
            recordCode: updated.docNo,
            oldValues: oldMainPay,
            newValues: updated,
            actor: user,
            tx,
          });
        }
        let effectiveMainStatus = updated.approvalStatus;
        let isUpdatedMainApproved = false;
        if (effectiveMainStatus === 'Submitted') {
          if (typeof this.approvalsService?.initiateApproval === 'function') {
            const approvalRes = await this.approvalsService.initiateApproval({
              entityType: 'main_cashier_payment',
              documentKey: 'mainCashierPayment',
              entityId: updated.id,
              docNo: updated.docNo,
              title: `Main Cashier Payment: ${updated.vendorName}`,
              companyId: scope.companyId,
              branchId: scope.branchId,
              outletId: scope.outletId,
              submittedById: user.id,
              amountBase: toNumber(baseAmount),
              baseCurrencyCode: baseCurrency,
              department: updated.departmentName,
              currency: cur.code,
              isUpdate: oldMainPay?.approvalStatus !== 'Draft',
              isResubmission: oldMainPay?.approvalStatus === 'Rejected',
              originatorRemarks: dto.narration || undefined,
              tx,
            });
            if (approvalRes?.autoApproved) {
              isUpdatedMainApproved = true;
              effectiveMainStatus = 'Approved';
              await tx.mainCashierPayment.update({
                where: { id: updated.id },
                data: { approvalStatus: 'Approved', approvedByName: 'Auto-Approved (Policy)', updateUserId: user.id },
              });
            }
          } else {
            isUpdatedMainApproved = true;
          }
        }
        if (this.glAccounting) {
          await this.glAccounting.reverseBySource(
            {
              sourceEntityType: 'main_cashier_payment',
              sourceEntityId: updated.id,
              reason: 'Updated Main Cashier Payment',
              userId: user.id,
              postingDate: updated.paymentDate,
            },
            tx,
          );
          // Only hit Journal / General Ledger once Approved (never while Draft or Pending Approval)
          if (!isDraft && isUpdatedMainApproved) {
            const [mainCashierEmpGlId, targetOutletGlId] = await Promise.all([
              this.resolveEmployeeGlAccountId(tx, updated.cashierId ?? floatAcc?.assignedEmployeeId),
              this.resolveOutletGlAccountId(tx, updated.toOutletId, scope.outletId),
            ]);
            const mainGl = await this.glAccounting.resolveGlAccount(
              {
                companyId: scope.companyId,
                explicitGlAccountId: mainCashierEmpGlId ?? floatAcc?.glAccountId ?? null,
                mappingKey: GL_MAPPING_KEYS.MAIN_CASHIER_CASH,
              },
              tx,
            );
            await this.glAccounting.postJournalEntry({
              postingDate: updated.paymentDate,
              companyId: scope.companyId,
              branchId: scope.branchId,
              outletId: scope.outletId,
              sourceEntityType: 'main_cashier_payment',
              sourceEntityId: updated.id,
              sourceDocNo: updated.docNo,
              memo: `Updated Main Cashier Payment ${updated.paymentVoucherNo} — ${updated.vendorName}`,
              userId: user.id,
              enforceCashGlBalance: true,
              checkCashGlAcrossCompanies: true,
              lines: [
                {
                  glAccountId: targetOutletGlId ?? undefined,
                  mappingKey: GL_MAPPING_KEYS.CASHIER_ADVANCE_CLEARING,
                  currencyCode: cur.code,
                  exRate: fxRate,
                  debitAmount: deductDec,
                  outletId: updated.toOutletId ?? scope.outletId,
                  cashierId: updated.cashierId ?? null,
                  floatAccountId: floatAcc?.id ?? null,
                  description: `Main Cashier Payout to ${updated.vendorName} (${updated.paymentVoucherNo})`,
                },
                {
                  glAccountId: mainGl.id,
                  currencyCode: cur.code,
                  exRate: fxRate,
                  creditAmount: deductDec,
                  outletId: scope.outletId,
                  cashierId: updated.cashierId ?? null,
                  floatAccountId: floatAcc?.id ?? null,
                  description: `Vault Cash Disbursed from ${mainGl.code} (${updated.paymentVoucherNo})`,
                },
              ],
              tx,
            });
          }
        }
        await this.auditService.log({
          entityType: 'main_cashier_payment',
          entityId: updated.id,
          docNo: updated.docNo,
          action: effectiveMainStatus === 'Approved' ? 'AUTO_APPROVE' : 'UPDATE',
          step: `Updated Main Cashier Payment ${updated.docNo}`,
          toStatus: effectiveMainStatus,
          performedById: user.id,
          performedByName: user.fullName,
          tx,
        });
        return updated.id;
      }


      const docNo =
        typeof this.numberSeries.resolveDocumentNumber === 'function'
          ? await this.numberSeries.resolveDocumentNumber('FRM-MAIN-PAY', {
            branchId: scope.branchId,
            seriesId: dto.seriesId,
            manualDocNo: dto.docNo,
            tx,
            fallbackPrefix: 'MPAY-2026-',
            existsFn: async (candidate) =>
              Boolean(await tx.mainCashierPayment.findUnique({ where: { docNo: candidate } })),
          })
          : dto.docNo && dto.docNo !== 'AUTO' && !(await tx.mainCashierPayment.findUnique({ where: { docNo: dto.docNo } }))
            ? dto.docNo
            : await this.numberSeries.allocateNextNumber('FRM-MAIN-PAY', {
              branchId: scope.branchId,
              tx,
              fallbackPrefix: 'MPAY-2026-',
            });
      const voucherNo =
        dto.paymentVoucherNo &&
          !(await tx.mainCashierPayment.findUnique({ where: { paymentVoucherNo: dto.paymentVoucherNo } }))
          ? dto.paymentVoucherNo
          : `MPV-TREAS-${Date.now().toString().slice(-4)}`;

      if (dto.toOutletId && tx.outlet?.findUnique) {
        const toOutExists = await tx.outlet.findUnique({ where: { id: dto.toOutletId }, select: { id: true } });
        if (!toOutExists) {
          throw new BadRequestException(`To Outlet ID ${dto.toOutletId} does not exist.`);
        }
      }

      const resolvedCreateMainCashierId = dto.cashierId || floatAcc?.assignedEmployeeId || null;
      const resolvedCreateMainCashierName = dto.cashierName || null;

      const created = await tx.mainCashierPayment.create({
        data: {
          docNo,
          docDate: parseDateOnly(dto.docDate),
          paymentVoucherNo: voucherNo,
          paymentDate: parseDateOnly(dto.paymentDate || dto.docDate),
          companyId: scope.companyId,
          branchId: scope.branchId,
          outletId: scope.outletId,
          toOutletId: dto.toOutletId || null,
          cashierId: resolvedCreateMainCashierId,
          cashierName: resolvedCreateMainCashierName,
          currencyId: cur.id,
          cashierLevel: dto.cashierLevel || 'Main Cashier',
          payeeType: resolvedPayeeType,
          payeeEmployeeId: dto.payeeEmployeeId || null,
          vendorId: resolvedPayeeType === 'Vendor' ? dto.vendorId || null : null,
          vendorName: dto.vendor,
          cashAdvanceType: dto.cashAdvanceType,
          pettyCashRequestId: linkedPcrId,
          pettyCashRequestNo: linkedPcrNo,
          pettyCashRequestAmount: linkedPcrAmount,
          amount: toPrismaDecimal(dto.amount),
          baseCurrencyCode: baseCurrency,
          baseAmount: toPrismaDecimal(baseAmount),
          departmentId: dto.departmentId || null,
          departmentName: dto.department || 'Treasury Operations',
          requesterId: dto.requesterId || null,
          requesterName: dto.requester || user.fullName,
          floatAccountId: floatAcc?.id || null,
          floatAccountName: floatAcc?.name || dto.floatAccount || 'Main Float',
          totalBalanceInHand: toPrismaDecimal(balanceAfter),
          balanceCurrency: cur.code,
          approvalStatus: dto.approvalStatus === 'Draft' ? 'Draft' : 'Submitted',
          approvedByName: 'Pending Sign-off',
          receiptNumber: dto.receiptNumber || `RCT-TREAS-${Date.now().toString().slice(-4)}`,
          narration: dto.narration || '',
          denominations: (dto.denominations || {}) as Prisma.InputJsonValue,
          createdById: user.id,
          createUserId: user.id,
          updateUserId: user.id,
        },
      });

      if (this.changeLogService) {
        await this.changeLogService.logCreate({
          tableName: 'MainCashierPayment',
          recordId: created.id,
          recordCode: created.docNo,
          newValues: created,
          actor: user,
          tx,
        });
      }

      let effectiveCreateStatus = created.approvalStatus;
      let isCreatedMainApproved = false;
      if (effectiveCreateStatus === 'Submitted') {
        if (typeof this.approvalsService?.initiateApproval === 'function') {
          const approvalRes = await this.approvalsService.initiateApproval({
            entityType: 'main_cashier_payment',
            documentKey: 'mainCashierPayment',
            entityId: created.id,
            docNo: created.docNo,
            title: `Main Cashier Payment: ${created.vendorName}`,
            companyId: scope.companyId,
            branchId: scope.branchId,
            outletId: scope.outletId,
            submittedById: user.id,
            amountBase: toNumber(baseAmount),
            baseCurrencyCode: baseCurrency,
            department: created.departmentName,
            currency: cur.code,
            originatorRemarks: dto.narration || undefined,
            tx,
          });
          if (approvalRes?.autoApproved) {
            isCreatedMainApproved = true;
            effectiveCreateStatus = 'Approved';
            if (typeof tx.mainCashierPayment?.update === 'function') {
              await tx.mainCashierPayment.update({
                where: { id: created.id },
                data: { approvalStatus: 'Approved', approvedByName: 'Auto-Approved (Policy)', updateUserId: user.id },
              });
            }
          }
        } else {
          isCreatedMainApproved = true;
        }
      }

      // Only hit Journal / General Ledger once Approved (never while Draft or Pending Approval)
      if (!isDraft && isCreatedMainApproved && this.glAccounting) {
        const [mainCashierEmpGlId, targetOutletGlId] = await Promise.all([
          this.resolveEmployeeGlAccountId(tx, created.cashierId ?? floatAcc?.assignedEmployeeId),
          this.resolveOutletGlAccountId(tx, created.toOutletId, scope.outletId),
        ]);
        const mainGl = await this.glAccounting.resolveGlAccount(
          {
            companyId: scope.companyId,
            explicitGlAccountId: mainCashierEmpGlId ?? floatAcc?.glAccountId ?? null,
            mappingKey: GL_MAPPING_KEYS.MAIN_CASHIER_CASH,
          },
          tx,
        );
        const openingMap = new Map<string, Decimal>();
        if (openingFloatFallback.gt(0)) {
          openingMap.set(`${mainGl.id}:${cur.code.toUpperCase()}`, openingFloatFallback);
        }
        await this.glAccounting.postJournalEntry({
          postingDate: created.paymentDate,
          companyId: scope.companyId,
          branchId: scope.branchId,
          outletId: scope.outletId,
          sourceEntityType: 'main_cashier_payment',
          sourceEntityId: created.id,
          sourceDocNo: created.docNo,
          memo: `Main Cashier Payment ${created.paymentVoucherNo} — ${created.vendorName} (${created.cashAdvanceType})`,
          userId: user.id,
          enforceCashGlBalance: true,
          checkCashGlAcrossCompanies: true,
          openingFallbackByGlCurrency: openingMap,
          lines: [
            {
              glAccountId: targetOutletGlId ?? undefined,
              mappingKey: GL_MAPPING_KEYS.CASHIER_ADVANCE_CLEARING,
              currencyCode: cur.code,
              exRate: fxRate,
              debitAmount: deductDec,
              outletId: created.toOutletId ?? scope.outletId,
              cashierId: created.cashierId ?? null,
              floatAccountId: floatAcc?.id ?? null,
              description: `Main Cashier Payout to ${created.vendorName} (${created.paymentVoucherNo})`,
            },
            {
              glAccountId: mainGl.id,
              currencyCode: cur.code,
              exRate: fxRate,
              creditAmount: deductDec,
              outletId: scope.outletId,
              cashierId: created.cashierId ?? null,
              floatAccountId: floatAcc?.id ?? null,
              description: `Vault Cash Disbursed from ${mainGl.code} (${created.paymentVoucherNo})`,
            },
          ],
          tx,
        });
      }

      await this.auditService.log({
        entityType: 'main_cashier_payment',
        entityId: created.id,
        docNo: created.docNo,
        action: effectiveCreateStatus === 'Approved' ? 'AUTO_APPROVE' : 'CREATE',
        step: `Created Main Cashier Payment ${created.docNo} (${cur.code} ${dto.amount})`,
        toStatus: effectiveCreateStatus,
        performedById: user.id,
        performedByName: user.fullName,
        tx,
      });

      return created.id;
    });

    const list = await this.listMainCashierPayments(user);
    return list.find((p) => p.id === savedId);
  }

  // ============================================================================
  // TAB 7 (SCREEN 08): MAIN CASHIER SETTLEMENT
  // ============================================================================

  async listMainCashierSettlements(
    user: AuthenticatedUser,
    query?: { companyId?: number; outletId?: string; status?: string; search?: string },
  ) {
    const scope = await getEffectiveScope(this.prisma, user);
    const where: Prisma.MainCashierSettlementWhereInput = {};
    applyEntityScopeToWhere(
      where as Record<string, unknown>,
      scope,
      { companyId: query?.companyId, outletId: query?.outletId },
      { includeOutlet: true },
    );
    if (query?.status && query.status !== 'all') {
      where.status = { equals: query.status, mode: 'insensitive' };
    }
    if (query?.search) {
      where.OR = [
        { docNo: { contains: query.search, mode: 'insensitive' } },
        { fromCashierName: { contains: query.search, mode: 'insensitive' } },
        { toBankName: { contains: query.search, mode: 'insensitive' } },
      ];
    }

    const rows = await this.prisma.mainCashierSettlement.findMany({
      where,
      include: {
        company: true,
        branch: true,
        outlet: true,
        lines: { include: { currency: true } },
      },
      orderBy: [{ docDate: 'desc' }, { id: 'desc' }],
    });

    const approvalMap = await resolveApprovalStatusMap(
      this.prisma,
      'main_cashier_settlement',
      rows.map((s) => s.id),
    );

    return rows.map((s) => {
      const meta = approvalMap.get(s.id);
      return {
        id: s.id,
        docNo: s.docNo,
        docDate: formatIsoDate(s.docDate),
        fromDate: formatIsoDate(s.fromDate),
        toDate: formatIsoDate(s.toDate),
        companyId: s.companyId,
        company: s.company.name,
        branchId: s.branchId,
        branch: s.branch.name,
        outletId: s.outletId,
        outlet: s.outlet.name,
        fromCashier: s.fromCashierName,
        toBank: s.toBankName,
        currency: s.primaryCurrencyCode,
        baseCurrency: s.baseCurrencyCode,
        totalTransferBase: toNumber(s.totalTransferBase),
        narration: s.narration || '',
        status: s.status,
        approvalStatus: meta?.approvalStatus || 'Approved',
        approvalInstanceId: meta?.approvalInstanceId ?? null,
        approvalStageName: meta?.approvalStageName ?? null,
        isReconciled: s.isReconciled || false,
        rows: s.lines.map((l) => ({
          id: l.id,
          currency: l.currency.code,
          openingBalance: toNumber(l.openingBalance),
          collection: toNumber(l.collection),
          cashOut: toNumber(l.cashOut),
          closingBalance: toNumber(l.closingBalance),
          transferAmount: toNumber(l.transferAmount),
          exRate: toNumber(l.exRate, 6),
          baseTransferAmt: toNumber(l.baseTransferAmt),
          denominations: l.denominations || {},
        })),
      };
    });
  }

  async saveMainCashierSettlement(
    user: AuthenticatedUser,
    dto: CreateMainCashierSettlementDto,
    editId?: number,
  ) {
    const scope = await this.resolveScopeWithFallback(user, {
      companyId: dto.companyId,
      branchId: dto.branchId,
      outletId: dto.outletId,
    });
    if (!dto.rows || dto.rows.length === 0) {
      throw new BadRequestException('At least one currency settlement row is required.');
    }

    const fromDate = parseDateOnly(dto.fromDate);
    const toDate = parseDateOnly(dto.toDate);
    if (toDate.getTime() < fromDate.getTime()) {
      throw new BadRequestException('To Date cannot be earlier than From Date.');
    }

    const finalStatus = dto.status === 'Draft' ? 'Draft' : dto.status || 'Submitted';
    const isDraft = finalStatus === 'Draft';

    const baseInfo = await this.fxResolver.getSystemBaseCurrency();
    let totalTransferBase = new Decimal(0);
    const preparedLines: Array<{
      currencyId: number;
      currencyCode: string;
      opening: Decimal;
      collection: Decimal;
      cashOut: Decimal;
      closing: Decimal;
      transfer: Decimal;
      rate: Decimal;
      baseTransfer: Decimal;
      denominations: Prisma.InputJsonValue;
    }> = [];

    for (const row of dto.rows) {
      const cur = await this.getCurrencyByCode(row.currency);
      const opening = toDecimal(row.openingBalance);
      const collection = toDecimal(row.collection);
      const cashOut = toDecimal(row.cashOut);
      const closing = roundMoney(opening.plus(collection).minus(cashOut));
      const transfer = toDecimal(row.transferAmount);
      if (transfer.gt(closing) && closing.gte(0)) {
        throw new BadRequestException(
          `Transfer amount (${toNumber(transfer)} ${cur.code}) exceeds computed Closing Balance (${toNumber(closing)} ${cur.code}).`,
        );
      }
      const { rate, baseAmount } = await this.fxResolver.convertToBase(transfer, cur.code);
      totalTransferBase = totalTransferBase.plus(baseAmount);
      preparedLines.push({
        currencyId: cur.id,
        currencyCode: cur.code,
        opening,
        collection,
        cashOut,
        closing,
        transfer,
        rate,
        baseTransfer: baseAmount,
        denominations: this.normalizeDenominationCounts(row.denominations) as Prisma.InputJsonValue,
      });
    }

    if (!isDraft && totalTransferBase.lte(0)) {
      throw new BadRequestException('Main Cashier Settlement transfer amount must be greater than zero.');
    }

    let resolvedFromCashierId: number | null = dto.fromCashierId || null;
    if (!resolvedFromCashierId && dto.fromCashier?.trim() && this.prisma.employee?.findFirst) {
      const emp = await this.prisma.employee.findFirst({
        where: { name: { equals: dto.fromCashier.trim(), mode: 'insensitive' } },
        select: { id: true },
      });
      resolvedFromCashierId = emp?.id ?? user.employeeId ?? null;
    }

    let resolvedToBank: { id: number; name: string; glAccountId: number | null } | null = null;
    if (dto.toBankAccountId && typeof this.prisma.bankAccount?.findUnique === 'function') {
      resolvedToBank = await this.prisma.bankAccount.findUnique({
        where: { id: dto.toBankAccountId },
        select: { id: true, name: true, glAccountId: true },
      });
    } else if (dto.toBank?.trim() && typeof this.prisma.bankAccount?.findFirst === 'function') {
      resolvedToBank = await this.prisma.bankAccount.findFirst({
        where: {
          OR: [
            { name: { equals: dto.toBank.trim(), mode: 'insensitive' } },
            { accountNo: { equals: dto.toBank.trim(), mode: 'insensitive' } },
          ],
          isActive: true,
        },
        select: { id: true, name: true, glAccountId: true },
      });
    }
    const resolvedToBankAccountId = resolvedToBank?.id ?? dto.toBankAccountId ?? null;
    const resolvedToBankName = resolvedToBank?.name || dto.toBank;
    const resolvedToBankGlId = resolvedToBank?.glAccountId ?? null;

    const savedId = await this.prisma.$transaction(async (tx) => {
      let settlementId = editId;
      let docNo = dto.docNo || '';
      const postingDate = parseDateOnly(dto.docDate);

      if (editId) {
        const oldMainSet = await tx.mainCashierSettlement.findUnique({ where: { id: editId } });
        if (!oldMainSet) {
          throw new NotFoundException(`Main Cashier Settlement #${editId} not found.`);
        }
        await assertEntityScope(this.prisma, user, oldMainSet);
        if (
          oldMainSet.isReconciled ||
          ['Approved', 'Posted', 'Completed', 'Locked'].includes(oldMainSet.status)
        ) {
          throw new ForbiddenException(
            `Cannot modify Main Cashier Settlement ${oldMainSet.docNo} once status is "${oldMainSet.isReconciled ? 'Reconciled' : oldMainSet.status}".`,
          );
        }
        const updated = await tx.mainCashierSettlement.update({
          where: { id: editId },
          data: {
            docDate: postingDate,
            fromDate,
            toDate,
            companyId: scope.companyId,
            branchId: scope.branchId,
            outletId: scope.outletId,
            fromCashierId: resolvedFromCashierId ?? oldMainSet.fromCashierId,
            fromCashierName: dto.fromCashier,
            toBankAccountId: resolvedToBankAccountId,
            toBankName: resolvedToBankName,
            primaryCurrencyCode: dto.currency || dto.rows[0].currency,
            baseCurrencyCode: baseInfo.code,
            totalTransferBase: toPrismaDecimal(totalTransferBase),
            narration: dto.narration || '',
            status: finalStatus,
            updateUserId: user.id,
          },
        });
        docNo = updated.docNo;
        await tx.mainCashierSettlementLine.deleteMany({ where: { settlementId: editId } });
        if (this.glAccounting) {
          await this.glAccounting.reverseBySource(
            {
              sourceEntityType: 'main_cashier_settlement',
              sourceEntityId: editId,
              reason: 'Updated Main Cashier Settlement',
              userId: user.id,
              postingDate,
            },
            tx,
          );
        }
        if (this.changeLogService && oldMainSet) {
          await this.changeLogService.logUpdate({
            tableName: 'MainCashierSettlement',
            recordId: updated.id,
            recordCode: updated.docNo,
            oldValues: oldMainSet,
            newValues: updated,
            actor: user,
            tx,
          });
        }
      } else {
        docNo =
          typeof this.numberSeries.resolveDocumentNumber === 'function'
            ? await this.numberSeries.resolveDocumentNumber('FRM-MAIN-SETTLE', {
              branchId: scope.branchId,
              seriesId: dto.seriesId,
              manualDocNo: dto.docNo,
              tx,
              fallbackPrefix: 'MSET-2026-',
              existsFn: async (candidate) =>
                Boolean(await tx.mainCashierSettlement.findUnique({ where: { docNo: candidate } })),
            })
            : dto.docNo && dto.docNo !== 'AUTO' && !(await tx.mainCashierSettlement.findUnique({ where: { docNo: dto.docNo } }))
              ? dto.docNo
              : await this.numberSeries.allocateNextNumber('FRM-MAIN-SETTLE', {
                branchId: scope.branchId,
                tx,
                fallbackPrefix: 'MSET-2026-',
              });
        const created = await tx.mainCashierSettlement.create({
          data: {
            docNo,
            docDate: postingDate,
            fromDate,
            toDate,
            companyId: scope.companyId,
            branchId: scope.branchId,
            outletId: scope.outletId,
            fromCashierId: resolvedFromCashierId,
            fromCashierName: dto.fromCashier,
            toBankAccountId: resolvedToBankAccountId,
            toBankName: resolvedToBankName,
            primaryCurrencyCode: dto.currency || dto.rows[0].currency,
            baseCurrencyCode: baseInfo.code,
            totalTransferBase: toPrismaDecimal(totalTransferBase),
            narration: dto.narration || '',
            status: finalStatus,
            createdById: user.id,
            createUserId: user.id,
            updateUserId: user.id,
          },
        });
        settlementId = created.id;
        if (this.changeLogService) {
          await this.changeLogService.logCreate({
            tableName: 'MainCashierSettlement',
            recordId: created.id,
            recordCode: created.docNo,
            newValues: created,
            actor: user,
            tx,
          });
        }
      }

      await tx.mainCashierSettlementLine.createMany({
        data: preparedLines.map((l) => ({
          settlementId: settlementId!,
          currencyId: l.currencyId,
          openingBalance: toPrismaDecimal(l.opening),
          collection: toPrismaDecimal(l.collection),
          cashOut: toPrismaDecimal(l.cashOut),
          closingBalance: toPrismaDecimal(l.closing),
          transferAmount: toPrismaDecimal(l.transfer),
          exRate: toPrismaRate(l.rate),
          baseTransferAmt: toPrismaDecimal(l.baseTransfer),
          denominations: l.denominations,
        })),
      });

      let effectiveSettlementStatus = finalStatus;
      let isMainSettlementApproved = !isDraft;
      if (finalStatus !== 'Draft' && typeof this.approvalsService?.initiateApproval === 'function') {
        const approvalRes = await this.approvalsService.initiateApproval({
          entityType: 'main_cashier_settlement',
          documentKey: 'mainCashierSettlement',
          entityId: settlementId!,
          docNo,
          title: `Main Cashier Settlement: ${dto.fromCashier} -> ${dto.toBank}`,
          companyId: scope.companyId,
          branchId: scope.branchId,
          outletId: scope.outletId,
          submittedById: user.id,
          amountBase: toNumber(totalTransferBase),
          baseCurrencyCode: baseInfo.code,
          currency: dto.currency || dto.rows[0].currency,
          isUpdate: Boolean(editId),
          originatorRemarks: dto.narration || undefined,
          tx,
        });
        if (approvalRes?.autoApproved) {
          isMainSettlementApproved = true;
          effectiveSettlementStatus = 'Approved';
          if (typeof tx.mainCashierSettlement?.update === 'function') {
            await tx.mainCashierSettlement.update({
              where: { id: settlementId! },
              data: { status: 'Approved', updateUserId: user.id },
            });
          }
        } else {
          isMainSettlementApproved = false;
        }
      }

      // Standard Accounting Double-Entry GL Posting: Dr Main Bank Account GL (selected To Bank GL -> BANK_MAIN_ACCOUNT) / Cr Main Cashier GL (Employee GL -> MCASH)
      // ONLY hit Journal / General Ledger once Approved (never while Draft or Pending Approval)
      if (!isDraft && isMainSettlementApproved && this.glAccounting) {
        const fromMainCashierGlId = await this.resolveEmployeeGlAccountId(tx, resolvedFromCashierId);
        const glLines = preparedLines
          .filter((l) => l.transfer.gt(0))
          .flatMap((l) => [
            {
              glAccountId: resolvedToBankGlId ?? undefined,
              mappingKey: GL_MAPPING_KEYS.BANK_MAIN_ACCOUNT,
              currencyCode: l.currencyCode,
              exRate: l.rate,
              debitAmount: l.transfer,
              cashierId: resolvedFromCashierId,
              bankAccountId: resolvedToBankAccountId,
              description: `Main Cashier Transfer to Bank (${docNo} -> ${resolvedToBankName})`,
            },
            {
              glAccountId: fromMainCashierGlId ?? undefined,
              mappingKey: GL_MAPPING_KEYS.MAIN_CASHIER_CASH,
              currencyCode: l.currencyCode,
              exRate: l.rate,
              creditAmount: l.transfer,
              cashierId: resolvedFromCashierId,
              description: `Main Vault Cash Settled to Bank (${docNo})`,
            },
          ]);
        if (glLines.length >= 2) {
          await this.glAccounting.postJournalEntry({
            postingDate,
            companyId: scope.companyId,
            branchId: scope.branchId,
            outletId: scope.outletId,
            sourceEntityType: 'main_cashier_settlement',
            sourceEntityId: settlementId!,
            sourceDocNo: docNo,
            memo: `Main Cashier Settlement ${docNo} (${dto.fromCashier} -> ${resolvedToBankName})`,
            userId: user.id,
            enforceCashGlBalance: true,
            checkCashGlAcrossCompanies: true,
            lines: glLines,
            tx,
          });
        }
      }

      await this.auditService.log({
        entityType: 'main_cashier_settlement',
        entityId: settlementId!,
        docNo,
        action: effectiveSettlementStatus === 'Approved' ? 'AUTO_APPROVE' : editId ? 'UPDATE' : 'CREATE',
        step: `${editId ? 'Updated' : finalStatus === 'Draft' ? 'Saved Draft' : 'Submitted'} Main Cashier Settlement ${docNo} (${baseInfo.code} ${toNumber(totalTransferBase)})`,
        toStatus: effectiveSettlementStatus,
        performedById: user.id,
        performedByName: user.fullName,
        tx,
      });

      return settlementId!;
    });

    const list = await this.listMainCashierSettlements(user);
    return list.find((s) => s.id === savedId);
  }

  // ============================================================================
  // TAB 8 (SCREEN 06): OUTLET CASH SALES - BANK SETTLEMENT & CARRY FORWARD
  // ============================================================================

  async listUnsettledCollections(
    user: AuthenticatedUser,
    query?: { fromDate?: string; toDate?: string; companyId?: number; outletId?: string },
  ) {
    const scope = await getEffectiveScope(this.prisma, user);
    const baseInfo = await this.fxResolver.getSystemBaseCurrency();
    const SETTLEABLE_STATUSES = ['Submitted', 'Approved', 'Handover Verified'];

    const where: Prisma.CashDepositWhereInput = {
      status: { in: SETTLEABLE_STATUSES },
    };

    // Respect user scope without artificially hiding collections from other outlets when unrestricted
    if (!scope.unrestricted) {
      if (query?.companyId) {
        if (!scope.companyIds.includes(Number(query.companyId))) {
          throw new ForbiddenException('You do not have access to the requested company.');
        }
        where.companyId = Number(query.companyId);
      } else if (scope.companyIds.length > 0) {
        where.companyId = { in: scope.companyIds };
      }
      if (scope.outletIds.length > 0) {
        where.OR = [
          { outletId: { in: scope.outletIds } },
          { fromOutletId: { in: scope.outletIds } },
        ];
      }
    } else if (query?.companyId) {
      where.companyId = Number(query.companyId);
    }

    if (query?.outletId && query.outletId !== 'all') {
      const targetOutletId = Number(query.outletId);
      if (Number.isInteger(targetOutletId) && targetOutletId > 0) {
        if (!scope.unrestricted && scope.outletIds.length > 0 && !scope.outletIds.includes(targetOutletId)) {
          throw new ForbiddenException('You do not have access to the requested outlet.');
        }
        where.AND = [
          {
            OR: [{ outletId: targetOutletId }, { fromOutletId: targetOutletId }],
          },
        ];
      }
    }

    if (query?.fromDate || query?.toDate) {
      where.collectionDate = {};
      if (query.fromDate) where.collectionDate.gte = parseDateOnly(query.fromDate);
      if (query.toDate) where.collectionDate.lte = parseDateOnly(query.toDate);
    }

    const [deposits, outletBanks] = await Promise.all([
      this.prisma.cashDeposit.findMany({
        where,
        include: {
          company: true,
          outlet: true,
          fromOutlet: true,
          cashier: true,
          cashCollector: true,
          currencies: { include: { currency: true } },
          bankDepositItems: {
            where: { bankDeposit: { status: { notIn: ['Draft', 'Rejected', 'Cancelled'] } } },
          },
        },
        orderBy: [{ collectionDate: 'desc' }, { id: 'desc' }],
      }),
      typeof this.prisma.bankAccount?.findMany === 'function'
        ? this.prisma.bankAccount.findMany({
          where: { isActive: true, outletId: { not: null } },
          include: { glAccount: true, bank: true },
          orderBy: { id: 'asc' },
        })
        : Promise.resolve([]),
    ]);

    const outletBankByOutletId = new Map<
      number,
      { id: number; name: string; accountNo: string; glAccountId: number | null; glCode: string; glName: string }
    >();
    for (const ba of outletBanks) {
      if (ba.outletId && !outletBankByOutletId.has(ba.outletId)) {
        outletBankByOutletId.set(ba.outletId, {
          id: ba.id,
          name: ba.name,
          accountNo: ba.accountNo,
          glAccountId: ba.glAccountId ?? null,
          glCode: ba.glAccount?.code || '',
          glName: ba.glAccount?.name || '',
        });
      }
    }

    return deposits
      .map((d) => {
        const collectionAmount = toNumber(d.totalBaseAmount);
        const previouslySettled = d.bankDepositItems.reduce(
          (sum, i) => sum + toNumber(i.settledAmount),
          0,
        );
        const remainingBalance = Math.max(0, toNumber(collectionAmount - previouslySettled));
        const sourceOutletId = d.fromOutletId ?? d.outletId;
        const sourceOutletName = d.fromOutlet?.name || d.outlet.name;
        const matchedBank = outletBankByOutletId.get(sourceOutletId) || outletBankByOutletId.get(d.outletId) || null;
        return {
          id: d.id,
          cashDepositId: d.id,
          docNo: d.docNo,
          collectionDate: formatIsoDate(d.collectionDate),
          companyId: d.companyId,
          company: d.company?.name || '',
          outletId: d.outletId,
          outlet: d.outlet.name,
          fromOutletId: d.fromOutletId ?? null,
          fromOutlet: d.fromOutlet?.name || '',
          sourceOutletId,
          sourceOutlet: sourceOutletName,
          cashier: d.cashier.name,
          submittedCashier: d.cashCollector?.name || '',
          envelopeNo: d.envelopeNo,
          currency: d.baseCurrencyCode || baseInfo.code,
          currencies: (d.currencies || []).map((c) => ({
            currency: c.currency.code,
            amount: toNumber(c.amount),
            baseAmount: toNumber(c.baseAmount),
          })),
          outletBankAccountId: matchedBank?.id ?? null,
          outletBankAccountName: matchedBank?.name || '',
          outletBankGlCode: matchedBank?.glCode || '',
          outletBankGlName: matchedBank?.glName || '',
          collectionAmount,
          previouslySettled: toNumber(previouslySettled),
          remainingBalance,
          settledAmount: remainingBalance,
          status: d.status,
        };
      })
      .filter((d) => d.remainingBalance > 0.00005);
  }

  async listBankDeposits(
    user: AuthenticatedUser,
    query?: { companyId?: number; outletId?: string; search?: string },
  ) {
    const scope = await getEffectiveScope(this.prisma, user);
    const where: Prisma.OutletBankDepositWhereInput = {};
    applyEntityScopeToWhere(
      where as Record<string, unknown>,
      scope,
      { companyId: query?.companyId, outletId: query?.outletId },
      { includeBranch: true, includeOutlet: true, allowNullOutlet: true },
    );
    if (query?.search) {
      where.OR = [
        { docNo: { contains: query.search, mode: 'insensitive' } },
        { depositBankRefNo: { contains: query.search, mode: 'insensitive' } },
        { depositAccountName: { contains: query.search, mode: 'insensitive' } },
        { fromBankAccountName: { contains: query.search, mode: 'insensitive' } },
      ];
    }

    const rows = await this.prisma.outletBankDeposit.findMany({
      where,
      include: {
        company: true,
        branch: true,
        outlet: true,
        currency: true,
        fromBankAccount: true,
        bankAccount: { include: { outlet: true, glAccount: true } },
        collectionItems: {
          include: {
            cashDeposit: { include: { fromOutlet: true, outlet: true } },
          },
        },
      },
      orderBy: [{ depositDate: 'desc' }, { id: 'desc' }],
    });

    const approvalMap = await resolveApprovalStatusMap(
      this.prisma,
      'outlet_bank_deposit',
      rows.map((d) => d.id),
    );

    return rows.map((d) => {
      const meta = approvalMap.get(d.id);
      return {
        id: d.id,
        docNo: d.docNo,
        docDate: formatIsoDate(d.docDate),
        fromDate: formatIsoDate(d.fromDate),
        toDate: formatIsoDate(d.toDate),
        depositDate: formatIsoDate(d.depositDate),
        companyId: d.companyId,
        company: d.company.name,
        branchId: d.branchId,
        branch: d.branch.name,
        outletId: d.outletId,
        outlet: d.outlet?.name || '',
        depositBankRefNo: d.depositBankRefNo,
        currency: d.currency.code,
        fromBankAccountId: d.fromBankAccountId ?? null,
        fromBankAccountName: d.fromBankAccountName || d.fromBankAccount?.name || '',
        bankAccountId: d.bankAccountId ?? null,
        toBankAccountId: d.bankAccountId ?? null,
        depositAccount: d.depositAccountName,
        toBankAccountName: d.depositAccountName,
        toBankOutlet: d.bankAccount?.outlet?.name || '',
        toBankGlCode: d.bankAccount?.glAccount?.code || '',
        useOutletWiseBank: Boolean(d.useOutletWiseBank),
        processFlowDecision: d.processFlowDecision,
        totalCollectionAmount: toNumber(d.totalCollectionAmount),
        settledAmount: toNumber(d.settledAmount),
        balance: toNumber(d.balance),
        glAccounting: d.glAccounting || [],
        status: d.status,
        approvalStatus: meta?.approvalStatus || 'Approved',
        approvalInstanceId: meta?.approvalInstanceId ?? null,
        approvalStageName: meta?.approvalStageName ?? null,
        remark: d.remark || '',
        collectionDocs: d.collectionItems.map((i) => ({
          cashDepositId: i.cashDepositId,
          docNo: i.collectionDocNo,
          date: formatIsoDate(i.collectionDate),
          outlet: i.cashDeposit?.outlet?.name || d.outlet?.name || '',
          fromOutlet: i.cashDeposit?.fromOutlet?.name || '',
          collectionAmount: toNumber(i.collectionAmount),
          settledAmount: toNumber(i.settledAmount),
          balance: toNumber(i.balance),
        })),
      };
    });
  }

  async createBankDeposit(user: AuthenticatedUser, dto: CreateOutletBankDepositDto) {
    const scope = await this.resolveScopeWithFallback(user, {
      companyId: dto.companyId,
      branchId: dto.branchId,
      outletId: dto.outletId,
    });
    const userScope = await getEffectiveScope(this.prisma, user);
    const baseInfo = await this.fxResolver.getSystemBaseCurrency();
    const cur = await this.getCurrencyByCode(dto.currency || baseInfo.code);
    const SETTLEABLE_STATUSES = ['Submitted', 'Approved', 'Handover Verified'];

    const requestedIds =
      dto.items && dto.items.length > 0
        ? dto.items.map((i) => Number(i.cashDepositId))
        : dto.cashDepositIds || [];

    const settledMap = new Map<number, Decimal>();
    if (dto.items && dto.items.length > 0) {
      for (const item of dto.items) {
        settledMap.set(Number(item.cashDepositId), toDecimal(item.settledAmount));
      }
    }

    const linkedWhere: Prisma.CashDepositWhereInput = {
      id: { in: requestedIds },
    };
    if (!userScope.unrestricted) {
      if (userScope.companyIds.length > 0) {
        linkedWhere.companyId = { in: userScope.companyIds };
      }
      if (userScope.outletIds.length > 0) {
        linkedWhere.OR = [
          { outletId: { in: userScope.outletIds } },
          { fromOutletId: { in: userScope.outletIds } },
        ];
      }
    }

    const linkedDeposits =
      requestedIds.length > 0
        ? await this.prisma.cashDeposit.findMany({
          where: linkedWhere,
          include: {
            outlet: true,
            fromOutlet: true,
            bankDepositItems: {
              where: { bankDeposit: { status: { notIn: ['Draft', 'Rejected', 'Cancelled'] } } },
            },
          },
        })
        : [];

    if (requestedIds.length > 0) {
      if (linkedDeposits.length !== new Set(requestedIds).size) {
        throw new BadRequestException(
          'One or more selected Cash Deposit slips were not found in your authorized entity scope.',
        );
      }
      const unapproved = linkedDeposits.filter((d) => !SETTLEABLE_STATUSES.includes(d.status));
      if (unapproved.length > 0) {
        throw new BadRequestException(
          `Only Submitted or Approved Cash Deposits may be settled to bank. Invalid slips: ${unapproved.map((d) => `${d.docNo} (${d.status})`).join(', ')}.`,
        );
      }
    }

    const remainingByDepositId = new Map<number, Decimal>();
    for (const d of linkedDeposits) {
      const priorItems = Array.isArray((d as { bankDepositItems?: Array<{ settledAmount: unknown }> }).bankDepositItems)
        ? (d as { bankDepositItems: Array<{ settledAmount: unknown }> }).bankDepositItems
        : [];
      const previouslySettled = priorItems.reduce(
        (sum, item) => sum.plus(toDecimal(item.settledAmount as Prisma.Decimal | number | string)),
        new Decimal(0),
      );
      const rem = roundMoney(toDecimal(d.totalBaseAmount).minus(previouslySettled));
      const safeRem = rem.lt(0) ? new Decimal(0) : rem;
      if (safeRem.lte(0.009)) {
        throw new BadRequestException(
          `Cash Deposit ${d.docNo} has already been fully settled and has no remaining balance.`,
        );
      }
      remainingByDepositId.set(d.id, safeRem);

      const manual = settledMap.get(d.id);
      if (manual !== undefined) {
        if (manual.lte(0)) {
          throw new BadRequestException(`Settled amount for ${d.docNo} must be greater than zero.`);
        }
        if (manual.gt(safeRem.plus(0.009))) {
          throw new BadRequestException(
            `Settled amount (${toNumber(manual)}) for ${d.docNo} exceeds remaining unsettled balance (${toNumber(safeRem)}).`,
          );
        }
      }
    }

    const totalCollectionAmt =
      linkedDeposits.length > 0
        ? linkedDeposits.reduce(
          (sum, d) => sum.plus(remainingByDepositId.get(d.id) ?? toDecimal(d.totalBaseAmount)),
          new Decimal(0),
        )
        : toDecimal(dto.totalCollectionAmount ?? 0);

    const totalSettledAmt =
      linkedDeposits.length > 0
        ? linkedDeposits.reduce((sum, d) => {
          const manual = settledMap.get(d.id);
          const fallbackAmt = remainingByDepositId.get(d.id) ?? toDecimal(d.totalBaseAmount);
          return sum.plus(manual !== undefined ? manual : fallbackAmt);
        }, new Decimal(0))
        : toDecimal(dto.totalCollectionAmount ?? 0);

    const totalAmount = totalSettledAmt;
    const totalRemainingBalance = roundMoney(totalCollectionAmt.minus(totalSettledAmt));

    if (totalAmount.lte(0)) {
      throw new BadRequestException('Deposit total amount must be greater than 0.');
    }

    const isDraft = dto.status === 'Draft';
    const isBank = dto.processFlowDecision === 'bank';
    const useOutletWiseBank = Boolean(dto.useOutletWiseBank && isBank);

    if (
      isBank &&
      !useOutletWiseBank &&
      dto.fromBankAccountId &&
      dto.bankAccountId &&
      Number(dto.fromBankAccountId) === Number(dto.bankAccountId)
    ) {
      throw new BadRequestException(
        'From Bank Account and To Bank Account cannot be the same bank account.',
      );
    }

    const bankRefNo =
      (dto.depositBankRefNo || '').trim() ||
      (isDraft ? `DRF-${Date.now().toString().slice(-6)}` : isBank ? '' : `CF-${Date.now().toString().slice(-6)}`);
    if (!isDraft && isBank && !bankRefNo) {
      throw new BadRequestException('Bank deposit slip reference number is required for Bank Deposit.');
    }

    const [resolvedFromBank, resolvedToBank] = await Promise.all([
      isBank && dto.fromBankAccountId && typeof this.prisma.bankAccount?.findUnique === 'function'
        ? this.prisma.bankAccount.findUnique({
          where: { id: dto.fromBankAccountId },
          include: { glAccount: true, outlet: true },
        })
        : Promise.resolve(null),
      isBank && dto.bankAccountId && typeof this.prisma.bankAccount?.findUnique === 'function'
        ? this.prisma.bankAccount.findUnique({
          where: { id: dto.bankAccountId },
          include: { glAccount: true, outlet: true },
        })
        : isBank && dto.depositAccount && typeof this.prisma.bankAccount?.findFirst === 'function'
          ? this.prisma.bankAccount.findFirst({
            where: { name: { equals: dto.depositAccount, mode: 'insensitive' }, isActive: true },
            include: { glAccount: true, outlet: true },
          })
          : Promise.resolve(null),
    ]);

    if (isBank && dto.fromBankAccountId && typeof this.prisma.bankAccount?.findUnique === 'function' && !resolvedFromBank) {
      throw new BadRequestException(`From Bank Account #${dto.fromBankAccountId} not found.`);
    }
    if (isBank && dto.bankAccountId && typeof this.prisma.bankAccount?.findUnique === 'function' && !resolvedToBank) {
      throw new BadRequestException(`To Bank Account #${dto.bankAccountId} not found.`);
    }

    const fromBankAccountName = isBank
      ? resolvedFromBank?.name || dto.fromBankAccountName || 'Deposit Control Clearing A/C (1030)'
      : null;

    const depositAccountName = isBank
      ? useOutletWiseBank
        ? 'Outlet-Wise Bank Accounts (Auto-Routed)'
        : resolvedToBank?.name || dto.depositAccount || 'Corporate General Bank Account'
      : 'Carried Forward Next Day Vault Float';

    const status = isDraft ? 'Draft' : isBank ? 'Completed Deposit' : 'Carried Forward Opening';

    const glAccounting = isBank
      ? [
        {
          account: resolvedToBank?.glAccount
            ? `${resolvedToBank.glAccount.code} - ${resolvedToBank.glAccount.name}`
            : depositAccountName,
          type: 'Debit (+)',
          amount: toNumber(totalAmount),
          currency: cur.code,
        },
        {
          account: resolvedFromBank?.glAccount
            ? `${resolvedFromBank.glAccount.code} - ${resolvedFromBank.glAccount.name}`
            : fromBankAccountName || '1030 - Deposit Control Clearing A/C',
          type: 'Credit (-)',
          amount: toNumber(totalAmount),
          currency: cur.code,
        },
      ]
      : [
        {
          account: '1018 - Carried Forward Vault Float A/C',
          type: 'Debit (+)',
          amount: toNumber(totalAmount),
          currency: cur.code,
        },
        {
          account: 'ASAC - Assistant Cashier Cash A/C',
          type: 'Credit (-)',
          amount: toNumber(totalAmount),
          currency: cur.code,
        },
      ];

    const createdId = await this.prisma.$transaction(async (tx) => {
      if (linkedDeposits.length > 0 && typeof tx.outletBankDepositItem?.findMany === 'function') {
        const existingTxItems = await tx.outletBankDepositItem.findMany({
          where: {
            cashDepositId: { in: linkedDeposits.map((d) => d.id) },
            bankDeposit: { status: { notIn: ['Draft', 'Rejected', 'Cancelled'] } },
          },
          select: { cashDepositId: true, settledAmount: true },
        });
        const settledByDep = new Map<number, Decimal>();
        for (const item of existingTxItems) {
          if (item.cashDepositId == null) continue;
          const prev = settledByDep.get(item.cashDepositId) ?? new Decimal(0);
          settledByDep.set(item.cashDepositId, prev.plus(toDecimal(item.settledAmount)));
        }
        for (const d of linkedDeposits) {
          const txRem = roundMoney(toDecimal(d.totalBaseAmount).minus(settledByDep.get(d.id) ?? new Decimal(0)));
          const requestedSettle = settledMap.has(d.id) ? settledMap.get(d.id)! : txRem;
          if (txRem.lte(0.009) || requestedSettle.gt(txRem.plus(0.009))) {
            throw new BadRequestException(
              `Concurrent settlement detected: ${d.docNo} remaining balance is ${toNumber(txRem.lt(0) ? new Decimal(0) : txRem)}.`,
            );
          }
          remainingByDepositId.set(d.id, txRem);
        }
      }

      if (
        !isDraft &&
        isBank &&
        this.glAccounting &&
        typeof this.glAccounting.resolveGlAccount === 'function' &&
        typeof this.glAccounting.getAccountBalance === 'function'
      ) {
        const sourceAcct = await this.glAccounting.resolveGlAccount(
          {
            companyId: scope.companyId,
            explicitGlAccountId: resolvedFromBank?.glAccountId ?? null,
            mappingKey: GL_MAPPING_KEYS.DEPOSIT_CONTROL_CLEARING,
          },
          tx,
        );
        const bal = await this.glAccounting.getAccountBalance(
          {
            glAccountId: sourceAcct.id,
            companyId: scope.companyId,
          },
          tx,
        );
        const baseInfo = await this.fxResolver.getSystemBaseCurrency();
        const conv = await this.fxResolver.convertToBase(toNumber(totalAmount), cur.code);
        const requestedBase = roundMoney(toDecimal(conv.baseAmount));
        const availableBase = roundMoney(toDecimal(bal.netBalanceBase ?? 0));
        if (requestedBase.gt(availableBase.plus(0.009))) {
          throw new BadRequestException(
            `Transfer amount (${baseInfo.code} ${toNumber(requestedBase).toFixed(2)}) exceeds available balance in "${sourceAcct.code} - ${sourceAcct.name}" (${baseInfo.code} ${toNumber(availableBase).toFixed(2)}).`,
          );
        }
      }

      const docNo =
        typeof this.numberSeries.resolveDocumentNumber === 'function'
          ? await this.numberSeries.resolveDocumentNumber('FRM-CCD-BANK', {
            branchId: scope.branchId,
            seriesId: dto.seriesId,
            manualDocNo: dto.docNo,
            tx,
            fallbackPrefix: 'BD-2026-',
            existsFn: async (candidate) =>
              Boolean(await tx.outletBankDeposit.findUnique({ where: { docNo: candidate } })),
          })
          : dto.docNo && dto.docNo !== 'AUTO' && !(await tx.outletBankDeposit.findUnique({ where: { docNo: dto.docNo } }))
            ? dto.docNo
            : await this.numberSeries.allocateNextNumber('FRM-CCD-BANK', {
              branchId: scope.branchId,
              tx,
              fallbackPrefix: 'BD-2026-',
            });

      const bankDep = await tx.outletBankDeposit.create({
        data: {
          docNo,
          docDate: parseDateOnly(dto.docDate),
          fromDate: parseDateOnly(dto.fromDate || dto.docDate),
          toDate: parseDateOnly(dto.toDate || dto.docDate),
          depositDate: parseDateOnly(dto.depositDate || dto.docDate),
          companyId: scope.companyId,
          branchId: scope.branchId,
          outletId: scope.outletId,
          depositBankRefNo: bankRefNo,
          currencyId: cur.id,
          fromBankAccountId: resolvedFromBank?.id ?? dto.fromBankAccountId ?? null,
          fromBankAccountName,
          bankAccountId: resolvedToBank?.id ?? dto.bankAccountId ?? null,
          depositAccountName,
          useOutletWiseBank,
          processFlowDecision: dto.processFlowDecision,
          totalCollectionAmount: toPrismaDecimal(totalCollectionAmt),
          settledAmount: toPrismaDecimal(totalSettledAmt),
          balance: toPrismaDecimal(totalRemainingBalance.lt(0) ? new Decimal(0) : totalRemainingBalance),
          glAccounting: glAccounting as Prisma.InputJsonValue,
          status,
          remark: dto.remark || '',
          createdById: user.id,
          createUserId: user.id,
          updateUserId: user.id,
        },
      });

      if (this.changeLogService) {
        await this.changeLogService.logAction({
          action: 'POST',
          tableName: 'OutletBankDeposit',
          recordId: bankDep.id,
          recordCode: bankDep.docNo,
          newValues: bankDep,
          description: `Posted ${status} ${bankDep.docNo} (${cur.code} ${toNumber(totalAmount)})`,
          actor: user,
          tx,
        });
      }

      let bankDepTriggeredApproval = false;
      if (!isDraft && typeof this.approvalsService?.initiateApproval === 'function') {
        const { baseCurrency: bdBaseCur, baseAmount: bdBaseAmt } = await this.fxResolver.convertToBase(
          toNumber(totalSettledAmt),
          cur.code,
        );
        const approvalRes = await this.approvalsService.initiateApproval({
          entityType: 'outlet_bank_deposit',
          documentKey: 'outletBankDeposit',
          entityId: bankDep.id,
          docNo: bankDep.docNo,
          title: `Bank Settlement: ${depositAccountName} (${bankRefNo})`,
          companyId: scope.companyId,
          branchId: scope.branchId,
          outletId: scope.outletId,
          submittedById: user.id,
          amountBase: toNumber(bdBaseAmt),
          baseCurrencyCode: bdBaseCur,
          currency: cur.code,
          originatorRemarks: dto.remark || undefined,
          tx,
        });
        if (approvalRes?.triggered) {
          bankDepTriggeredApproval = true;
          await tx.outletBankDeposit.update({
            where: { id: bankDep.id },
            data: { status: 'Pending Approval', updateUserId: user.id },
          });
        }
      }

      if (linkedDeposits.length > 0) {
        const fullySettledIds: number[] = [];
        await tx.outletBankDepositItem.createMany({
          data: linkedDeposits.map((ld) => {
            const remainingBefore = remainingByDepositId.get(ld.id) ?? toDecimal(ld.totalBaseAmount);
            const setAmt = settledMap.has(ld.id) ? settledMap.get(ld.id)! : remainingBefore;
            const bal = roundMoney(remainingBefore.minus(setAmt));
            if (bal.lte(0.009)) fullySettledIds.push(ld.id);
            return {
              bankDepositId: bankDep.id,
              cashDepositId: ld.id,
              collectionDocNo: ld.docNo,
              collectionDate: ld.collectionDate,
              collectionAmount: toPrismaDecimal(remainingBefore),
              settledAmount: toPrismaDecimal(setAmt),
              balance: toPrismaDecimal(bal.lt(0) ? new Decimal(0) : bal),
              createUserId: user.id,
              updateUserId: user.id,
            };
          }),
        });
        if (!isDraft && isBank && !bankDepTriggeredApproval && fullySettledIds.length > 0) {
          const postedResult = await tx.cashDeposit.updateMany({
            where: {
              id: { in: fullySettledIds },
              status: { in: SETTLEABLE_STATUSES },
            },
            data: { status: 'Posted', updateUserId: user.id },
          });
          if (postedResult.count !== fullySettledIds.length) {
            throw new BadRequestException(
              'One or more selected Cash Deposits were already posted or changed status concurrently.',
            );
          }
          if (this.changeLogService) {
            for (const ld of linkedDeposits.filter((x) => fullySettledIds.includes(x.id))) {
              await this.changeLogService.logAction({
                action: 'POST',
                tableName: 'CashDeposit',
                recordId: ld.id,
                recordCode: ld.docNo,
                oldValues: { status: ld.status },
                newValues: { status: 'Posted' },
                description: `Posted via Outlet Cash Sales - Bank Settlement ${bankDep.docNo}`,
                actor: user,
                tx,
              });
            }
          }
        }
      }

      // Standard Accounting Double-Entry GL Posting for Bank Deposit or Carry Forward
      // ONLY hit Journal / General Ledger once Approved (skip Draft and Pending Approval)
      // Bank Mode:
      // - Dr To Bank GL (selected To Bank GL, or each outlet's Outlet-Wise Bank Account GL when useOutletWiseBank=true)
      // - Cr From Bank GL (when bank-to-bank transfer) OR Deposit Control Clearing (1030)
      if (!isDraft && !bankDepTriggeredApproval && this.glAccounting) {
        const carryCashierGlId = !isBank
          ? await this.resolveEmployeeGlAccountId(tx, user.employeeId)
          : null;

        let glLines: Array<{
          glAccountId?: number | null;
          mappingKey?: GlMappingKey;
          currencyCode: string;
          debitAmount?: Decimal;
          creditAmount?: Decimal;
          outletId?: number | null;
          bankAccountId?: number | null;
          description: string;
        }> = [];

        if (isBank) {
          const creditSourceLine = (amt: Decimal, desc: string, outletTag?: number | null) => ({
            glAccountId: resolvedFromBank?.glAccountId ?? null,
            mappingKey: GL_MAPPING_KEYS.DEPOSIT_CONTROL_CLEARING,
            currencyCode: cur.code,
            creditAmount: amt,
            outletId: outletTag ?? scope.outletId,
            bankAccountId: resolvedFromBank?.id ?? null,
            description: desc,
          });

          if (useOutletWiseBank && linkedDeposits.length > 0) {
            const outletBanksList =
              typeof tx.bankAccount?.findMany === 'function'
                ? await tx.bankAccount.findMany({
                  where: { isActive: true, outletId: { not: null } },
                  include: { glAccount: true, outlet: true },
                  orderBy: { id: 'asc' },
                })
                : [];
            const bankByOutletId = new Map<number, (typeof outletBanksList)[number]>();
            for (const ob of outletBanksList) {
              if (ob.outletId && !bankByOutletId.has(ob.outletId)) {
                bankByOutletId.set(ob.outletId, ob);
              }
            }

            const groupedByOutlet = new Map<
              number,
              { outletId: number; outletName: string; amount: Decimal; docs: string[] }
            >();
            for (const ld of linkedDeposits) {
              const remainingBefore = remainingByDepositId.get(ld.id) ?? toDecimal(ld.totalBaseAmount);
              const setAmt = settledMap.has(ld.id) ? settledMap.get(ld.id)! : remainingBefore;
              if (setAmt.lte(0)) continue;
              const srcOutId = ld.fromOutletId ?? ld.outletId;
              const srcOutName =
                (ld as { fromOutlet?: { name: string } | null }).fromOutlet?.name ||
                (ld as { outlet?: { name: string } | null }).outlet?.name ||
                `Outlet #${srcOutId}`;
              const bucket = groupedByOutlet.get(srcOutId) || {
                outletId: srcOutId,
                outletName: srcOutName,
                amount: new Decimal(0),
                docs: [],
              };
              bucket.amount = roundMoney(bucket.amount.plus(setAmt));
              bucket.docs.push(ld.docNo);
              groupedByOutlet.set(srcOutId, bucket);
            }

            for (const grp of groupedByOutlet.values()) {
              const targetBank = bankByOutletId.get(grp.outletId) || resolvedToBank || null;
              if (resolvedFromBank && targetBank && targetBank.id === resolvedFromBank.id) {
                throw new BadRequestException(
                  `Outlet "${grp.outletName}" resolves to the same Bank Account ("${targetBank.name}") as From Bank.`,
                );
              }
              glLines.push({
                glAccountId: targetBank?.glAccountId ?? null,
                mappingKey: GL_MAPPING_KEYS.BANK_MAIN_ACCOUNT,
                currencyCode: cur.code,
                debitAmount: grp.amount,
                outletId: grp.outletId,
                bankAccountId: targetBank?.id ?? null,
                description: `Outlet Bank Settlement → ${targetBank?.name || depositAccountName} (${grp.outletName}: ${grp.docs.join(', ')}, Ref: ${bankRefNo})`,
              });
              glLines.push(
                creditSourceLine(
                  grp.amount,
                  resolvedFromBank
                    ? `Bank Transfer Out from ${resolvedFromBank.name} for ${grp.outletName} (${bankDep.docNo})`
                    : `Clear Deposit Control for ${grp.outletName} Bank Settlement (${bankDep.docNo})`,
                  grp.outletId,
                ),
              );
            }
          } else {
            glLines = [
              {
                glAccountId: resolvedToBank?.glAccountId ?? null,
                mappingKey: GL_MAPPING_KEYS.BANK_MAIN_ACCOUNT,
                currencyCode: cur.code,
                debitAmount: totalAmount,
                outletId: resolvedToBank?.outletId ?? scope.outletId,
                bankAccountId: resolvedToBank?.id ?? dto.bankAccountId ?? null,
                description: `Bank Deposit to ${depositAccountName} (Ref: ${bankRefNo})`,
              },
              creditSourceLine(
                totalAmount,
                resolvedFromBank
                  ? `Bank Settlement Transfer Out from ${resolvedFromBank.name} (${bankDep.docNo})`
                  : `Clear Deposit Control for Bank Settlement ${bankDep.docNo}`,
                scope.outletId,
              ),
            ];
          }
        } else {
          glLines = [
            {
              mappingKey: GL_MAPPING_KEYS.NEXT_DAY_VAULT_FLOAT,
              currencyCode: cur.code,
              debitAmount: totalAmount,
              description: `Carry Forward Next Day Opening Vault (${bankDep.docNo})`,
            },
            {
              glAccountId: carryCashierGlId ?? undefined,
              mappingKey: GL_MAPPING_KEYS.ASSISTANT_CASHIER_CASH,
              currencyCode: cur.code,
              creditAmount: totalAmount,
              description: `Outlet Cash Carried Forward (${bankDep.docNo})`,
            },
          ];
        }

        const postedJe = await this.glAccounting.postJournalEntry({
          postingDate: bankDep.depositDate,
          companyId: scope.companyId,
          branchId: scope.branchId,
          outletId: scope.outletId,
          sourceEntityType: 'outlet_bank_deposit',
          sourceEntityId: bankDep.id,
          sourceDocNo: bankDep.docNo,
          memo: `${status} ${bankDep.docNo} (${fromBankAccountName ? `${fromBankAccountName} → ` : ''}${depositAccountName})`,
          userId: user.id,
          enforceCashGlBalance: !isBank,
          lines: glLines,
          tx,
        });
        if (postedJe?.lines?.length) {
          await tx.outletBankDeposit.update({
            where: { id: bankDep.id },
            data: {
              glAccounting: postedJe.lines.map((l) => ({
                account: l.account,
                code: l.code,
                type: l.type,
                amount: l.amount,
                currency: l.currency,
                entryNo: postedJe.entry.entryNo,
              })) as Prisma.InputJsonValue,
            },
          });
        }
      }

      if (!isDraft && !bankDepTriggeredApproval && isBank && scope.outletId) {
        const brecSuffix = crypto.randomBytes(3).toString('hex').toUpperCase();
        const brec = await tx.bankReconciliation.create({
          data: {
            docCode: `BREC-${new Date().getUTCFullYear()}-${brecSuffix}`,
            companyId: scope.companyId,
            branchId: scope.branchId,
            outletId: scope.outletId,
            bankDepositId: bankDep.id,
            depositBankRefNo: bankDep.depositBankRefNo,
            depositDate: bankDep.depositDate,
            settledAmount: bankDep.settledAmount,
            currencyId: cur.id,
            depositBankName: depositAccountName,
            statementAmount: toPrismaDecimal(0),
            variance: toPrismaDecimal(totalAmount.negated()),
            status: 'Pending Statement Match',
            matchingMethod: 'Awaiting Bank Statement',
            createUserId: user.id,
            updateUserId: user.id,
          },
        });
        if (this.changeLogService) {
          await this.changeLogService.logCreate({
            tableName: 'BankReconciliation',
            recordId: brec.id,
            recordCode: brec.docCode,
            newValues: brec,
            actor: user,
            tx,
          });
        }
      }

      await this.auditService.log({
        entityType: 'outlet_bank_deposit',
        entityId: bankDep.id,
        docNo: bankDep.docNo,
        action: isDraft ? 'SAVE_DRAFT' : isBank ? 'BANK_DEPOSIT' : 'CARRY_FORWARD',
        step: `${isDraft ? 'Saved Draft' : 'Posted'} ${status} (${cur.code} ${toNumber(totalAmount)})`,
        toStatus: bankDepTriggeredApproval ? 'Pending Approval' : status,
        performedById: user.id,
        performedByName: user.fullName,
        tx,
      });

      return bankDep.id;
    });

    const list = await this.listBankDeposits(user);
    return list.find((d) => d.id === createdId);
  }

  // ============================================================================
  // TAB 9: BANK RECONCILIATION
  // ============================================================================

  async listBankReconciliations(
    user: AuthenticatedUser,
    query?: { companyId?: number; outletId?: string; status?: string; search?: string },
  ) {
    const scope = await getEffectiveScope(this.prisma, user);
    const where: Prisma.BankReconciliationWhereInput = {};
    applyEntityScopeToWhere(
      where as Record<string, unknown>,
      scope,
      { companyId: query?.companyId, outletId: query?.outletId },
      { includeBranch: true, includeOutlet: true },
    );
    if (query?.status && query.status !== 'all') {
      where.status = { equals: query.status, mode: 'insensitive' };
    }
    if (query?.search) {
      where.OR = [
        { docCode: { contains: query.search, mode: 'insensitive' } },
        { depositBankRefNo: { contains: query.search, mode: 'insensitive' } },
        { statementRef: { contains: query.search, mode: 'insensitive' } },
      ];
    }

    const rows = await this.prisma.bankReconciliation.findMany({
      where,
      include: { outlet: true, branch: true, currency: true },
      orderBy: [{ depositDate: 'desc' }, { id: 'desc' }],
    });

    const approvalMap = await resolveApprovalStatusMap(
      this.prisma,
      'bank_reconciliation',
      rows.map((r) => r.id),
    );

    return rows.map((r) => {
      const meta = approvalMap.get(r.id);
      return {
        id: r.id,
        docCode: r.docCode,
        outlet: r.outlet.name,
        branch: r.branch.name,
        depositBankRefNo: r.depositBankRefNo,
        date: formatIsoDate(r.depositDate),
        settledAmount: toNumber(r.settledAmount),
        currency: r.currency.code,
        depositBank: r.depositBankName,
        statementDate: formatIsoDate(r.statementDate),
        statementRef: r.statementRef || '-',
        statementAmount: toNumber(r.statementAmount),
        variance: toNumber(r.variance),
        status: r.status,
        approvalStatus: meta?.approvalStatus || 'Approved',
        approvalInstanceId: meta?.approvalInstanceId ?? null,
        approvalStageName: meta?.approvalStageName ?? null,
        method: r.matchingMethod,
      };
    });
  }

  async importBankStatements(user: AuthenticatedUser, dto: ImportBankStatementDto) {
    const scope = await getEffectiveScope(this.prisma, user);
    let matchedCount = 0;
    let varianceCount = 0;

    await this.prisma.$transaction(async (tx) => {
      for (const row of dto.rows) {
        const existing = await tx.bankReconciliation.findFirst({
          where: {
            depositBankRefNo: row.depositBankRefNo.trim(),
            ...(!scope.unrestricted
              ? { companyId: { in: scope.companyIds }, outletId: { in: scope.outletIds } }
              : {}),
          },
        });
        if (!existing) continue;

        const stmtAmt = toDecimal(row.statementAmount);
        const variance = roundMoney(stmtAmt.minus(toDecimal(existing.settledAmount)));
        const isMatched = variance.abs().lt(0.01);

        const nextBrec = await tx.bankReconciliation.update({
          where: { id: existing.id },
          data: {
            statementDate: parseDateOnly(row.statementDate),
            statementRef: row.statementRef.trim(),
            statementAmount: toPrismaDecimal(stmtAmt),
            variance: toPrismaDecimal(variance),
            status: isMatched ? 'Auto-Matched & Cleared' : 'Variance Flagged',
            matchingMethod: 'Statement Import Auto-Match',
            reconciledById: user.id,
            updateUserId: user.id,
          },
        });
        if (this.changeLogService) {
          await this.changeLogService.logUpdate({
            tableName: 'BankReconciliation',
            recordId: existing.id,
            recordCode: existing.docCode,
            oldValues: existing,
            newValues: nextBrec,
            actor: user,
            tx,
          });
        }

        if (isMatched) matchedCount += 1;
        else varianceCount += 1;
      }

      await this.auditService.log({
        entityType: 'bank_reconciliation',
        entityId: 0,
        action: 'IMPORT_STATEMENT',
        step: `Imported ${dto.rows.length} bank statement rows (${matchedCount} matched, ${varianceCount} variances)`,
        performedById: user.id,
        performedByName: user.fullName,
        tx,
      });
    });

    return {
      processed: dto.rows.length,
      matchedCount,
      varianceCount,
      items: await this.listBankReconciliations(user),
    };
  }

  // ============================================================================
  // CASHIER PAYOUT ADVANCE & SETTLEMENT — REIMBURSEMENT PROCESS
  // ============================================================================

  private async resolveSettlementReimbursableDetails(s: {
    baseCurrencyCode: string;
    totalTransferBase: DecimalInput;
    lines: Array<{
      currency: { code: string };
      transferAmount: DecimalInput;
      baseTransferAmt: DecimalInput;
      cashOut: DecimalInput;
      closingBalance: DecimalInput;
    }>;
  }) {
    const baseCode = s.baseCurrencyCode || 'USD';
    const transferLines = s.lines.filter((l) => toDecimal(l.transferAmount).gt(0));
    if (transferLines.length === 1) {
      const l = transferLines[0];
      const amtDec = toDecimal(l.transferAmount);
      const rawBase = toDecimal(l.baseTransferAmt);
      const baseDec = rawBase.gt(0)
        ? rawBase
        : (await this.fxResolver.convertToBase(amtDec, l.currency.code)).baseAmount;
      return {
        currencyCode: l.currency.code,
        amount: roundMoney(amtDec),
        baseAmount: roundMoney(baseDec),
        currencyBreakdown: `${l.currency.code} ${toNumber(amtDec)}`,
      };
    }
    if (transferLines.length > 1 || toDecimal(s.totalTransferBase).gt(0)) {
      let totalBase = toDecimal(s.totalTransferBase);
      if (totalBase.lte(0) && transferLines.length > 0) {
        totalBase = new Decimal(0);
        for (const l of transferLines) {
          const rawBase = toDecimal(l.baseTransferAmt);
          const lineBase = rawBase.gt(0)
            ? rawBase
            : (await this.fxResolver.convertToBase(toDecimal(l.transferAmount), l.currency.code)).baseAmount;
          totalBase = totalBase.plus(lineBase);
        }
      }
      const breakdown = transferLines
        .map((l) => `${l.currency.code} ${toNumber(l.transferAmount)}`)
        .join(' + ');
      return {
        currencyCode: baseCode,
        amount: roundMoney(totalBase),
        baseAmount: roundMoney(totalBase),
        currencyBreakdown: breakdown || `${baseCode} ${toNumber(totalBase)}`,
      };
    }

    // Fallback: if transferAmount is 0, reimburse Cash Out lines (or Closing Balance if Cash Out is 0)
    const cashOutLines = s.lines.filter((l) => toDecimal(l.cashOut).gt(0));
    if (cashOutLines.length === 1) {
      const l = cashOutLines[0];
      const { baseAmount } = await this.fxResolver.convertToBase(toDecimal(l.cashOut), l.currency.code);
      return {
        currencyCode: l.currency.code,
        amount: roundMoney(toDecimal(l.cashOut)),
        baseAmount: roundMoney(baseAmount),
        currencyBreakdown: `${l.currency.code} ${toNumber(l.cashOut)}`,
      };
    }
    if (cashOutLines.length > 1) {
      let totalBase = new Decimal(0);
      for (const l of cashOutLines) {
        const { baseAmount } = await this.fxResolver.convertToBase(toDecimal(l.cashOut), l.currency.code);
        totalBase = totalBase.plus(baseAmount);
      }
      return {
        currencyCode: baseCode,
        amount: roundMoney(totalBase),
        baseAmount: roundMoney(totalBase),
        currencyBreakdown: cashOutLines.map((l) => `${l.currency.code} ${toNumber(l.cashOut)}`).join(' + '),
      };
    }

    const closingLines = s.lines.filter((l) => toDecimal(l.closingBalance).gt(0));
    if (closingLines.length === 1) {
      const l = closingLines[0];
      const { baseAmount } = await this.fxResolver.convertToBase(toDecimal(l.closingBalance), l.currency.code);
      return {
        currencyCode: l.currency.code,
        amount: roundMoney(toDecimal(l.closingBalance)),
        baseAmount: roundMoney(baseAmount),
        currencyBreakdown: `${l.currency.code} ${toNumber(l.closingBalance)}`,
      };
    }
    let totalClosingBase = new Decimal(0);
    for (const l of closingLines) {
      const { baseAmount } = await this.fxResolver.convertToBase(toDecimal(l.closingBalance), l.currency.code);
      totalClosingBase = totalClosingBase.plus(baseAmount);
    }
    return {
      currencyCode: baseCode,
      amount: roundMoney(totalClosingBase),
      baseAmount: roundMoney(totalClosingBase),
      currencyBreakdown: closingLines.map((l) => `${l.currency.code} ${toNumber(l.closingBalance)}`).join(' + '),
    };
  }

  async listPendingPayoutsForReimbursement(
    user: AuthenticatedUser,
    query?: { fromDate?: string; toDate?: string; companyId?: number; reimbursementType?: string },
  ) {
    const scope = await getEffectiveScope(this.prisma, user);
    const dateFilter: Prisma.DateTimeFilter = {};
    if (query?.fromDate) dateFilter.gte = parseDateOnly(query.fromDate);
    if (query?.toDate) dateFilter.lte = parseDateOnly(query.toDate);
    const hasDate = Boolean(query?.fromDate || query?.toDate);

    // Sum active (non-Draft/Rejected/Cancelled) partial or full reimbursement amounts per source payment
    const reimbursedPaymentItems = await this.prisma.cashierPayoutReimbursementItem.findMany({
      where: {
        sourceTable: { in: ['cashier_payment', 'main_cashier_payment', 'float_reimbursement'] },
        reimbursement: {
          status: { notIn: ['Draft', 'Rejected', 'Cancelled'] },
        },
      },
      select: { sourceTable: true, sourcePaymentId: true, settleAmount: true },
    });
    const reimbursedMap = new Map<string, Decimal>();
    for (const ri of reimbursedPaymentItems) {
      const k = `${ri.sourceTable}:${ri.sourcePaymentId}`;
      const prev = reimbursedMap.get(k) || new Decimal(0);
      reimbursedMap.set(k, prev.plus(toDecimal(ri.settleAmount || 0)));
    }

    const cpWhere: Prisma.CashierPaymentWhereInput = {
      isReimbursed: false,
      approvalStatus: { notIn: ['Rejected', 'Cancelled', 'Reimbursed'] },
      ...(hasDate ? { paymentDate: dateFilter } : {}),
    };
    const mpWhere: Prisma.MainCashierPaymentWhereInput = {
      isReimbursed: false,
      approvalStatus: { notIn: ['Rejected', 'Cancelled', 'Reimbursed'] },
      ...(hasDate ? { paymentDate: dateFilter } : {}),
    };
    const frWhere: Prisma.FloatReimbursementWhereInput = {
      reimbursementType: { equals: 'Direct Petty Cash', mode: 'insensitive' },
      isPayoutReimbursed: false,
      status: { notIn: ['Draft', 'Rejected', 'Cancelled'] },
      ...(hasDate ? { docDate: dateFilter } : {}),
    };

    applyEntityScopeToWhere(
      cpWhere as Record<string, unknown>,
      scope,
      { companyId: query?.companyId },
      { includeOutlet: true },
    );
    applyEntityScopeToWhere(
      mpWhere as Record<string, unknown>,
      scope,
      { companyId: query?.companyId },
      { includeOutlet: true },
    );
    applyEntityScopeToWhere(
      frWhere as Record<string, unknown>,
      scope,
      { companyId: query?.companyId },
      { includeBranch: true, includeOutlet: true, allowNullOutlet: true },
    );

    const [cpRows, mpRows, frRows] = await Promise.all([
      this.prisma.cashierPayment.findMany({
        where: cpWhere,
        include: { currency: true, company: true, branch: true },
        orderBy: [{ paymentDate: 'desc' }, { id: 'desc' }],
      }),
      this.prisma.mainCashierPayment.findMany({
        where: mpWhere,
        include: { currency: true, company: true, branch: true },
        orderBy: [{ paymentDate: 'desc' }, { id: 'desc' }],
      }),
      typeof this.prisma.floatReimbursement?.findMany === 'function'
        ? this.prisma.floatReimbursement.findMany({
            where: frWhere,
            include: {
              company: true,
              branch: true,
              bankAccount: true,
              vouchers: { select: { id: true, voucherNo: true } },
            },
            orderBy: [{ docDate: 'desc' }, { id: 'desc' }],
          })
        : Promise.resolve([]),
    ]);

    const mapPendingPayment = (
      sourceTable: 'cashier_payment' | 'main_cashier_payment',
      p: (typeof cpRows)[number] | (typeof mpRows)[number],
    ) => {
      const originalAmt = toDecimal(p.amount);
      const fromItems = reimbursedMap.get(`${sourceTable}:${p.id}`) || new Decimal(0);
      const previouslyReimbursed = roundMoney(
        Decimal.max(fromItems, toDecimal(p.reimbursedAmount || 0)),
      );
      const remainingBalance = roundMoney(originalAmt.minus(previouslyReimbursed));
      if (remainingBalance.lte(0.009)) return null;
      const ratio = originalAmt.gt(0) ? remainingBalance.div(originalAmt) : new Decimal(1);
      const remainingBase = roundMoney(toDecimal(p.baseAmount).times(ratio));
      const isMain = sourceTable === 'main_cashier_payment';
      return {
        key: `${sourceTable}:${p.id}`,
        sourceTable,
        sourcePaymentId: p.id,
        documentType: isMain ? 'Main Cashier Payment' : 'Cashier Payment',
        cashierName: isMain ? p.requesterName : (p.cashierName || p.requesterName),
        cashierLevel: p.cashierLevel || (isMain ? 'Main Cashier' : 'Assistant Cashier'),
        cashierAccount: p.floatAccountName || (isMain ? 'Main Cash Control Account' : 'Cash Control Account'),
        currencyCode: p.currency.code,
        currencyBreakdown: `${p.currency.code} ${toNumber(remainingBalance)}`,
        paymentDocNo: p.paymentVoucherNo || p.docNo,
        docNo: p.docNo,
        docDate: formatIsoDate(p.docDate),
        paymentDate: formatIsoDate(p.paymentDate),
        cashAdvanceType: p.cashAdvanceType,
        status: previouslyReimbursed.gt(0) ? 'Partially Reimbursed' : p.approvalStatus,
        vendor: p.vendorName || '',
        department: p.departmentName || '',
        amount: toNumber(originalAmt),
        originalAmount: toNumber(originalAmt),
        previouslyReimbursed: toNumber(previouslyReimbursed),
        remainingBalance: toNumber(remainingBalance),
        baseAmount: toNumber(remainingBase),
        settleAmount: toNumber(remainingBalance),
        remark: p.narration || '',
        companyId: p.companyId,
        branchId: p.branchId,
      };
    };

    const floatItems = frRows
      .map((fr) => {
        const originalAmt = toDecimal(fr.reimburseAmount);
        const fromItems = reimbursedMap.get(`float_reimbursement:${fr.id}`) || new Decimal(0);
        const previouslyReimbursed = roundMoney(
          Decimal.max(fromItems, toDecimal(fr.reimbursedAmount || 0)),
        );
        const remainingBalance = roundMoney(originalAmt.minus(previouslyReimbursed));
        if (remainingBalance.lte(0.009)) return null;
        const currCode = fr.baseCurrencyCode || 'MVR';
        return {
          key: `float_reimbursement:${fr.id}`,
          sourceTable: 'float_reimbursement' as const,
          sourcePaymentId: fr.id,
          documentType: 'Float Reimbursement',
          cashierName: fr.floatAccountName,
          cashierLevel: 'Float Account',
          cashierAccount: fr.bankAccount?.name || fr.floatAccountName || 'Main Bank / Float',
          currencyCode: currCode,
          currencyBreakdown: `${currCode} ${toNumber(remainingBalance)}`,
          paymentDocNo: fr.docNo,
          docNo: fr.docNo,
          docDate: formatIsoDate(fr.docDate),
          paymentDate: formatIsoDate(fr.docDate),
          cashAdvanceType: fr.reimbursementType || 'Direct Petty Cash',
          status: previouslyReimbursed.gt(0) ? 'Partially Reimbursed' : fr.status,
          vendor: fr.vouchers?.length ? `${fr.vouchers.length} bill(s)` : '',
          department: 'Petty Cash',
          amount: toNumber(originalAmt),
          originalAmount: toNumber(originalAmt),
          previouslyReimbursed: toNumber(previouslyReimbursed),
          remainingBalance: toNumber(remainingBalance),
          baseAmount: toNumber(remainingBalance),
          settleAmount: toNumber(remainingBalance),
          remark: fr.narration || '',
          companyId: fr.companyId,
          branchId: fr.branchId,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    const items = [
      ...cpRows.map((p) => mapPendingPayment('cashier_payment', p)),
      ...mpRows.map((p) => mapPendingPayment('main_cashier_payment', p)),
      ...floatItems,
    ].filter((x): x is NonNullable<typeof x> => x !== null);

    items.sort((a, b) => String(b.paymentDate || '').localeCompare(String(a.paymentDate || '')));
    return items;
  }

  async listPayoutReimbursements(
    user: AuthenticatedUser,
    query?: { companyId?: number; search?: string },
  ) {
    const scope = await getEffectiveScope(this.prisma, user);
    const where: Prisma.CashierPayoutReimbursementWhereInput = {};
    applyEntityScopeToWhere(
      where as Record<string, unknown>,
      scope,
      { companyId: query?.companyId },
      { includeBranch: true, includeOutlet: false },
    );
    if (query?.search) {
      where.OR = [
        { docNo: { contains: query.search, mode: 'insensitive' } },
        { referenceNo: { contains: query.search, mode: 'insensitive' } },
        { bankAccountName: { contains: query.search, mode: 'insensitive' } },
        { remark: { contains: query.search, mode: 'insensitive' } },
      ];
    }

    const rows = await this.prisma.cashierPayoutReimbursement.findMany({
      where,
      include: { company: true, toCompany: true, branch: true, glAccount: true, items: true },
      orderBy: [{ docDate: 'desc' }, { id: 'desc' }],
    });

    const approvalMap = await resolveApprovalStatusMap(
      this.prisma,
      'payout_reimbursement',
      rows.map((r) => r.id),
    );

    return rows.map((r) => {
      const meta = approvalMap.get(r.id);
      return {
        id: r.id,
        docNo: r.docNo,
        docDate: formatIsoDate(r.docDate),
        fromDate: formatIsoDate(r.fromDate),
        toDate: formatIsoDate(r.toDate),
        companyId: r.companyId,
        company: r.company.name,
        toCompanyId: r.toCompanyId ?? null,
        toCompany: r.toCompany?.name || null,
        branchId: r.branchId,
        branch: r.branch.name,
        referenceNo: r.referenceNo || '',
        referenceDate: r.referenceDate ? formatIsoDate(r.referenceDate) : null,
        bankAccountId: r.bankAccountId,
        glAccountId: r.glAccountId ?? null,
        glAccountCode: r.glAccount?.code || null,
        glAccountName: r.glAccount?.name || null,
        bankAccountName: r.bankAccountName,
        reimbursementType: r.reimbursementType || 'Direct',
        baseCurrency: r.baseCurrencyCode,
        totalAmount: toNumber(r.totalAmount),
        totalSettledAmount: toNumber(r.totalSettledAmount),
        status: r.status,
        approvalStatus: meta?.approvalStatus || 'Approved',
        approvalInstanceId: meta?.approvalInstanceId ?? null,
        approvalStageName: meta?.approvalStageName ?? null,
        isReconciled: r.isReconciled,
        remark: r.remark || '',
        items: r.items.map((i) => ({
          id: i.id,
          sourceTable: i.sourceTable,
          sourcePaymentId: i.sourcePaymentId,
          documentType:
            i.sourceTable === 'cashier_settlement'
              ? 'Cashier Settlement'
              : i.sourceTable === 'main_cashier_settlement'
                ? 'Main Cashier Settlement'
                : i.sourceTable === 'main_cashier_payment'
                  ? 'Main Cashier Payment'
                  : i.sourceTable === 'float_reimbursement'
                    ? 'Float Reimbursement'
                    : 'Cashier Payment',
          cashierName: i.cashierName,
          cashierAccount: i.cashierAccount,
          currencyCode: i.currencyCode,
          paymentDocNo: i.paymentDocNo,
          paymentDate: formatIsoDate(i.paymentDate),
          cashAdvanceType: i.cashAdvanceType,
          amount: toNumber(i.amount),
          settleAmount: toNumber(i.settleAmount),
          remark: i.remark || '',
        })),
      };
    });
  }

  async createPayoutReimbursement(
    user: AuthenticatedUser,
    dto: CreatePayoutReimbursementDto,
  ) {
    if (!dto.items || dto.items.length === 0) {
      throw new BadRequestException('Select at least one pending document to reimburse.');
    }

    const scope = await this.resolveScopeWithFallback(user, {
      companyId: dto.companyId,
      branchId: dto.branchId,
    });
    const baseInfo = await this.fxResolver.getSystemBaseCurrency();

    const createdId = await this.prisma.$transaction(async (tx) => {
      const getPreviouslyReimbursed = async (
        sourceTable: string,
        sourcePaymentId: number,
        recordedAmount?: Decimal | number | null,
      ) => {
        if (typeof tx.cashierPayoutReimbursementItem?.findMany === 'function') {
          const priorRows = await tx.cashierPayoutReimbursementItem.findMany({
            where: {
              sourceTable,
              sourcePaymentId,
              reimbursement: {
                status: { notIn: ['Draft', 'Rejected', 'Cancelled'] },
              },
            },
            select: { settleAmount: true },
          });
          const summed = priorRows.reduce(
            (acc, r) => acc.plus(toDecimal(r.settleAmount || 0)),
            new Decimal(0),
          );
          return roundMoney(Decimal.max(summed, toDecimal(recordedAmount || 0)));
        }
        return roundMoney(toDecimal(recordedAmount || 0));
      };

      const preparedItems: Array<{
        sourceTable:
        | 'cashier_settlement'
        | 'main_cashier_settlement'
        | 'cashier_payment'
        | 'main_cashier_payment'
        | 'float_reimbursement';
        sourcePaymentId: number;
        cashierName: string;
        cashierAccount: string;
        currencyCode: string;
        paymentDocNo: string;
        paymentDate: Date;
        cashAdvanceType: string;
        amount: Decimal;
        previouslyReimbursed: Decimal;
        settleAmount: Decimal;
        settleBaseAmount: Decimal;
        amountBaseAmount: Decimal;
        floatAccountId: number | null;
        bankAccountId?: number | null;
        targetOutletGlAccountId?: number | null;
        cashierGlAccountId?: number | null;
        sourceCreditGlAccountId?: number | null;
        remark: string;
      }> = [];

      let totalAmountBase = new Decimal(0);
      let totalSettledBase = new Decimal(0);
      const seenKeys = new Set<string>();

      for (const item of dto.items) {
        const dedupKey = `${item.sourceTable}:${item.sourcePaymentId}`;
        if (seenKeys.has(dedupKey)) {
          throw new BadRequestException(
            `Duplicate reimbursement document (${dedupKey}) included more than once in request.`,
          );
        }
        seenKeys.add(dedupKey);

        if (item.sourceTable === 'cashier_settlement') {
          const s = await tx.cashierSettlement.findUnique({
            where: { id: item.sourcePaymentId },
            include: { lines: { include: { currency: true } } },
          });
          if (!s) {
            throw new NotFoundException(`Cashier Settlement #${item.sourcePaymentId} not found.`);
          }
          if (s.status === 'Rejected' || s.status === 'Cancelled') {
            throw new BadRequestException(`Cashier Settlement ${s.docNo} is ${s.status} and cannot be reimbursed.`);
          }
          await assertEntityScope(this.prisma, user, s);
          const details = await this.resolveSettlementReimbursableDetails(s);
          const prevReimb = await getPreviouslyReimbursed('cashier_settlement', s.id, 0);
          const remaining = roundMoney(details.amount.minus(prevReimb));
          if (remaining.lte(0.009)) {
            throw new BadRequestException(
              `Cashier Settlement ${s.docNo} has already been fully reimbursed and cannot be selected again.`,
            );
          }
          const settleDec = toDecimal(item.settleAmount);
          if (settleDec.gt(remaining.plus(0.009))) {
            throw new BadRequestException(
              `Settle amount (${toNumber(settleDec)} ${details.currencyCode}) exceeds Cashier Settlement ${s.docNo} remaining balance (${toNumber(remaining)} ${details.currencyCode}).`,
            );
          }
          const { baseAmount: settleBase } = await this.fxResolver.convertToBase(settleDec, details.currencyCode);
          const { baseAmount: remBase } = await this.fxResolver.convertToBase(remaining, details.currencyCode);
          totalAmountBase = totalAmountBase.plus(remBase);
          totalSettledBase = totalSettledBase.plus(settleBase);

          preparedItems.push({
            sourceTable: 'cashier_settlement',
            sourcePaymentId: s.id,
            cashierName: s.fromCashierName,
            cashierAccount: s.floatAccountName || `To: ${s.toCashierName}`,
            currencyCode: details.currencyCode,
            paymentDocNo: s.docNo,
            paymentDate: s.docDate,
            cashAdvanceType: 'Cashier Settlement',
            amount: details.amount,
            previouslyReimbursed: prevReimb,
            settleAmount: settleDec,
            settleBaseAmount: settleBase,
            amountBaseAmount: remBase,
            floatAccountId: null,
            remark: item.remark || s.narration || '',
          });
        } else if (item.sourceTable === 'main_cashier_settlement') {
          const ms = await tx.mainCashierSettlement.findUnique({
            where: { id: item.sourcePaymentId },
            include: { lines: { include: { currency: true } } },
          });
          if (!ms) {
            throw new NotFoundException(`Main Cashier Settlement #${item.sourcePaymentId} not found.`);
          }
          if (ms.status === 'Rejected' || ms.status === 'Cancelled') {
            throw new BadRequestException(`Main Cashier Settlement ${ms.docNo} is ${ms.status} and cannot be reimbursed.`);
          }
          await assertEntityScope(this.prisma, user, ms);
          const details = await this.resolveSettlementReimbursableDetails(ms);
          const prevReimb = await getPreviouslyReimbursed('main_cashier_settlement', ms.id, 0);
          const remaining = roundMoney(details.amount.minus(prevReimb));
          if (remaining.lte(0.009)) {
            throw new BadRequestException(
              `Main Cashier Settlement ${ms.docNo} has already been fully reimbursed and cannot be selected again.`,
            );
          }
          const settleDec = toDecimal(item.settleAmount);
          if (settleDec.gt(remaining.plus(0.009))) {
            throw new BadRequestException(
              `Settle amount (${toNumber(settleDec)} ${details.currencyCode}) exceeds Main Cashier Settlement ${ms.docNo} remaining balance (${toNumber(remaining)} ${details.currencyCode}).`,
            );
          }
          const { baseAmount: settleBase } = await this.fxResolver.convertToBase(settleDec, details.currencyCode);
          const { baseAmount: remBase } = await this.fxResolver.convertToBase(remaining, details.currencyCode);
          totalAmountBase = totalAmountBase.plus(remBase);
          totalSettledBase = totalSettledBase.plus(settleBase);

          preparedItems.push({
            sourceTable: 'main_cashier_settlement',
            sourcePaymentId: ms.id,
            cashierName: ms.fromCashierName,
            cashierAccount: ms.toBankName || 'Main Bank Account',
            currencyCode: details.currencyCode,
            paymentDocNo: ms.docNo,
            paymentDate: ms.docDate,
            cashAdvanceType: 'Main Cashier Settlement',
            amount: details.amount,
            previouslyReimbursed: prevReimb,
            settleAmount: settleDec,
            settleBaseAmount: settleBase,
            amountBaseAmount: remBase,
            floatAccountId: null,
            remark: item.remark || ms.narration || '',
          });
        } else if (item.sourceTable === 'cashier_payment') {
          const p = await tx.cashierPayment.findUnique({
            where: { id: item.sourcePaymentId },
            include: { currency: true },
          });
          if (!p) {
            throw new NotFoundException(`Cashier Payment #${item.sourcePaymentId} not found.`);
          }
          if (p.isReimbursed) {
            throw new BadRequestException(
              `Cashier Payment ${p.paymentVoucherNo} has already been fully reimbursed and cannot be selected again.`,
            );
          }
          const originalAmt = toDecimal(p.amount);
          const prevReimb = await getPreviouslyReimbursed('cashier_payment', p.id, p.reimbursedAmount);
          const remaining = roundMoney(originalAmt.minus(prevReimb));
          if (remaining.lte(0.009)) {
            throw new BadRequestException(
              `Cashier Payment ${p.paymentVoucherNo} has already been fully reimbursed and cannot be selected again.`,
            );
          }
          const settleDec = toDecimal(item.settleAmount);
          if (settleDec.gt(remaining.plus(0.009))) {
            throw new BadRequestException(
              `Settle amount (${toNumber(settleDec)} ${p.currency.code}) exceeds Cashier Payment ${p.paymentVoucherNo} remaining balance (${toNumber(remaining)} ${p.currency.code}).`,
            );
          }
          const { baseAmount: settleBase } = await this.fxResolver.convertToBase(settleDec, p.currency.code);
          const { baseAmount: remBase } = await this.fxResolver.convertToBase(remaining, p.currency.code);
          totalAmountBase = totalAmountBase.plus(remBase);
          totalSettledBase = totalSettledBase.plus(settleBase);

          const [payTargetOutletGlId, payCashierGlId] = await Promise.all([
            this.resolveOutletGlAccountId(tx, p.toOutletId, p.outletId),
            this.resolveEmployeeGlAccountId(tx, p.cashierId),
          ]);
          preparedItems.push({
            sourceTable: 'cashier_payment',
            sourcePaymentId: p.id,
            cashierName: p.cashierName || p.requesterName,
            cashierAccount: p.floatAccountName || 'Cash Control Account',
            currencyCode: p.currency.code,
            paymentDocNo: p.paymentVoucherNo || p.docNo,
            paymentDate: p.paymentDate,
            cashAdvanceType: p.cashAdvanceType,
            amount: originalAmt,
            previouslyReimbursed: prevReimb,
            settleAmount: settleDec,
            settleBaseAmount: settleBase,
            amountBaseAmount: remBase,
            floatAccountId: p.floatAccountId,
            targetOutletGlAccountId: payTargetOutletGlId,
            cashierGlAccountId: payCashierGlId,
            remark: item.remark || p.narration || '',
          });
        } else if (item.sourceTable === 'float_reimbursement') {
          const fr = await tx.floatReimbursement.findUnique({
            where: { id: item.sourcePaymentId },
            include: { bankAccount: true, floatAccount: true },
          });
          if (!fr) {
            throw new NotFoundException(`Float Reimbursement #${item.sourcePaymentId} not found.`);
          }
          if (fr.reimbursementType !== 'Direct Petty Cash') {
            throw new BadRequestException(
              `Float Reimbursement ${fr.docNo} is "${fr.reimbursementType}". Only "Direct Petty Cash" Float Reimbursements can be settled here.`,
            );
          }
          if (fr.status === 'Draft' || fr.status === 'Rejected' || fr.status === 'Cancelled') {
            throw new BadRequestException(
              `Float Reimbursement ${fr.docNo} is "${fr.status}" and cannot be reimbursed.`,
            );
          }
          if (fr.isPayoutReimbursed) {
            throw new BadRequestException(
              `Float Reimbursement ${fr.docNo} has already been fully reimbursed and cannot be selected again.`,
            );
          }
          await assertEntityScope(this.prisma, user, fr);
          const originalAmt = toDecimal(fr.reimburseAmount);
          const prevReimb = await getPreviouslyReimbursed(
            'float_reimbursement',
            fr.id,
            fr.reimbursedAmount,
          );
          const remaining = roundMoney(originalAmt.minus(prevReimb));
          if (remaining.lte(0.009)) {
            throw new BadRequestException(
              `Float Reimbursement ${fr.docNo} has no outstanding balance remaining.`,
            );
          }
          const settleDec = toDecimal(item.settleAmount);
          if (settleDec.gt(remaining.plus(0.009))) {
            throw new BadRequestException(
              `Settle amount (${toNumber(settleDec)} ${fr.baseCurrencyCode}) exceeds Float Reimbursement ${fr.docNo} outstanding balance (${toNumber(remaining)} ${fr.baseCurrencyCode}).`,
            );
          }
          const currCode = fr.baseCurrencyCode || baseInfo.code;
          const { baseAmount: settleBase } = await this.fxResolver.convertToBase(settleDec, currCode);
          const { baseAmount: remBase } = await this.fxResolver.convertToBase(remaining, currCode);
          totalAmountBase = totalAmountBase.plus(remBase);
          totalSettledBase = totalSettledBase.plus(settleBase);

          preparedItems.push({
            sourceTable: 'float_reimbursement',
            sourcePaymentId: fr.id,
            cashierName: fr.floatAccountName,
            cashierAccount: fr.bankAccount?.name || fr.floatAccountName || 'Main Bank / Float',
            currencyCode: currCode,
            paymentDocNo: fr.docNo,
            paymentDate: fr.docDate,
            cashAdvanceType: fr.reimbursementType,
            amount: originalAmt,
            previouslyReimbursed: prevReimb,
            settleAmount: settleDec,
            settleBaseAmount: settleBase,
            amountBaseAmount: remBase,
            floatAccountId: fr.floatAccountId,
            bankAccountId: fr.bankAccountId,
            sourceCreditGlAccountId:
              fr.bankAccount?.glAccountId ?? fr.floatAccount?.glAccountId ?? null,
            remark: item.remark || fr.narration || '',
          });
        } else {
          const p = await tx.mainCashierPayment.findUnique({
            where: { id: item.sourcePaymentId },
            include: { currency: true },
          });
          if (!p) {
            throw new NotFoundException(`Main Cashier Payment #${item.sourcePaymentId} not found.`);
          }
          if (p.isReimbursed) {
            throw new BadRequestException(
              `Main Cashier Payment ${p.paymentVoucherNo} has already been fully reimbursed and cannot be selected again.`,
            );
          }
          const originalAmt = toDecimal(p.amount);
          const prevReimb = await getPreviouslyReimbursed('main_cashier_payment', p.id, p.reimbursedAmount);
          const remaining = roundMoney(originalAmt.minus(prevReimb));
          if (remaining.lte(0.009)) {
            throw new BadRequestException(
              `Main Cashier Payment ${p.paymentVoucherNo} has already been fully reimbursed and cannot be selected again.`,
            );
          }
          const settleDec = toDecimal(item.settleAmount);
          if (settleDec.gt(remaining.plus(0.009))) {
            throw new BadRequestException(
              `Settle amount (${toNumber(settleDec)} ${p.currency.code}) exceeds Main Cashier Payment ${p.paymentVoucherNo} remaining balance (${toNumber(remaining)} ${p.currency.code}).`,
            );
          }
          const { baseAmount: settleBase } = await this.fxResolver.convertToBase(settleDec, p.currency.code);
          const { baseAmount: remBase } = await this.fxResolver.convertToBase(remaining, p.currency.code);
          totalAmountBase = totalAmountBase.plus(remBase);
          totalSettledBase = totalSettledBase.plus(settleBase);

          const [mainTargetOutletGlId, mainCashierGlId] = await Promise.all([
            this.resolveOutletGlAccountId(tx, p.toOutletId, p.outletId),
            this.resolveEmployeeGlAccountId(tx, p.cashierId),
          ]);
          preparedItems.push({
            sourceTable: 'main_cashier_payment',
            sourcePaymentId: p.id,
            cashierName: p.cashierName || p.requesterName,
            cashierAccount: p.floatAccountName || 'Main Cash Control Account',
            currencyCode: p.currency.code,
            paymentDocNo: p.paymentVoucherNo || p.docNo,
            paymentDate: p.paymentDate,
            cashAdvanceType: p.cashAdvanceType,
            amount: originalAmt,
            previouslyReimbursed: prevReimb,
            settleAmount: settleDec,
            settleBaseAmount: settleBase,
            amountBaseAmount: remBase,
            floatAccountId: p.floatAccountId,
            targetOutletGlAccountId: mainTargetOutletGlId,
            cashierGlAccountId: mainCashierGlId,
            remark: item.remark || p.narration || '',
          });
        }
      }


      const docNo =
        typeof this.numberSeries.resolveDocumentNumber === 'function'
          ? await this.numberSeries.resolveDocumentNumber('FRM-PAY-REIMB', {
            branchId: scope.branchId,
            seriesId: dto.seriesId,
            manualDocNo: dto.docNo,
            tx,
            fallbackPrefix: `PRB-${new Date().getUTCFullYear()}-`,
            existsFn: async (candidate) =>
              Boolean(await tx.cashierPayoutReimbursement.findUnique({ where: { docNo: candidate } })),
          })
          : dto.docNo && dto.docNo !== 'AUTO' && !(await tx.cashierPayoutReimbursement.findUnique({ where: { docNo: dto.docNo } }))
            ? dto.docNo
            : await this.numberSeries.allocateNextNumber('FRM-PAY-REIMB', {
              branchId: scope.branchId,
              tx,
              fallbackPrefix: `PRB-${new Date().getUTCFullYear()}-`,
            });

      const isDraft = dto.status === 'Draft';
      let selectedGlAccount: { id: number; code: string; name: string } | null = null;
      if (dto.glAccountId) {
        if (typeof tx.glAccount?.findUnique === 'function') {
          const glRow = await tx.glAccount.findUnique({ where: { id: dto.glAccountId } });
          if (!glRow || !glRow.isActive || glRow.isHeader) {
            throw new BadRequestException(`Selected GL Account #${dto.glAccountId} is inactive, a header, or does not exist.`);
          }
          if (!glRow.isReimbursementAccount) {
            throw new BadRequestException(
              `GL Account "${glRow.code} - ${glRow.name}" is not marked as a Reimbursement Account.`,
            );
          }
          selectedGlAccount = { id: glRow.id, code: glRow.code, name: glRow.name };
        }
      }
      const resolvedAccountName =
        selectedGlAccount
          ? `${selectedGlAccount.code} - ${selectedGlAccount.name}`
          : dto.bankAccountName?.trim() || 'Deposit Control Clearing A/C';

      let resolvedToCompanyId: number | null = dto.toCompanyId ?? null;
      if (dto.toCompanyId && typeof tx.company?.findUnique === 'function') {
        const toComp = await tx.company.findUnique({ where: { id: dto.toCompanyId } });
        if (!toComp) {
          throw new BadRequestException(`To Company #${dto.toCompanyId} not found.`);
        }
        resolvedToCompanyId = toComp.id;
      }
      const trimmedRefNo = dto.referenceNo?.trim() || null;
      const parsedRefDate = dto.referenceDate?.trim() ? parseDateOnly(dto.referenceDate.trim()) : null;

      const reimb = await tx.cashierPayoutReimbursement.create({
        data: {
          docNo,
          docDate: parseDateOnly(dto.docDate),
          fromDate: parseDateOnly(dto.fromDate),
          toDate: parseDateOnly(dto.toDate),
          companyId: scope.companyId,
          toCompanyId: resolvedToCompanyId,
          branchId: scope.branchId,
          referenceNo: trimmedRefNo,
          referenceDate: parsedRefDate,
          bankAccountId: dto.bankAccountId || null,
          glAccountId: selectedGlAccount?.id ?? dto.glAccountId ?? null,
          bankAccountName: resolvedAccountName,
          reimbursementType: dto.reimbursementType || 'Direct',
          baseCurrencyCode: baseInfo.code,
          totalAmount: toPrismaDecimal(totalAmountBase),
          totalSettledAmount: toPrismaDecimal(totalSettledBase),
          status: isDraft ? 'Draft' : 'Completed',
          remark: dto.remark || '',
          createdById: user.id,
          createUserId: user.id,
          updateUserId: user.id,
        },
      });

      await tx.cashierPayoutReimbursementItem.createMany({
        data: preparedItems.map((i) => ({
          reimbursementId: reimb.id,
          sourceTable: i.sourceTable,
          sourcePaymentId: i.sourcePaymentId,
          cashierName: i.cashierName,
          cashierAccount: i.cashierAccount,
          currencyCode: i.currencyCode,
          paymentDocNo: i.paymentDocNo,
          paymentDate: i.paymentDate,
          cashAdvanceType: i.cashAdvanceType,
          amount: toPrismaDecimal(i.amount),
          settleAmount: toPrismaDecimal(i.settleAmount),
          remark: i.remark,
          createUserId: user.id,
          updateUserId: user.id,
        })),
      });

      let isReimbApproved = !isDraft;
      let effectiveReimbStatus = isDraft ? 'Draft' : 'Completed';
      if (!isDraft && typeof this.approvalsService?.initiateApproval === 'function') {
        const approvalRes = await this.approvalsService.initiateApproval({
          entityType: 'payout_reimbursement',
          documentKey: 'payoutReimbursement',
          entityId: reimb.id,
          docNo: reimb.docNo,
          title: `Payout Reimbursement: ${dto.bankAccountName} (${preparedItems.length} item(s))`,
          companyId: scope.companyId,
          branchId: scope.branchId,
          outletId: scope.outletId,
          submittedById: user.id,
          amountBase: toNumber(totalSettledBase),
          baseCurrencyCode: baseInfo.code,
          currency: preparedItems[0]?.currencyCode || baseInfo.code,
          originatorRemarks: dto.remark || undefined,
          tx,
        });
        if (approvalRes?.autoApproved) {
          isReimbApproved = true;
          effectiveReimbStatus = 'Completed';
        } else {
          isReimbApproved = false;
          effectiveReimbStatus = 'Pending Approval';
          if (typeof tx.cashierPayoutReimbursement?.update === 'function') {
            await tx.cashierPayoutReimbursement.update({
              where: { id: reimb.id },
              data: { status: 'Pending Approval', updateUserId: user.id },
            });
          }
        }
      }

      // Atomically mark source payments reimbursed, replenish float account, & post Double-Entry GL
      // ONLY once Approved (never while Draft or Pending Approval)
      if (!isDraft && isReimbApproved) {
        const glLines: Array<{
          glAccountId?: number | null;
          mappingKey?: GlMappingKey;
          currencyCode: string;
          debitAmount?: Decimal;
          creditAmount?: Decimal;
          floatAccountId?: number | null;
          bankAccountId?: number | null;
          description: string;
        }> = [];
        for (const i of preparedItems) {
          if (i.sourceTable === 'cashier_payment') {
            const nextTotalReimb = roundMoney(i.previouslyReimbursed.plus(i.settleAmount));
            const isFullyReimbursed = nextTotalReimb.gte(i.amount.minus(0.009));
            const upd = await tx.cashierPayment.updateMany({
              where: { id: i.sourcePaymentId, isReimbursed: false },
              data: {
                isReimbursed: isFullyReimbursed,
                reimbursedAmount: toPrismaDecimal(nextTotalReimb),
                reimbursementId: reimb.id,
                ...(isFullyReimbursed ? { approvalStatus: 'Reimbursed' } : {}),
                updateUserId: user.id,
              },
            });
            if (upd.count === 0) {
              throw new BadRequestException(`Duplicate reimbursement blocked for ${i.paymentDocNo}.`);
            }
          } else if (i.sourceTable === 'main_cashier_payment') {
            const nextTotalReimb = roundMoney(i.previouslyReimbursed.plus(i.settleAmount));
            const isFullyReimbursed = nextTotalReimb.gte(i.amount.minus(0.009));
            const upd = await tx.mainCashierPayment.updateMany({
              where: { id: i.sourcePaymentId, isReimbursed: false },
              data: {
                isReimbursed: isFullyReimbursed,
                reimbursedAmount: toPrismaDecimal(nextTotalReimb),
                reimbursementId: reimb.id,
                ...(isFullyReimbursed ? { approvalStatus: 'Reimbursed' } : {}),
                updateUserId: user.id,
              },
            });
            if (upd.count === 0) {
              throw new BadRequestException(`Duplicate reimbursement blocked for ${i.paymentDocNo}.`);
            }
          } else if (i.sourceTable === 'float_reimbursement') {
            const nextTotalReimb = roundMoney(i.previouslyReimbursed.plus(i.settleAmount));
            const isFullyReimbursed = nextTotalReimb.gte(i.amount.minus(0.009));
            const upd = await tx.floatReimbursement.updateMany({
              where: { id: i.sourcePaymentId, isPayoutReimbursed: false },
              data: {
                reimbursedAmount: toPrismaDecimal(nextTotalReimb),
                isPayoutReimbursed: isFullyReimbursed,
                updateUserId: user.id,
              },
            });
            if (upd.count === 0) {
              throw new BadRequestException(`Duplicate reimbursement blocked for ${i.paymentDocNo}.`);
            }
          }

          let floatGlAccountId: number | null = null;
          let actualFloatReplenish = new Decimal(0);
          if (i.sourceTable !== 'float_reimbursement' && i.floatAccountId) {
            const existingFloat = tx.floatAccount?.findUnique
              ? await tx.floatAccount.findUnique({ where: { id: i.floatAccountId } })
              : null;
            floatGlAccountId = existingFloat?.glAccountId ?? null;
            if (existingFloat) {
              const baseLim = toDecimal(existingFloat.baseLimit ?? 0);
              const curBal = toDecimal(existingFloat.currentBalance ?? 0);
              // Only replenish imprest float capacity up to baseLimit; zero-limit sales cash drawers do NOT receive physical cash back on payout reimbursement.
              const maxReplenish = baseLim.gt(0) ? Decimal.max(0, baseLim.minus(curBal)) : new Decimal(0);
              actualFloatReplenish = roundMoney(Decimal.min(i.settleAmount, maxReplenish));
              if (actualFloatReplenish.gt(0)) {
                await tx.floatAccount.update({
                  where: { id: i.floatAccountId },
                  data: {
                    currentBalance: { increment: toPrismaDecimal(actualFloatReplenish) },
                    updateUserId: user.id,
                  },
                });
              }
            }
          }

          if (this.glAccounting && i.settleAmount.gt(0)) {
            if (i.sourceTable === 'cashier_payment' || i.sourceTable === 'main_cashier_payment') {
              const targetCashMapping =
                i.sourceTable === 'main_cashier_payment'
                  ? GL_MAPPING_KEYS.MAIN_CASHIER_CASH
                  : GL_MAPPING_KEYS.ASSISTANT_CASHIER_CASH;
              const salesCashDepositPortion = roundMoney(i.settleAmount.minus(actualFloatReplenish));
              // Standard Accounting:
              // 1. Sales-cash payout reimbursement deposits into Deposit Control Clearing (Dr 1030) and credits the exact
              //    Outlet GL / Cashier Advance Clearing account debited by the original payment voucher so clearing balances to 0!
              if (salesCashDepositPortion.gt(0)) {
                glLines.push(
                  {
                    glAccountId: selectedGlAccount?.id ?? dto.glAccountId ?? undefined,
                    mappingKey: GL_MAPPING_KEYS.DEPOSIT_CONTROL_CLEARING,
                    currencyCode: i.currencyCode,
                    debitAmount: salesCashDepositPortion,
                    bankAccountId: dto.bankAccountId ?? null,
                    description: `Payout Reimbursement Deposit via ${resolvedAccountName} (${i.paymentDocNo})`,
                  },
                  {
                    glAccountId: i.targetOutletGlAccountId ?? undefined,
                    mappingKey: GL_MAPPING_KEYS.CASHIER_ADVANCE_CLEARING,
                    currencyCode: i.currencyCode,
                    creditAmount: salesCashDepositPortion,
                    floatAccountId: i.floatAccountId,
                    description: `Clear Reimbursed Cashier Payout Voucher (${i.paymentDocNo})`,
                  },
                );
              }
              // 2. Funded imprest float replenishment (only when baseLimit > 0) restores Cashier/Float Cash GL & clears Outlet/Advance Clearing.
              if (actualFloatReplenish.gt(0)) {
                glLines.push(
                  {
                    glAccountId: i.cashierGlAccountId ?? floatGlAccountId,
                    mappingKey: targetCashMapping,
                    currencyCode: i.currencyCode,
                    debitAmount: actualFloatReplenish,
                    floatAccountId: i.floatAccountId,
                    description: `Imprest Float Replenishment (${i.paymentDocNo})`,
                  },
                  {
                    glAccountId: i.targetOutletGlAccountId ?? undefined,
                    mappingKey: GL_MAPPING_KEYS.CASHIER_ADVANCE_CLEARING,
                    currencyCode: i.currencyCode,
                    creditAmount: actualFloatReplenish,
                    floatAccountId: i.floatAccountId,
                    description: `Clear Imprest Float Payout Voucher (${i.paymentDocNo})`,
                  },
                );
              }
            } else if (i.sourceTable === 'float_reimbursement') {
              glLines.push(
                {
                  glAccountId: selectedGlAccount?.id ?? dto.glAccountId ?? undefined,
                  mappingKey: GL_MAPPING_KEYS.DEPOSIT_CONTROL_CLEARING,
                  currencyCode: i.currencyCode,
                  debitAmount: i.settleAmount,
                  bankAccountId: dto.bankAccountId ?? null,
                  description: `Direct Petty Cash Payout Reimbursement via ${resolvedAccountName} (${i.paymentDocNo})`,
                },
                {
                  ...(i.sourceCreditGlAccountId
                    ? { glAccountId: i.sourceCreditGlAccountId }
                    : { mappingKey: GL_MAPPING_KEYS.BANK_MAIN_ACCOUNT }),
                  currencyCode: i.currencyCode,
                  creditAmount: i.settleAmount,
                  bankAccountId: i.bankAccountId ?? null,
                  floatAccountId: i.floatAccountId ?? null,
                  description: `Settle Direct Petty Cash Float Reimbursement (${i.paymentDocNo})`,
                },
              );
            } else if (i.sourceTable === 'cashier_settlement') {
              glLines.push(
                {
                  glAccountId: selectedGlAccount?.id ?? dto.glAccountId ?? undefined,
                  mappingKey: GL_MAPPING_KEYS.DEPOSIT_CONTROL_CLEARING,
                  currencyCode: i.currencyCode,
                  debitAmount: i.settleAmount,
                  bankAccountId: dto.bankAccountId ?? null,
                  description: `Cashier Settlement Reimbursement (${i.paymentDocNo})`,
                },
                {
                  mappingKey: GL_MAPPING_KEYS.CASH_IN_TRANSIT,
                  currencyCode: i.currencyCode,
                  creditAmount: i.settleAmount,
                  description: `Clear Cash in Transit via Reimbursement (${i.paymentDocNo})`,
                },
              );
            } else {
              glLines.push(
                {
                  glAccountId: selectedGlAccount?.id ?? dto.glAccountId ?? undefined,
                  mappingKey: GL_MAPPING_KEYS.BANK_MAIN_ACCOUNT,
                  currencyCode: i.currencyCode,
                  debitAmount: i.settleAmount,
                  bankAccountId: dto.bankAccountId ?? null,
                  description: `Main Settlement Reimbursement (${i.paymentDocNo})`,
                },
                {
                  mappingKey: GL_MAPPING_KEYS.DEPOSIT_CONTROL_CLEARING,
                  currencyCode: i.currencyCode,
                  creditAmount: i.settleAmount,
                  description: `Clear Deposit Control via Reimbursement (${i.paymentDocNo})`,
                },
              );
            }
          }
        }

        if (this.glAccounting && glLines.length >= 2) {
          await this.glAccounting.postJournalEntry({
            postingDate: reimb.docDate,
            companyId: scope.companyId,
            branchId: scope.branchId,
            sourceEntityType: 'cashier_payout_reimbursement',
            sourceEntityId: reimb.id,
            sourceDocNo: reimb.docNo,
            memo: `Cashier Payout Reimbursement ${reimb.docNo} (${preparedItems.length} item(s) via ${dto.bankAccountName})`,
            userId: user.id,
            enforceCashGlBalance: false,
            lines: glLines,
            tx,
          });
        }
      }

      if (this.changeLogService) {
        await this.changeLogService.logCreate({
          tableName: 'CashierPayoutReimbursement',
          recordId: reimb.id,
          recordCode: reimb.docNo,
          newValues: { ...reimb, status: effectiveReimbStatus, itemCount: preparedItems.length },
          actor: user,
          tx,
        });
      }

      await this.auditService.log({
        entityType: 'cashier_payout_reimbursement',
        entityId: reimb.id,
        docNo: reimb.docNo,
        action: isDraft ? 'SAVE_DRAFT' : isReimbApproved ? 'REIMBURSE' : 'SUBMIT',
        step: `${isDraft ? 'Saved Draft' : isReimbApproved ? 'Reimbursed' : 'Submitted (Pending Approval)'} ${preparedItems.length} document(s) to ${dto.bankAccountName} (${baseInfo.code} ${toNumber(totalSettledBase)})`,
        toStatus: effectiveReimbStatus,
        performedById: user.id,
        performedByName: user.fullName,
        tx,
      });

      return reimb.id;
    });

    const list = await this.listPayoutReimbursements(user);
    return list.find((r) => r.id === createdId);
  }

  // ============================================================================
  // TAB 9: BANK, CASH & REIMBURSEMENT RECONCILIATION — DEPOSIT CONTROL ACCOUNT
  // ============================================================================

  private async computeReconciliationAccountBalances(
    companyId?: number,
    toDate?: string,
  ) {
    let tbAccounts: Array<{
      glAccountId: number;
      code: string;
      name: string;
      category: string;
      normalBalance: string;
      debitBase: number;
      creditBase: number;
      netBalanceBase: number;
    }> = [];
    let trialBalanceMeta = { isBalanced: true, totalDebitBase: 0, totalCreditBase: 0, differenceBase: 0 };

    if (this.glAccounting && typeof this.glAccounting.getTrialBalance === 'function') {
      try {
        const tb = await this.glAccounting.getTrialBalance({ companyId, toDate });
        if (tb) {
          tbAccounts = Array.isArray(tb.accounts) ? tb.accounts : [];
          trialBalanceMeta = {
            isBalanced: Boolean(tb.isBalanced),
            totalDebitBase: Number(tb.totalDebitBase || 0),
            totalCreditBase: Number(tb.totalCreditBase || 0),
            differenceBase: Number(tb.differenceBase || 0),
          };
        }
      } catch {
        // Non-blocking fallback when GL accounts are unavailable
      }
    }

    const byCode = new Map<string, (typeof tbAccounts)[number]>();
    const byId = new Map<number, (typeof tbAccounts)[number]>();
    for (const acc of tbAccounts) {
      byCode.set(String(acc.code || '').toUpperCase(), acc);
      byId.set(Number(acc.glAccountId), acc);
    }

    // All-companies physical drawer balances (Assistant & Main Cashier share cash drawers across companies)
    const allByCode = new Map<string, (typeof tbAccounts)[number]>();
    if (companyId && this.glAccounting && typeof this.glAccounting.getTrialBalance === 'function') {
      try {
        const tbAll = await this.glAccounting.getTrialBalance({ toDate });
        for (const acc of Array.isArray(tbAll?.accounts) ? tbAll.accounts : []) {
          allByCode.set(String(acc.code || '').toUpperCase(), acc);
        }
      } catch {
        // Non-blocking fallback
      }
    } else {
      for (const [k, v] of byCode.entries()) allByCode.set(k, v);
    }

    const pick = (code: string, fallbackName: string) => {
      const a = byCode.get(code.toUpperCase());
      const allA = allByCode.get(code.toUpperCase()) || a;
      return {
        code,
        name: a?.name || allA?.name || fallbackName,
        debitBase: toNumber(roundMoney(toDecimal(a?.debitBase || 0))),
        creditBase: toNumber(roundMoney(toDecimal(a?.creditBase || 0))),
        netBalanceBase: toNumber(roundMoney(toDecimal(a?.netBalanceBase || 0))),
        allCompaniesDebitBase: toNumber(roundMoney(toDecimal(allA?.debitBase || 0))),
        allCompaniesCreditBase: toNumber(roundMoney(toDecimal(allA?.creditBase || 0))),
        allCompaniesOnHandBase: toNumber(roundMoney(toDecimal(allA?.netBalanceBase || 0))),
      };
    };

    const bankAccounts: Array<{
      id: number;
      name: string;
      accountNo: string;
      glCode: string | null;
      glName: string | null;
      glAccountType: string | null;
      glCategory: string | null;
      netBalanceBase: number;
      isMisconfigured: boolean;
      warning: string | null;
    }> = [];
    if (typeof this.prisma.bankAccount?.findMany === 'function') {
      const banks = await this.prisma.bankAccount.findMany({
        where: { isActive: true },
        include: { glAccount: true },
        orderBy: { id: 'asc' },
      });
      for (const b of banks) {
        const gl = b.glAccount;
        const tbMatch = b.glAccountId ? byId.get(Number(b.glAccountId)) : undefined;
        const blankName = !String(b.name || '').trim();
        const wrongType =
          Boolean(gl) &&
          (String(gl?.accountType || '').toLowerCase() !== 'asset' ||
            String(gl?.category || '').toLowerCase() === 'expense');
        const warnings: string[] = [];
        if (blankName) warnings.push('Blank bank account name');
        if (wrongType) warnings.push(`Mapped to ${gl?.accountType || gl?.category} GL (${gl?.code} - ${gl?.name})`);
        bankAccounts.push({
          id: b.id,
          name: b.name || `(Unnamed Bank #${b.id})`,
          accountNo: b.accountNo || '',
          glCode: gl?.code || null,
          glName: gl?.name || null,
          glAccountType: gl?.accountType || null,
          glCategory: gl?.category || null,
          netBalanceBase: toNumber(roundMoney(toDecimal(tbMatch?.netBalanceBase || 0))),
          isMisconfigured: warnings.length > 0,
          warning: warnings.length > 0 ? warnings.join('; ') : null,
        });
      }
    }

    const floatAccounts: Array<{
      id: number;
      name: string;
      baseLimit: number;
      currentBalance: number;
      glCode: string | null;
      glName: string | null;
      glNetBalanceBase: number;
      variance: number;
    }> = [];
    if (typeof this.prisma.floatAccount?.findMany === 'function') {
      const floats = await this.prisma.floatAccount.findMany({
        where: { isActive: true },
        include: { glAccount: true },
        orderBy: { id: 'asc' },
      });
      for (const f of floats) {
        const tbMatch = f.glAccountId ? byId.get(Number(f.glAccountId)) : undefined;
        const subBal = toNumber(roundMoney(toDecimal(f.currentBalance || 0)));
        const glBal = toNumber(roundMoney(toDecimal(tbMatch?.netBalanceBase || 0)));
        floatAccounts.push({
          id: f.id,
          name: f.name,
          baseLimit: toNumber(roundMoney(toDecimal(f.baseLimit || 0))),
          currentBalance: subBal,
          glCode: f.glAccount?.code || null,
          glName: f.glAccount?.name || null,
          glNetBalanceBase: glBal,
          variance: toNumber(roundMoney(toDecimal(glBal).minus(subBal))),
        });
      }
    }

    const asac = pick('ASAC', 'Assistant Cashier Cash A/C');
    const mcash = pick('MCASH', 'Main Cashier Cash A/C');

    // Individual Assistant & Main Cashier employee on-hand balances (company + all-companies physical drawer)
    const cashierBalances: Array<{
      employeeId: number;
      name: string;
      roleKey: 'assistant' | 'main';
      roleLabel: string;
      glCode: 'ASAC' | 'MCASH';
      companyDebitBase: number;
      companyCreditBase: number;
      companyOnHandBase: number;
      allCompaniesDebitBase: number;
      allCompaniesCreditBase: number;
      allCompaniesOnHandBase: number;
    }> = [];
    if (
      typeof this.prisma.employee?.findMany === 'function' &&
      typeof this.prisma.glJournalLine?.findMany === 'function'
    ) {
      try {
        const [emps, cashLines] = await Promise.all([
          this.prisma.employee.findMany({
            include: { jobRole: true, glAccount: true },
            orderBy: { id: 'asc' },
          }),
          this.prisma.glJournalLine.findMany({
            where: {
              journalEntry: {
                status: 'Posted',
                ...(toDate ? { postingDate: { lte: parseDateOnly(toDate) } } : {}),
              },
              glAccount: { code: { in: ['ASAC', 'MCASH'] } },
            },
            select: {
              cashierId: true,
              debitBase: true,
              creditBase: true,
              glAccount: { select: { code: true } },
              journalEntry: { select: { companyId: true } },
            },
          }),
        ]);

        const aggCompany = new Map<string, { dr: Decimal; cr: Decimal }>();
        const aggAll = new Map<string, { dr: Decimal; cr: Decimal }>();
        for (const ln of cashLines) {
          const code = String(ln.glAccount?.code || '').toUpperCase();
          if (ln.cashierId == null) continue;
          const k = `${ln.cashierId}:${code}`;
          const prevAll = aggAll.get(k) || { dr: new Decimal(0), cr: new Decimal(0) };
          prevAll.dr = prevAll.dr.plus(toDecimal(ln.debitBase || 0));
          prevAll.cr = prevAll.cr.plus(toDecimal(ln.creditBase || 0));
          aggAll.set(k, prevAll);
          if (!companyId || Number(ln.journalEntry?.companyId) === Number(companyId)) {
            const prevComp = aggCompany.get(k) || { dr: new Decimal(0), cr: new Decimal(0) };
            prevComp.dr = prevComp.dr.plus(toDecimal(ln.debitBase || 0));
            prevComp.cr = prevComp.cr.plus(toDecimal(ln.creditBase || 0));
            aggCompany.set(k, prevComp);
          }
        }

        for (const emp of emps) {
          const roleText = `${emp.jobRole?.code || ''} ${emp.jobRole?.name || ''} ${emp.name || ''}`.toLowerCase();
          const glCode = String(emp.glAccount?.code || '').toUpperCase();
          const isMain = glCode === 'MCASH' || roleText.includes('main cashier');
          const isAsst = !isMain && (glCode === 'ASAC' || roleText.includes('assistant cashier'));
          if (!isMain && !isAsst) continue;
          const targetCode: 'ASAC' | 'MCASH' = isMain ? 'MCASH' : 'ASAC';
          const k = `${emp.id}:${targetCode}`;
          const comp = aggCompany.get(k) || { dr: new Decimal(0), cr: new Decimal(0) };
          const all = aggAll.get(k) || { dr: new Decimal(0), cr: new Decimal(0) };
          cashierBalances.push({
            employeeId: emp.id,
            name: emp.name,
            roleKey: isMain ? 'main' : 'assistant',
            roleLabel: isMain ? 'Main Cashier' : 'Assistant Cashier',
            glCode: targetCode,
            companyDebitBase: toNumber(roundMoney(comp.dr)),
            companyCreditBase: toNumber(roundMoney(comp.cr)),
            companyOnHandBase: toNumber(roundMoney(comp.dr.minus(comp.cr))),
            allCompaniesDebitBase: toNumber(roundMoney(all.dr)),
            allCompaniesCreditBase: toNumber(roundMoney(all.cr)),
            allCompaniesOnHandBase: toNumber(roundMoney(all.dr.minus(all.cr))),
          });
        }
      } catch {
        // Non-blocking fallback
      }
    }

    return {
      trialBalance: trialBalanceMeta,
      bank: {
        depositControlClearing: pick('1030', 'Deposit Control Clearing A/C'),
        mainBank: pick('1040', 'Corporate Main Bank A/C'),
        bankAccounts,
      },
      cash: {
        assistantCashier: asac,
        mainCashier: mcash,
        cashInTransit: pick('1015', 'Cash in Transit - Cashier Handover A/C'),
        carriedForwardVault: pick('1018', 'Carried Forward Vault Float A/C'),
        totalCashOnHand: toNumber(roundMoney(toDecimal(asac.netBalanceBase).plus(mcash.netBalanceBase))),
        allCompaniesTotalCashOnHand: toNumber(roundMoney(toDecimal(asac.allCompaniesOnHandBase).plus(mcash.allCompaniesOnHandBase))),
        floatAccounts,
        cashierBalances,
      },
      reimbursement: {
        cashierAdvanceClearing: pick('1210', 'Cashier Payout & Advance Clearing A/C'),
        pettyCashFloat: pick('1020', 'Petty Cash Float A/C'),
        employeePayableClearing: pick('2110', 'Employee / Expense Payable Clearing A/C'),
        employeePettyCashAdvance: pick('1220', 'Employee Petty Cash Advance A/C'),
      },
    };
  }

  async getDepositControlTransactions(
    user: AuthenticatedUser,
    query?: {
      fromDate?: string;
      toDate?: string;
      companyId?: number;
      accountName?: string;
      reconciliationType?: 'bank' | 'cash' | 'reimbursement';
      cashierRole?: string;
      cashierId?: number;
      reimbScope?: string;
    },
  ) {
    const scope = await getEffectiveScope(this.prisma, user);
    const reconType: 'bank' | 'cash' | 'reimbursement' =
      query?.reconciliationType === 'cash' || query?.reconciliationType === 'reimbursement'
        ? query.reconciliationType
        : 'bank';
    const cashierRole = String(query?.cashierRole || 'all').toLowerCase();
    const cashierIdFilter =
      query?.cashierId && Number.isInteger(Number(query.cashierId)) && Number(query.cashierId) > 0
        ? Number(query.cashierId)
        : null;
    const reimbScope = String(query?.reimbScope || 'all').toLowerCase();

    const dateFilter: Prisma.DateTimeFilter = {};
    if (query?.fromDate) dateFilter.gte = parseDateOnly(query.fromDate);
    if (query?.toDate) dateFilter.lte = parseDateOnly(query.toDate);
    const hasDate = Boolean(query?.fromDate || query?.toDate);

    const baseInfo = await this.fxResolver.getSystemBaseCurrency();
    const baseCodeUpper = String(baseInfo.code || '').toUpperCase();

    const toBaseNum = async (amount: number, currencyCode: string) => {
      const code = String(currencyCode || baseCodeUpper).toUpperCase();
      if (code === baseCodeUpper || typeof this.fxResolver?.convertToBase !== 'function') {
        return toNumber(roundMoney(toDecimal(amount)));
      }
      const conv = await this.fxResolver.convertToBase(amount, code);
      return toNumber(roundMoney(conv.baseAmount));
    };

    const accountBalances = await this.computeReconciliationAccountBalances(
      query?.companyId,
      query?.toDate,
    );

    const excludedDocStatuses = ['Draft', 'Pending Approval', 'Rejected', 'Cancelled', 'Reversed'];

    let receiveRaw: Array<{
      key: string;
      side: 'receive';
      sourceType: string;
      sourceId: number;
      documentDate: string | null;
      documentType: string;
      documentNo: string;
      description: string;
      currencyCode: string;
      amount: number;
      reconciled: boolean;
      status?: string;
      cashierRole?: string;
      glAccountCode?: string;
    }> = [];
    let payRaw: Array<{
      key: string;
      side: 'pay';
      sourceType: string;
      sourceId: number;
      documentDate: string | null;
      documentType: string;
      documentNo: string;
      description: string;
      currencyCode: string;
      amount: number;
      reconciled: boolean;
      status?: string;
      cashierRole?: string;
      glAccountCode?: string;
    }> = [];

    if (reconType === 'bank') {
      const mcsWhere: Prisma.MainCashierSettlementWhereInput = {
        isReconciled: false,
        status: { notIn: ['Draft', 'Cancelled', 'Reversed'] },
        ...(hasDate ? { docDate: dateFilter } : {}),
      };
      const prWhere: Prisma.CashierPayoutReimbursementWhereInput = {
        isReconciled: false,
        status: { notIn: ['Draft', 'Rejected', 'Cancelled'] },
        ...(hasDate ? { docDate: dateFilter } : {}),
      };
      const srWhere: Prisma.SalesReconciliationWhereInput = {
        isDepositReconciled: false,
        status: { notIn: ['Draft', 'Cancelled', 'Reversed'] },
        totalCollectionBase: { gt: 0 },
        ...(hasDate ? { docDate: dateFilter } : {}),
      };
      const obdWhere: Prisma.OutletBankDepositWhereInput = {
        isReconciled: false,
        processFlowDecision: 'bank',
        status: { notIn: ['Draft', 'Rejected', 'Cancelled'] },
        ...(hasDate ? { depositDate: dateFilter } : {}),
      };

      applyEntityScopeToWhere(mcsWhere as Record<string, unknown>, scope, { companyId: query?.companyId }, { includeOutlet: true });
      applyEntityScopeToWhere(prWhere as Record<string, unknown>, scope, { companyId: query?.companyId }, { includeBranch: true, includeOutlet: false });
      applyEntityScopeToWhere(srWhere as Record<string, unknown>, scope, { companyId: query?.companyId }, { includeOutlet: true });
      applyEntityScopeToWhere(obdWhere as Record<string, unknown>, scope, { companyId: query?.companyId }, { includeBranch: true, allowNullOutlet: true });

      const [mainSettlements, payoutReimbs, salesRecons, outletBankDeps] = await Promise.all([
        this.prisma.mainCashierSettlement.findMany({
          where: mcsWhere,
          include: { outlet: true },
          orderBy: [{ docDate: 'desc' }, { id: 'desc' }],
        }),
        this.prisma.cashierPayoutReimbursement.findMany({
          where: prWhere,
          orderBy: [{ docDate: 'desc' }, { id: 'desc' }],
        }),
        this.prisma.salesReconciliation.findMany({
          where: srWhere,
          include: { outlet: true },
          orderBy: [{ docDate: 'desc' }, { id: 'desc' }],
        }),
        this.prisma.outletBankDeposit.findMany({
          where: obdWhere,
          include: { outlet: true, currency: true },
          orderBy: [{ depositDate: 'desc' }, { id: 'desc' }],
        }),
      ]);

      const rawAccountFilter = String(query?.accountName || '').trim();
      const filterBySpecificBank =
        Boolean(rawAccountFilter) &&
        !['deposit control account', 'all bank accounts', 'deposit control clearing a/c', 'corporate main bank a/c'].includes(
          rawAccountFilter.toLowerCase(),
        );
      const matchesAccount = (name?: string | null) =>
        !filterBySpecificBank ||
        String(name || '').toLowerCase().includes(rawAccountFilter.toLowerCase());

      receiveRaw = [
        ...mainSettlements
          .filter((s) => matchesAccount(s.toBankName))
          .map((s) => ({
            key: `cashier_deposit:${s.id}`,
            side: 'receive' as const,
            sourceType: 'cashier_deposit',
            sourceId: s.id,
            documentDate: formatIsoDate(s.docDate),
            documentType: 'Cashier Deposit',
            documentNo: s.docNo,
            description: s.narration || `Cash Direct Deposit (${s.fromCashierName} → ${s.toBankName})`,
            currencyCode: s.baseCurrencyCode || baseInfo.code,
            amount: toNumber(s.totalTransferBase),
            reconciled: false,
            status: s.status,
            glAccountCode: '1030',
          })),
        ...payoutReimbs
          .filter((r) => matchesAccount(r.bankAccountName))
          .map((r) => ({
            key: `payout_reimbursement:${r.id}`,
            side: 'receive' as const,
            sourceType: 'payout_reimbursement',
            sourceId: r.id,
            documentDate: formatIsoDate(r.docDate),
            documentType: 'Pay Out Reimbursement Deposit',
            documentNo: r.docNo,
            description: r.remark || `Cashier Reimbursement (${r.bankAccountName})`,
            currencyCode: r.baseCurrencyCode || baseInfo.code,
            amount: toNumber(r.totalSettledAmount),
            reconciled: false,
            status: r.status,
            glAccountCode: '1030',
          })),
        ...salesRecons.map((sr) => ({
          key: `direct_sales_deposit:${sr.id}`,
          side: 'receive' as const,
          sourceType: 'direct_sales_deposit',
          sourceId: sr.id,
          documentDate: formatIsoDate(sr.docDate),
          documentType: 'Direct Sales Deposit',
          documentNo: sr.docNo,
          description: sr.remark || `Direct Sales Deposit — ${sr.outlet.name}`,
          currencyCode: sr.baseCurrencyCode || baseInfo.code,
          amount: toNumber(sr.totalCollectionBase),
          reconciled: false,
          status: sr.status,
          glAccountCode: '1030',
        })),
      ].sort((a, b) => String(b.documentDate || '').localeCompare(String(a.documentDate || '')));

      payRaw = outletBankDeps
        .filter((d) => matchesAccount(d.depositAccountName))
        .map((d) => ({
          key: `outlet_bank_settlement:${d.id}`,
          side: 'pay' as const,
          sourceType: 'outlet_bank_settlement',
          sourceId: d.id,
          documentDate: formatIsoDate(d.depositDate),
          documentType: 'Outlet Cash Sales – Bank Settlement',
          documentNo: d.docNo,
          description: d.remark || `${d.outlet?.name || 'Outlet'} Settlement (${d.depositBankRefNo})`,
          currencyCode: d.currency?.code || baseInfo.code,
          amount: toNumber(d.settledAmount || d.totalCollectionAmount),
          reconciled: false,
          status: d.status,
          glAccountCode: '1040 / 1030',
        }))
        .sort((a, b) => String(b.documentDate || '').localeCompare(String(a.documentDate || '')));
    } else if (reconType === 'cash') {
      const includeAssistant = cashierRole === 'all' || cashierRole === 'assistant';
      const includeMain = cashierRole === 'all' || cashierRole === 'main';

      const cdWhere: Prisma.CashDepositWhereInput = {
        isReconciled: false,
        status: { notIn: excludedDocStatuses },
        ...(hasDate ? { collectionDate: dateFilter } : {}),
        ...(cashierIdFilter ? { cashierId: cashierIdFilter } : {}),
      };
      const cpWhere: Prisma.CashierPaymentWhereInput = {
        isReconciled: false,
        approvalStatus: { notIn: excludedDocStatuses },
        ...(hasDate ? { paymentDate: dateFilter } : {}),
        ...(cashierIdFilter ? { cashierId: cashierIdFilter } : {}),
      };
      const csWhere: Prisma.CashierSettlementWhereInput = {
        isReconciled: false,
        status: { notIn: excludedDocStatuses },
        ...(hasDate ? { docDate: dateFilter } : {}),
        ...(cashierIdFilter ? { fromCashierId: cashierIdFilter } : {}),
      };
      const ccrWhere: Prisma.CashCollectionReceiptWhereInput = {
        isReconciled: false,
        postedStatus: { notIn: excludedDocStatuses },
        ...(hasDate ? { receiptDate: dateFilter } : {}),
      };
      const mcpWhere: Prisma.MainCashierPaymentWhereInput = {
        isReconciled: false,
        approvalStatus: { notIn: excludedDocStatuses },
        ...(hasDate ? { paymentDate: dateFilter } : {}),
        ...(cashierIdFilter ? { cashierId: cashierIdFilter } : {}),
      };
      const mcsCashWhere: Prisma.MainCashierSettlementWhereInput = {
        isCashReconciled: false,
        status: { notIn: excludedDocStatuses },
        ...(hasDate ? { docDate: dateFilter } : {}),
        ...(cashierIdFilter ? { fromCashierId: cashierIdFilter } : {}),
      };

      applyEntityScopeToWhere(cdWhere as Record<string, unknown>, scope, { companyId: query?.companyId }, { includeOutlet: true });
      applyEntityScopeToWhere(cpWhere as Record<string, unknown>, scope, { companyId: query?.companyId }, { includeOutlet: true });
      applyEntityScopeToWhere(csWhere as Record<string, unknown>, scope, { companyId: query?.companyId }, { includeOutlet: true });
      applyEntityScopeToWhere(ccrWhere as Record<string, unknown>, scope, { companyId: query?.companyId }, { includeOutlet: true });
      applyEntityScopeToWhere(mcpWhere as Record<string, unknown>, scope, { companyId: query?.companyId }, { includeOutlet: true });
      applyEntityScopeToWhere(mcsCashWhere as Record<string, unknown>, scope, { companyId: query?.companyId }, { includeOutlet: true });

      const [cashDeposits, cashierPayments, cashierSettlements, mainReceipts, mainPayments, mainSettlements] =
        await Promise.all([
          includeAssistant && typeof this.prisma.cashDeposit?.findMany === 'function'
            ? this.prisma.cashDeposit.findMany({
              where: cdWhere,
              include: { outlet: true, cashier: true },
              orderBy: [{ collectionDate: 'desc' }, { id: 'desc' }],
            })
            : Promise.resolve([]),
          includeAssistant && typeof this.prisma.cashierPayment?.findMany === 'function'
            ? this.prisma.cashierPayment.findMany({
              where: cpWhere,
              include: { outlet: true },
              orderBy: [{ paymentDate: 'desc' }, { id: 'desc' }],
            })
            : Promise.resolve([]),
          includeAssistant && typeof this.prisma.cashierSettlement?.findMany === 'function'
            ? this.prisma.cashierSettlement.findMany({
              where: csWhere,
              orderBy: [{ docDate: 'desc' }, { id: 'desc' }],
            })
            : Promise.resolve([]),
          includeMain && typeof this.prisma.cashCollectionReceipt?.findMany === 'function'
            ? this.prisma.cashCollectionReceipt.findMany({
              where: ccrWhere,
              include: { outlet: true },
              orderBy: [{ receiptDate: 'desc' }, { id: 'desc' }],
            })
            : Promise.resolve([]),
          includeMain && typeof this.prisma.mainCashierPayment?.findMany === 'function'
            ? this.prisma.mainCashierPayment.findMany({
              where: mcpWhere,
              include: { outlet: true },
              orderBy: [{ paymentDate: 'desc' }, { id: 'desc' }],
            })
            : Promise.resolve([]),
          includeMain && typeof this.prisma.mainCashierSettlement?.findMany === 'function'
            ? this.prisma.mainCashierSettlement.findMany({
              where: mcsCashWhere,
              orderBy: [{ docDate: 'desc' }, { id: 'desc' }],
            })
            : Promise.resolve([]),
        ]);

      receiveRaw = [
        ...cashDeposits.map((d) => ({
          key: `assistant_cash_collection:${d.id}`,
          side: 'receive' as const,
          sourceType: 'assistant_cash_collection',
          sourceId: d.id,
          documentDate: formatIsoDate(d.collectionDate),
          documentType: 'Assistant Cash Collection',
          documentNo: d.docNo,
          description: d.remark || `${d.cashier?.name || 'Assistant Cashier'} collected from ${d.outlet?.name || 'Outlet'} (Env: ${d.envelopeNo})`,
          currencyCode: d.baseCurrencyCode || baseInfo.code,
          amount: toNumber(d.totalBaseAmount),
          reconciled: false,
          cashierRole: 'Assistant Cashier',
          glAccountCode: 'ASAC',
        })),
        ...mainReceipts.map((r) => ({
          key: `main_cash_collection:${r.id}`,
          side: 'receive' as const,
          sourceType: 'main_cash_collection',
          sourceId: r.id,
          documentDate: formatIsoDate(r.receiptDate),
          documentType: 'Main Cash Collection Receipt',
          documentNo: r.docNo,
          description: r.narration || `Received from ${r.receivedFromName} (${r.receiptVoucherNo})`,
          currencyCode: r.baseCurrencyCode || baseInfo.code,
          amount: toNumber(r.receiptBaseAmt),
          reconciled: false,
          cashierRole: 'Main Cashier',
          glAccountCode: 'MCASH',
        })),
      ].sort((a, b) => String(b.documentDate || '').localeCompare(String(a.documentDate || '')));

      payRaw = [
        ...cashierPayments.map((p) => ({
          key: `assistant_cash_payment:${p.id}`,
          side: 'pay' as const,
          sourceType: 'assistant_cash_payment',
          sourceId: p.id,
          documentDate: formatIsoDate(p.paymentDate),
          documentType: 'Assistant Cashier Payment',
          documentNo: p.docNo,
          description: p.narration || `${p.cashierName} → ${p.vendorName} (${p.cashAdvanceType})`,
          currencyCode: p.baseCurrencyCode || baseInfo.code,
          amount: toNumber(p.baseAmount || p.amount),
          reconciled: false,
          cashierRole: 'Assistant Cashier',
          glAccountCode: 'ASAC',
        })),
        ...cashierSettlements.map((s) => ({
          key: `assistant_cash_settlement:${s.id}`,
          side: 'pay' as const,
          sourceType: 'assistant_cash_settlement',
          sourceId: s.id,
          documentDate: formatIsoDate(s.docDate),
          documentType: 'Assistant Cashier Settlement',
          documentNo: s.docNo,
          description: s.narration || `Handover: ${s.fromCashierName} → ${s.toCashierName}`,
          currencyCode: s.baseCurrencyCode || baseInfo.code,
          amount: toNumber(s.totalTransferBase),
          reconciled: false,
          cashierRole: 'Assistant Cashier',
          glAccountCode: 'ASAC → 1015',
        })),
        ...mainPayments.map((p) => ({
          key: `main_cash_payment:${p.id}`,
          side: 'pay' as const,
          sourceType: 'main_cash_payment',
          sourceId: p.id,
          documentDate: formatIsoDate(p.paymentDate),
          documentType: 'Main Cashier Payment',
          documentNo: p.docNo,
          description: p.narration || `${p.cashierName || 'Main Cashier'} → ${p.vendorName} (${p.cashAdvanceType})`,
          currencyCode: p.baseCurrencyCode || baseInfo.code,
          amount: toNumber(p.baseAmount || p.amount),
          reconciled: false,
          cashierRole: 'Main Cashier',
          glAccountCode: 'MCASH',
        })),
        ...mainSettlements.map((s) => ({
          key: `main_cash_settlement_cash:${s.id}`,
          side: 'pay' as const,
          sourceType: 'main_cash_settlement_cash',
          sourceId: s.id,
          documentDate: formatIsoDate(s.docDate),
          documentType: 'Main Cashier Settlement (to Bank)',
          documentNo: s.docNo,
          description: s.narration || `Bank Handover: ${s.fromCashierName} → ${s.toBankName}`,
          currencyCode: s.baseCurrencyCode || baseInfo.code,
          amount: toNumber(s.totalTransferBase),
          reconciled: false,
          cashierRole: 'Main Cashier',
          glAccountCode: 'MCASH → 1030',
        })),
      ].sort((a, b) => String(b.documentDate || '').localeCompare(String(a.documentDate || '')));
    } else {
      // reconType === 'reimbursement'
      const includePayout = reimbScope === 'all' || reimbScope === 'payout';
      const includeFloat = reimbScope === 'all' || reimbScope === 'float';

      const prReimbWhere: Prisma.CashierPayoutReimbursementWhereInput = {
        isReimbReconciled: false,
        status: { notIn: ['Draft', 'Rejected', 'Cancelled'] },
        ...(hasDate ? { docDate: dateFilter } : {}),
      };
      const frWhere: Prisma.FloatReimbursementWhereInput = {
        isReconciled: false,
        status: { in: ['Approved', 'Completed', 'Posted', 'Paid'] },
        reimburseAmount: { gt: 0 },
        ...(hasDate ? { docDate: dateFilter } : {}),
      };

      applyEntityScopeToWhere(prReimbWhere as Record<string, unknown>, scope, { companyId: query?.companyId }, { includeBranch: true, includeOutlet: false });
      applyEntityScopeToWhere(frWhere as Record<string, unknown>, scope, { companyId: query?.companyId }, { includeBranch: true, allowNullOutlet: true });

      const [payoutReimbs, floatReimbs] = await Promise.all([
        includePayout && typeof this.prisma.cashierPayoutReimbursement?.findMany === 'function'
          ? this.prisma.cashierPayoutReimbursement.findMany({
            where: prReimbWhere,
            orderBy: [{ docDate: 'desc' }, { id: 'desc' }],
          })
          : Promise.resolve([]),
        includeFloat && typeof this.prisma.floatReimbursement?.findMany === 'function'
          ? this.prisma.floatReimbursement.findMany({
            where: frWhere,
            include: { outlet: true },
            orderBy: [{ docDate: 'desc' }, { id: 'desc' }],
          })
          : Promise.resolve([]),
      ]);

      receiveRaw = payoutReimbs
        .map((r) => ({
          key: `payout_reimbursement_recon:${r.id}`,
          side: 'receive' as const,
          sourceType: 'payout_reimbursement_recon',
          sourceId: r.id,
          documentDate: formatIsoDate(r.docDate),
          documentType: 'Cashier Payout Reimbursement',
          documentNo: r.docNo,
          description: r.remark || `Reimbursement Deposit via ${r.bankAccountName}`,
          currencyCode: r.baseCurrencyCode || baseInfo.code,
          amount: toNumber(r.totalSettledAmount),
          reconciled: false,
          glAccountCode: '1030 / 1210',
        }))
        .sort((a, b) => String(b.documentDate || '').localeCompare(String(a.documentDate || '')));

      payRaw = floatReimbs
        .map((f) => ({
          key: `float_reimbursement_recon:${f.id}`,
          side: 'pay' as const,
          sourceType: 'float_reimbursement_recon',
          sourceId: f.id,
          documentDate: formatIsoDate(f.docDate),
          documentType: 'Petty Cash Float Reimbursement',
          documentNo: f.docNo,
          description: f.narration || `Float Replenishment — ${f.floatAccountName}${f.outlet?.name ? ` (${f.outlet.name})` : ''}`,
          currencyCode: f.baseCurrencyCode || baseInfo.code,
          amount: toNumber(f.reimburseAmount),
          reconciled: false,
          glAccountCode: '1020 / 1040',
        }))
        .sort((a, b) => String(b.documentDate || '').localeCompare(String(a.documentDate || '')));
    }

    const receive = await Promise.all(
      receiveRaw.map(async (item) => ({
        ...item,
        amountBase: await toBaseNum(item.amount, item.currencyCode),
      })),
    );
    const pay = await Promise.all(
      payRaw.map(async (item) => ({
        ...item,
        amountBase: await toBaseNum(item.amount, item.currencyCode),
      })),
    );

    return {
      reconciliationType: reconType,
      accountName: query?.accountName || (reconType === 'bank' ? 'Deposit Control Account' : reconType === 'cash' ? 'Cash on Hand (Assistant & Main Cashier)' : 'Reimbursement Accounts'),
      fromDate: query?.fromDate || '',
      toDate: query?.toDate || '',
      baseCurrency: baseInfo.code,
      accountBalances,
      receive,
      pay,
      totalReceiveAmount: toNumber(roundMoney(receive.reduce((s, x) => s.plus(x.amountBase), new Decimal(0)))),
      totalPayAmount: toNumber(roundMoney(pay.reduce((s, x) => s.plus(x.amountBase), new Decimal(0)))),
    };
  }

  async getDepositControlDocument(
    user: AuthenticatedUser,
    sourceType: string,
    sourceId: number,
  ) {
    const scope = await getEffectiveScope(this.prisma, user);
    const assertCompanyScope = (companyId: number) => {
      if (!scope.unrestricted && !scope.companyIds.includes(companyId)) {
        throw new NotFoundException('Document not found in your authorized company scope.');
      }
    };

    const loadGlEntries = async (docNo: string, companyId: number) => {
      if (typeof this.prisma.glJournalEntry?.findMany !== 'function') return [];
      const rows = await this.prisma.glJournalEntry.findMany({
        where: { sourceDocNo: docNo, companyId },
        include: { lines: { include: { glAccount: true }, orderBy: { lineNo: 'asc' } } },
        orderBy: { id: 'desc' },
      });
      return rows.map((je) => ({
        id: je.id,
        entryNo: je.entryNo,
        postingDate: formatIsoDate(je.postingDate),
        status: je.status,
        memo: je.memo || '',
        totalDebitBase: toNumber(je.totalDebitBase),
        totalCreditBase: toNumber(je.totalCreditBase),
        lines: (je.lines || []).map((ln) => ({
          lineNo: ln.lineNo,
          glCode: ln.glAccount?.code || '',
          glName: ln.glAccount?.name || '',
          currencyCode: ln.currencyCode,
          debitAmount: toNumber(ln.debitAmount),
          creditAmount: toNumber(ln.creditAmount),
          debitBase: toNumber(ln.debitBase),
          creditBase: toNumber(ln.creditBase),
          description: ln.description || '',
        })),
      }));
    };

    const typeKey = String(sourceType || '').trim().toLowerCase();

    if (typeKey === 'cashier_deposit' || typeKey === 'main_cash_settlement_cash') {
      const rec = await this.prisma.mainCashierSettlement.findUnique({
        where: { id: sourceId },
        include: {
          company: true,
          branch: true,
          outlet: true,
          toBankAccount: true,
          lines: { include: { currency: true }, orderBy: { id: 'asc' } },
        },
      });
      if (!rec) throw new NotFoundException(`Main Cashier Settlement #${sourceId} not found.`);
      assertCompanyScope(rec.companyId);
      return {
        sourceType: typeKey,
        sourceId: rec.id,
        documentType: 'Cashier Deposit (Main Cashier Settlement)',
        docNo: rec.docNo,
        documentDate: formatIsoDate(rec.docDate),
        status: rec.status,
        isReconciled: rec.isReconciled,
        currencyCode: rec.baseCurrencyCode,
        totalAmount: toNumber(rec.totalTransferBase),
        remarks: rec.narration || '',
        fields: [
          { label: 'Company', value: rec.company?.name || '-' },
          { label: 'Branch / Outlet', value: `${rec.branch?.name || '-'} / ${rec.outlet?.name || '-'}` },
          { label: 'Period', value: `${formatIsoDate(rec.fromDate)} → ${formatIsoDate(rec.toDate)}` },
          { label: 'From Cashier', value: rec.fromCashierName || '-' },
          { label: 'To Bank Account', value: rec.toBankName || rec.toBankAccount?.name || '-' },
          { label: 'Primary Currency', value: rec.primaryCurrencyCode || rec.baseCurrencyCode },
        ],
        lineColumns: ['Currency', 'Opening', 'Collection', 'Cash Out', 'Closing', 'Transfer', 'Ex. Rate', 'Base Transfer'],
        lineRows: (rec.lines || []).map((l) => [
          l.currency?.code || '-',
          toNumber(l.openingBalance),
          toNumber(l.collection),
          toNumber(l.cashOut),
          toNumber(l.closingBalance),
          toNumber(l.transferAmount),
          toNumber(l.exRate),
          toNumber(l.baseTransferAmt),
        ]),
        glEntries: await loadGlEntries(rec.docNo, rec.companyId),
      };
    }

    if (typeKey === 'payout_reimbursement') {
      const rec = await this.prisma.cashierPayoutReimbursement.findUnique({
        where: { id: sourceId },
        include: {
          company: true,
          branch: true,
          bankAccount: true,
          items: { orderBy: { id: 'asc' } },
        },
      });
      if (!rec) throw new NotFoundException(`Payout Reimbursement #${sourceId} not found.`);
      assertCompanyScope(rec.companyId);
      return {
        sourceType: typeKey,
        sourceId: rec.id,
        documentType: 'Pay Out Reimbursement Deposit',
        docNo: rec.docNo,
        documentDate: formatIsoDate(rec.docDate),
        status: rec.status,
        isReconciled: rec.isReconciled,
        currencyCode: rec.baseCurrencyCode,
        totalAmount: toNumber(rec.totalSettledAmount),
        remarks: rec.remark || '',
        fields: [
          { label: 'Company', value: rec.company?.name || '-' },
          { label: 'Branch', value: rec.branch?.name || '-' },
          { label: 'Period', value: `${formatIsoDate(rec.fromDate)} → ${formatIsoDate(rec.toDate)}` },
          { label: 'Bank Account', value: rec.bankAccountName || rec.bankAccount?.name || '-' },
          { label: 'Total Amount', value: `${rec.baseCurrencyCode} ${toNumber(rec.totalAmount).toLocaleString(undefined, { minimumFractionDigits: 2 })}` },
          { label: 'Total Settled', value: `${rec.baseCurrencyCode} ${toNumber(rec.totalSettledAmount).toLocaleString(undefined, { minimumFractionDigits: 2 })}` },
        ],
        lineColumns: ['Payment Doc', 'Date', 'Cashier', 'Account', 'Type', 'Currency', 'Amount', 'Settled'],
        lineRows: (rec.items || []).map((i) => [
          i.paymentDocNo,
          formatIsoDate(i.paymentDate),
          i.cashierName,
          i.cashierAccount,
          i.cashAdvanceType,
          i.currencyCode,
          toNumber(i.amount),
          toNumber(i.settleAmount),
        ]),
        glEntries: await loadGlEntries(rec.docNo, rec.companyId),
      };
    }

    if (typeKey === 'direct_sales_deposit') {
      const rec = await this.prisma.salesReconciliation.findUnique({
        where: { id: sourceId },
        include: {
          company: true,
          branch: true,
          outlet: true,
          shift: true,
          cashier: true,
          lines: { include: { currency: true }, orderBy: { id: 'asc' } },
        },
      });
      if (!rec) throw new NotFoundException(`Sales Reconciliation #${sourceId} not found.`);
      assertCompanyScope(rec.companyId);
      return {
        sourceType: typeKey,
        sourceId: rec.id,
        documentType: 'Direct Sales Deposit (Day-End Recon)',
        docNo: rec.docNo,
        documentDate: formatIsoDate(rec.docDate),
        status: rec.status,
        isReconciled: rec.isDepositReconciled,
        currencyCode: rec.baseCurrencyCode,
        totalAmount: toNumber(rec.totalCollectionBase),
        remarks: rec.remark || '',
        fields: [
          { label: 'Company', value: rec.company?.name || '-' },
          { label: 'Branch / Outlet', value: `${rec.branch?.name || '-'} / ${rec.outlet?.name || '-'}` },
          { label: 'Shift / Cashier', value: `${rec.shift?.name || '-'} / ${rec.cashier?.name || '-'}` },
          { label: 'POS Gross Sales', value: `${rec.baseCurrencyCode} ${toNumber(rec.posGrossSales).toLocaleString(undefined, { minimumFractionDigits: 2 })}` },
          { label: 'Returns', value: `${rec.baseCurrencyCode} ${toNumber(rec.returnsAmount).toLocaleString(undefined, { minimumFractionDigits: 2 })}` },
          { label: 'Variance Status', value: rec.varianceStatus || '-' },
        ],
        lineColumns: ['Shift', 'Cashier', 'Bank / Safe', 'Payment Type', 'Currency', 'Amount', 'Ex. Rate', 'Base Amount'],
        lineRows: (rec.lines || []).map((l) => [
          l.shiftName,
          l.cashierName,
          l.bankOrSafe,
          l.paymentTypeName,
          l.currency?.code || '-',
          toNumber(l.amount),
          toNumber(l.exRate),
          toNumber(l.baseAmount),
        ]),
        glEntries: await loadGlEntries(rec.docNo, rec.companyId),
      };
    }

    if (typeKey === 'outlet_bank_settlement') {
      const rec = await this.prisma.outletBankDeposit.findUnique({
        where: { id: sourceId },
        include: {
          company: true,
          branch: true,
          outlet: true,
          currency: true,
          fromBankAccount: true,
          bankAccount: true,
          collectionItems: { orderBy: { id: 'asc' } },
        },
      });
      if (!rec) throw new NotFoundException(`Outlet Bank Settlement #${sourceId} not found.`);
      assertCompanyScope(rec.companyId);
      const curCode = rec.currency?.code || 'MVR';
      return {
        sourceType: typeKey,
        sourceId: rec.id,
        documentType: 'Outlet Cash Sales – Bank Settlement',
        docNo: rec.docNo,
        documentDate: formatIsoDate(rec.depositDate),
        status: rec.status,
        isReconciled: rec.isReconciled,
        currencyCode: curCode,
        totalAmount: toNumber(rec.settledAmount || rec.totalCollectionAmount),
        remarks: rec.remark || '',
        fields: [
          { label: 'Company', value: rec.company?.name || '-' },
          { label: 'Branch / Outlet', value: `${rec.branch?.name || '-'} / ${rec.outlet?.name || '-'}` },
          { label: 'Deposit Date', value: formatIsoDate(rec.depositDate) },
          { label: 'Period', value: `${formatIsoDate(rec.fromDate)} → ${formatIsoDate(rec.toDate)}` },
          { label: 'Bank Ref No', value: rec.depositBankRefNo || '-' },
          { label: 'Deposit Account', value: rec.depositAccountName || rec.bankAccount?.name || '-' },
          { label: 'From Account', value: rec.fromBankAccountName || rec.fromBankAccount?.name || 'Deposit Control Clearing (1030)' },
          { label: 'Balance', value: `${curCode} ${toNumber(rec.balance).toLocaleString(undefined, { minimumFractionDigits: 2 })}` },
        ],
        lineColumns: ['Collection Doc No', 'Collection Date', 'Collection Amount', 'Settled Amount', 'Remaining Balance'],
        lineRows: (rec.collectionItems || []).map((i) => [
          i.collectionDocNo,
          formatIsoDate(i.collectionDate),
          toNumber(i.collectionAmount),
          toNumber(i.settledAmount),
          toNumber(i.balance),
        ]),
        glEntries: await loadGlEntries(rec.docNo, rec.companyId),
      };
    }

    if (typeKey === 'assistant_cash_collection') {
      const rec = await this.prisma.cashDeposit.findUnique({
        where: { id: sourceId },
        include: { company: true, branch: true, outlet: true, fromOutlet: true, cashier: true, currencies: { include: { currency: true } } },
      });
      if (!rec) throw new NotFoundException(`Cash Collection #${sourceId} not found.`);
      assertCompanyScope(rec.companyId);
      return {
        sourceType: typeKey,
        sourceId: rec.id,
        documentType: 'Assistant Cash Collection',
        docNo: rec.docNo,
        documentDate: formatIsoDate(rec.collectionDate),
        status: rec.status,
        isReconciled: rec.isReconciled,
        currencyCode: rec.baseCurrencyCode,
        totalAmount: toNumber(rec.totalBaseAmount),
        remarks: rec.remark || '',
        fields: [
          { label: 'Company', value: rec.company?.name || '-' },
          { label: 'Branch / Outlet', value: `${rec.branch?.name || '-'} / ${rec.outlet?.name || '-'}` },
          { label: 'From Outlet', value: rec.fromOutlet?.name || '-' },
          { label: 'Envelope No', value: rec.envelopeNo || '-' },
          { label: 'Assistant Cashier', value: rec.cashier?.name || '-' },
        ],
        lineColumns: ['Currency', 'Submitted', 'Received', 'Ex. Rate', 'Base Amount'],
        lineRows: (rec.currencies || []).map((c) => [
          c.currency?.code || '-',
          toNumber(c.submittedAmount),
          toNumber(c.amount),
          toNumber(c.exRate),
          toNumber(c.baseAmount),
        ]),
        glEntries: await loadGlEntries(rec.docNo, rec.companyId),
      };
    }

    throw new BadRequestException(`Unsupported document source type: ${sourceType}`);
  }

  async executeDepositControlReconciliation(
    user: AuthenticatedUser,
    dto: ExecuteDepositControlReconciliationDto,
  ) {
    if (!dto.items || dto.items.length === 0) {
      throw new BadRequestException('Select at least one Receive or Pay transaction to reconcile.');
    }
    const scope = await this.resolveScopeWithFallback(user, { companyId: dto.companyId });
    const baseInfo = await this.fxResolver.getSystemBaseCurrency();

    const isDraft = dto.status === 'Draft';
    const createdId = await this.prisma.$transaction(async (tx) => {
      const verifiedItems: Array<{
        side: 'receive' | 'pay';
        sourceType: string;
        sourceId: number;
        documentType: string;
        documentNo: string;
        documentDate: Date;
        description: string;
        currencyCode: string;
        amount: Decimal;
      }> = [];
      const seenItemKeys = new Set<string>();

      for (const item of dto.items) {
        const itemKey = `${item.sourceType}:${item.sourceId}`;
        if (seenItemKeys.has(itemKey)) {
          throw new BadRequestException(`Duplicate transaction ${item.documentNo} selected more than once.`);
        }
        seenItemKeys.add(itemKey);

        if (item.sourceType === 'cashier_deposit') {
          const rec = await tx.mainCashierSettlement.findUnique({ where: { id: item.sourceId } });
          if (!rec || rec.companyId !== scope.companyId) {
            throw new NotFoundException(`Cashier Deposit ${item.documentNo} not found in authorized scope.`);
          }
          if (isDraft) {
            if (rec.isReconciled) {
              throw new BadRequestException(`Transaction ${rec.docNo} is already reconciled.`);
            }
          } else {
            const upd = await tx.mainCashierSettlement.updateMany({
              where: { id: item.sourceId, isReconciled: false },
              data: { isReconciled: true, updateUserId: user.id },
            });
            if (upd.count === 0) {
              throw new BadRequestException(`Transaction ${rec.docNo} is already reconciled.`);
            }
          }
          verifiedItems.push({
            side: 'receive',
            sourceType: item.sourceType,
            sourceId: rec.id,
            documentType: item.documentType || 'Cashier Deposit',
            documentNo: rec.docNo,
            documentDate: rec.docDate,
            description: item.description || rec.narration || `Cash Direct Deposit (${rec.fromCashierName} → ${rec.toBankName})`,
            currencyCode: rec.baseCurrencyCode || baseInfo.code,
            amount: toDecimal(rec.totalTransferBase),
          });
        } else if (item.sourceType === 'payout_reimbursement') {
          const rec = await tx.cashierPayoutReimbursement.findUnique({ where: { id: item.sourceId } });
          if (!rec || rec.companyId !== scope.companyId) {
            throw new NotFoundException(`Payout Reimbursement ${item.documentNo} not found in authorized scope.`);
          }
          if (isDraft) {
            if (rec.isReconciled) {
              throw new BadRequestException(`Transaction ${rec.docNo} is already reconciled.`);
            }
          } else {
            const upd = await tx.cashierPayoutReimbursement.updateMany({
              where: { id: item.sourceId, isReconciled: false },
              data: { isReconciled: true, updateUserId: user.id },
            });
            if (upd.count === 0) {
              throw new BadRequestException(`Transaction ${rec.docNo} is already reconciled.`);
            }
          }
          verifiedItems.push({
            side: 'receive',
            sourceType: item.sourceType,
            sourceId: rec.id,
            documentType: item.documentType || 'Pay Out Reimbursement Deposit',
            documentNo: rec.docNo,
            documentDate: rec.docDate,
            description: item.description || rec.remark || `Cashier Reimbursement (${rec.bankAccountName})`,
            currencyCode: rec.baseCurrencyCode || baseInfo.code,
            amount: toDecimal(rec.totalSettledAmount),
          });
        } else if (item.sourceType === 'direct_sales_deposit') {
          const rec = await tx.salesReconciliation.findUnique({ where: { id: item.sourceId } });
          if (!rec || rec.companyId !== scope.companyId) {
            throw new NotFoundException(`Direct Sales Deposit ${item.documentNo} not found in authorized scope.`);
          }
          if (isDraft) {
            if (rec.isDepositReconciled) {
              throw new BadRequestException(`Transaction ${rec.docNo} is already reconciled.`);
            }
          } else {
            const upd = await tx.salesReconciliation.updateMany({
              where: { id: item.sourceId, isDepositReconciled: false },
              data: { isDepositReconciled: true, updateUserId: user.id },
            });
            if (upd.count === 0) {
              throw new BadRequestException(`Transaction ${rec.docNo} is already reconciled.`);
            }
          }
          verifiedItems.push({
            side: 'receive',
            sourceType: item.sourceType,
            sourceId: rec.id,
            documentType: item.documentType || 'Direct Sales Deposit',
            documentNo: rec.docNo,
            documentDate: rec.docDate,
            description: item.description || rec.remark || `Direct Sales Deposit ${rec.docNo}`,
            currencyCode: rec.baseCurrencyCode || baseInfo.code,
            amount: toDecimal(rec.totalCollectionBase),
          });
        } else if (item.sourceType === 'outlet_bank_settlement') {
          const rec = await tx.outletBankDeposit.findUnique({
            where: { id: item.sourceId },
            include: { currency: true },
          });
          if (!rec || rec.companyId !== scope.companyId) {
            throw new NotFoundException(`Outlet Bank Settlement ${item.documentNo} not found in authorized scope.`);
          }
          if (isDraft) {
            if (rec.isReconciled) {
              throw new BadRequestException(`Transaction ${rec.docNo} is already reconciled.`);
            }
          } else {
            const upd = await tx.outletBankDeposit.updateMany({
              where: { id: item.sourceId, isReconciled: false },
              data: { isReconciled: true, updateUserId: user.id },
            });
            if (upd.count === 0) {
              throw new BadRequestException(`Transaction ${rec.docNo} is already reconciled.`);
            }
          }
          verifiedItems.push({
            side: 'pay',
            sourceType: item.sourceType,
            sourceId: rec.id,
            documentType: item.documentType || 'Outlet Cash Sales – Bank Settlement',
            documentNo: rec.docNo,
            documentDate: rec.depositDate,
            description: item.description || rec.remark || `Bank Settlement (${rec.depositBankRefNo})`,
            currencyCode: rec.currency?.code || baseInfo.code,
            amount: toDecimal(rec.settledAmount ?? rec.totalCollectionAmount),
          });
        } else if (item.sourceType === 'assistant_cash_collection') {
          const rec = await tx.cashDeposit.findUnique({ where: { id: item.sourceId }, include: { outlet: true, cashier: true } });
          if (!rec || rec.companyId !== scope.companyId) {
            throw new NotFoundException(`Assistant Cash Collection ${item.documentNo} not found in authorized scope.`);
          }
          if (isDraft) {
            if (rec.isReconciled) throw new BadRequestException(`Transaction ${rec.docNo} is already reconciled.`);
          } else {
            const upd = await tx.cashDeposit.updateMany({ where: { id: item.sourceId, isReconciled: false }, data: { isReconciled: true, updateUserId: user.id } });
            if (upd.count === 0) throw new BadRequestException(`Transaction ${rec.docNo} is already reconciled.`);
          }
          verifiedItems.push({
            side: 'receive',
            sourceType: item.sourceType,
            sourceId: rec.id,
            documentType: item.documentType || 'Assistant Cash Collection',
            documentNo: rec.docNo,
            documentDate: rec.collectionDate,
            description: item.description || rec.remark || `Cash Collection (${rec.cashier?.name || 'Assistant Cashier'} — ${rec.outlet?.name || 'Outlet'})`,
            currencyCode: rec.baseCurrencyCode || baseInfo.code,
            amount: toDecimal(rec.totalBaseAmount),
          });
        } else if (item.sourceType === 'main_cash_collection') {
          const rec = await tx.cashCollectionReceipt.findUnique({ where: { id: item.sourceId } });
          if (!rec || rec.companyId !== scope.companyId) {
            throw new NotFoundException(`Main Cash Collection ${item.documentNo} not found in authorized scope.`);
          }
          if (isDraft) {
            if (rec.isReconciled) throw new BadRequestException(`Transaction ${rec.docNo} is already reconciled.`);
          } else {
            const upd = await tx.cashCollectionReceipt.updateMany({ where: { id: item.sourceId, isReconciled: false }, data: { isReconciled: true, updateUserId: user.id } });
            if (upd.count === 0) throw new BadRequestException(`Transaction ${rec.docNo} is already reconciled.`);
          }
          verifiedItems.push({
            side: 'receive',
            sourceType: item.sourceType,
            sourceId: rec.id,
            documentType: item.documentType || 'Main Cash Collection Receipt',
            documentNo: rec.docNo,
            documentDate: rec.receiptDate,
            description: item.description || rec.narration || `Received from ${rec.receivedFromName}`,
            currencyCode: rec.baseCurrencyCode || baseInfo.code,
            amount: toDecimal(rec.receiptBaseAmt),
          });
        } else if (item.sourceType === 'assistant_cash_payment') {
          const rec = await tx.cashierPayment.findUnique({ where: { id: item.sourceId } });
          if (!rec || rec.companyId !== scope.companyId) {
            throw new NotFoundException(`Assistant Cashier Payment ${item.documentNo} not found in authorized scope.`);
          }
          if (isDraft) {
            if (rec.isReconciled) throw new BadRequestException(`Transaction ${rec.docNo} is already reconciled.`);
          } else {
            const upd = await tx.cashierPayment.updateMany({ where: { id: item.sourceId, isReconciled: false }, data: { isReconciled: true, updateUserId: user.id } });
            if (upd.count === 0) throw new BadRequestException(`Transaction ${rec.docNo} is already reconciled.`);
          }
          verifiedItems.push({
            side: 'pay',
            sourceType: item.sourceType,
            sourceId: rec.id,
            documentType: item.documentType || 'Assistant Cashier Payment',
            documentNo: rec.docNo,
            documentDate: rec.paymentDate,
            description: item.description || rec.narration || `${rec.cashierName} → ${rec.vendorName}`,
            currencyCode: rec.baseCurrencyCode || baseInfo.code,
            amount: toDecimal(rec.baseAmount || rec.amount),
          });
        } else if (item.sourceType === 'assistant_cash_settlement') {
          const rec = await tx.cashierSettlement.findUnique({ where: { id: item.sourceId } });
          if (!rec || rec.companyId !== scope.companyId) {
            throw new NotFoundException(`Assistant Cashier Settlement ${item.documentNo} not found in authorized scope.`);
          }
          if (isDraft) {
            if (rec.isReconciled) throw new BadRequestException(`Transaction ${rec.docNo} is already reconciled.`);
          } else {
            const upd = await tx.cashierSettlement.updateMany({ where: { id: item.sourceId, isReconciled: false }, data: { isReconciled: true, updateUserId: user.id } });
            if (upd.count === 0) throw new BadRequestException(`Transaction ${rec.docNo} is already reconciled.`);
          }
          verifiedItems.push({
            side: 'pay',
            sourceType: item.sourceType,
            sourceId: rec.id,
            documentType: item.documentType || 'Assistant Cashier Settlement',
            documentNo: rec.docNo,
            documentDate: rec.docDate,
            description: item.description || rec.narration || `Handover: ${rec.fromCashierName} → ${rec.toCashierName}`,
            currencyCode: rec.baseCurrencyCode || baseInfo.code,
            amount: toDecimal(rec.totalTransferBase),
          });
        } else if (item.sourceType === 'main_cash_payment') {
          const rec = await tx.mainCashierPayment.findUnique({ where: { id: item.sourceId } });
          if (!rec || rec.companyId !== scope.companyId) {
            throw new NotFoundException(`Main Cashier Payment ${item.documentNo} not found in authorized scope.`);
          }
          if (isDraft) {
            if (rec.isReconciled) throw new BadRequestException(`Transaction ${rec.docNo} is already reconciled.`);
          } else {
            const upd = await tx.mainCashierPayment.updateMany({ where: { id: item.sourceId, isReconciled: false }, data: { isReconciled: true, updateUserId: user.id } });
            if (upd.count === 0) throw new BadRequestException(`Transaction ${rec.docNo} is already reconciled.`);
          }
          verifiedItems.push({
            side: 'pay',
            sourceType: item.sourceType,
            sourceId: rec.id,
            documentType: item.documentType || 'Main Cashier Payment',
            documentNo: rec.docNo,
            documentDate: rec.paymentDate,
            description: item.description || rec.narration || `${rec.cashierName || 'Main Cashier'} → ${rec.vendorName}`,
            currencyCode: rec.baseCurrencyCode || baseInfo.code,
            amount: toDecimal(rec.baseAmount || rec.amount),
          });
        } else if (item.sourceType === 'main_cash_settlement_cash') {
          const rec = await tx.mainCashierSettlement.findUnique({ where: { id: item.sourceId } });
          if (!rec || rec.companyId !== scope.companyId) {
            throw new NotFoundException(`Main Cashier Settlement ${item.documentNo} not found in authorized scope.`);
          }
          if (isDraft) {
            if (rec.isCashReconciled) throw new BadRequestException(`Transaction ${rec.docNo} is already cash-reconciled.`);
          } else {
            const upd = await tx.mainCashierSettlement.updateMany({ where: { id: item.sourceId, isCashReconciled: false }, data: { isCashReconciled: true, updateUserId: user.id } });
            if (upd.count === 0) throw new BadRequestException(`Transaction ${rec.docNo} is already cash-reconciled.`);
          }
          verifiedItems.push({
            side: 'pay',
            sourceType: item.sourceType,
            sourceId: rec.id,
            documentType: item.documentType || 'Main Cashier Settlement (to Bank)',
            documentNo: rec.docNo,
            documentDate: rec.docDate,
            description: item.description || rec.narration || `Bank Handover: ${rec.fromCashierName} → ${rec.toBankName}`,
            currencyCode: rec.baseCurrencyCode || baseInfo.code,
            amount: toDecimal(rec.totalTransferBase),
          });
        } else if (item.sourceType === 'payout_reimbursement_recon') {
          const rec = await tx.cashierPayoutReimbursement.findUnique({ where: { id: item.sourceId } });
          if (!rec || rec.companyId !== scope.companyId) {
            throw new NotFoundException(`Payout Reimbursement ${item.documentNo} not found in authorized scope.`);
          }
          if (isDraft) {
            if (rec.isReimbReconciled) throw new BadRequestException(`Transaction ${rec.docNo} is already reimbursement-reconciled.`);
          } else {
            const upd = await tx.cashierPayoutReimbursement.updateMany({ where: { id: item.sourceId, isReimbReconciled: false }, data: { isReimbReconciled: true, updateUserId: user.id } });
            if (upd.count === 0) throw new BadRequestException(`Transaction ${rec.docNo} is already reimbursement-reconciled.`);
          }
          verifiedItems.push({
            side: 'receive',
            sourceType: item.sourceType,
            sourceId: rec.id,
            documentType: item.documentType || 'Cashier Payout Reimbursement',
            documentNo: rec.docNo,
            documentDate: rec.docDate,
            description: item.description || rec.remark || `Reimbursement Deposit via ${rec.bankAccountName}`,
            currencyCode: rec.baseCurrencyCode || baseInfo.code,
            amount: toDecimal(rec.totalSettledAmount),
          });
        } else if (item.sourceType === 'float_reimbursement_recon') {
          const rec = await tx.floatReimbursement.findUnique({ where: { id: item.sourceId } });
          if (!rec || rec.companyId !== scope.companyId) {
            throw new NotFoundException(`Float Reimbursement ${item.documentNo} not found in authorized scope.`);
          }
          if (isDraft) {
            if (rec.isReconciled) throw new BadRequestException(`Transaction ${rec.docNo} is already reconciled.`);
          } else {
            const upd = await tx.floatReimbursement.updateMany({ where: { id: item.sourceId, isReconciled: false }, data: { isReconciled: true, updateUserId: user.id } });
            if (upd.count === 0) throw new BadRequestException(`Transaction ${rec.docNo} is already reconciled.`);
          }
          verifiedItems.push({
            side: 'pay',
            sourceType: item.sourceType,
            sourceId: rec.id,
            documentType: item.documentType || 'Petty Cash Float Reimbursement',
            documentNo: rec.docNo,
            documentDate: rec.docDate,
            description: item.description || rec.narration || `Float Replenishment — ${rec.floatAccountName}`,
            currencyCode: rec.baseCurrencyCode || baseInfo.code,
            amount: toDecimal(rec.reimburseAmount),
          });
        } else {
          throw new BadRequestException(`Unsupported deposit control source type "${item.sourceType}".`);
        }
      }

      // Normalize all selected Receive & Pay items to System Base Currency before computing Reconciliation Balance
      let authTotalReceive = new Decimal(0);
      let authTotalPay = new Decimal(0);
      for (const item of verifiedItems) {
        const curCode = String(item.currencyCode || baseInfo.code).toUpperCase();
        let amtInBase = item.amount;
        if (curCode !== String(baseInfo.code || '').toUpperCase() && typeof this.fxResolver?.convertToBase === 'function') {
          const conv = await this.fxResolver.convertToBase(item.amount, curCode);
          amtInBase = conv.baseAmount;
        }
        if (item.side === 'receive') authTotalReceive = authTotalReceive.plus(amtInBase);
        else authTotalPay = authTotalPay.plus(amtInBase);
      }
      authTotalReceive = roundMoney(authTotalReceive);
      authTotalPay = roundMoney(authTotalPay);
      const authBalance = roundMoney(authTotalReceive.minus(authTotalPay));

      const docNo = await this.numberSeries.allocateNextNumber('FRM-CCD-BRECON', {
        branchId: scope.branchId,
        tx,
        fallbackPrefix: `BREC-${new Date().getUTCFullYear()}-`,
      });
      const reconType: 'bank' | 'cash' | 'reimbursement' =
        dto.reconciliationType === 'cash' || dto.reconciliationType === 'reimbursement'
          ? dto.reconciliationType
          : 'bank';
      const recon = await tx.depositControlReconciliation.create({
        data: {
          docNo,
          reconciliationDate: parseDateOnly(dto.reconciliationDate),
          fromDate: parseDateOnly(dto.fromDate),
          toDate: parseDateOnly(dto.toDate),
          companyId: scope.companyId,
          reconciliationType: reconType,
          reconciliationAccountName: dto.reconciliationAccountName || 'Deposit Control Account',
          currencyCode: dto.currencyCode || baseInfo.code,
          totalReceiveAmount: toPrismaDecimal(authTotalReceive),
          totalPayAmount: toPrismaDecimal(authTotalPay),
          balanceAmount: toPrismaDecimal(authBalance),
          remarks: dto.remarks || '',
          status: isDraft ? 'Draft' : 'Reconciled',
          reconciledById: user.id,
          reconciledByName: user.fullName,
          createUserId: user.id,
          updateUserId: user.id,
        },
      });

      await tx.depositControlReconciliationItem.createMany({
        data: verifiedItems.map((item) => ({
          reconciliationId: recon.id,
          side: item.side,
          sourceType: item.sourceType,
          sourceId: item.sourceId,
          documentType: item.documentType,
          documentNo: item.documentNo,
          documentDate: item.documentDate,
          description: item.description,
          currencyCode: item.currencyCode,
          amount: toPrismaDecimal(item.amount),
        })),
      });

      if (this.changeLogService) {
        await this.changeLogService.logCreate({
          tableName: 'DepositControlReconciliation',
          recordId: recon.id,
          recordCode: recon.docNo,
          newValues: { ...recon, itemCount: verifiedItems.length },
          actor: user,
          tx,
        });
      }

      await this.auditService.log({
        entityType: 'deposit_control_reconciliation',
        entityId: recon.id,
        docNo: recon.docNo,
        action: isDraft ? 'SAVE_DRAFT' : 'RECONCILE',
        step: `${isDraft ? 'Saved Draft Reconciliation for' : 'Reconciled'} ${verifiedItems.length} transaction(s) in ${recon.reconciliationAccountName} (Receive: ${toNumber(authTotalReceive)}, Pay: ${toNumber(authTotalPay)}, Balance: ${toNumber(authBalance)})`,
        toStatus: isDraft ? 'Draft' : 'Reconciled',
        performedById: user.id,
        performedByName: user.fullName,
        remarks: dto.remarks || null,
        tx,
      });

      return recon.id;
    });

    const history = await this.listDepositControlHistory(user, { companyId: scope.companyId });
    return history.find((h) => h.id === createdId);
  }

  async getSettlementControlReport(
    user: AuthenticatedUser,
    query?: { toDate?: string; companyId?: number; includePending?: boolean },
  ) {
    const scope = await getEffectiveScope(this.prisma, user);
    const asOfDateStr =
      query?.toDate && /^\d{4}-\d{2}-\d{2}$/.test(query.toDate.trim())
        ? query.toDate.trim()
        : formatIsoDate(new Date());
    const asOfDate = parseDateOnly(asOfDateStr);
    const includePending = query?.includePending !== false;

    const excludedStatuses = includePending
      ? ['Draft', 'Rejected', 'Cancelled', 'Reversed']
      : ['Draft', 'Pending Approval', 'Rejected', 'Cancelled', 'Reversed'];

    const baseInfo = await this.fxResolver.getSystemBaseCurrency();
    const baseCodeUpper = String(baseInfo.code || '').toUpperCase();

    // Resolve Assistant / Main Cashier Cash GL IDs from Account Determination
    const assistantCashGlIds = new Set<number>();
    const mainCashGlIds = new Set<number>();
    if (typeof this.prisma.glAccountMapping?.findMany === 'function') {
      const cashMappings = await this.prisma.glAccountMapping.findMany({
        where: {
          isActive: true,
          mappingKey: { in: ['ASSISTANT_CASHIER_CASH', 'MAIN_CASHIER_CASH'] },
          ...(query?.companyId
            ? { OR: [{ companyId: null }, { companyId: query.companyId }] }
            : {}),
        },
        select: { mappingKey: true, companyId: true, glAccountId: true },
      });
      const pickCashGl = (key: string, target: Set<number>) => {
        const companyOverrides = query?.companyId
          ? cashMappings.filter((m) => m.mappingKey === key && m.companyId === query.companyId)
          : [];
        const chosen = companyOverrides.length > 0
          ? companyOverrides
          : cashMappings.filter((m) => m.mappingKey === key);
        for (const m of chosen) {
          if (m.glAccountId) target.add(m.glAccountId);
        }
      };
      pickCashGl('ASSISTANT_CASHIER_CASH', assistantCashGlIds);
      pickCashGl('MAIN_CASHIER_CASH', mainCashGlIds);
    }

    const cdWhere: Prisma.CashDepositWhereInput = {
      collectionDate: { lte: asOfDate },
      status: { notIn: excludedStatuses },
    };
    const cpWhere: Prisma.CashierPaymentWhereInput = {
      paymentDate: { lte: asOfDate },
      approvalStatus: { notIn: excludedStatuses },
    };
    const csWhere: Prisma.CashierSettlementWhereInput = {
      docDate: { lte: asOfDate },
      status: { notIn: excludedStatuses },
    };
    const ccrWhere: Prisma.CashCollectionReceiptWhereInput = {
      receiptDate: { lte: asOfDate },
      postedStatus: { notIn: excludedStatuses },
    };
    const mpWhere: Prisma.MainCashierPaymentWhereInput = {
      paymentDate: { lte: asOfDate },
      approvalStatus: { notIn: excludedStatuses },
    };
    const mcsWhere: Prisma.MainCashierSettlementWhereInput = {
      docDate: { lte: asOfDate },
      status: { notIn: excludedStatuses },
    };
    const obdWhere: Prisma.OutletBankDepositWhereInput = {
      depositDate: { lte: asOfDate },
      processFlowDecision: 'bank',
      status: { notIn: excludedStatuses },
    };
    const prWhere: Prisma.CashierPayoutReimbursementWhereInput = {
      docDate: { lte: asOfDate },
      status: { notIn: excludedStatuses },
    };

    applyEntityScopeToWhere(cdWhere as Record<string, unknown>, scope, { companyId: query?.companyId }, { includeOutlet: true });
    applyEntityScopeToWhere(cpWhere as Record<string, unknown>, scope, { companyId: query?.companyId }, { includeOutlet: true });
    applyEntityScopeToWhere(csWhere as Record<string, unknown>, scope, { companyId: query?.companyId }, { includeOutlet: true });
    applyEntityScopeToWhere(ccrWhere as Record<string, unknown>, scope, { companyId: query?.companyId }, { includeOutlet: true });
    applyEntityScopeToWhere(mpWhere as Record<string, unknown>, scope, { companyId: query?.companyId }, { includeOutlet: true });
    applyEntityScopeToWhere(mcsWhere as Record<string, unknown>, scope, { companyId: query?.companyId }, { includeOutlet: true });
    applyEntityScopeToWhere(obdWhere as Record<string, unknown>, scope, { companyId: query?.companyId }, { includeBranch: true, allowNullOutlet: true });
    applyEntityScopeToWhere(prWhere as Record<string, unknown>, scope, { companyId: query?.companyId }, { includeBranch: true, includeOutlet: false });

    const [
      cashDeposits,
      cashierPayments,
      cashierSettlements,
      mainReceipts,
      mainPayments,
      mainSettlements,
      bankDeposits,
      payoutReimbs,
    ] = await Promise.all([
      this.prisma.cashDeposit.findMany({
        where: cdWhere,
        include: { outlet: true, fromOutlet: true, cashier: true },
        orderBy: [{ collectionDate: 'desc' }, { id: 'desc' }],
      }),
      this.prisma.cashierPayment.findMany({
        where: cpWhere,
        include: { currency: true, cashier: true },
        orderBy: [{ paymentDate: 'desc' }, { id: 'desc' }],
      }),
      this.prisma.cashierSettlement.findMany({
        where: csWhere,
        orderBy: [{ docDate: 'desc' }, { id: 'desc' }],
      }),
      this.prisma.cashCollectionReceipt.findMany({
        where: ccrWhere,
        orderBy: [{ receiptDate: 'desc' }, { id: 'desc' }],
      }),
      this.prisma.mainCashierPayment.findMany({
        where: mpWhere,
        include: { currency: true, cashier: true },
        orderBy: [{ paymentDate: 'desc' }, { id: 'desc' }],
      }),
      this.prisma.mainCashierSettlement.findMany({
        where: mcsWhere,
        include: { toBankAccount: { include: { glAccount: true } } },
        orderBy: [{ docDate: 'desc' }, { id: 'desc' }],
      }),
      this.prisma.outletBankDeposit.findMany({
        where: obdWhere,
        include: {
          currency: true,
          collectionItems: true,
          fromBankAccount: { include: { glAccount: true } },
        },
        orderBy: [{ depositDate: 'desc' }, { id: 'desc' }],
      }),
      this.prisma.cashierPayoutReimbursement.findMany({
        where: prWhere,
        include: { items: true, glAccount: true },
        orderBy: [{ docDate: 'desc' }, { id: 'desc' }],
      }),
    ]);

    const toBase = async (amt: Decimal | number, curCode?: string | null) => {
      const code = String(curCode || baseCodeUpper).toUpperCase();
      const dec = toDecimal(amt || 0);
      if (code === baseCodeUpper || typeof this.fxResolver?.convertToBase !== 'function') {
        return roundMoney(dec);
      }
      const conv = await this.fxResolver.convertToBase(dec, code);
      return roundMoney(conv.baseAmount);
    };

    // 1. Pending Bank Settlement as of toDate & track Deposit Control outflows per bank/clearing account
    const bankClearingMap = new Map<
      string,
      {
        key: string;
        label: string;
        glCode: string | null;
        settlementsIn: Decimal;
        reimbursementsIn: Decimal;
        bankDepositsOut: Decimal;
      }
    >();
    const touchBankClearing = (rawLabel?: string | null, glCode?: string | null) => {
      const cleanCode = glCode ? String(glCode).trim() : null;
      const cleanLabel = String(rawLabel || cleanCode || 'Deposit Control Clearing').trim();
      const key = (cleanCode || cleanLabel).toUpperCase();
      if (!bankClearingMap.has(key)) {
        bankClearingMap.set(key, {
          key,
          label: cleanLabel,
          glCode: cleanCode,
          settlementsIn: new Decimal(0),
          reimbursementsIn: new Decimal(0),
          bankDepositsOut: new Decimal(0),
        });
      }
      const entry = bankClearingMap.get(key)!;
      if (!entry.glCode && cleanCode) entry.glCode = cleanCode;
      return entry;
    };

    const settledByDepositId = new Map<number, Decimal>();
    let totalBankDepositsBase = new Decimal(0);
    for (const bd of bankDeposits) {
      const bdCur = bd.currency?.code || baseCodeUpper;
      const bdTotalDec = toDecimal(bd.settledAmount || bd.totalCollectionAmount || 0);
      const bdBase = await toBase(bdTotalDec, bdCur);
      totalBankDepositsBase = totalBankDepositsBase.plus(bdBase);
      const bdFromGl = bd.fromBankAccount?.glAccount?.code || null;
      const bdFromLabel =
        bd.fromBankAccount?.name ||
        bd.fromBankAccountName ||
        bdFromGl ||
        bd.fromBankAccount?.accountNo ||
        'Deposit Control Clearing';
      const clearingEntry = touchBankClearing(bdFromLabel, bdFromGl);
      clearingEntry.bankDepositsOut = clearingEntry.bankDepositsOut.plus(bdBase);
      for (const item of bd.collectionItems || []) {
        if (!item.cashDepositId) continue;
        const itemBase = await toBase(toDecimal(item.settledAmount || 0), bdCur);
        const prev = settledByDepositId.get(item.cashDepositId) || new Decimal(0);
        settledByDepositId.set(item.cashDepositId, prev.plus(itemBase));
      }
    }

    const asOfMs = asOfDate.getTime();
    let totalCollectionsBase = new Decimal(0);
    let pendingSettlementTotal = new Decimal(0);
    const pendingSettlementRows: Array<{
      id: number;
      docNo: string;
      collectionDate: string | null;
      fromOutlet: string;
      outlet: string;
      envelopeNo: string;
      cashierName: string;
      status: string;
      originalBase: number;
      settledAsOfDate: number;
      pendingBalance: number;
      daysPending: number;
    }> = [];

    for (const d of cashDeposits) {
      const origBase = roundMoney(toDecimal(d.totalBaseAmount || 0));
      totalCollectionsBase = totalCollectionsBase.plus(origBase);
      const settledBase = roundMoney(settledByDepositId.get(d.id) || new Decimal(0));
      const pendingBal = roundMoney(origBase.minus(settledBase));
      if (pendingBal.gt(0.009)) {
        pendingSettlementTotal = pendingSettlementTotal.plus(pendingBal);
        const daysPending = Math.max(
          0,
          Math.floor((asOfMs - new Date(d.collectionDate).getTime()) / (1000 * 60 * 60 * 24)),
        );
        pendingSettlementRows.push({
          id: d.id,
          docNo: d.docNo,
          collectionDate: formatIsoDate(d.collectionDate),
          fromOutlet: d.fromOutlet?.name || d.outlet?.name || '-',
          outlet: d.outlet?.name || '-',
          envelopeNo: d.envelopeNo || '-',
          cashierName: d.cashier?.name || '-',
          status: d.status,
          originalBase: toNumber(origBase),
          settledAsOfDate: toNumber(settledBase),
          pendingBalance: toNumber(pendingBal),
          daysPending,
        });
      }
    }

    // 2. Assistant Cashier On-Hand Balance as of toDate
    const asstByCashier = new Map<
      string,
      { cashierId: number | null; cashierName: string; collectionsIn: Decimal; paymentsOut: Decimal; settlementsOut: Decimal }
    >();
    const touchAsst = (id: number | null, name: string) => {
      const key = id != null ? `id:${id}` : `name:${(name || 'Unknown').toLowerCase()}`;
      if (!asstByCashier.has(key)) {
        asstByCashier.set(key, {
          cashierId: id,
          cashierName: name || 'Assistant Cashier',
          collectionsIn: new Decimal(0),
          paymentsOut: new Decimal(0),
          settlementsOut: new Decimal(0),
        });
      }
      return asstByCashier.get(key)!;
    };
    const assistantMovements: Array<{
      date: string | null;
      docType: string;
      docNo: string;
      cashierName: string;
      direction: 'IN' | 'OUT';
      amountBase: number;
      status: string;
      description: string;
    }> = [];

    for (const d of cashDeposits) {
      const amt = roundMoney(toDecimal(d.totalBaseAmount || 0));
      const cName = d.cashier?.name || 'Assistant Cashier';
      touchAsst(d.cashierId ?? null, cName).collectionsIn = touchAsst(d.cashierId ?? null, cName).collectionsIn.plus(amt);
      assistantMovements.push({
        date: formatIsoDate(d.collectionDate),
        docType: 'Outlet Cash Collection',
        docNo: d.docNo,
        cashierName: cName,
        direction: 'IN',
        amountBase: toNumber(amt),
        status: d.status,
        description: `Collected from ${d.fromOutlet?.name || d.outlet?.name || 'Outlet'} (Env: ${d.envelopeNo || '-'})`,
      });
    }

    let totalAsstPaymentsBase = new Decimal(0);
    for (const p of cashierPayments) {
      const amt = roundMoney(toDecimal(p.baseAmount || 0));
      totalAsstPaymentsBase = totalAsstPaymentsBase.plus(amt);
      const cName = p.cashier?.name || p.cashierName || p.requesterName || 'Assistant Cashier';
      touchAsst(p.cashierId ?? null, cName).paymentsOut = touchAsst(p.cashierId ?? null, cName).paymentsOut.plus(amt);
      assistantMovements.push({
        date: formatIsoDate(p.paymentDate),
        docType: 'Cashier Payment',
        docNo: p.paymentVoucherNo || p.docNo,
        cashierName: cName,
        direction: 'OUT',
        amountBase: toNumber(amt),
        status: p.approvalStatus,
        description: `${p.vendorName || '-'} (${p.cashAdvanceType})`,
      });
    }

    let totalAsstSettlementsBase = new Decimal(0);
    for (const s of cashierSettlements) {
      const amt = roundMoney(toDecimal(s.totalTransferBase || 0));
      totalAsstSettlementsBase = totalAsstSettlementsBase.plus(amt);
      const cName = s.fromCashierName || 'Assistant Cashier';
      touchAsst(s.fromCashierId ?? null, cName).settlementsOut = touchAsst(s.fromCashierId ?? null, cName).settlementsOut.plus(amt);
      assistantMovements.push({
        date: formatIsoDate(s.docDate),
        docType: 'Cashier Settlement',
        docNo: s.docNo,
        cashierName: cName,
        direction: 'OUT',
        amountBase: toNumber(amt),
        status: s.status,
        description: `Handover to ${s.toCashierName || 'Main Cashier'}`,
      });
    }

    // Classify payout reimbursements by target GL account:
    //   - ASSISTANT_CASHIER_CASH (e.g. ASAC) -> replenishes Assistant Cashier On-Hand
    //   - MAIN_CASHIER_CASH (e.g. MCASH)     -> replenishes Main Cashier On-Hand
    //   - Any Bank / Clearing GL             -> Bank / Clearing Accounts section
    const reimbSumByKey = new Map<string, Decimal>();
    let totalPayoutReimbBase = new Decimal(0);
    let assistantReimbInTotal = new Decimal(0);
    let mainReimbInTotal = new Decimal(0);
    let bankClearingReimbInTotal = new Decimal(0);
    const assistantReimbDocs: Array<typeof payoutReimbs[number]> = [];
    const mainReimbDocs: Array<typeof payoutReimbs[number]> = [];

    for (const pr of payoutReimbs) {
      const prAmt = roundMoney(toDecimal(pr.totalSettledAmount || 0));
      totalPayoutReimbBase = totalPayoutReimbBase.plus(prAmt);
      for (const item of pr.items || []) {
        const k = `${item.sourceTable}:${item.sourcePaymentId}`;
        const prev = reimbSumByKey.get(k) || new Decimal(0);
        reimbSumByKey.set(k, prev.plus(toDecimal(item.settleAmount || 0)));
      }
      const targetGlId = pr.glAccountId ?? pr.glAccount?.id ?? null;
      if (targetGlId && assistantCashGlIds.has(targetGlId)) {
        assistantReimbInTotal = assistantReimbInTotal.plus(prAmt);
        assistantReimbDocs.push(pr);
      } else if (targetGlId && mainCashGlIds.has(targetGlId)) {
        mainReimbInTotal = mainReimbInTotal.plus(prAmt);
        mainReimbDocs.push(pr);
      } else {
        bankClearingReimbInTotal = bankClearingReimbInTotal.plus(prAmt);
        const glCode = pr.glAccount?.code || null;
        const label = glCode || pr.glAccount?.name || pr.bankAccountName || 'Deposit Control Clearing';
        const entry = touchBankClearing(label, glCode);
        entry.reimbursementsIn = entry.reimbursementsIn.plus(prAmt);
      }
    }

    // Add Assistant Cashier Reimbursement IN movements
    for (const pr of assistantReimbDocs) {
      const amt = roundMoney(toDecimal(pr.totalSettledAmount || 0));
      assistantMovements.push({
        date: formatIsoDate(pr.docDate),
        docType: 'Payout Reimbursement',
        docNo: pr.docNo,
        cashierName: pr.glAccount?.name || pr.bankAccountName || 'Assistant Cashier Cash',
        direction: 'IN',
        amountBase: toNumber(amt),
        status: pr.status,
        description: `Reimbursed to ${pr.glAccount?.code || pr.bankAccountName || 'Assistant Cash GL'}`,
      });
    }

    const assistantCashierSummary = Array.from(asstByCashier.values()).map((a) => ({
      cashierId: a.cashierId,
      cashierName: a.cashierName,
      collectionsIn: toNumber(roundMoney(a.collectionsIn)),
      paymentsOut: toNumber(roundMoney(a.paymentsOut)),
      settlementsOut: toNumber(roundMoney(a.settlementsOut)),
      onHandBalance: toNumber(roundMoney(a.collectionsIn.minus(a.paymentsOut).minus(a.settlementsOut))),
    }));
    const assistantCashierOnHandTotal = roundMoney(
      totalCollectionsBase
        .minus(totalAsstPaymentsBase)
        .minus(totalAsstSettlementsBase)
        .plus(assistantReimbInTotal),
    );
    assistantMovements.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));

    // 3. Main Cashier On-Hand Balance as of toDate
    const mainByCashier = new Map<
      string,
      { cashierId: number | null; cashierName: string; collectionsIn: Decimal; paymentsOut: Decimal; settlementsOut: Decimal }
    >();
    const touchMain = (id: number | null, name: string) => {
      const key = id != null ? `id:${id}` : `name:${(name || 'Main Cashier').toLowerCase()}`;
      if (!mainByCashier.has(key)) {
        mainByCashier.set(key, {
          cashierId: id,
          cashierName: name || 'Main Cashier',
          collectionsIn: new Decimal(0),
          paymentsOut: new Decimal(0),
          settlementsOut: new Decimal(0),
        });
      }
      return mainByCashier.get(key)!;
    };
    const mainMovements: Array<{
      date: string | null;
      docType: string;
      docNo: string;
      cashierName: string;
      direction: 'IN' | 'OUT';
      amountBase: number;
      status: string;
      description: string;
    }> = [];

    let totalMainReceiptsBase = new Decimal(0);
    let totalMainReceiptsSettlementBase = new Decimal(0);
    let totalMainReceiptDiffBase = new Decimal(0);
    for (const r of mainReceipts) {
      const amt = roundMoney(toDecimal(r.receiptBaseAmt || 0));
      totalMainReceiptsBase = totalMainReceiptsBase.plus(amt);
      totalMainReceiptsSettlementBase = totalMainReceiptsSettlementBase.plus(toDecimal(r.settlementBaseAmt || 0));
      totalMainReceiptDiffBase = totalMainReceiptDiffBase.plus(toDecimal(r.differenceBaseAmt || 0));
      const cName = r.postedByName || 'Main Cashier';
      touchMain(null, cName).collectionsIn = touchMain(null, cName).collectionsIn.plus(amt);
      mainMovements.push({
        date: formatIsoDate(r.receiptDate),
        docType: 'Main Cash Collection Receipt',
        docNo: r.receiptVoucherNo || r.docNo,
        cashierName: cName,
        direction: 'IN',
        amountBase: toNumber(amt),
        status: r.postedStatus,
        description: `Collected from ${r.receivedFromName || '-'} (${r.settledDocNo || '-'})`,
      });
    }

    let totalMainPaymentsBase = new Decimal(0);
    for (const p of mainPayments) {
      const amt = roundMoney(toDecimal(p.baseAmount || 0));
      totalMainPaymentsBase = totalMainPaymentsBase.plus(amt);
      const cName = p.cashier?.name || p.cashierName || p.requesterName || 'Main Cashier';
      touchMain(p.cashierId ?? null, cName).paymentsOut = touchMain(p.cashierId ?? null, cName).paymentsOut.plus(amt);
      mainMovements.push({
        date: formatIsoDate(p.paymentDate),
        docType: 'Main Cashier Payment',
        docNo: p.paymentVoucherNo || p.docNo,
        cashierName: cName,
        direction: 'OUT',
        amountBase: toNumber(amt),
        status: p.approvalStatus,
        description: `${p.vendorName || '-'} (${p.cashAdvanceType})`,
      });
    }

    let totalMainSettlementsBase = new Decimal(0);
    for (const s of mainSettlements) {
      const amt = roundMoney(toDecimal(s.totalTransferBase || 0));
      totalMainSettlementsBase = totalMainSettlementsBase.plus(amt);
      const cName = s.fromCashierName || 'Main Cashier';
      touchMain(s.fromCashierId ?? null, cName).settlementsOut = touchMain(s.fromCashierId ?? null, cName).settlementsOut.plus(amt);
      const bankGlCode = s.toBankAccount?.glAccount?.code || null;
      const bankLabel =
        s.toBankAccount?.name ||
        s.toBankName ||
        bankGlCode ||
        s.toBankAccount?.accountNo ||
        'Deposit Control Clearing';
      const clearingEntry = touchBankClearing(bankLabel, bankGlCode);
      clearingEntry.settlementsIn = clearingEntry.settlementsIn.plus(amt);
      mainMovements.push({
        date: formatIsoDate(s.docDate),
        docType: 'Main Cashier Settlement',
        docNo: s.docNo,
        cashierName: cName,
        direction: 'OUT',
        amountBase: toNumber(amt),
        status: s.status,
        description: `Deposit to ${bankLabel}`,
      });
    }

    // Add Main Cashier Reimbursement IN movements
    for (const pr of mainReimbDocs) {
      const amt = roundMoney(toDecimal(pr.totalSettledAmount || 0));
      mainMovements.push({
        date: formatIsoDate(pr.docDate),
        docType: 'Payout Reimbursement',
        docNo: pr.docNo,
        cashierName: pr.glAccount?.name || pr.bankAccountName || 'Main Cashier Cash',
        direction: 'IN',
        amountBase: toNumber(amt),
        status: pr.status,
        description: `Reimbursed to ${pr.glAccount?.code || pr.bankAccountName || 'Main Cash GL'}`,
      });
    }

    const mainCashierSummary = Array.from(mainByCashier.values()).map((m) => ({
      cashierId: m.cashierId,
      cashierName: m.cashierName,
      collectionsIn: toNumber(roundMoney(m.collectionsIn)),
      paymentsOut: toNumber(roundMoney(m.paymentsOut)),
      settlementsOut: toNumber(roundMoney(m.settlementsOut)),
      onHandBalance: toNumber(roundMoney(m.collectionsIn.minus(m.paymentsOut).minus(m.settlementsOut))),
    }));
    const mainCashierOnHandTotal = roundMoney(
      totalMainReceiptsBase
        .minus(totalMainPaymentsBase)
        .minus(totalMainSettlementsBase)
        .plus(mainReimbInTotal),
    );
    mainMovements.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));

    // 4. Pending Payout Reimbursements as of toDate (supports partial reimbursements!)

    let pendingReimbursementTotal = new Decimal(0);
    const pendingReimbursementRows: Array<{
      key: string;
      sourceTable: 'cashier_payment' | 'main_cashier_payment';
      paymentDocNo: string;
      docNo: string;
      paymentDate: string | null;
      cashierName: string;
      cashierLevel: string;
      vendor: string;
      currencyCode: string;
      originalAmount: number;
      reimbursedAsOfDate: number;
      pendingBalance: number;
      originalBase: number;
      reimbursedBaseAsOfDate: number;
      pendingBalanceBase: number;
      status: string;
    }> = [];

    const pushPendingReimb = (
      sourceTable: 'cashier_payment' | 'main_cashier_payment',
      p: (typeof cashierPayments)[number] | (typeof mainPayments)[number],
    ) => {
      const origAmt = roundMoney(toDecimal(p.amount || 0));
      const origBase = roundMoney(toDecimal(p.baseAmount || 0));
      const reimbAmt = roundMoney(reimbSumByKey.get(`${sourceTable}:${p.id}`) || new Decimal(0));
      const remAmt = roundMoney(origAmt.minus(reimbAmt));
      if (remAmt.lte(0.009)) return;
      const ratio = origAmt.gt(0) ? remAmt.div(origAmt) : new Decimal(1);
      const remBase = roundMoney(origBase.times(ratio));
      const reimbBase = roundMoney(origBase.minus(remBase));
      pendingReimbursementTotal = pendingReimbursementTotal.plus(remBase);
      pendingReimbursementRows.push({
        key: `${sourceTable}:${p.id}`,
        sourceTable,
        paymentDocNo: p.paymentVoucherNo || p.docNo,
        docNo: p.docNo,
        paymentDate: formatIsoDate(p.paymentDate),
        cashierName: p.cashier?.name || p.cashierName || p.requesterName || '-',
        cashierLevel: sourceTable === 'main_cashier_payment' ? 'Main Cashier' : 'Assistant Cashier',
        vendor: p.vendorName || '-',
        currencyCode: p.currency?.code || baseCodeUpper,
        originalAmount: toNumber(origAmt),
        reimbursedAsOfDate: toNumber(reimbAmt),
        pendingBalance: toNumber(remAmt),
        originalBase: toNumber(origBase),
        reimbursedBaseAsOfDate: toNumber(reimbBase),
        pendingBalanceBase: toNumber(remBase),
        status: reimbAmt.gt(0) ? 'Partially Reimbursed' : p.approvalStatus,
      });
    };

    for (const p of cashierPayments) pushPendingReimb('cashier_payment', p);
    for (const p of mainPayments) pushPendingReimb('main_cashier_payment', p);
    pendingReimbursementRows.sort((a, b) => String(b.paymentDate || '').localeCompare(String(a.paymentDate || '')));

    // Exact Reconciliation Identity:
    //   Total Collection - Total Cash Sales Bank Transfer = Balance Need to be Transferred
    //   Cash In Hand (Asst + Main) + Bank/Clearing Balance + Pending Reimbursement + Cash in Transit - Receipt Variance = Balance Need to be Transferred
    const balanceToTransfer = roundMoney(totalCollectionsBase.minus(totalBankDepositsBase));
    const totalCashInHand = roundMoney(assistantCashierOnHandTotal.plus(mainCashierOnHandTotal));
    const bankClearingAccounts = Array.from(bankClearingMap.values())
      .map((entry) => ({
        key: entry.key,
        label: entry.label,
        glCode: entry.glCode,
        settlementsIn: toNumber(roundMoney(entry.settlementsIn)),
        reimbursementsIn: toNumber(roundMoney(entry.reimbursementsIn)),
        bankDepositsOut: toNumber(roundMoney(entry.bankDepositsOut)),
        balance: toNumber(
          roundMoney(entry.settlementsIn.plus(entry.reimbursementsIn).minus(entry.bankDepositsOut)),
        ),
      }))
      .sort((a, b) => b.balance - a.balance);
    const bankClearingTotal = roundMoney(
      totalMainSettlementsBase.plus(bankClearingReimbInTotal).minus(totalBankDepositsBase),
    );
    const cashInTransit = roundMoney(totalAsstSettlementsBase.minus(totalMainReceiptsSettlementBase));
    const receiptVariance = roundMoney(totalMainReceiptDiffBase);
    const receiptVarianceAdjustment = roundMoney(receiptVariance.neg());
    const reconciledTotal = roundMoney(
      totalCashInHand
        .plus(bankClearingTotal)
        .plus(pendingReimbursementTotal)
        .plus(cashInTransit)
        .plus(receiptVarianceAdjustment),
    );
    const reconciliationDiff = roundMoney(balanceToTransfer.minus(reconciledTotal));
    const formulaBalance = roundMoney(
      pendingSettlementTotal
        .minus(assistantCashierOnHandTotal)
        .minus(mainCashierOnHandTotal)
        .minus(bankClearingTotal)
        .minus(pendingReimbursementTotal),
    );
    const depositControlVariance = bankClearingTotal;
    const residualVariance = roundMoney(
      formulaBalance.minus(cashInTransit).plus(receiptVariance),
    );

    return {
      toDate: asOfDateStr,
      baseCurrency: baseInfo.code,
      includePending,
      reconciliation: {
        totalCollection: toNumber(roundMoney(totalCollectionsBase)),
        totalCashSalesBankTransfer: toNumber(roundMoney(totalBankDepositsBase)),
        balanceToTransfer: toNumber(balanceToTransfer),
        cashInHand: {
          assistantCashier: toNumber(assistantCashierOnHandTotal),
          mainCashier: toNumber(mainCashierOnHandTotal),
          assistantReimbIn: toNumber(roundMoney(assistantReimbInTotal)),
          mainReimbIn: toNumber(roundMoney(mainReimbInTotal)),
          total: toNumber(totalCashInHand),
        },
        bankClearingAccounts,
        bankClearingTotal: toNumber(bankClearingTotal),
        payoutReimbursementPending: toNumber(pendingReimbursementTotal),
        cashInTransit: toNumber(cashInTransit),
        receiptVariance: toNumber(receiptVarianceAdjustment),
        reconciledTotal: toNumber(reconciledTotal),
        difference: toNumber(reconciliationDiff),
        isBalanced: reconciliationDiff.abs().lte(0.01),
      },
      summary: {
        pendingSettlement: toNumber(pendingSettlementTotal),
        assistantCashierOnHand: toNumber(assistantCashierOnHandTotal),
        mainCashierOnHand: toNumber(mainCashierOnHandTotal),
        bankClearingBalance: toNumber(bankClearingTotal),
        pendingReimbursement: toNumber(pendingReimbursementTotal),
        controlBalance: toNumber(formulaBalance),
        isBalanced: formulaBalance.abs().lte(0.01),
      },
      bridge: {
        cashInTransit: toNumber(cashInTransit),
        receiptVariance: toNumber(receiptVariance),
        depositControlVariance: toNumber(depositControlVariance),
        residualVariance: toNumber(residualVariance),
        totals: {
          collectionsBase: toNumber(roundMoney(totalCollectionsBase)),
          bankDepositsBase: toNumber(roundMoney(totalBankDepositsBase)),
          assistantPaymentsBase: toNumber(roundMoney(totalAsstPaymentsBase)),
          assistantSettlementsBase: toNumber(roundMoney(totalAsstSettlementsBase)),
          assistantReimbInBase: toNumber(roundMoney(assistantReimbInTotal)),
          mainReceiptsBase: toNumber(roundMoney(totalMainReceiptsBase)),
          mainPaymentsBase: toNumber(roundMoney(totalMainPaymentsBase)),
          mainSettlementsBase: toNumber(roundMoney(totalMainSettlementsBase)),
          mainReimbInBase: toNumber(roundMoney(mainReimbInTotal)),
          payoutReimbursementsBase: toNumber(roundMoney(totalPayoutReimbBase)),
          bankClearingReimbInBase: toNumber(roundMoney(bankClearingReimbInTotal)),
        },
      },
      pendingSettlements: pendingSettlementRows,
      assistantCashiers: {
        summary: assistantCashierSummary,
        movements: assistantMovements,
      },
      mainCashiers: {
        summary: mainCashierSummary,
        movements: mainMovements,
      },
      pendingReimbursements: pendingReimbursementRows,
    };
  }

  async listDepositControlHistory(
    user: AuthenticatedUser,
    query?: { companyId?: number; reconciliationType?: 'bank' | 'cash' | 'reimbursement' },
  ) {
    const scope = await getEffectiveScope(this.prisma, user);
    const where: Prisma.DepositControlReconciliationWhereInput = {};
    if (query?.companyId) {
      where.companyId = query.companyId;
    } else if (!scope.unrestricted && scope.companyIds.length > 0) {
      where.companyId = { in: scope.companyIds };
    }
    if (query?.reconciliationType) {
      where.reconciliationType = query.reconciliationType;
    }

    const rows = await this.prisma.depositControlReconciliation.findMany({
      where,
      include: { company: true, items: true },
      orderBy: [{ reconciliationDate: 'desc' }, { id: 'desc' }],
    });

    const approvalMap = await resolveApprovalStatusMap(
      this.prisma,
      'bank_reconciliation',
      rows.map((r) => r.id),
    );

    return rows.map((r) => {
      const meta = approvalMap.get(r.id);
      return {
        id: r.id,
        docNo: r.docNo,
        reconciliationDate: formatIsoDate(r.reconciliationDate),
        fromDate: formatIsoDate(r.fromDate),
        toDate: formatIsoDate(r.toDate),
        companyId: r.companyId,
        company: r.company.name,
        reconciliationType: r.reconciliationType || 'bank',
        reconciliationAccountName: r.reconciliationAccountName,
        currencyCode: r.currencyCode,
        totalReceiveAmount: toNumber(r.totalReceiveAmount),
        totalPayAmount: toNumber(r.totalPayAmount),
        balanceAmount: toNumber(r.balanceAmount),
        remarks: r.remarks || '',
        status: r.status,
        approvalStatus: meta?.approvalStatus || 'Approved',
        approvalInstanceId: meta?.approvalInstanceId ?? null,
        approvalStageName: meta?.approvalStageName ?? null,
        reconciledByName: r.reconciledByName || '',
        items: r.items.map((i) => ({
          id: i.id,
          side: i.side,
          sourceType: i.sourceType,
          sourceId: i.sourceId,
          documentType: i.documentType,
          documentNo: i.documentNo,
          documentDate: formatIsoDate(i.documentDate),
          description: i.description || '',
          currencyCode: i.currencyCode,
          amount: toNumber(i.amount),
        })),
      };
    });
  }

  // ============================================================================
  // STANDARD ACCOUNTING: GL TRIAL BALANCE, JOURNALS & ACCOUNT DETERMINATION
  // ============================================================================

  async getGlTrialBalance(
    user: AuthenticatedUser,
    query?: { companyId?: number; fromDate?: string; toDate?: string },
  ) {
    if (!this.glAccounting) {
      throw new BadRequestException('GL Accounting service is not initialized.');
    }
    const scope = await getEffectiveScope(this.prisma, user);
    const companyId =
      query?.companyId && (scope.unrestricted || scope.companyIds.includes(query.companyId))
        ? query.companyId
        : !scope.unrestricted && scope.companyIds.length === 1
          ? scope.companyIds[0]
          : query?.companyId;
    return this.glAccounting.getTrialBalance({
      companyId,
      fromDate: query?.fromDate,
      toDate: query?.toDate,
    });
  }

  async listGlJournalEntries(
    user: AuthenticatedUser,
    query?: { companyId?: number; sourceEntityType?: string; sourceEntityId?: number; limit?: number },
  ) {
    if (!this.glAccounting) return [];
    const scope = await getEffectiveScope(this.prisma, user);
    const companyId =
      query?.companyId && (scope.unrestricted || scope.companyIds.includes(query.companyId))
        ? query.companyId
        : !scope.unrestricted && scope.companyIds.length === 1
          ? scope.companyIds[0]
          : query?.companyId;
    return this.glAccounting.listJournalEntries({
      companyId,
      sourceEntityType: query?.sourceEntityType,
      sourceEntityId: query?.sourceEntityId,
      limit: query?.limit,
    });
  }

  async getGlBalance(
    user: AuthenticatedUser,
    query?: { companyId?: number; glAccountId?: number; mappingKey?: string; currency?: string },
  ) {
    if (!this.glAccounting) {
      throw new BadRequestException('GL Accounting service is not initialized.');
    }
    const scope = await getEffectiveScope(this.prisma, user);
    const companyId =
      query?.companyId && (scope.unrestricted || scope.companyIds.includes(query.companyId))
        ? query.companyId
        : !scope.unrestricted && scope.companyIds.length === 1
          ? scope.companyIds[0]
          : query?.companyId;
    const account = await this.glAccounting.resolveGlAccount({
      companyId,
      explicitGlAccountId: query?.glAccountId ?? null,
      mappingKey: (query?.mappingKey as GlMappingKey | undefined) || undefined,
    });
    return this.glAccounting.getAccountBalance({
      glAccountId: account.id,
      companyId,
      currencyCode: query?.currency,
    });
  }

  async listGlMappings(companyId?: number) {
    if (!this.glAccounting) return [];
    return this.glAccounting.listMappings(companyId);
  }

  async upsertGlMapping(user: AuthenticatedUser, dto: UpsertGlMappingDto) {
    if (!this.glAccounting) {
      throw new BadRequestException('GL Accounting service is not initialized.');
    }
    return this.glAccounting.upsertMapping({
      companyId: dto.companyId ?? null,
      mappingKey: dto.mappingKey,
      glAccountId: dto.glAccountId,
      description: dto.description,
      userId: user.id,
    });
  }
}
