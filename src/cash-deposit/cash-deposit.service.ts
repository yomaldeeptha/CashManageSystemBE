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
import { ExchangeRateResolverService } from '../common/services/exchange-rate-resolver.service';
import { NumberSeriesGeneratorService } from '../common/services/number-series-generator.service';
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
  ) { }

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
    // compute exact live balance across prior settlements, assigned floats, collections/receipts,
    // and payments via getSettlementAutoLoad.
    const hasCashierTarget = Boolean(
      (query?.cashierId && Number.isFinite(query.cashierId)) ||
        (query?.cashierName && query.cashierName.trim()),
    );
    if (hasCashierTarget || isMain) {
      const todayIso = formatIsoDate(new Date()) || undefined;
      let auto = await this.getSettlementAutoLoad(user, {
        companyId: query?.companyId,
        fromCashierId: hasCashierTarget ? query?.cashierId : undefined,
        fromCashier: hasCashierTarget ? query?.cashierName?.trim() : undefined,
        fromDate: todayIso,
        toDate: todayIso,
        cashierLevel: query?.cashierLevel,
        ...(!hasCashierTarget && isMain ? { companyWideMainVault: true } : {}),
      });

      // For Main Cashier Payments: if the targeted user (e.g. an Admin or unlinked employee)
      // has zero personal rows/balance, fall back to the company-scoped Main Cashier vault balance
      // (Main Cash Collection Receipts + Main Floats - Main Cashier Payments - Main Settlements).
      if (isMain && hasCashierTarget) {
        const hasAnyPositiveRow = (auto.rows || []).some((r) => toDecimal(r.closingBalance).gt(0));
        if (!hasAnyPositiveRow) {
          const vaultAuto = await this.getSettlementAutoLoad(user, {
            companyId: query?.companyId,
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

      // Deduct any same-day submitted/completed Main Cashier Settlements already transferred to bank today
      let adjustedRows = (auto.rows || []).map((r) => ({ ...r }));
      let hadSameDayDeduction = false;
      if (isMain && todayIso && this.prisma.mainCashierSettlement?.findMany) {
        const todayDate = parseDateOnly(todayIso);
        const scope = await getEffectiveScope(this.prisma, user);
        const sameDayWhere: Prisma.MainCashierSettlementWhereInput = {
          toDate: todayDate,
          status: { notIn: ['Draft', 'Rejected', 'Cancelled'] },
        };
        applyEntityScopeToWhere(
          sameDayWhere as Record<string, unknown>,
          scope,
          { companyId: query?.companyId },
          { includeOutlet: true },
        );
        const sameDaySettled = await this.prisma.mainCashierSettlement.findMany({
          where: sameDayWhere,
          include: { lines: { include: { currency: true } } },
        });
        if (sameDaySettled.length > 0) {
          const settledByCur = new Map<string, Decimal>();
          for (const s of sameDaySettled) {
            for (const line of s.lines || []) {
              const code = String(line.currency?.code || '').toUpperCase();
              if (!code) continue;
              settledByCur.set(code, (settledByCur.get(code) || new Decimal(0)).plus(toDecimal(line.transferAmount)));
            }
          }
          adjustedRows = adjustedRows.map((row) => {
            const code = String(row.currency || '').toUpperCase();
            const deducted = settledByCur.get(code);
            if (!deducted || deducted.lte(0)) return row;
            hadSameDayDeduction = true;
            const nextClosing = Decimal.max(0, toDecimal(row.closingBalance).minus(deducted));
            return {
              ...row,
              closingBalance: toNumber(roundMoney(nextClosing)),
            };
          });
        }
      }

      const matchedRow = adjustedRows.find(
        (r) => String(r.currency || '').toUpperCase() === requestedCurrency,
      );
      let balanceInCurrency = matchedRow ? toDecimal(matchedRow.closingBalance) : new Decimal(0);

      // If no movement row in requestedCurrency yet, check explicitly chosen float account if owned/unassigned
      if (!matchedRow && query?.floatAccountId) {
        const exactFloat = await this.prisma.floatAccount.findUnique({
          where: { id: query.floatAccountId },
          include: { currency: true },
        });
        if (
          exactFloat &&
          exactFloat.isActive &&
          exactFloat.currency.code.toUpperCase() === requestedCurrency &&
          (!exactFloat.assignedEmployeeId ||
            !auto.fromCashierId ||
            exactFloat.assignedEmployeeId === auto.fromCashierId)
        ) {
          balanceInCurrency = toDecimal(exactFloat.currentBalance);
        }
      }

      let totalBase = toDecimal(auto.totalClosingBase ?? 0);
      if (hadSameDayDeduction && adjustedRows.length > 0) {
        totalBase = new Decimal(0);
        for (const r of adjustedRows) {
          const { baseAmount } = await this.fxResolver.convertToBase(toDecimal(r.closingBalance), r.currency);
          totalBase = totalBase.plus(baseAmount);
        }
      }
      const totalLocal = hadSameDayDeduction
        ? roundMoney(totalBase.times(baseToLocalRate))
        : toDecimal(auto.totalClosingLocal ?? roundMoney(totalBase.times(baseToLocalRate)));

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
        rows: adjustedRows,
      };
    }

    const cur = await this.prisma.currency.findUnique({ where: { code: requestedCurrency } });
    const floats = await this.prisma.floatAccount.findMany({
      where: { isActive: true },
      include: { currency: true },
    });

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
      baseCurrency: baseInfo.code,
      totalBalanceBase: toNumber(roundMoney(totalBase)),
      totalBalanceBaseUSD: toNumber(roundMoney(totalBase)),
      localCurrencyCode,
      localCurrencySymbol: localSymbol,
      totalBalanceLocal: toNumber(totalLocal),
      totalBalanceLocalMVR: toNumber(totalLocal),
      baseToLocalRate: toNumber(baseToLocalRate, 6),
      usdToLocalRate: toNumber(baseToLocalRate, 6),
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
    },
  ) {
    const [attachments, auditLogs] = preloaded
      ? [preloaded.attachments || [], preloaded.auditLogs || []]
      : await Promise.all([
        this.prisma.documentAttachment.findMany({
          where: { entityType: 'cash_deposit', entityId: d.id },
          orderBy: { createdAt: 'desc' },
        }),
        this.prisma.auditLog.findMany({
          where: { entityType: 'cash_deposit', entityId: d.id },
          orderBy: { createdAt: 'asc' },
        }),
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
    const [allAttachments, allLogs] =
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
        ])
        : [[], []];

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

    const [cashier, collector, paymentType] = await Promise.all([
      this.prisma.employee.findUnique({ where: { id: dto.cashierId } }),
      this.prisma.employee.findUnique({ where: { id: dto.cashCollectorId } }),
      this.prisma.paymentType.findUnique({ where: { id: dto.paymentTypeId || 1 } }),
    ]);
    if (!cashier) throw new BadRequestException(`Cashier Employee ID ${dto.cashierId} does not exist.`);
    if (!collector) throw new BadRequestException(`Cash Collector Employee ID ${dto.cashCollectorId} does not exist.`);
    if (!paymentType) throw new BadRequestException(`Payment Type ID ${dto.paymentTypeId || 1} does not exist.`);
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
    const isEnvelopeMode = (dto.collectionMode || 'envelope') === 'envelope';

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
        dto.docNo && !(await tx.cashDeposit.findUnique({ where: { docNo: dto.docNo } }))
          ? dto.docNo
          : await this.numberSeries.allocateNextNumber('FRM-CCD-COLLECT', {
            branchId: scope.branchId,
            tx,
            fallbackPrefix: 'CCD-2026-',
          });

      const dep = await tx.cashDeposit.create({
        data: {
          docNo,
          docDate: parseDateOnly(dto.docDate),
          collectionDate: parseDateOnly(dto.collectionDate || dto.docDate),
          collectionTime: dto.collectionTime || '10:00 AM',
          companyId: scope.companyId,
          branchId: scope.branchId,
          outletId: scope.outletId!,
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

    const [cashier, collector, paymentType] = await Promise.all([
      this.prisma.employee.findUnique({ where: { id: dto.cashierId } }),
      this.prisma.employee.findUnique({ where: { id: dto.cashCollectorId } }),
      this.prisma.paymentType.findUnique({ where: { id: dto.paymentTypeId || existing.paymentTypeId } }),
    ]);
    if (!cashier) throw new BadRequestException(`Cashier Employee ID ${dto.cashierId} does not exist.`);
    if (!collector) throw new BadRequestException(`Cash Collector Employee ID ${dto.cashCollectorId} does not exist.`);
    if (!paymentType) throw new BadRequestException(`Payment Type ID ${dto.paymentTypeId || existing.paymentTypeId} does not exist.`);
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
    const dep = await this.prisma.cashDeposit.findUnique({ where: { id } });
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
      merged = merged.filter((p) => String(p.approvalStatus || '').toLowerCase() === targetStatus);
    }
    if (query?.pendingOnly) {
      merged = merged.filter(
        (p) =>
          !p.isReimbursed &&
          ['draft', 'submitted', 'pending', 'in review'].includes(String(p.approvalStatus || '').toLowerCase()),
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
      include: { company: true, branch: true, outlet: true, currency: true },
      orderBy: [{ paymentDate: 'desc' }, { id: 'desc' }],
    });

    return rows.map((p) => ({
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
      approvalStatus: p.approvalStatus,
      approvedBy: p.approvedByName || 'Pending Checker Audit',
    }));
  }

  async createCashierPayment(user: AuthenticatedUser, dto: CreateCashierPaymentDto) {
    const scope = await this.resolveScopeWithFallback(user, {
      companyId: dto.companyId,
      branchId: dto.branchId,
      outletId: dto.outletId,
    });
    const cur = await this.getCurrencyByCode(dto.transactionCurrency);
    const { baseCurrency, baseAmount } = await this.fxResolver.convertToBase(dto.amount, cur.code);

    const created = await this.prisma.$transaction(async (tx) => {
      let floatAcc = dto.floatAccountId
        ? await tx.floatAccount.findUnique({ where: { id: dto.floatAccountId } })
        : dto.floatAccount
          ? await tx.floatAccount.findFirst({ where: { name: { equals: dto.floatAccount, mode: 'insensitive' } } })
          : null;

      // If selected float account currency differs, find an active float account matching transaction currency
      if (floatAcc && floatAcc.currencyId !== cur.id) {
        const currencyFloat = await tx.floatAccount.findFirst({
          where: { currencyId: cur.id, isActive: true },
          orderBy: { id: 'asc' },
        });
        floatAcc = currencyFloat;
      }

      let balanceAfter = new Decimal(0);
      if (floatAcc) {
        const deductAmt = toPrismaDecimal(dto.amount);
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
        balanceAfter = toDecimal(updatedFloat?.currentBalance ?? 0);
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
      }

      const docNo =
        dto.docNo && !(await tx.cashierPayment.findUnique({ where: { docNo: dto.docNo } }))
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

      const payment = await tx.cashierPayment.create({
        data: {
          docNo,
          docDate: parseDateOnly(dto.docDate),
          paymentVoucherNo: voucherNo,
          paymentDate: parseDateOnly(dto.paymentDate || dto.docDate),
          companyId: scope.companyId,
          branchId: scope.branchId,
          outletId: scope.outletId,
          cashierLevel: dto.cashierLevel || 'Assistant Cashier',
          payeeType: resolvedPayeeType,
          payeeEmployeeId: dto.payeeEmployeeId || null,
          cashierId: dto.cashierId || user.employeeId || null,
          cashierName: dto.cashierName || user.fullName,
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
          approvalStatus: dto.approvalStatus === 'Draft' ? 'Draft' : 'Submitted',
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

      if (payment.approvalStatus === 'Submitted' && typeof this.approvalsService?.initiateApproval === 'function') {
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
          payment.approvalStatus = 'Approved';
          payment.approvedByName = 'Auto-Approved (SAP B1 Policy)';
          await tx.cashierPayment.update({
            where: { id: payment.id },
            data: { approvalStatus: 'Approved', approvedByName: 'Auto-Approved (SAP B1 Policy)', updateUserId: user.id },
          });
        }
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
      approvalStatus: created.approvalStatus,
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
        floatAcc = await tx.floatAccount.findFirst({
          where: { currencyId: cur.id, isActive: true },
          orderBy: { id: 'asc' },
        });
      }

      const oldFloatId = existing.floatAccountId ?? null;
      const newFloatId = floatAcc?.id ?? null;
      let balanceAfter = toDecimal(floatAcc?.currentBalance ?? existing.totalBalanceInHand ?? 0);

      if (oldFloatId && oldFloatId !== newFloatId) {
        await tx.floatAccount.update({
          where: { id: oldFloatId },
          data: { currentBalance: { increment: toPrismaDecimal(existing.amount) }, updateUserId: user.id },
        });
        if (floatAcc) {
          const fullDeduct = toPrismaDecimal(dto.amount);
          const debited = await tx.floatAccount.updateMany({
            where: { id: floatAcc.id, currentBalance: { gte: fullDeduct } },
            data: { currentBalance: { decrement: fullDeduct }, updateUserId: user.id },
          });
          if (debited.count === 0) {
            throw new BadRequestException(
              `Insufficient float balance in "${floatAcc.name}". Available: ${toNumber(floatAcc.currentBalance)}, Requested: ${dto.amount}.`,
            );
          }
          const refreshedFloat = await tx.floatAccount.findUnique({ where: { id: floatAcc.id } });
          balanceAfter = toDecimal(refreshedFloat?.currentBalance ?? 0);
        }
      } else if (!oldFloatId && floatAcc) {
        const fullDeduct = toPrismaDecimal(dto.amount);
        const debited = await tx.floatAccount.updateMany({
          where: { id: floatAcc.id, currentBalance: { gte: fullDeduct } },
          data: { currentBalance: { decrement: fullDeduct }, updateUserId: user.id },
        });
        if (debited.count === 0) {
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
            if (debited.count === 0) {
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

      const saved = await tx.cashierPayment.update({
        where: { id: editId },
        data: {
          docDate: parseDateOnly(dto.docDate),
          paymentVoucherNo: dto.paymentVoucherNo !== undefined ? dto.paymentVoucherNo : existing.paymentVoucherNo,
          paymentDate: parseDateOnly(dto.paymentDate || dto.docDate),
          companyId: scope.companyId,
          branchId: scope.branchId,
          outletId: scope.outletId,
          cashierLevel: dto.cashierLevel || existing.cashierLevel || 'Assistant Cashier',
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

      if (saved.approvalStatus === 'Submitted' && typeof this.approvalsService?.initiateApproval === 'function') {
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
          saved.approvalStatus = 'Approved';
          saved.approvedByName = 'Auto-Approved (SAP B1 Policy)';
          await tx.cashierPayment.update({
            where: { id: saved.id },
            data: { approvalStatus: 'Approved', approvedByName: 'Auto-Approved (SAP B1 Policy)', updateUserId: user.id },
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
      approvalStatus: updated.approvalStatus,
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
  ) {
    const primary = s.lines[0];
    const daysPending = Math.max(
      0,
      Math.floor((todayMs - s.docDate.getTime()) / (1000 * 60 * 60 * 24)),
    );
    const normalizedLines = s.lines.map((l) => {
      const denominations = this.normalizeDenominationCounts(l.denominations);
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
        exRate: toNumber(l.exRate, 6),
        baseTransferAmt: toNumber(l.baseTransferAmt),
        denominations,
      };
    });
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
    return this.serializeSettlement(row, Date.now());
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
      fromCashierId?: number;
      fromCashier?: string;
      fromDate?: string;
      toDate?: string;
      cashierLevel?: string;
      companyWideMainVault?: boolean;
    },
  ) {
    const scope = await getEffectiveScope(this.prisma, user);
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
      priorSettlementDate: Date | null;
      priorSettlementCarryForward: Decimal;
      hasPriorSettlement: boolean;
      preCollections: Decimal;
      preCashOut: Decimal;
      preFloatCashOut: Decimal;
      postOrInRangeUnreimbursedFloatCashOut: Decimal;
      inRangeCollection: Decimal;
      inRangeCashOut: Decimal;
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
          priorSettlementDate: null,
          priorSettlementCarryForward: new Decimal(0),
          hasPriorSettlement: false,
          preCollections: new Decimal(0),
          preCashOut: new Decimal(0),
          preFloatCashOut: new Decimal(0),
          postOrInRangeUnreimbursedFloatCashOut: new Decimal(0),
          inRangeCollection: new Decimal(0),
          inRangeCashOut: new Decimal(0),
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

    const filteredAssignedFloats = assignedFloats.filter((f) => {
      if (query?.companyId && f.outlet?.branch?.companyId) {
        return f.outlet.branch.companyId === Number(query.companyId);
      }
      return true;
    });

    const assignedFloatIdSet = new Set<number>();
    for (const f of filteredAssignedFloats) {
      const b = ensureBucket(f.currency);
      b.assignedFloatIds.push(f.id);
      assignedFloatIdSet.add(f.id);
      b.floatCurrentBalance = b.floatCurrentBalance.plus(toDecimal(f.currentBalance));
    }

    let collectionCount = 0;
    let paymentCount = 0;

    if (!isMainCashier) {
      // ---- ASSISTANT CASHIER SETTLEMENT (STEP 3) ----
      const settlementCashierOr: Prisma.CashierSettlementWhereInput[] = [];
      if (resolvedEmployee) settlementCashierOr.push({ fromCashierId: resolvedEmployee.id });
      if (resolvedCashierName) {
        settlementCashierOr.push({ fromCashierName: { equals: resolvedCashierName, mode: 'insensitive' } });
      }

      if (settlementCashierOr.length > 0) {
        const priorSettlementWhere: Prisma.CashierSettlementWhereInput = {
          toDate: { lt: fromDate },
          status: { notIn: ['Draft', 'Rejected', 'Cancelled'] },
          OR: settlementCashierOr,
        };
        applyEntityScopeToWhere(
          priorSettlementWhere as Record<string, unknown>,
          scope,
          { companyId: query?.companyId },
          { includeOutlet: true },
        );
        const priorSettlements = await this.prisma.cashierSettlement.findMany({
          where: priorSettlementWhere,
          include: { lines: { include: { currency: true } } },
          orderBy: [{ toDate: 'desc' }, { id: 'desc' }],
        });
        for (const s of priorSettlements) {
          for (const line of s.lines) {
            const b = ensureBucket(line.currency);
            if (!b.hasPriorSettlement) {
              b.hasPriorSettlement = true;
              b.priorSettlementDate = s.toDate;
              const remaining = toDecimal(line.closingBalance).minus(toDecimal(line.transferAmount));
              b.priorSettlementCarryForward = remaining.gt(0) ? roundMoney(remaining) : new Decimal(0);
            }
          }
        }
      }

      // Cash Collections (Step 1 CashDeposit) for this relevant From Cashier
      const depositWhere: Prisma.CashDepositWhereInput = {
        collectionDate: { lte: toDate },
        status: { notIn: ['Rejected', 'Cancelled', 'Reversed'] },
      };
      applyEntityScopeToWhere(
        depositWhere as Record<string, unknown>,
        scope,
        { companyId: query?.companyId },
        { includeOutlet: true },
      );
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

      const fromMs = fromDate.getTime();
      const toMs = toDate.getTime();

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
            if (!b.hasPriorSettlement || (b.priorSettlementDate && depMs > b.priorSettlementDate.getTime())) {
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

      // Cashier Payments (Step 2 CashierPayment — Cash Out) for this relevant From Cashier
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
          approvalStatus: { notIn: ['Rejected', 'Cancelled'] },
          OR: paymentCashierOr,
        };
        applyEntityScopeToWhere(
          payWhere as Record<string, unknown>,
          scope,
          { companyId: query?.companyId },
          { includeOutlet: true },
        );

        const payments = await this.prisma.cashierPayment.findMany({
          where: payWhere,
          include: { currency: true },
        });

        for (const pay of payments) {
          const payMs = pay.paymentDate.getTime();
          const b = ensureBucket(pay.currency);
          const amt = toDecimal(pay.amount);
          const deductedFromAssignedFloat =
            pay.floatAccountId !== null && assignedFloatIdSet.has(pay.floatAccountId);

          if (payMs >= fromMs && payMs <= toMs) {
            paymentCount += 1;
            b.inRangeCashOut = b.inRangeCashOut.plus(amt);
          } else if (payMs < fromMs) {
            if (!b.hasPriorSettlement || (b.priorSettlementDate && payMs > b.priorSettlementDate.getTime())) {
              b.preCashOut = b.preCashOut.plus(amt);
              if (deductedFromAssignedFloat) {
                b.preFloatCashOut = b.preFloatCashOut.plus(amt);
              }
            }
          }

          // Any unreimbursed payment on/after fromDate already decremented floatAccount.currentBalance;
          // add it back when deriving Opening Float Balance as of start-of-fromDate so Cash Out is never double-subtracted.
          if (payMs >= fromMs && deductedFromAssignedFloat && !pay.isReimbursed) {
            b.postOrInRangeUnreimbursedFloatCashOut = b.postOrInRangeUnreimbursedFloatCashOut.plus(amt);
          }
        }
      }
    } else {
      // ---- MAIN CASHIER SETTLEMENT (STEP 8) & MAIN CASHIER BALANCE IN HAND ----
      const mainSetOr: Prisma.MainCashierSettlementWhereInput[] = [];
      if (!companyWideMain) {
        if (resolvedEmployee) mainSetOr.push({ fromCashierId: resolvedEmployee.id });
        if (resolvedCashierName) {
          mainSetOr.push({ fromCashierName: { equals: resolvedCashierName, mode: 'insensitive' } });
        }
      }

      if (companyWideMain || mainSetOr.length > 0) {
        const priorMainWhere: Prisma.MainCashierSettlementWhereInput = {
          toDate: { lt: fromDate },
          status: { notIn: ['Draft', 'Rejected', 'Cancelled'] },
          ...(mainSetOr.length > 0 ? { OR: mainSetOr } : {}),
        };
        applyEntityScopeToWhere(
          priorMainWhere as Record<string, unknown>,
          scope,
          { companyId: query?.companyId },
          { includeOutlet: true },
        );
        const priorMain = await this.prisma.mainCashierSettlement.findMany({
          where: priorMainWhere,
          include: { lines: { include: { currency: true } } },
          orderBy: [{ toDate: 'desc' }, { id: 'desc' }],
        });
        for (const s of priorMain) {
          for (const line of s.lines) {
            const b = ensureBucket(line.currency);
            if (!b.hasPriorSettlement) {
              b.hasPriorSettlement = true;
              b.priorSettlementDate = s.toDate;
              const remaining = toDecimal(line.closingBalance).minus(toDecimal(line.transferAmount));
              b.priorSettlementCarryForward = remaining.gt(0) ? roundMoney(remaining) : new Decimal(0);
            }
          }
        }
      }

      const fromMs = fromDate.getTime();
      const toMs = toDate.getTime();

      // Main Cash Collection Receipts received by this Main Cashier
      // Match by postedBy/createdBy OR by the underlying settlement's toCashier (Main Cashier recipient)
      const receiptWhere: Prisma.CashCollectionReceiptWhereInput = {
        receiptDate: { lte: toDate },
      };
      applyEntityScopeToWhere(
        receiptWhere as Record<string, unknown>,
        scope,
        { companyId: query?.companyId },
        { includeOutlet: true },
      );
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
            if (!b.hasPriorSettlement || (b.priorSettlementDate && recMs > b.priorSettlementDate.getTime())) {
              b.preCollections = b.preCollections.plus(amt);
            }
          }
        }
      }

      // Main Cashier Payments (Cash Out)
      const mainPayWhere: Prisma.MainCashierPaymentWhereInput = {
        approvalStatus: { notIn: ['Rejected', 'Cancelled'] },
      };
      applyEntityScopeToWhere(
        mainPayWhere as Record<string, unknown>,
        scope,
        { companyId: query?.companyId },
        { includeOutlet: true },
      );
      if (!companyWideMain) {
        const mainPayOr: Prisma.MainCashierPaymentWhereInput[] = [];
        if (matchedUserIds.length > 0) {
          mainPayOr.push({ createdById: { in: matchedUserIds } });
        }
        if (resolvedEmployee) {
          mainPayOr.push({ floatAccount: { assignedEmployeeId: resolvedEmployee.id } });
          // Include central Main Cashier payments drawn on unassigned Main Cashier float accounts
          mainPayOr.push({ floatAccountId: null });
          mainPayOr.push({ floatAccount: { assignedEmployeeId: null } });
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
        const deductedFromAssignedFloat =
          pay.floatAccountId !== null && assignedFloatIdSet.has(pay.floatAccountId);

        if (payMs >= fromMs && payMs <= toMs) {
          paymentCount += 1;
          b.inRangeCashOut = b.inRangeCashOut.plus(amt);
        } else if (payMs < fromMs) {
          if (!b.hasPriorSettlement || (b.priorSettlementDate && payMs > b.priorSettlementDate.getTime())) {
            b.preCashOut = b.preCashOut.plus(amt);
            if (deductedFromAssignedFloat) {
              b.preFloatCashOut = b.preFloatCashOut.plus(amt);
            }
          }
        }
        if (payMs >= fromMs && deductedFromAssignedFloat && !pay.isReimbursed) {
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
        const floatAtFromDate = b.floatCurrentBalance.plus(b.postOrInRangeUnreimbursedFloatCashOut);
        const preNonFloatOut = Decimal.max(0, b.preCashOut.minus(b.preFloatCashOut));
        openingDec = floatAtFromDate.plus(b.preCollections).minus(preNonFloatOut);
      } else {
        openingDec = b.preCollections.minus(b.preCashOut);
      }
      if (openingDec.lt(0)) openingDec = new Decimal(0);
      openingDec = roundMoney(openingDec);

      const collectionDec = roundMoney(b.inRangeCollection);
      const cashOutDec = roundMoney(b.inRangeCashOut);
      const closingDec = roundMoney(openingDec.plus(collectionDec).minus(cashOutDec));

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
      where.status = { notIn: ['Draft', 'Rejected', 'Cancelled'] };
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
    return rows.map((s) => this.serializeSettlement(s, todayMs));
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

    const baseInfo = await this.fxResolver.getSystemBaseCurrency();
    let totalTransferBase = new Decimal(0);
    const preparedLines: Array<{
      currencyId: number;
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

    const createdId = await this.prisma.$transaction(async (tx) => {
      const docNo =
        dto.docNo && !(await tx.cashierSettlement.findUnique({ where: { docNo: dto.docNo } }))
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
          fromCashierId: dto.fromCashierId || user.employeeId || null,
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
            dto.status === 'Draft'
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

      if (this.changeLogService) {
        await this.changeLogService.logCreate({
          tableName: 'CashierSettlement',
          recordId: settlement.id,
          recordCode: settlement.docNo,
          newValues: settlement,
          actor: user,
          tx,
        });
      }

      await this.auditService.log({
        entityType: 'cashier_settlement',
        entityId: settlement.id,
        docNo: settlement.docNo,
        action: 'CREATE',
        step: `Created Cashier Settlement ${settlement.docNo} (${baseInfo.code} ${toNumber(totalTransferBase)})`,
        toStatus: settlement.status,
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

    return rows.map((r) => ({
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
    }));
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
        if (['Draft', 'Rejected', 'Cancelled'].includes(resolvedSettlement.status)) {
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
        dto.docNo && !(await tx.cashCollectionReceipt.findUnique({ where: { docNo: dto.docNo } }))
          ? dto.docNo
          : await this.numberSeries.allocateNextNumber('FRM-CCD-RECEIPT', {
            branchId: scope.branchId,
            tx,
            fallbackPrefix: 'REC-2026-',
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

      if (
        !isDraft &&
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

      if (this.changeLogService) {
        await this.changeLogService.logAction({
          action: 'POST',
          tableName: 'CashCollectionReceipt',
          recordId: receipt.id,
          recordCode: receipt.receiptVoucherNo,
          newValues: receipt,
          description: `Posted Main Cash Collection Receipt ${receipt.receiptVoucherNo}`,
          actor: user,
          tx,
        });
      }

      await this.auditService.log({
        entityType: 'cash_collection_receipt',
        entityId: receipt.id,
        docNo: receipt.docNo,
        action: 'POST_RECEIPT',
        step: `Posted Main Cash Collection Receipt ${receipt.receiptVoucherNo} (Variance: ${toNumber(totalDiffBase)} ${baseInfo.code})`,
        toStatus: receipt.postedStatus,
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
        currency: true,
        floatAccount: { include: { assignedEmployee: true } },
      },
      orderBy: [{ paymentDate: 'desc' }, { id: 'desc' }],
    });

    return rows.map((p) => ({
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
      cashierLevel: p.cashierLevel || 'Main Cashier',
      cashierId: p.floatAccount?.assignedEmployeeId || null,
      cashier: p.floatAccount?.assignedEmployee?.name || 'Main Cashier',
      payeeType: p.payeeType || 'Vendor',
      payeeEmployeeId: p.payeeEmployeeId || null,
      isReimbursed: p.isReimbursed || false,
      reimbursedAmount: toNumber(p.reimbursedAmount),
      transactionCurrency: p.currency.code,
      vendor: p.vendorName,
      cashAdvanceType: p.cashAdvanceType,
      amount: toNumber(p.amount),
      baseCurrency: p.baseCurrencyCode,
      baseAmount: toNumber(p.baseAmount),
      department: p.departmentName,
      requester: p.requesterName,
      floatAccountId: p.floatAccountId || null,
      floatAccount: p.floatAccountName,
      totalBalanceInHand: toNumber(p.totalBalanceInHand),
      balanceCurrency: p.balanceCurrency,
      approvalStatus: p.approvalStatus,
      approvedBy: p.approvedByName || '',
      receiptNumber: p.receiptNumber || '',
      narration: p.narration || '',
      denominations: p.denominations || {},
    }));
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
    const { baseCurrency, baseAmount } = await this.fxResolver.convertToBase(dto.amount, cur.code);
    const resolvedPayeeType =
      dto.payeeType ||
      (String(dto.cashAdvanceType || '').toLowerCase().includes('employee') ? 'Employee' : 'Vendor');

    const savedId = await this.prisma.$transaction(async (tx) => {
      let floatAcc = dto.floatAccountId
        ? await tx.floatAccount.findUnique({ where: { id: dto.floatAccountId } })
        : dto.floatAccount
          ? await tx.floatAccount.findFirst({ where: { name: { equals: dto.floatAccount, mode: 'insensitive' } } })
          : null;

      if (floatAcc && floatAcc.currencyId !== cur.id) {
        const currencyFloat = await tx.floatAccount.findFirst({
          where: { currencyId: cur.id, isActive: true },
          orderBy: { id: 'asc' },
        });
        floatAcc = currencyFloat;
      }

      let balanceAfter = toDecimal(floatAcc?.currentBalance ?? 0);
      if (!editId && floatAcc) {
        const deductAmt = toPrismaDecimal(dto.amount);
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
        balanceAfter = toDecimal(updatedFloat?.currentBalance ?? 0);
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
        if (oldFloatId && oldFloatId !== newFloatId) {
          await tx.floatAccount.update({
            where: { id: oldFloatId },
            data: { currentBalance: { increment: toPrismaDecimal(oldMainPay.amount) }, updateUserId: user.id },
          });
          if (floatAcc) {
            const debited = await tx.floatAccount.updateMany({
              where: { id: floatAcc.id, currentBalance: { gte: toPrismaDecimal(dto.amount) } },
              data: { currentBalance: { decrement: toPrismaDecimal(dto.amount) }, updateUserId: user.id },
            });
            if (debited.count === 0) {
              throw new BadRequestException(`Insufficient vault float balance in "${floatAcc.name}".`);
            }
          }
        } else if (!oldFloatId && floatAcc) {
          const debited = await tx.floatAccount.updateMany({
            where: { id: floatAcc.id, currentBalance: { gte: toPrismaDecimal(dto.amount) } },
            data: { currentBalance: { decrement: toPrismaDecimal(dto.amount) }, updateUserId: user.id },
          });
          if (debited.count === 0) {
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
              if (debited.count === 0) {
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
            currencyId: cur.id,
            cashierLevel: dto.cashierLevel || 'Main Cashier',
            payeeType: resolvedPayeeType,
            payeeEmployeeId: dto.payeeEmployeeId || null,
            vendorId: resolvedPayeeType === 'Vendor' ? dto.vendorId || null : null,
            vendorName: dto.vendor,
            cashAdvanceType: dto.cashAdvanceType,
            amount: toPrismaDecimal(dto.amount),
            baseCurrencyCode: baseCurrency,
            baseAmount: toPrismaDecimal(baseAmount),
            departmentId: dto.departmentId !== undefined ? (dto.departmentId || null) : oldMainPay?.departmentId ?? null,
            departmentName: dto.department || 'Treasury Operations',
            requesterId: dto.requesterId !== undefined ? (dto.requesterId || null) : oldMainPay?.requesterId ?? null,
            requesterName: dto.requester || user.fullName,
            floatAccountId: floatAcc?.id || null,
            floatAccountName: floatAcc?.name || dto.floatAccount || 'Main Float',
            ...(refreshedMainFloat ? { totalBalanceInHand: refreshedMainFloat.currentBalance } : {}),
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
        if (effectiveMainStatus === 'Submitted' && typeof this.approvalsService?.initiateApproval === 'function') {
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
            effectiveMainStatus = 'Approved';
            await tx.mainCashierPayment.update({
              where: { id: updated.id },
              data: { approvalStatus: 'Approved', approvedByName: 'Auto-Approved (SAP B1 Policy)', updateUserId: user.id },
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
        dto.docNo && !(await tx.mainCashierPayment.findUnique({ where: { docNo: dto.docNo } }))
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

      const created = await tx.mainCashierPayment.create({
        data: {
          docNo,
          docDate: parseDateOnly(dto.docDate),
          paymentVoucherNo: voucherNo,
          paymentDate: parseDateOnly(dto.paymentDate || dto.docDate),
          companyId: scope.companyId,
          branchId: scope.branchId,
          outletId: scope.outletId,
          currencyId: cur.id,
          cashierLevel: dto.cashierLevel || 'Main Cashier',
          payeeType: resolvedPayeeType,
          payeeEmployeeId: dto.payeeEmployeeId || null,
          vendorId: resolvedPayeeType === 'Vendor' ? dto.vendorId || null : null,
          vendorName: dto.vendor,
          cashAdvanceType: dto.cashAdvanceType,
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
      if (effectiveCreateStatus === 'Submitted' && typeof this.approvalsService?.initiateApproval === 'function') {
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
          effectiveCreateStatus = 'Approved';
          await tx.mainCashierPayment.update({
            where: { id: created.id },
            data: { approvalStatus: 'Approved', approvedByName: 'Auto-Approved (SAP B1 Policy)', updateUserId: user.id },
          });
        }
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

    return rows.map((s) => ({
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
    }));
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

    const baseInfo = await this.fxResolver.getSystemBaseCurrency();
    let totalTransferBase = new Decimal(0);
    const preparedLines: Array<{
      currencyId: number;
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
      const { rate, baseAmount } = await this.fxResolver.convertToBase(transfer, cur.code);
      totalTransferBase = totalTransferBase.plus(baseAmount);
      preparedLines.push({
        currencyId: cur.id,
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

    const finalStatus = dto.status === 'Draft' ? 'Draft' : dto.status || 'Submitted';

    const savedId = await this.prisma.$transaction(async (tx) => {
      let settlementId = editId;
      let docNo = dto.docNo || '';

      if (editId) {
        const oldMainSet = await tx.mainCashierSettlement.findUnique({ where: { id: editId } });
        const updated = await tx.mainCashierSettlement.update({
          where: { id: editId },
          data: {
            docDate: parseDateOnly(dto.docDate),
            fromDate: parseDateOnly(dto.fromDate),
            toDate: parseDateOnly(dto.toDate),
            companyId: scope.companyId,
            branchId: scope.branchId,
            outletId: scope.outletId,
            fromCashierName: dto.fromCashier,
            toBankAccountId: dto.toBankAccountId || null,
            toBankName: dto.toBank,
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
          dto.docNo && !(await tx.mainCashierSettlement.findUnique({ where: { docNo: dto.docNo } }))
            ? dto.docNo
            : await this.numberSeries.allocateNextNumber('FRM-MAIN-SETTLE', {
              branchId: scope.branchId,
              tx,
              fallbackPrefix: 'MSET-2026-',
            });
        const created = await tx.mainCashierSettlement.create({
          data: {
            docNo,
            docDate: parseDateOnly(dto.docDate),
            fromDate: parseDateOnly(dto.fromDate),
            toDate: parseDateOnly(dto.toDate),
            companyId: scope.companyId,
            branchId: scope.branchId,
            outletId: scope.outletId,
            fromCashierName: dto.fromCashier,
            toBankAccountId: dto.toBankAccountId || null,
            toBankName: dto.toBank,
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
          effectiveSettlementStatus = 'Approved';
          await tx.mainCashierSettlement.update({
            where: { id: settlementId! },
            data: { status: 'Approved', updateUserId: user.id },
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
    const where: Prisma.CashDepositWhereInput = {
      status: 'Approved',
    };
    applyEntityScopeToWhere(
      where as Record<string, unknown>,
      scope,
      { companyId: query?.companyId, outletId: query?.outletId },
      { includeBranch: true, includeOutlet: true },
    );
    if (query?.fromDate || query?.toDate) {
      where.collectionDate = {};
      if (query.fromDate) where.collectionDate.gte = parseDateOnly(query.fromDate);
      if (query.toDate) where.collectionDate.lte = parseDateOnly(query.toDate);
    }

    const deposits = await this.prisma.cashDeposit.findMany({
      where,
      include: {
        outlet: true,
        cashier: true,
        bankDepositItems: true,
      },
      orderBy: [{ collectionDate: 'asc' }, { id: 'asc' }],
    });

    return deposits
      .map((d) => {
        const collectionAmount = toNumber(d.totalBaseAmount);
        const previouslySettled = d.bankDepositItems.reduce(
          (sum, i) => sum + toNumber(i.settledAmount),
          0,
        );
        const remainingBalance = Math.max(0, toNumber(collectionAmount - previouslySettled));
        return {
          id: d.id,
          cashDepositId: d.id,
          docNo: d.docNo,
          collectionDate: formatIsoDate(d.collectionDate),
          outletId: d.outletId,
          outlet: d.outlet.name,
          cashier: d.cashier.name,
          envelopeNo: d.envelopeNo,
          currency: d.baseCurrencyCode || baseInfo.code,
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
      ];
    }

    const rows = await this.prisma.outletBankDeposit.findMany({
      where,
      include: { company: true, branch: true, outlet: true, currency: true, collectionItems: true },
      orderBy: [{ depositDate: 'desc' }, { id: 'desc' }],
    });

    return rows.map((d) => ({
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
      depositAccount: d.depositAccountName,
      processFlowDecision: d.processFlowDecision,
      totalCollectionAmount: toNumber(d.totalCollectionAmount),
      settledAmount: toNumber(d.settledAmount),
      balance: toNumber(d.balance),
      glAccounting: d.glAccounting || [],
      status: d.status,
      remark: d.remark || '',
      collectionDocs: d.collectionItems.map((i) => ({
        docNo: i.collectionDocNo,
        date: formatIsoDate(i.collectionDate),
        collectionAmount: toNumber(i.collectionAmount),
        settledAmount: toNumber(i.settledAmount),
        balance: toNumber(i.balance),
      })),
    }));
  }

  async createBankDeposit(user: AuthenticatedUser, dto: CreateOutletBankDepositDto) {
    const scope = await this.resolveScopeWithFallback(user, {
      companyId: dto.companyId,
      branchId: dto.branchId,
      outletId: dto.outletId,
    });
    const baseInfo = await this.fxResolver.getSystemBaseCurrency();
    const cur = await this.getCurrencyByCode(dto.currency || baseInfo.code);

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

    const linkedDeposits =
      requestedIds.length > 0
        ? await this.prisma.cashDeposit.findMany({
          where: {
            id: { in: requestedIds },
            companyId: scope.companyId,
            branchId: scope.branchId,
            ...(scope.outletId ? { outletId: scope.outletId } : {}),
          },
          include: { bankDepositItems: true },
        })
        : [];

    if (requestedIds.length > 0) {
      if (linkedDeposits.length !== new Set(requestedIds).size) {
        throw new BadRequestException(
          'One or more selected Cash Deposit slips were not found in your authorized entity scope.',
        );
      }
      const unapproved = linkedDeposits.filter((d) => d.status !== 'Approved');
      if (unapproved.length > 0) {
        throw new BadRequestException(
          `Only Approved Cash Deposits may be deposited to bank. Invalid slips: ${unapproved.map((d) => `${d.docNo} (${d.status})`).join(', ')}.`,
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
    const bankRefNo =
      (dto.depositBankRefNo || '').trim() ||
      (isDraft ? `DRF-${Date.now().toString().slice(-6)}` : isBank ? '' : `CF-${Date.now().toString().slice(-6)}`);
    if (!isDraft && isBank && !bankRefNo) {
      throw new BadRequestException('Bank deposit slip reference number is required for Bank Deposit.');
    }
    const depositAccountName = isBank
      ? dto.depositAccount || 'Corporate General Bank Account'
      : 'Carried Forward Next Day Vault Float';
    const status = isDraft ? 'Draft' : isBank ? 'Completed Deposit' : 'Carried Forward Opening';

    const glAccounting = isBank
      ? [
        {
          account: 'Common Bank Clearing Account #1015-00',
          type: 'Credit (-)',
          amount: toNumber(totalAmount),
        },
        {
          account: `${depositAccountName} #1020-01`,
          type: 'Debit (+)',
          amount: toNumber(totalAmount),
        },
      ]
      : [
        {
          account: 'Outlet Daily Cash Collection #1010-01',
          type: 'Credit (-)',
          amount: toNumber(totalAmount),
        },
        {
          account: 'Next Day Opening Vault Float #1010-02',
          type: 'Debit (+)',
          amount: toNumber(totalAmount),
        },
      ];

    const createdId = await this.prisma.$transaction(async (tx) => {
      if (linkedDeposits.length > 0 && typeof tx.outletBankDepositItem?.findMany === 'function') {
        const existingTxItems = await tx.outletBankDepositItem.findMany({
          where: { cashDepositId: { in: linkedDeposits.map((d) => d.id) } },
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

      const docNo =
        dto.docNo && !(await tx.outletBankDeposit.findUnique({ where: { docNo: dto.docNo } }))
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
          bankAccountId: dto.bankAccountId || null,
          depositAccountName,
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
      if (typeof this.approvalsService?.initiateApproval === 'function') {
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
        if (isBank && !bankDepTriggeredApproval && fullySettledIds.length > 0) {
          const postedResult = await tx.cashDeposit.updateMany({
            where: {
              id: { in: fullySettledIds },
              status: 'Approved',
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

      if (isBank && scope.outletId) {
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
        action: isBank ? 'BANK_DEPOSIT' : 'CARRY_FORWARD',
        step: `Posted ${status} (${cur.code} ${toNumber(totalAmount)})`,
        toStatus: status,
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

    return rows.map((r) => ({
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
      method: r.matchingMethod,
    }));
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
    query?: { fromDate?: string; toDate?: string; companyId?: number },
  ) {
    const scope = await getEffectiveScope(this.prisma, user);
    const dateFilter: Prisma.DateTimeFilter = {};
    if (query?.fromDate) dateFilter.gte = parseDateOnly(query.fromDate);
    if (query?.toDate) dateFilter.lte = parseDateOnly(query.toDate);
    const hasDate = Boolean(query?.fromDate || query?.toDate);

    // Exclude any Cashier Payment or Main Cashier Payment already present in reimbursement items
    const reimbursedPaymentItems = await this.prisma.cashierPayoutReimbursementItem.findMany({
      where: {
        sourceTable: { in: ['cashier_payment', 'main_cashier_payment'] },
      },
      select: { sourceTable: true, sourcePaymentId: true },
    });
    const reimbursedCpIds = reimbursedPaymentItems
      .filter((i) => i.sourceTable === 'cashier_payment')
      .map((i) => i.sourcePaymentId);
    const reimbursedMpIds = reimbursedPaymentItems
      .filter((i) => i.sourceTable === 'main_cashier_payment')
      .map((i) => i.sourcePaymentId);

    const cpWhere: Prisma.CashierPaymentWhereInput = {
      isReimbursed: false,
      approvalStatus: { notIn: ['Rejected', 'Cancelled', 'Reimbursed'] },
      ...(reimbursedCpIds.length > 0 ? { id: { notIn: reimbursedCpIds } } : {}),
      ...(hasDate ? { paymentDate: dateFilter } : {}),
    };
    const mpWhere: Prisma.MainCashierPaymentWhereInput = {
      isReimbursed: false,
      approvalStatus: { notIn: ['Rejected', 'Cancelled', 'Reimbursed'] },
      ...(reimbursedMpIds.length > 0 ? { id: { notIn: reimbursedMpIds } } : {}),
      ...(hasDate ? { paymentDate: dateFilter } : {}),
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

    const [cpRows, mpRows] = await Promise.all([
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
    ]);

    const items = [
      ...cpRows.map((p) => ({
        key: `cashier_payment:${p.id}`,
        sourceTable: 'cashier_payment' as const,
        sourcePaymentId: p.id,
        documentType: 'Cashier Payment',
        cashierName: p.cashierName || p.requesterName,
        cashierLevel: p.cashierLevel || 'Assistant Cashier',
        cashierAccount: p.floatAccountName || 'Cash Control Account',
        currencyCode: p.currency.code,
        currencyBreakdown: `${p.currency.code} ${toNumber(p.amount)}`,
        paymentDocNo: p.paymentVoucherNo || p.docNo,
        docNo: p.docNo,
        docDate: formatIsoDate(p.docDate),
        paymentDate: formatIsoDate(p.paymentDate),
        cashAdvanceType: p.cashAdvanceType,
        status: p.approvalStatus,
        vendor: p.vendorName || '',
        department: p.departmentName || '',
        amount: toNumber(p.amount),
        baseAmount: toNumber(p.baseAmount),
        settleAmount: toNumber(p.amount),
        remark: p.narration || '',
        companyId: p.companyId,
        branchId: p.branchId,
      })),
      ...mpRows.map((p) => ({
        key: `main_cashier_payment:${p.id}`,
        sourceTable: 'main_cashier_payment' as const,
        sourcePaymentId: p.id,
        documentType: 'Main Cashier Payment',
        cashierName: p.requesterName,
        cashierLevel: p.cashierLevel || 'Main Cashier',
        cashierAccount: p.floatAccountName || 'Main Cash Control Account',
        currencyCode: p.currency.code,
        currencyBreakdown: `${p.currency.code} ${toNumber(p.amount)}`,
        paymentDocNo: p.paymentVoucherNo || p.docNo,
        docNo: p.docNo,
        docDate: formatIsoDate(p.docDate),
        paymentDate: formatIsoDate(p.paymentDate),
        cashAdvanceType: p.cashAdvanceType,
        status: p.approvalStatus,
        vendor: p.vendorName || '',
        department: p.departmentName || '',
        amount: toNumber(p.amount),
        baseAmount: toNumber(p.baseAmount),
        settleAmount: toNumber(p.amount),
        remark: p.narration || '',
        companyId: p.companyId,
        branchId: p.branchId,
      })),
    ];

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
      { includeBranch: true },
    );
    if (query?.search) {
      where.OR = [
        { docNo: { contains: query.search, mode: 'insensitive' } },
        { bankAccountName: { contains: query.search, mode: 'insensitive' } },
        { remark: { contains: query.search, mode: 'insensitive' } },
      ];
    }

    const rows = await this.prisma.cashierPayoutReimbursement.findMany({
      where,
      include: { company: true, branch: true, items: true },
      orderBy: [{ docDate: 'desc' }, { id: 'desc' }],
    });

    return rows.map((r) => ({
      id: r.id,
      docNo: r.docNo,
      docDate: formatIsoDate(r.docDate),
      fromDate: formatIsoDate(r.fromDate),
      toDate: formatIsoDate(r.toDate),
      companyId: r.companyId,
      company: r.company.name,
      branchId: r.branchId,
      branch: r.branch.name,
      bankAccountId: r.bankAccountId,
      bankAccountName: r.bankAccountName,
      baseCurrency: r.baseCurrencyCode,
      totalAmount: toNumber(r.totalAmount),
      totalSettledAmount: toNumber(r.totalSettledAmount),
      status: r.status,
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
    }));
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
      const preparedItems: Array<{
        sourceTable:
        | 'cashier_settlement'
        | 'main_cashier_settlement'
        | 'cashier_payment'
        | 'main_cashier_payment';
        sourcePaymentId: number;
        cashierName: string;
        cashierAccount: string;
        currencyCode: string;
        paymentDocNo: string;
        paymentDate: Date;
        cashAdvanceType: string;
        amount: Decimal;
        settleAmount: Decimal;
        settleBaseAmount: Decimal;
        amountBaseAmount: Decimal;
        floatAccountId: number | null;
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
          const already = await tx.cashierPayoutReimbursementItem.findUnique({
            where: {
              sourceTable_sourcePaymentId: {
                sourceTable: 'cashier_settlement',
                sourcePaymentId: s.id,
              },
            },
          });
          if (already) {
            throw new BadRequestException(
              `Cashier Settlement ${s.docNo} has already been reimbursed and cannot be selected again.`,
            );
          }
          const details = await this.resolveSettlementReimbursableDetails(s);
          const settleDec = toDecimal(item.settleAmount);
          if (settleDec.gt(details.amount.plus(0.009))) {
            throw new BadRequestException(
              `Settle amount (${toNumber(settleDec)} ${details.currencyCode}) exceeds Cashier Settlement ${s.docNo} amount (${toNumber(details.amount)} ${details.currencyCode}).`,
            );
          }
          const { baseAmount: settleBase } = await this.fxResolver.convertToBase(settleDec, details.currencyCode);
          totalAmountBase = totalAmountBase.plus(details.baseAmount);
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
            settleAmount: settleDec,
            settleBaseAmount: settleBase,
            amountBaseAmount: details.baseAmount,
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
          const already = await tx.cashierPayoutReimbursementItem.findUnique({
            where: {
              sourceTable_sourcePaymentId: {
                sourceTable: 'main_cashier_settlement',
                sourcePaymentId: ms.id,
              },
            },
          });
          if (already) {
            throw new BadRequestException(
              `Main Cashier Settlement ${ms.docNo} has already been reimbursed and cannot be selected again.`,
            );
          }
          const details = await this.resolveSettlementReimbursableDetails(ms);
          const settleDec = toDecimal(item.settleAmount);
          if (settleDec.gt(details.amount.plus(0.009))) {
            throw new BadRequestException(
              `Settle amount (${toNumber(settleDec)} ${details.currencyCode}) exceeds Main Cashier Settlement ${ms.docNo} amount (${toNumber(details.amount)} ${details.currencyCode}).`,
            );
          }
          const { baseAmount: settleBase } = await this.fxResolver.convertToBase(settleDec, details.currencyCode);
          totalAmountBase = totalAmountBase.plus(details.baseAmount);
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
            settleAmount: settleDec,
            settleBaseAmount: settleBase,
            amountBaseAmount: details.baseAmount,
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
              `Cashier Payment ${p.paymentVoucherNo} has already been reimbursed and cannot be selected again.`,
            );
          }
          const settleDec = toDecimal(item.settleAmount);
          if (settleDec.gt(toDecimal(p.amount).plus(0.009))) {
            throw new BadRequestException(
              `Settle amount (${toNumber(settleDec)} ${p.currency.code}) exceeds Cashier Payment ${p.paymentVoucherNo} amount (${toNumber(p.amount)} ${p.currency.code}).`,
            );
          }
          const { baseAmount: settleBase } = await this.fxResolver.convertToBase(settleDec, p.currency.code);
          const { baseAmount: amtBase } = await this.fxResolver.convertToBase(toDecimal(p.amount), p.currency.code);
          totalAmountBase = totalAmountBase.plus(amtBase);
          totalSettledBase = totalSettledBase.plus(settleBase);

          preparedItems.push({
            sourceTable: 'cashier_payment',
            sourcePaymentId: p.id,
            cashierName: p.cashierName || p.requesterName,
            cashierAccount: p.floatAccountName || 'Cash Control Account',
            currencyCode: p.currency.code,
            paymentDocNo: p.paymentVoucherNo || p.docNo,
            paymentDate: p.paymentDate,
            cashAdvanceType: p.cashAdvanceType,
            amount: toDecimal(p.amount),
            settleAmount: settleDec,
            settleBaseAmount: settleBase,
            amountBaseAmount: amtBase,
            floatAccountId: p.floatAccountId,
            remark: item.remark || p.narration || '',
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
              `Main Cashier Payment ${p.paymentVoucherNo} has already been reimbursed and cannot be selected again.`,
            );
          }
          const settleDec = toDecimal(item.settleAmount);
          if (settleDec.gt(toDecimal(p.amount).plus(0.009))) {
            throw new BadRequestException(
              `Settle amount (${toNumber(settleDec)} ${p.currency.code}) exceeds Main Cashier Payment ${p.paymentVoucherNo} amount (${toNumber(p.amount)} ${p.currency.code}).`,
            );
          }
          const { baseAmount: settleBase } = await this.fxResolver.convertToBase(settleDec, p.currency.code);
          const { baseAmount: amtBase } = await this.fxResolver.convertToBase(toDecimal(p.amount), p.currency.code);
          totalAmountBase = totalAmountBase.plus(amtBase);
          totalSettledBase = totalSettledBase.plus(settleBase);

          preparedItems.push({
            sourceTable: 'main_cashier_payment',
            sourcePaymentId: p.id,
            cashierName: p.requesterName,
            cashierAccount: p.floatAccountName || 'Main Cash Control Account',
            currencyCode: p.currency.code,
            paymentDocNo: p.paymentVoucherNo || p.docNo,
            paymentDate: p.paymentDate,
            cashAdvanceType: p.cashAdvanceType,
            amount: toDecimal(p.amount),
            settleAmount: settleDec,
            settleBaseAmount: settleBase,
            amountBaseAmount: amtBase,
            floatAccountId: p.floatAccountId,
            remark: item.remark || p.narration || '',
          });
        }
      }

      const docNo =
        dto.docNo && !(await tx.cashierPayoutReimbursement.findUnique({ where: { docNo: dto.docNo } }))
          ? dto.docNo
          : await this.numberSeries.allocateNextNumber('FRM-CCD-REIMB', {
            branchId: scope.branchId,
            tx,
            fallbackPrefix: `PRD-${new Date().getUTCFullYear()}-`,
          });

      const isDraft = dto.status === 'Draft';
      const reimb = await tx.cashierPayoutReimbursement.create({
        data: {
          docNo,
          docDate: parseDateOnly(dto.docDate),
          fromDate: parseDateOnly(dto.fromDate),
          toDate: parseDateOnly(dto.toDate),
          companyId: scope.companyId,
          branchId: scope.branchId,
          bankAccountId: dto.bankAccountId || null,
          bankAccountName: dto.bankAccountName,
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

      // Atomically mark source payments reimbursed & replenish float account when finalized (skip when saved as Draft)
      if (!isDraft) {
      for (const i of preparedItems) {
        if (i.sourceTable === 'cashier_payment') {
          const upd = await tx.cashierPayment.updateMany({
            where: { id: i.sourcePaymentId, isReimbursed: false },
            data: {
              isReimbursed: true,
              reimbursedAmount: toPrismaDecimal(i.settleAmount),
              reimbursementId: reimb.id,
              approvalStatus: 'Reimbursed',
              updateUserId: user.id,
            },
          });
          if (upd.count === 0) {
            throw new BadRequestException(`Duplicate reimbursement blocked for ${i.paymentDocNo}.`);
          }
        } else if (i.sourceTable === 'main_cashier_payment') {
          const upd = await tx.mainCashierPayment.updateMany({
            where: { id: i.sourcePaymentId, isReimbursed: false },
            data: {
              isReimbursed: true,
              reimbursedAmount: toPrismaDecimal(i.settleAmount),
              reimbursementId: reimb.id,
              approvalStatus: 'Reimbursed',
              updateUserId: user.id,
            },
          });
          if (upd.count === 0) {
            throw new BadRequestException(`Duplicate reimbursement blocked for ${i.paymentDocNo}.`);
          }
        }

        if (i.floatAccountId) {
          await tx.floatAccount.update({
            where: { id: i.floatAccountId },
            data: {
              currentBalance: { increment: toPrismaDecimal(i.settleAmount) },
              updateUserId: user.id,
            },
          });
        }
      }
      }

      if (this.changeLogService) {
        await this.changeLogService.logCreate({
          tableName: 'CashierPayoutReimbursement',
          recordId: reimb.id,
          recordCode: reimb.docNo,
          newValues: { ...reimb, itemCount: preparedItems.length },
          actor: user,
          tx,
        });
      }

      await this.auditService.log({
        entityType: 'cashier_payout_reimbursement',
        entityId: reimb.id,
        docNo: reimb.docNo,
        action: 'REIMBURSE',
        step: `Reimbursed ${preparedItems.length} document(s) to ${dto.bankAccountName} (${baseInfo.code} ${toNumber(totalSettledBase)})`,
        toStatus: 'Completed',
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
  // TAB 9: BANK RECONCILIATION — DEPOSIT CONTROL ACCOUNT (SAP B1 STYLE)
  // ============================================================================

  async getDepositControlTransactions(
    user: AuthenticatedUser,
    query?: { fromDate?: string; toDate?: string; companyId?: number; accountName?: string },
  ) {
    const scope = await getEffectiveScope(this.prisma, user);
    const dateFilter: Prisma.DateTimeFilter = {};
    if (query?.fromDate) dateFilter.gte = parseDateOnly(query.fromDate);
    if (query?.toDate) dateFilter.lte = parseDateOnly(query.toDate);
    const hasDate = Boolean(query?.fromDate || query?.toDate);

    const mcsWhere: Prisma.MainCashierSettlementWhereInput = {
      isReconciled: false,
      status: { notIn: ['Draft', 'Cancelled', 'Reversed'] },
      ...(hasDate ? { docDate: dateFilter } : {}),
    };
    const prWhere: Prisma.CashierPayoutReimbursementWhereInput = {
      isReconciled: false,
      ...(hasDate ? { docDate: dateFilter } : {}),
    };
    const srWhere: Prisma.SalesReconciliationWhereInput = {
      isDepositReconciled: false,
      status: { notIn: ['Cancelled', 'Reversed'] },
      totalCollectionBase: { gt: 0 },
      ...(hasDate ? { docDate: dateFilter } : {}),
    };
    const obdWhere: Prisma.OutletBankDepositWhereInput = {
      isReconciled: false,
      processFlowDecision: 'bank',
      ...(hasDate ? { depositDate: dateFilter } : {}),
    };

    applyEntityScopeToWhere(mcsWhere as Record<string, unknown>, scope, { companyId: query?.companyId }, { includeOutlet: true });
    applyEntityScopeToWhere(prWhere as Record<string, unknown>, scope, { companyId: query?.companyId }, { includeBranch: true });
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

    const baseInfo = await this.fxResolver.getSystemBaseCurrency();

    const receive = [
      ...mainSettlements.map((s) => ({
        key: `cashier_deposit:${s.id}`,
        side: 'receive' as const,
        sourceType: 'cashier_deposit' as const,
        sourceId: s.id,
        documentDate: formatIsoDate(s.docDate),
        documentType: 'Cashier Deposit',
        documentNo: s.docNo,
        description: s.narration || `Cash Direct Deposit (${s.fromCashierName} → ${s.toBankName})`,
        currencyCode: s.baseCurrencyCode || baseInfo.code,
        amount: toNumber(s.totalTransferBase),
        reconciled: false,
      })),
      ...payoutReimbs.map((r) => ({
        key: `payout_reimbursement:${r.id}`,
        side: 'receive' as const,
        sourceType: 'payout_reimbursement' as const,
        sourceId: r.id,
        documentDate: formatIsoDate(r.docDate),
        documentType: 'Pay Out Reimbursement Deposit',
        documentNo: r.docNo,
        description: r.remark || `Cashier Reimbursement (${r.bankAccountName})`,
        currencyCode: r.baseCurrencyCode || baseInfo.code,
        amount: toNumber(r.totalSettledAmount),
        reconciled: false,
      })),
      ...salesRecons.map((sr) => ({
        key: `direct_sales_deposit:${sr.id}`,
        side: 'receive' as const,
        sourceType: 'direct_sales_deposit' as const,
        sourceId: sr.id,
        documentDate: formatIsoDate(sr.docDate),
        documentType: 'Direct Sales Deposit',
        documentNo: sr.docNo,
        description: sr.remark || `Direct Sales Deposit — ${sr.outlet.name}`,
        currencyCode: sr.baseCurrencyCode || baseInfo.code,
        amount: toNumber(sr.totalCollectionBase),
        reconciled: false,
      })),
    ].sort((a, b) => String(b.documentDate || '').localeCompare(String(a.documentDate || '')));

    const pay = outletBankDeps
      .map((d) => ({
        key: `outlet_bank_settlement:${d.id}`,
        side: 'pay' as const,
        sourceType: 'outlet_bank_settlement' as const,
        sourceId: d.id,
        documentDate: formatIsoDate(d.depositDate),
        documentType: 'Outlet Cash Sales – Bank Settlement',
        documentNo: d.docNo,
        description: d.remark || `${d.outlet?.name || 'Outlet'} Settlement (${d.depositBankRefNo})`,
        currencyCode: d.currency?.code || baseInfo.code,
        amount: toNumber(d.settledAmount || d.totalCollectionAmount),
        reconciled: false,
      }))
      .sort((a, b) => String(b.documentDate || '').localeCompare(String(a.documentDate || '')));

    return {
      accountName: query?.accountName || 'Deposit Control Account',
      fromDate: query?.fromDate || '',
      toDate: query?.toDate || '',
      baseCurrency: baseInfo.code,
      receive,
      pay,
      totalReceiveAmount: toNumber(receive.reduce((s, x) => s + x.amount, 0)),
      totalPayAmount: toNumber(pay.reduce((s, x) => s + x.amount, 0)),
    };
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
        } else {
          throw new BadRequestException(`Unsupported deposit control source type "${item.sourceType}".`);
        }
      }

      const authTotalReceive = verifiedItems
        .filter((i) => i.side === 'receive')
        .reduce((sum, i) => sum.plus(i.amount), new Decimal(0));
      const authTotalPay = verifiedItems
        .filter((i) => i.side === 'pay')
        .reduce((sum, i) => sum.plus(i.amount), new Decimal(0));
      const authBalance = roundMoney(authTotalReceive.minus(authTotalPay));

      const docNo = await this.numberSeries.allocateNextNumber('FRM-CCD-DCR', {
        branchId: scope.branchId,
        tx,
        fallbackPrefix: `DCR-${new Date().getUTCFullYear()}-`,
      });
      const recon = await tx.depositControlReconciliation.create({
        data: {
          docNo,
          reconciliationDate: parseDateOnly(dto.reconciliationDate),
          fromDate: parseDateOnly(dto.fromDate),
          toDate: parseDateOnly(dto.toDate),
          companyId: scope.companyId,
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
        action: 'RECONCILE',
        step: `Reconciled ${verifiedItems.length} transaction(s) in ${recon.reconciliationAccountName} (Receive: ${toNumber(authTotalReceive)}, Pay: ${toNumber(authTotalPay)}, Balance: ${toNumber(authBalance)})`,
        toStatus: 'Reconciled',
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

  async listDepositControlHistory(
    user: AuthenticatedUser,
    query?: { companyId?: number },
  ) {
    const scope = await getEffectiveScope(this.prisma, user);
    const where: Prisma.DepositControlReconciliationWhereInput = {};
    if (query?.companyId) {
      where.companyId = query.companyId;
    } else if (!scope.unrestricted && scope.companyIds.length > 0) {
      where.companyId = { in: scope.companyIds };
    }

    const rows = await this.prisma.depositControlReconciliation.findMany({
      where,
      include: { company: true, items: true },
      orderBy: [{ reconciliationDate: 'desc' }, { id: 'desc' }],
    });

    return rows.map((r) => ({
      id: r.id,
      docNo: r.docNo,
      reconciliationDate: formatIsoDate(r.reconciliationDate),
      fromDate: formatIsoDate(r.fromDate),
      toDate: formatIsoDate(r.toDate),
      companyId: r.companyId,
      company: r.company.name,
      reconciliationAccountName: r.reconciliationAccountName,
      currencyCode: r.currencyCode,
      totalReceiveAmount: toNumber(r.totalReceiveAmount),
      totalPayAmount: toNumber(r.totalPayAmount),
      balanceAmount: toNumber(r.balanceAmount),
      remarks: r.remarks || '',
      status: r.status,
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
    }));
  }
}
