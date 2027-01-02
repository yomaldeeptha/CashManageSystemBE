import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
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
import { NotificationsService } from '../notifications/notifications.service';
import { ExchangeRateResolverService } from '../common/services/exchange-rate-resolver.service';
import { NumberSeriesGeneratorService } from '../common/services/number-series-generator.service';
import {
  GL_MAPPING_KEYS,
  GlAccountingService,
  GlPostingLineInput,
} from '../common/services/gl-accounting.service';
import { postApprovedPettyCashReturnGl } from '../common/services/document-gl-posting.helper';
import { AuthenticatedUser } from '../common/interfaces/authenticated-user.interface';
import {
  applyEntityScopeToWhere,
  assertEntityScope,
  getEffectiveScope,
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
  CreateBillSubmissionDto,
  CreateFloatReimbursementDto,
  CreatePettyCashAdvanceDto,
  CreatePettyCashRequestDto,
  CreatePettyCashReturnDto,
  FloatVoucherInputDto,
  PostBillReturnDto,
  UpdateFloatReimbursementDto,
} from './dto/petty-cash.dto';

@Injectable()
export class PettyCashService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    private readonly approvalsService: ApprovalsService,
    private readonly notificationsService: NotificationsService,
    private readonly fxResolver: ExchangeRateResolverService,
    private readonly numberSeries: NumberSeriesGeneratorService,
    @Optional() private readonly changeLogService?: ChangeLogService,
    @Optional() private readonly glAccounting?: GlAccountingService,
  ) { }

  private async postBillSettlementJournal(
    billId: number,
    userId: number,
    tx: Prisma.TransactionClient,
  ) {
    if (!this.glAccounting) return;
    const bill = await tx.pettyCashBillSubmission.findUnique({
      where: { id: billId },
      include: { lines: true },
    });
    if (!bill) return;
    const totalBill = roundMoney(toDecimal(bill.totalBillAmount));
    if (totalBill.lte(0) || bill.lines.length === 0) return;

    const catIds = Array.from(
      new Set(
        bill.lines
          .map((l) => l.expenseCategoryId)
          .filter((cid): cid is number => typeof cid === 'number' && cid > 0),
      ),
    );
    const categories =
      catIds.length > 0 && tx.expenseCategory?.findMany
        ? await tx.expenseCategory.findMany({ where: { id: { in: catIds } } })
        : [];
    const catGlMap = new Map<number, number>(categories.map((c) => [c.id, c.glAccountId]));

    const lines: GlPostingLineInput[] = [];
    for (const l of bill.lines) {
      const amt = roundMoney(toDecimal(l.baseAmount));
      if (amt.lte(0)) continue;
      const explicitGl = l.expenseCategoryId ? catGlMap.get(l.expenseCategoryId) : undefined;
      lines.push({
        ...(explicitGl ? { glAccountId: explicitGl } : { mappingKey: GL_MAPPING_KEYS.PETTY_CASH_EXPENSE_DEFAULT }),
        currencyCode: bill.baseCurrencyCode || 'MVR',
        exRate: new Decimal(1),
        debitAmount: amt,
        branchId: bill.branchId,
        outletId: bill.outletId,
        departmentId: bill.departmentId,
        sourceLineRef: l.billNo,
        description: `Petty Cash Expense (${l.billNo} - ${l.supplierName}): ${l.description}`,
      });
    }

    const totalDr = lines.reduce((sum, ln) => sum.plus(toDecimal(ln.debitAmount || 0)), new Decimal(0));
    if (totalDr.lte(0)) return;

    if (bill.submissionType === 'Advance Settlement Direct') {
      const configuredSettle = toDecimal(bill.totalAdvanceSettlement);
      const advCap = configuredSettle.gt(0) ? configuredSettle : toDecimal(bill.totalAdvanceBalance);
      const settleAgainstAdv = roundMoney(Decimal.min(totalDr, Decimal.max(0, advCap)));
      const excessPayable = roundMoney(totalDr.minus(settleAgainstAdv));

      if (settleAgainstAdv.gt(0)) {
        lines.push({
          mappingKey: GL_MAPPING_KEYS.EMPLOYEE_PETTY_CASH_ADVANCE,
          currencyCode: bill.baseCurrencyCode || 'MVR',
          exRate: new Decimal(1),
          creditAmount: settleAgainstAdv,
          branchId: bill.branchId,
          outletId: bill.outletId,
          departmentId: bill.departmentId,
          description: `Clear Employee Petty Cash Advance (${bill.employeeName}) for ${bill.docNo}`,
        });
      }
      if (excessPayable.gt(0)) {
        lines.push({
          mappingKey: GL_MAPPING_KEYS.EMPLOYEE_PAYABLE_CLEARING,
          currencyCode: bill.baseCurrencyCode || 'MVR',
          exRate: new Decimal(1),
          creditAmount: excessPayable,
          branchId: bill.branchId,
          outletId: bill.outletId,
          departmentId: bill.departmentId,
          description: `Employee reimbursement payable excess (${bill.employeeName}) for ${bill.docNo}`,
        });
      }
    } else {
      lines.push({
        mappingKey: GL_MAPPING_KEYS.EMPLOYEE_PAYABLE_CLEARING,
        currencyCode: bill.baseCurrencyCode || 'MVR',
        exRate: new Decimal(1),
        creditAmount: totalDr,
        branchId: bill.branchId,
        outletId: bill.outletId,
        departmentId: bill.departmentId,
        description: `Direct Petty Cash Bill Payable (${bill.employeeName}) for ${bill.docNo}`,
      });
    }

    await this.glAccounting.postJournalEntry({
      postingDate: bill.docDate,
      documentDate: bill.docDate,
      companyId: bill.companyId,
      branchId: bill.branchId,
      outletId: bill.outletId,
      sourceEntityType: 'petty_cash_bill',
      sourceEntityId: bill.id,
      sourceDocNo: bill.docNo,
      sourceEventKey: `petty_cash_bill:${bill.id}:SETTLE`,
      memo: `Petty Cash Bill Settlement ${bill.docNo} (${bill.employeeName})`,
      userId,
      enforceCashGlBalance: false,
      lines,
      tx,
    });
  }

  private async postFloatReimbursementJournal(
    reimbId: number,
    userId: number,
    tx: Prisma.TransactionClient,
  ) {
    if (!this.glAccounting) return;
    const reimb = await tx.floatReimbursement.findUnique({ where: { id: reimbId } });
    if (!reimb) return;
    const amt = roundMoney(toDecimal(reimb.reimburseAmount));
    if (amt.lte(0)) return;

    const floatAcc =
      reimb.floatAccountId && tx.floatAccount?.findUnique
        ? await tx.floatAccount.findUnique({ where: { id: reimb.floatAccountId } })
        : null;
    const bankAcc =
      reimb.bankAccountId && tx.bankAccount?.findUnique
        ? await tx.bankAccount.findUnique({ where: { id: reimb.bankAccountId } })
        : null;

    const isDirectPettyCash = reimb.reimbursementType === 'Direct Petty Cash';
    const sourceGlLines: GlPostingLineInput[] = isDirectPettyCash
      ? [
          {
            mappingKey: GL_MAPPING_KEYS.EMPLOYEE_PAYABLE_CLEARING,
            currencyCode: reimb.baseCurrencyCode || 'MVR',
            exRate: new Decimal(1),
            debitAmount: amt,
            branchId: reimb.branchId,
            outletId: reimb.outletId,
            description: `Clear Direct Petty Cash Bill Payable (${reimb.docNo})`,
          },
          {
            ...(bankAcc?.glAccountId
              ? { glAccountId: bankAcc.glAccountId }
              : floatAcc?.glAccountId
                ? { glAccountId: floatAcc.glAccountId }
                : { mappingKey: GL_MAPPING_KEYS.BANK_MAIN_ACCOUNT }),
            currencyCode: reimb.baseCurrencyCode || 'MVR',
            exRate: new Decimal(1),
            creditAmount: amt,
            branchId: reimb.branchId,
            outletId: reimb.outletId,
            floatAccountId: reimb.floatAccountId,
            bankAccountId: reimb.bankAccountId,
            description: `Direct Petty Cash Reimbursement funding (${reimb.floatAccountName})`,
          },
        ]
      : [
          {
            ...(floatAcc?.glAccountId
              ? { glAccountId: floatAcc.glAccountId }
              : bankAcc?.glAccountId
                ? { glAccountId: bankAcc.glAccountId }
                : { mappingKey: GL_MAPPING_KEYS.PETTY_CASH_FLOAT }),
            currencyCode: reimb.baseCurrencyCode || 'MVR',
            exRate: new Decimal(1),
            debitAmount: amt,
            branchId: reimb.branchId,
            outletId: reimb.outletId,
            floatAccountId: reimb.floatAccountId,
            bankAccountId: reimb.bankAccountId,
            description: `Replenish Petty Cash Float (${reimb.floatAccountName})`,
          },
          {
            mappingKey: GL_MAPPING_KEYS.BANK_MAIN_ACCOUNT,
            currencyCode: reimb.baseCurrencyCode || 'MVR',
            exRate: new Decimal(1),
            creditAmount: amt,
            branchId: reimb.branchId,
            outletId: reimb.outletId,
            description: `Treasury Bank Funding for Float Reimbursement ${reimb.docNo}`,
          },
        ];

    await this.glAccounting.postJournalEntry({
      postingDate: reimb.docDate,
      documentDate: reimb.docDate,
      companyId: reimb.companyId,
      branchId: reimb.branchId,
      outletId: reimb.outletId,
      sourceEntityType: 'float_reimbursement',
      sourceEntityId: reimb.id,
      sourceDocNo: reimb.docNo,
      sourceEventKey: `float_reimbursement:${reimb.id}:POST`,
      memo: `Petty Cash Float Reimbursement ${reimb.docNo} (${reimb.floatAccountName})`,
      userId,
      enforceCashGlBalance: false,
      lines: sourceGlLines,
      tx,
    });
  }

  private isApproverRole(user: AuthenticatedUser): boolean {
    if (user.roleCode === 'ADM') return true;
    const role = user.roleName.toLowerCase();
    return (
      role.includes('checker') ||
      role.includes('manager') ||
      role.includes('admin') ||
      Boolean(user.permissions?.pettyCash?.approve)
    );
  }

  private async resolveCurrency(currencyId?: number, currencyCode?: string) {
    if (currencyId) {
      const c = await this.prisma.currency.findUnique({ where: { id: currencyId } });
      if (c) return c;
    }
    const baseInfo = await this.fxResolver.getSystemBaseCurrency();
    const code = (currencyCode || baseInfo.code).trim().toUpperCase();
    const c = await this.prisma.currency.findUnique({ where: { code } });
    if (!c) throw new BadRequestException(`Currency "${code}" not found.`);
    return c;
  }

  private async getPettyCashAllowedCurrencies(): Promise<string[] | null> {
    if (!this.prisma.businessConfig?.findFirst) {
      return null;
    }
    const cfg = await this.prisma.businessConfig.findFirst({ orderBy: { id: 'asc' } });
    if (!cfg) return ['MVR'];
    const list = Array.isArray(cfg.pettyCashAllowedCurrencies) && cfg.pettyCashAllowedCurrencies.length > 0
      ? cfg.pettyCashAllowedCurrencies.map((c) => String(c || '').trim().toUpperCase()).filter(Boolean)
      : ['MVR'];
    return list;
  }

  private computeAdvanceSettlementCategory(a: {
    status: string;
    settledAmount: unknown;
    refundAmount: unknown;
    balanceDue: unknown;
  }): 'Pending' | 'Half Settled' | 'Fully Settled' {
    const settled = toNumber(a.settledAmount as string);
    const refunded = toNumber(a.refundAmount as string);
    const due = toNumber(a.balanceDue as string);
    if (a.status === 'Settled' || due <= 0.009) {
      return 'Fully Settled';
    }
    if (settled + refunded > 0.009) {
      return 'Half Settled';
    }
    return 'Pending';
  }

  // ============================================================================
  // P1: PETTY CASH REQUESTS
  // ============================================================================

  private async serializeRequest(
    r: Prisma.PettyCashRequestGetPayload<{
      include: {
        company: true;
        branch: true;
        outlet: true;
        department: true;
        segment: true;
        requestedBy: true;
        expenseCategory: true;
        currency: true;
      };
    }>,
    budgetMap: Map<number, { allocated: number; monthlyLimit: number; consumed: number; available: number }>,
    preloaded?: {
      attachments?: Array<{ id: number; fileName: string; fileSizeLabel: string; docType: string; remark: string | null; createdAt: Date }>;
      logs?: Array<{ step: string; performedByName: string; createdAt: Date; toStatus: string | null; action: string }>;
      approvalMeta?: ResolvedApprovalMeta;
    },
  ) {
    const [attachments, logs, approvalMeta] = preloaded
      ? [
        preloaded.attachments || [],
        preloaded.logs || [],
        preloaded.approvalMeta || (await resolveSingleApprovalStatus(this.prisma, 'petty_cash_request', r.id)),
      ]
      : await Promise.all([
        this.prisma.documentAttachment.findMany({
          where: { entityType: 'petty_cash_request', entityId: r.id },
          orderBy: { createdAt: 'desc' },
        }),
        this.prisma.auditLog.findMany({
          where: { entityType: 'petty_cash_request', entityId: r.id },
          orderBy: { createdAt: 'asc' },
        }),
        resolveSingleApprovalStatus(this.prisma, 'petty_cash_request', r.id),
      ]);

    const existingBudget = budgetMap.get(r.departmentId);
    const deptBudget = existingBudget || {
      allocated: 0,
      monthlyLimit: 0,
      consumed: 0,
      available: 0,
    };

    const reqAmt = toNumber(r.requestAmount);
    const apprAmt = r.approvedAmount !== null ? toNumber(r.approvedAmount) : null;
    const paidAmt = toNumber(r.paidAmount);
    const effectiveCap = apprAmt !== null ? apprAmt : reqAmt;
    const balanceAmount = Math.max(0, toNumber(effectiveCap - paidAmt));
    let paymentStatus = 'Awaiting Approval';
    if (r.status === 'Rejected' || r.status === 'Cancelled') {
      paymentStatus = r.status;
    } else if (r.status === 'Settled') {
      paymentStatus = 'Settled';
    } else if (r.status === 'Paid' || (r.status === 'Approved' && balanceAmount <= 0.00005 && paidAmt > 0)) {
      paymentStatus = 'Paid';
    } else if (r.status === 'Approved' && paidAmt > 0 && balanceAmount > 0.00005) {
      paymentStatus = 'Partially Paid';
    } else if (r.status === 'Approved') {
      paymentStatus = 'Pending Payment';
    }

    return {
      id: r.id,
      requestId: r.requestId,
      requestDate: formatIsoDate(r.requestDate),
      requestType: r.requestType || '',
      companyId: r.companyId,
      company: r.company.name,
      branchId: r.branchId,
      branch: r.branch.name,
      outletId: r.outletId,
      outlet: r.outlet?.name || '',
      departmentId: r.departmentId,
      department: r.department.name,
      segmentId: r.segmentId ?? null,
      segment: r.segment?.name || r.segmentName || '',
      requestedById: r.requestedById,
      requestedBy: r.requestedBy.name,
      createdById: r.createdById ?? r.createUserId ?? null,
      employeeId: r.requestedBy.empNo,
      requesterTitle: r.requesterTitle || `${r.requestedBy.name} (${r.requestedBy.empNo})`,
      expenseCategoryId: r.expenseCategoryId,
      expenseCategory: r.expenseCategory.name,
      currencyId: r.currencyId,
      currency: r.currency.code,
      requestAmount: reqAmt,
      baseCurrency: r.baseCurrencyCode,
      baseAmount: toNumber(r.baseAmount),
      approvedAmount: apprAmt,
      paidAmount: paidAmt,
      balanceAmount,
      paymentStatus,
      settledAmount: toNumber(r.settledAmount),
      refundAmount: toNumber(r.refundAmount),
      settledDate: formatIsoDate(r.settledDate),
      refundDate: formatIsoDate(r.refundDate),
      approvedBy: r.approvedByName || '',
      approvedDate: formatIsoDate(r.approvedDate),
      purpose: r.purpose,
      remark: r.remark || '',
      status: r.status,
      approvalStatus: approvalMeta.approvalStatus,
      approvalInstanceId: approvalMeta.approvalInstanceId,
      approvalStageName: approvalMeta.approvalStageName,
      budget: {
        configured: Boolean(existingBudget),
        total: deptBudget.monthlyLimit,
        consumed: deptBudget.consumed,
        available: deptBudget.available,
      },
      hasAttachment: attachments.length > 0,
      attachmentName: attachments[0]?.fileName || null,
      attachments: attachments.map((a) => ({
        id: a.id,
        fileName: a.fileName,
        fileSize: a.fileSizeLabel,
        type: a.docType,
        remark: a.remark,
        uploadDate: formatIsoDate(a.createdAt),
        downloadUrl: `/api/v1/attachments/${a.id}/download`,
      })),
      auditTrail: logs.map((l) => ({
        step: l.step,
        user: l.performedByName,
        time: l.createdAt.toISOString(),
        status: l.toStatus || l.action,
      })),
    };
  }

  async listRequests(
    user: AuthenticatedUser,
    query?: { companyId?: number; outletId?: string; category?: string; status?: string; requestType?: string; search?: string },
  ) {
    const scope = await getEffectiveScope(this.prisma, user);
    const where: Prisma.PettyCashRequestWhereInput = {};
    applyEntityScopeToWhere(
      where as Record<string, unknown>,
      scope,
      { companyId: query?.companyId, outletId: query?.outletId },
      { includeBranch: true, includeOutlet: true, allowNullOutlet: true },
    );
    if (query?.category && query.category !== 'all') {
      where.expenseCategory = { name: { equals: query.category, mode: 'insensitive' } };
    }
    if (query?.requestType && query.requestType !== 'all') {
      where.requestType = { equals: query.requestType, mode: 'insensitive' };
    }
    const statusFilter = query?.status ? query.status.trim().toLowerCase() : 'all';
    if (statusFilter && statusFilter !== 'all') {
      if (statusFilter === 'pending') {
        where.status = { in: ['Draft', 'Submitted', 'Pending', 'In Review', 'Approved'] };
      } else if (statusFilter === 'approved') {
        where.status = { in: ['Approved', 'Paid', 'Settled'] };
      } else if (statusFilter === 'rejected') {
        where.status = { in: ['Rejected', 'Cancelled'] };
      } else {
        where.status = { equals: query!.status, mode: 'insensitive' };
      }
    }
    if (query?.search) {
      where.OR = [
        { requestId: { contains: query.search, mode: 'insensitive' } },
        { purpose: { contains: query.search, mode: 'insensitive' } },
        { requestedBy: { name: { contains: query.search, mode: 'insensitive' } } },
        { department: { name: { contains: query.search, mode: 'insensitive' } } },
        { segmentName: { contains: query.search, mode: 'insensitive' } },
      ];
    }

    const [rows, budgets] = await Promise.all([
      this.prisma.pettyCashRequest.findMany({
        where,
        include: {
          company: true,
          branch: true,
          outlet: true,
          department: true,
          segment: true,
          requestedBy: true,
          expenseCategory: true,
          currency: true,
        },
        orderBy: [{ requestDate: 'desc' }, { id: 'desc' }],
      }),
      this.prisma.budget.findMany({
        where: { isActive: true },
        orderBy: [{ fiscalYear: 'asc' }, { id: 'asc' }],
      }),
    ]);

    const budgetMap = new Map(
      budgets.map((b) => [
        b.departmentId,
        {
          allocated: toNumber(b.allocatedAmount),
          monthlyLimit: toNumber(b.monthlyLimit),
          consumed: toNumber(b.consumedAmount),
          available: toNumber(b.availableAmount),
        },
      ]),
    );

    const ids = rows.map((r) => r.id);
    const [allAttachments, allLogs, approvalMap] =
      ids.length > 0
        ? await Promise.all([
          this.prisma.documentAttachment.findMany({
            where: { entityType: 'petty_cash_request', entityId: { in: ids } },
            orderBy: { createdAt: 'desc' },
          }),
          this.prisma.auditLog.findMany({
            where: { entityType: 'petty_cash_request', entityId: { in: ids } },
            orderBy: { createdAt: 'asc' },
          }),
          resolveApprovalStatusMap(this.prisma, 'petty_cash_request', ids),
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

    const serialized = await Promise.all(
      rows.map((r) =>
        this.serializeRequest(r, budgetMap, {
          attachments: attById.get(r.id) || [],
          logs: logById.get(r.id) || [],
          approvalMeta: approvalMap.get(r.id),
        }),
      ),
    );
    if (statusFilter === 'pending') {
      return serialized.filter(
        (r) =>
          ['Draft', 'Submitted', 'Pending', 'In Review'].includes(r.status) ||
          (r.status === 'Approved' && r.balanceAmount > 0.009),
      );
    }
    return serialized;
  }

  async createRequest(user: AuthenticatedUser, dto: CreatePettyCashRequestDto) {
    if (!dto.requestType || !['Direct', 'Direct Petty Cash'].includes(dto.requestType)) {
      throw new BadRequestException('Request Type is mandatory and must be either "Direct" or "Direct Petty Cash".');
    }
    const scope = await assertEntityScope(this.prisma, user, {
      companyId: dto.companyId,
      branchId: dto.branchId,
      outletId: dto.outletId,
    });
    const [dept, emp, expCat, cur, seg] = await Promise.all([
      this.prisma.department.findUnique({ where: { id: dto.departmentId } }),
      this.prisma.employee.findUnique({ where: { id: dto.requestedById } }),
      this.prisma.expenseCategory.findUnique({ where: { id: dto.expenseCategoryId } }),
      this.resolveCurrency(dto.currencyId, dto.currency || 'MVR'),
      dto.segmentId
        ? this.prisma.segment.findUnique({ where: { id: dto.segmentId } })
        : dto.segment
          ? this.prisma.segment.findFirst({ where: { name: { equals: dto.segment.trim(), mode: 'insensitive' } } })
          : Promise.resolve(null),
    ]);
    if (!dept) throw new BadRequestException(`Department ID ${dto.departmentId} does not exist.`);
    if (!emp) throw new BadRequestException(`Employee ID ${dto.requestedById} does not exist.`);
    if (!expCat) throw new BadRequestException(`Expense Category ID ${dto.expenseCategoryId} does not exist.`);
    if (cur.code !== 'MVR') {
      throw new BadRequestException('Petty Cash Requests support MVR currency only.');
    }

    const { baseCurrency, baseAmount } = await this.fxResolver.convertToBase(dto.requestAmount, cur.code);
    const status = dto.status === 'Draft' ? 'Draft' : 'Submitted';

    const createdId = await this.prisma.$transaction(async (tx) => {
      const requestId =
        typeof this.numberSeries.resolveDocumentNumber === 'function'
          ? await this.numberSeries.resolveDocumentNumber('FRM-PCR-REQ', {
              branchId: scope.branchId,
              seriesId: dto.seriesId,
              manualDocNo: dto.requestId,
              tx,
              fallbackPrefix: 'REQ-',
              existsFn: async (candidate) =>
                Boolean(await tx.pettyCashRequest.findUnique({ where: { requestId: candidate } })),
            })
          : dto.requestId && dto.requestId !== 'AUTO' && !(await tx.pettyCashRequest.findUnique({ where: { requestId: dto.requestId } }))
            ? dto.requestId
            : await this.numberSeries.allocateNextNumber('FRM-PCR-REQ', {
                branchId: scope.branchId,
                tx,
                fallbackPrefix: 'REQ-',
              });

      const created = await tx.pettyCashRequest.create({
        data: {
          requestId,
          requestDate: parseDateOnly(dto.requestDate),
          requestType: dto.requestType,
          companyId: scope.companyId,
          branchId: scope.branchId,
          outletId: scope.outletId,
          departmentId: dept.id,
          segmentId: seg?.id || null,
          segmentName: seg?.name || (dto.segment ? dto.segment.trim() : null),
          requestedById: emp.id,
          requesterTitle: dto.requesterTitle || `${emp.name} (${emp.empNo}) - ${emp.designation}`,
          expenseCategoryId: expCat.id,
          currencyId: cur.id,
          requestAmount: toPrismaDecimal(dto.requestAmount),
          baseCurrencyCode: baseCurrency,
          baseAmount: toPrismaDecimal(baseAmount),
          purpose: dto.purpose.trim(),
          remark: dto.remark || '',
          status,
          createdById: user.id,
          createUserId: user.id,
          updateUserId: user.id,
        },
      });

      if (this.changeLogService) {
        await this.changeLogService.logCreate({
          tableName: 'PettyCashRequest',
          recordId: created.id,
          recordCode: created.requestId,
          newValues: created,
          actor: user,
          tx,
        });
      }

      let effectiveStatus = status;
      let approvalNote = '';
      if (status === 'Submitted') {
        const approvalRes = await this.approvalsService.initiateApproval({
          entityType: 'petty_cash_request',
          documentKey: 'pettyCashAdvance',
          entityId: created.id,
          docNo: created.requestId,
          title: `Advance: ${created.purpose.slice(0, 80)}`,
          companyId: scope.companyId,
          branchId: scope.branchId,
          outletId: scope.outletId,
          submittedById: user.id,
          amountBase: toNumber(baseAmount),
          baseCurrencyCode: baseCurrency,
          department: dept.name,
          currency: cur.code,
          originatorRemarks: dto.remark || undefined,
          tx,
        });
        if (approvalRes?.autoApproved) {
          effectiveStatus = 'Approved';
          approvalNote = ` — ${approvalRes.triggerSummary}`;
          await tx.pettyCashRequest.update({
            where: { id: created.id },
            data: {
              status: 'Approved',
              approvedById: user.id,
              approvedByName: 'Auto-Approved (Policy)',
              approvedDate: new Date(),
              approvedAmount: toPrismaDecimal(dto.requestAmount),
              updateUserId: user.id,
            },
          });
        }
      }

      await this.auditService.log({
        entityType: 'petty_cash_request',
        entityId: created.id,
        docNo: created.requestId,
        action: effectiveStatus === 'Draft' ? 'SAVE_DRAFT' : effectiveStatus === 'Approved' ? 'AUTO_APPROVE' : 'SUBMIT',
        step: effectiveStatus === 'Draft' ? 'Saved Petty Cash Request Draft' : `Submitted Petty Cash Request for Approval${approvalNote}`,
        toStatus: effectiveStatus,
        performedById: user.id,
        performedByName: user.fullName,
        remarks: dto.remark || null,
        tx,
      });

      return created.id;
    });

    const list = await this.listRequests(user);
    return list.find((r) => r.id === createdId);
  }

  async updateRequest(user: AuthenticatedUser, id: number, dto: CreatePettyCashRequestDto) {
    if (!dto.requestType || !['Direct', 'Direct Petty Cash'].includes(dto.requestType)) {
      throw new BadRequestException('Request Type is mandatory and must be either "Direct" or "Direct Petty Cash".');
    }
    const existing = await this.prisma.pettyCashRequest.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`Petty Cash Request #${id} not found.`);
    await assertEntityScope(this.prisma, user, existing);
    if (!['Draft', 'Rejected'].includes(existing.status)) {
      throw new BadRequestException(
        `Only Draft or Rejected Petty Cash Requests can be edited (current: "${existing.status}").`,
      );
    }

    const scope = await assertEntityScope(this.prisma, user, {
      companyId: dto.companyId,
      branchId: dto.branchId,
      outletId: dto.outletId,
    });
    const [dept, emp, expCat, cur, seg] = await Promise.all([
      this.prisma.department.findUnique({ where: { id: dto.departmentId } }),
      this.prisma.employee.findUnique({ where: { id: dto.requestedById } }),
      this.prisma.expenseCategory.findUnique({ where: { id: dto.expenseCategoryId } }),
      this.resolveCurrency(dto.currencyId, dto.currency || 'MVR'),
      dto.segmentId
        ? this.prisma.segment.findUnique({ where: { id: dto.segmentId } })
        : dto.segment
          ? this.prisma.segment.findFirst({ where: { name: { equals: dto.segment.trim(), mode: 'insensitive' } } })
          : Promise.resolve(null),
    ]);
    if (!dept) throw new BadRequestException(`Department ID ${dto.departmentId} does not exist.`);
    if (!emp) throw new BadRequestException(`Employee ID ${dto.requestedById} does not exist.`);
    if (!expCat) throw new BadRequestException(`Expense Category ID ${dto.expenseCategoryId} does not exist.`);
    if (cur.code !== 'MVR') {
      throw new BadRequestException('Petty Cash Requests support MVR currency only.');
    }

    const { baseCurrency, baseAmount } = await this.fxResolver.convertToBase(dto.requestAmount, cur.code);
    const nextStatus = dto.status === 'Submitted' ? 'Submitted' : 'Draft';

    await this.prisma.$transaction(async (tx) => {
      const updated = await tx.pettyCashRequest.update({
        where: { id },
        data: {
          requestDate: parseDateOnly(dto.requestDate),
          requestType: dto.requestType,
          companyId: scope.companyId,
          branchId: scope.branchId,
          outletId: scope.outletId,
          departmentId: dept.id,
          segmentId: seg?.id || null,
          segmentName: seg?.name || (dto.segment ? dto.segment.trim() : null),
          requestedById: emp.id,
          requesterTitle: dto.requesterTitle || `${emp.name} (${emp.empNo}) - ${emp.designation}`,
          expenseCategoryId: expCat.id,
          currencyId: cur.id,
          requestAmount: toPrismaDecimal(dto.requestAmount),
          baseCurrencyCode: baseCurrency,
          baseAmount: toPrismaDecimal(baseAmount),
          purpose: dto.purpose.trim(),
          remark: dto.remark ?? '',
          status: nextStatus,
          updateUserId: user.id,
        },
      });

      if (this.changeLogService) {
        await this.changeLogService.logUpdate({
          tableName: 'PettyCashRequest',
          recordId: id,
          recordCode: updated.requestId,
          oldValues: existing,
          newValues: updated,
          actor: user,
          tx,
        });
      }

      let effectiveStatus = nextStatus;
      let approvalNote = '';
      if (nextStatus === 'Submitted') {
        const approvalRes = await this.approvalsService.initiateApproval({
          entityType: 'petty_cash_request',
          documentKey: 'pettyCashAdvance',
          entityId: id,
          docNo: updated.requestId,
          title: `Advance: ${updated.purpose.slice(0, 80)}`,
          companyId: scope.companyId,
          branchId: scope.branchId,
          outletId: scope.outletId,
          submittedById: user.id,
          amountBase: toNumber(baseAmount),
          baseCurrencyCode: baseCurrency,
          department: dept.name,
          currency: cur.code,
          isUpdate: existing.status !== 'Draft',
          isResubmission: existing.status === 'Rejected',
          originatorRemarks: dto.remark || undefined,
          tx,
        });
        if (approvalRes?.autoApproved) {
          effectiveStatus = 'Approved';
          approvalNote = ` — ${approvalRes.triggerSummary}`;
          await tx.pettyCashRequest.update({
            where: { id },
            data: {
              status: 'Approved',
              approvedById: user.id,
              approvedByName: 'Auto-Approved (Policy)',
              approvedDate: new Date(),
              approvedAmount: toPrismaDecimal(dto.requestAmount),
              updateUserId: user.id,
            },
          });
        }
      }

      await this.auditService.log({
        entityType: 'petty_cash_request',
        entityId: id,
        docNo: updated.requestId,
        action: effectiveStatus === 'Approved' ? 'AUTO_APPROVE' : nextStatus === 'Submitted' ? 'UPDATE_AND_SUBMIT' : 'UPDATE_DRAFT',
        step:
          nextStatus === 'Submitted'
            ? `Updated & Submitted Petty Cash Request for Approval${approvalNote}`
            : 'Updated Petty Cash Request Draft',
        fromStatus: existing.status,
        toStatus: effectiveStatus,
        performedById: user.id,
        performedByName: user.fullName,
        remarks: dto.remark || null,
        tx,
      });
    });

    const list = await this.listRequests(user);
    return list.find((r) => r.id === id);
  }

  async submitRequest(user: AuthenticatedUser, id: number) {
    const req = await this.prisma.pettyCashRequest.findUnique({ where: { id } });
    if (!req) throw new NotFoundException(`Petty Cash Request #${id} not found.`);
    await assertEntityScope(this.prisma, user, req);
    if (!['Draft', 'Rejected'].includes(req.status)) {
      throw new BadRequestException(
        `Only Draft or Rejected Petty Cash Requests can be submitted (current: "${req.status}").`,
      );
    }

    await this.prisma.$transaction(async (tx) => {
      const updated = await tx.pettyCashRequest.update({
        where: { id },
        data: { status: 'Submitted', updateUserId: user.id },
      });
      const reqFull = await tx.pettyCashRequest.findUnique({
        where: { id },
        include: { department: true, currency: true },
      });
      const approvalRes = await this.approvalsService.initiateApproval({
        entityType: 'petty_cash_request',
        documentKey: 'pettyCashAdvance',
        entityId: req.id,
        docNo: req.requestId,
        title: `Advance: ${req.purpose.slice(0, 80)}`,
        companyId: req.companyId,
        branchId: req.branchId,
        outletId: req.outletId,
        submittedById: user.id,
        amountBase: toNumber(req.baseAmount),
        baseCurrencyCode: req.baseCurrencyCode,
        department: reqFull?.department?.name,
        currency: reqFull?.currency?.code,
        isResubmission: req.status === 'Rejected',
        tx,
      });
      let effectiveStatus = 'Submitted';
      let stepNote = `Submitted Petty Cash Request ${req.requestId} for Approval`;
      if (approvalRes?.autoApproved) {
        effectiveStatus = 'Approved';
        stepNote = `Submitted Petty Cash Request ${req.requestId} — ${approvalRes.triggerSummary}`;
        await tx.pettyCashRequest.update({
          where: { id },
          data: {
            status: 'Approved',
            approvedById: user.id,
            approvedByName: 'Auto-Approved (Policy)',
            approvedDate: new Date(),
            approvedAmount: req.requestAmount,
            updateUserId: user.id,
          },
        });
      }
      if (this.changeLogService) {
        await this.changeLogService.logAction({
          action: 'STATUS_CHANGE',
          tableName: 'PettyCashRequest',
          recordId: id,
          recordCode: req.requestId,
          oldValues: req,
          newValues: { ...updated, status: effectiveStatus },
          description: stepNote,
          actor: user,
          tx,
        });
      }
      await this.auditService.log({
        entityType: 'petty_cash_request',
        entityId: id,
        docNo: req.requestId,
        action: effectiveStatus === 'Approved' ? 'AUTO_APPROVE' : 'SUBMIT',
        step: stepNote,
        fromStatus: req.status,
        toStatus: effectiveStatus,
        performedById: user.id,
        performedByName: user.fullName,
        tx,
      });
    });

    const list = await this.listRequests(user);
    return list.find((r) => r.id === id);
  }

  async approveRequest(
    user: AuthenticatedUser,
    id: number,
    body?: { approvedAmount?: number; comment?: string },
  ) {
    const req = await this.prisma.pettyCashRequest.findUnique({ where: { id } });
    if (!req) throw new NotFoundException(`Petty Cash Request #${id} not found.`);
    await assertEntityScope(this.prisma, user, req);

    if (body?.approvedAmount !== undefined) {
      const approvedDec = toDecimal(body.approvedAmount);
      if (approvedDec.lte(0) || approvedDec.gt(toDecimal(req.requestAmount))) {
        throw new BadRequestException('Approved amount must be greater than 0 and not exceed requested amount.');
      }
    }

    // Enforce Maker-Checker, stage assignment & signing limits BEFORE mutating approvedAmount
    const decisionResult = await this.approvalsService.decideByEntity(
      user,
      'petty_cash_request',
      id,
      {
        decision: 'approve',
        comment: body?.comment,
      },
    );

    const resolvedApprovedAmount =
      body?.approvedAmount !== undefined ? body.approvedAmount : toNumber(req.requestAmount);
    await this.prisma.$transaction(async (tx) => {
      const currentReq = await tx.pettyCashRequest.findUnique({ where: { id } });
      if (currentReq && (body?.approvedAmount !== undefined || currentReq.approvedAmount === null)) {
        const next = await tx.pettyCashRequest.update({
          where: { id },
          data: { approvedAmount: toPrismaDecimal(resolvedApprovedAmount), updateUserId: user.id },
        });
        if (this.changeLogService) {
          await this.changeLogService.logUpdate({
            tableName: 'PettyCashRequest',
            recordId: id,
            recordCode: req.requestId,
            oldValues: currentReq,
            newValues: next,
            actor: user,
            tx,
          });
        }
      }
    });

    return decisionResult;
  }

  async rejectRequest(user: AuthenticatedUser, id: number, body: { reason?: string; comment?: string }) {
    const req = await this.prisma.pettyCashRequest.findUnique({ where: { id } });
    if (!req) throw new NotFoundException(`Petty Cash Request #${id} not found.`);
    await assertEntityScope(this.prisma, user, req);

    return this.approvalsService.decideByEntity(user, 'petty_cash_request', id, {
      decision: 'reject',
      comment: body?.reason || body?.comment,
    });
  }

  async cancelRequest(user: AuthenticatedUser, id: number, reason?: string) {
    const req = await this.prisma.pettyCashRequest.findUnique({ where: { id } });
    if (!req) throw new NotFoundException(`Petty Cash Request #${id} not found.`);
    await assertEntityScope(this.prisma, user, req);
    if (['Approved', 'Paid', 'Settled', 'Cancelled'].includes(req.status)) {
      throw new BadRequestException(`Cannot cancel Petty Cash Request in status "${req.status}".`);
    }
    const note = reason?.trim() || 'Cancelled by requester/finance';
    await this.prisma.$transaction(async (tx) => {
      const next = await tx.pettyCashRequest.update({
        where: { id },
        data: {
          status: 'Cancelled',
          remark: `${req.remark ? `${req.remark} | ` : ''}Cancelled: ${note}`,
          updateUserId: user.id,
        },
      });
      await tx.approvalInstance.updateMany({
        where: {
          entityType: 'petty_cash_request',
          entityId: id,
          status: { in: ['Pending', 'In Review'] },
        },
        data: { status: 'Cancelled', completedAt: new Date(), updateUserId: user.id },
      });
      if (this.changeLogService) {
        await this.changeLogService.logAction({
          action: 'CANCEL',
          tableName: 'PettyCashRequest',
          recordId: id,
          recordCode: req.requestId,
          oldValues: req,
          newValues: next,
          description: `Cancelled Petty Cash Request ${req.requestId}: ${note}`,
          actor: user,
          tx,
        });
      }
      await this.auditService.log({
        entityType: 'petty_cash_request',
        entityId: id,
        docNo: req.requestId,
        action: 'CANCEL',
        step: `Cancelled Petty Cash Request ${req.requestId}`,
        fromStatus: req.status,
        toStatus: 'Cancelled',
        performedById: user.id,
        performedByName: user.fullName,
        remarks: note,
        tx,
      });
    });
    const list = await this.listRequests(user);
    return list.find((r) => r.id === id);
  }

  // ============================================================================
  // P2: PETTY CASH ADVANCES (DISBURSEMENT VOUCHER)
  // ============================================================================

  async listAdvances(
    user: AuthenticatedUser,
    query?: { companyId?: number; outletId?: string; category?: string; settlementStatus?: string; search?: string },
  ) {
    const scope = await getEffectiveScope(this.prisma, user);
    const canSeeHiddenApproved = this.isApproverRole(user);

    const where: Prisma.PettyCashAdvanceWhereInput = {};
    applyEntityScopeToWhere(
      where as Record<string, unknown>,
      scope,
      { companyId: query?.companyId, outletId: query?.outletId },
      { includeBranch: true, includeOutlet: true, allowNullOutlet: true },
    );
    if (query?.category && query.category !== 'all') {
      where.expenseCategory = { equals: query.category, mode: 'insensitive' };
    }
    if (query?.search) {
      where.OR = [
        { docNo: { contains: query.search, mode: 'insensitive' } },
        { requesterName: { contains: query.search, mode: 'insensitive' } },
        { departmentName: { contains: query.search, mode: 'insensitive' } },
      ];
    }

    const rows = await this.prisma.pettyCashAdvance.findMany({
      where,
      include: { company: true, branch: true, outlet: true, currency: true, request: true },
      orderBy: [{ docDate: 'desc' }, { id: 'desc' }],
    });

    const approvalMap = await resolveApprovalStatusMap(
      this.prisma,
      'petty_cash_advance_payment',
      rows.map((a) => a.id),
    );

    const mapped = rows.map((a) => {
      const settlementCategory = this.computeAdvanceSettlementCategory(a);
      const meta = approvalMap.get(a.id);
      return {
        id: a.id,
        docNo: a.docNo,
        docDate: formatIsoDate(a.docDate),
        requestId: a.requestId,
        reqNoDate: a.requestRefLabel || (a.request ? `${a.request.requestId} / ${formatIsoDate(a.request.requestDate)}` : ''),
        companyId: a.companyId,
        company: a.company.name,
        branchId: a.branchId,
        branch: a.branch.name,
        outletId: a.outletId,
        outlet: a.outlet?.name || '',
        requesterId: a.requesterId ?? null,
        requester: a.requesterName,
        employeeNo: a.employeeNo,
        departmentId: a.departmentId ?? null,
        department: a.departmentName,
        expenseCategoryId: a.expenseCategoryId ?? null,
        expenseCategory: a.expenseCategory,
        requestedAmount: toNumber(a.requestedAmount),
        approvedAmount: canSeeHiddenApproved ? toNumber(a.approvedAmount) : null,
        amountPaid: toNumber(a.amountPaid),
        settledAmount: toNumber(a.settledAmount),
        refundAmount: toNumber(a.refundAmount),
        refundDate: formatIsoDate(a.refundDate),
        balanceDue: toNumber(a.balanceDue),
        paymentType: a.paymentType,
        floatAccountId: a.floatAccountId ?? null,
        bankOrCash: a.bankOrCashAccount,
        currency: a.currency.code,
        exRate: toNumber(a.exRate, 6),
        baseCurrency: a.baseCurrencyCode,
        baseAmountPaid: toNumber(a.baseAmountPaid),
        amountInWords: a.amountInWords || '',
        narration: a.narration || '',
        settledStatus: a.settledStatus,
        settlementCategory,
        status: a.status,
        approvalStatus: meta?.approvalStatus || 'Approved',
        approvalInstanceId: meta?.approvalInstanceId ?? null,
        approvalStageName: meta?.approvalStageName ?? null,
      };
    });

    const stFilter = query?.settlementStatus ? query.settlementStatus.trim().toLowerCase() : 'all';
    if (stFilter === 'pending') {
      return mapped.filter((a) => a.settlementCategory === 'Pending');
    }
    if (stFilter === 'half_settled' || stFilter === 'half settled') {
      return mapped.filter((a) => a.settlementCategory === 'Half Settled');
    }
    if (stFilter === 'fully_settled' || stFilter === 'fully settled') {
      return mapped.filter((a) => a.settlementCategory === 'Fully Settled');
    }
    if (stFilter === 'pending_and_half') {
      return mapped.filter(
        (a) => a.settlementCategory === 'Pending' || a.settlementCategory === 'Half Settled',
      );
    }
    return mapped;
  }

  async createAdvance(user: AuthenticatedUser, dto: CreatePettyCashAdvanceDto) {
    const scope = await assertEntityScope(this.prisma, user, {
      companyId: dto.companyId,
      branchId: dto.branchId,
      outletId: dto.outletId,
    });
    const cur = await this.resolveCurrency(undefined, dto.currency || 'MVR');
    const allowedCurrencies = await this.getPettyCashAllowedCurrencies();
    if (allowedCurrencies && !allowedCurrencies.includes(cur.code)) {
      throw new BadRequestException(
        `Currency "${cur.code}" is not activated for Petty Cash. Activate it under Business Configuration → Currency Configuration (active: ${allowedCurrencies.join(', ')}).`,
      );
    }
    const { baseCurrency, rate, baseAmount } = await this.fxResolver.convertToBase(dto.amountPaid, cur.code);

    const createdId = await this.prisma.$transaction(async (tx) => {
      let linkedReq = null;
      if (dto.requestId) {
        linkedReq = await tx.pettyCashRequest.findUnique({ where: { id: dto.requestId } });
        if (!linkedReq) throw new BadRequestException(`Petty Cash Request #${dto.requestId} not found.`);
        if (!['Approved', 'Paid'].includes(linkedReq.status)) {
          throw new BadRequestException(
            `Petty Cash Request ${linkedReq.requestId} must be Approved before issuing an advance (current status: ${linkedReq.status}).`,
          );
        }
        const cap = toDecimal(linkedReq.approvedAmount ?? linkedReq.requestAmount);
        const cumulativePaid = toDecimal(linkedReq.paidAmount).plus(toDecimal(dto.amountPaid));
        if (cumulativePaid.gt(cap)) {
          throw new BadRequestException(
            `Cumulative advance disbursements (${toNumber(cumulativePaid)}) would exceed approved request amount (${toNumber(cap)}). Already paid: ${toNumber(linkedReq.paidAmount)}.`,
          );
        }
      }

      // Deduct from float account atomically if matched (enforcing currency alignment)
      const floatAcc = dto.floatAccountId
        ? await tx.floatAccount.findUnique({ where: { id: dto.floatAccountId } })
        : dto.bankOrCash
          ? await tx.floatAccount.findFirst({ where: { name: { contains: dto.bankOrCash.split('-')[0].trim(), mode: 'insensitive' } } })
          : null;

      const isDraft = dto.status === 'Draft';
      if (floatAcc && !isDraft) {
        if (floatAcc.currencyId !== cur.id) {
          throw new BadRequestException(
            `Currency mismatch: advance currency (${cur.code}) does not match float account "${floatAcc.name}".`,
          );
        }
        const deductAmt = toPrismaDecimal(dto.amountPaid);
        const debited = await tx.floatAccount.updateMany({
          where: { id: floatAcc.id, currentBalance: { gte: deductAmt } },
          data: { currentBalance: { decrement: deductAmt }, updateUserId: user.id },
        });
        if (debited.count === 0) {
          throw new BadRequestException(
            `Insufficient float balance in "${floatAcc.name}". Available: ${toNumber(floatAcc.currentBalance)}.`,
          );
        }
        const updatedFloat = await tx.floatAccount.findUnique({ where: { id: floatAcc.id } });
        if (this.changeLogService && updatedFloat) {
          await this.changeLogService.logUpdate({
            tableName: 'FloatAccount',
            recordId: floatAcc.id,
            recordCode: floatAcc.code,
            oldValues: floatAcc,
            newValues: updatedFloat,
            description: `Deducted ${cur.code} ${dto.amountPaid} for Petty Cash Advance`,
            actor: user,
            tx,
          });
        }
      }

      // Update Department Budget consumed/available atomically (skip while Draft)
      const deptId = dto.departmentId || linkedReq?.departmentId || null;
      if (deptId && !isDraft) {
        const budget = await tx.budget.findFirst({
          where: { departmentId: deptId, isActive: true },
          orderBy: { fiscalYear: 'desc' },
        });
        if (budget) {
          const nextConsumed = toDecimal(budget.consumedAmount).plus(baseAmount);
          const nextAvailable = Decimal.max(0, toDecimal(budget.monthlyLimit).minus(nextConsumed));
          const updatedBudget = await tx.budget.update({
            where: { id: budget.id },
            data: {
              consumedAmount: toPrismaDecimal(nextConsumed),
              availableAmount: toPrismaDecimal(nextAvailable),
              updateUserId: user.id,
            },
          });
          if (this.changeLogService) {
            await this.changeLogService.logUpdate({
              tableName: 'Budget',
              recordId: budget.id,
              recordCode: `${budget.fiscalYear}-DEPT-${budget.departmentId}`,
              oldValues: budget,
              newValues: updatedBudget,
              actor: user,
              tx,
            });
          }
        }
      }

      const docNo =
        typeof this.numberSeries.resolveDocumentNumber === 'function'
          ? await this.numberSeries.resolveDocumentNumber('FRM-PCA-ADV', {
              branchId: scope.branchId,
              seriesId: dto.seriesId,
              manualDocNo: dto.docNo,
              tx,
              fallbackPrefix: 'PCA-2026-',
              existsFn: async (candidate) =>
                Boolean(await tx.pettyCashAdvance.findUnique({ where: { docNo: candidate } })),
            })
          : dto.docNo && dto.docNo !== 'AUTO' && !(await tx.pettyCashAdvance.findUnique({ where: { docNo: dto.docNo } }))
            ? dto.docNo
            : await this.numberSeries.allocateNextNumber('FRM-PCA-ADV', {
                branchId: scope.branchId,
                tx,
                fallbackPrefix: 'PCA-2026-',
              });

      const approvedAmt = linkedReq
        ? toDecimal(linkedReq.approvedAmount ?? linkedReq.requestAmount)
        : toDecimal(dto.approvedAmount ?? dto.requestedAmount);

      const adv = await tx.pettyCashAdvance.create({
        data: {
          docNo,
          docDate: parseDateOnly(dto.docDate),
          requestId: linkedReq?.id || null,
          requestRefLabel: dto.reqNoDate || (linkedReq ? `${linkedReq.requestId} / ${formatIsoDate(linkedReq.requestDate)}` : null),
          companyId: scope.companyId,
          branchId: scope.branchId,
          outletId: scope.outletId,
          departmentId: deptId,
          departmentName: dto.department || 'Operations',
          expenseCategoryId: dto.expenseCategoryId || linkedReq?.expenseCategoryId || null,
          expenseCategory: dto.expenseCategory || 'Operational Expense',
          requesterId: dto.requesterId || linkedReq?.requestedById || null,
          requesterName: dto.requester,
          employeeNo: dto.employeeNo || 'EMP',
          requestedAmount: toPrismaDecimal(dto.requestedAmount),
          approvedAmount: toPrismaDecimal(approvedAmt),
          amountPaid: toPrismaDecimal(dto.amountPaid),
          balanceDue: toPrismaDecimal(dto.amountPaid),
          paymentType: dto.paymentType || 'Cash Handover',
          floatAccountId: floatAcc?.id || null,
          bankOrCashAccount: dto.bankOrCash || floatAcc?.name || 'Central Vault Petty Cash Float',
          currencyId: cur.id,
          exRate: toPrismaRate(rate),
          baseCurrencyCode: baseCurrency,
          baseAmountPaid: toPrismaDecimal(baseAmount),
          amountInWords: dto.amountInWords || null,
          narration: dto.narration || '',
          settledStatus: 'Pending',
          status: dto.status || 'Paid',
          createdById: user.id,
          createUserId: user.id,
          updateUserId: user.id,
        },
      });

      if (this.changeLogService) {
        await this.changeLogService.logCreate({
          tableName: 'PettyCashAdvance',
          recordId: adv.id,
          recordCode: adv.docNo,
          newValues: adv,
          actor: user,
          tx,
        });
      }

      if (linkedReq) {
        const nextPaidTotal = toDecimal(linkedReq.paidAmount).plus(toDecimal(dto.amountPaid));
        const approvedCap = toDecimal(linkedReq.approvedAmount ?? linkedReq.requestAmount);
        const fullyPaid = nextPaidTotal.gte(approvedCap.minus(0.01));
        const nextReq = await tx.pettyCashRequest.update({
          where: { id: linkedReq.id },
          data: {
            paidAmount: toPrismaDecimal(nextPaidTotal),
            status: fullyPaid ? 'Paid' : 'Approved',
            updateUserId: user.id,
          },
        });
        if (this.changeLogService) {
          await this.changeLogService.logUpdate({
            tableName: 'PettyCashRequest',
            recordId: linkedReq.id,
            recordCode: linkedReq.requestId,
            oldValues: linkedReq,
            newValues: nextReq,
            actor: user,
            tx,
          });
        }
      }

      // Create corresponding live IOU ledger row
      const iou = await tx.pettyCashIOU.create({
        data: {
          docId: adv.docNo,
          docDate: adv.docDate,
          advanceId: adv.id,
          employeeId: adv.requesterId,
          employeeName: adv.requesterName,
          employeeNo: adv.employeeNo,
          departmentName: adv.departmentName,
          purpose: adv.narration || adv.expenseCategory,
          baseCurrencyCode: baseCurrency,
          advAmount: toPrismaDecimal(baseAmount),
          settledAmount: toPrismaDecimal(0),
          settledVfApproved: 'Pending Verification',
          returnAmount: toPrismaDecimal(0),
          pendingAmount: toPrismaDecimal(baseAmount),
          status: 'Active Advance',
          createUserId: user.id,
          updateUserId: user.id,
        },
      });
      if (this.changeLogService) {
        await this.changeLogService.logCreate({
          tableName: 'PettyCashIOU',
          recordId: iou.id,
          recordCode: iou.docId,
          newValues: iou,
          actor: user,
          tx,
        });
      }

      let isAdvanceApproved = !isDraft;
      let effectiveAdvanceStatus = adv.status;
      if (!isDraft && typeof this.approvalsService?.initiateApproval === 'function') {
        const approvalRes = await this.approvalsService.initiateApproval({
          entityType: 'petty_cash_advance_payment',
          documentKey: 'pettyCashAdvancePayment',
          entityId: adv.id,
          docNo: adv.docNo,
          title: `Petty Cash Advance Payment: ${adv.requesterName}`,
          companyId: scope.companyId,
          branchId: scope.branchId,
          outletId: scope.outletId,
          submittedById: user.id,
          amountBase: toNumber(baseAmount),
          baseCurrencyCode: baseCurrency,
          department: adv.departmentName,
          currency: cur.code,
          originatorRemarks: dto.narration || undefined,
          tx,
        });
        if (approvalRes?.autoApproved) {
          isAdvanceApproved = true;
          effectiveAdvanceStatus = 'Paid';
        } else {
          isAdvanceApproved = false;
          effectiveAdvanceStatus = 'Pending Approval';
          if (typeof tx.pettyCashAdvance?.update === 'function') {
            await tx.pettyCashAdvance.update({
              where: { id: adv.id },
              data: { status: 'Pending Approval', updateUserId: user.id },
            });
          }
        }
      }

      // Only hit Journal / General Ledger once Approved (never while Draft or Pending Approval)
      if (!isDraft && isAdvanceApproved && this.glAccounting) {
        const isBankMode = String(dto.paymentType || '').toLowerCase().includes('bank');
        await this.glAccounting.postJournalEntry({
          postingDate: adv.docDate,
          documentDate: adv.docDate,
          companyId: scope.companyId,
          branchId: scope.branchId,
          outletId: scope.outletId,
          sourceEntityType: 'petty_cash_advance_payment',
          sourceEntityId: adv.id,
          sourceDocNo: adv.docNo,
          sourceEventKey: `petty_cash_advance_payment:${adv.id}:POST`,
          memo: `Petty Cash Advance Payment ${adv.docNo} (${adv.requesterName})`,
          userId: user.id,
          enforceCashGlBalance: false,
          lines: [
            {
              mappingKey: GL_MAPPING_KEYS.EMPLOYEE_PETTY_CASH_ADVANCE,
              currencyCode: cur.code,
              exRate: rate,
              debitAmount: toDecimal(dto.amountPaid),
              branchId: scope.branchId,
              outletId: scope.outletId,
              departmentId: deptId,
              description: `Employee Petty Cash Advance issued to ${adv.requesterName} (${adv.docNo})`,
            },
            {
              ...(floatAcc?.glAccountId
                ? { glAccountId: floatAcc.glAccountId }
                : {
                  mappingKey: isBankMode
                    ? GL_MAPPING_KEYS.BANK_MAIN_ACCOUNT
                    : GL_MAPPING_KEYS.PETTY_CASH_FLOAT,
                }),
              currencyCode: cur.code,
              exRate: rate,
              creditAmount: toDecimal(dto.amountPaid),
              branchId: scope.branchId,
              outletId: scope.outletId,
              floatAccountId: floatAcc?.id || null,
              description: `Disbursement from ${adv.bankOrCashAccount} for ${adv.docNo}`,
            },
          ],
          tx,
        });
      }

      await this.auditService.log({
        entityType: 'petty_cash_advance',
        entityId: adv.id,
        docNo: adv.docNo,
        action: isAdvanceApproved && !isDraft ? 'DISBURSE' : isDraft ? 'SAVE_DRAFT' : 'SUBMIT',
        step: `${isDraft ? 'Saved Draft' : isAdvanceApproved ? 'Disbursed' : 'Submitted (Pending Approval)'} Petty Cash Advance ${adv.docNo} (${cur.code} ${dto.amountPaid})`,
        toStatus: effectiveAdvanceStatus,
        performedById: user.id,
        performedByName: user.fullName,
        tx,
      });

      return adv.id;
    });

    const list = await this.listAdvances(user);
    return list.find((a) => a.id === createdId);
  }

  // ============================================================================
  // P3: BILL SUBMISSION & EXPENSE SETTLEMENT
  // ============================================================================

  async listBillSubmissions(
    user: AuthenticatedUser,
    query?: { companyId?: number; outletId?: string; submissionType?: string; directSubmissionType?: string; view?: string; search?: string },
  ) {
    const scope = await getEffectiveScope(this.prisma, user);
    const where: Prisma.PettyCashBillSubmissionWhereInput = {};
    applyEntityScopeToWhere(
      where as Record<string, unknown>,
      scope,
      { companyId: query?.companyId, outletId: query?.outletId },
      { includeBranch: true, includeOutlet: true, allowNullOutlet: true },
    );
    const viewFilter = query?.view ? query.view.trim().toLowerCase() : '';
    if (viewFilter === 'direct') {
      where.submissionType = { equals: 'Direct', mode: 'insensitive' };
    } else if (viewFilter === 'advance') {
      where.submissionType = { equals: 'Advance Settlement Direct', mode: 'insensitive' };
    } else if (viewFilter === 'pending_approval') {
      where.status = {
        in: ['Pending Verification', 'Pending Approval', 'Submitted', 'Draft / Pending', 'Draft'],
      };
    } else if (query?.submissionType && query.submissionType !== 'all') {
      where.submissionType = { equals: query.submissionType, mode: 'insensitive' };
    }
    if (query?.directSubmissionType && query.directSubmissionType !== 'all') {
      where.directSubmissionType = { equals: query.directSubmissionType, mode: 'insensitive' };
    }
    if (query?.search) {
      where.OR = [
        { docNo: { contains: query.search, mode: 'insensitive' } },
        { employeeName: { contains: query.search, mode: 'insensitive' } },
      ];
    }

    const rows = await this.prisma.pettyCashBillSubmission.findMany({
      where,
      include: {
        company: true,
        branch: true,
        outlet: true,
        request: true,
        advance: true,
        lines: { include: { currency: true, vendor: true } },
        adjustments: true,
        returns: { orderBy: { id: 'desc' } },
      },
      orderBy: [{ docDate: 'desc' }, { id: 'desc' }],
    });

    const approvalMap = await resolveApprovalStatusMap(
      this.prisma,
      'petty_cash_bill',
      rows.map((b) => b.id),
    );

    return rows.map((b) => {
      const meta = approvalMap.get(b.id);
      const linkedRet = b.returns?.[0] || null;
      const totalBillAmount = toNumber(b.totalBillAmount);
      const totalAdvanceBalance = toNumber(b.totalAdvanceBalance);
      const storedAdvSettle = toNumber(b.totalAdvanceSettlement);
      const totalAdvanceSettlement =
        storedAdvSettle > 0
          ? storedAdvSettle
          : b.submissionType === 'Advance Settlement Direct'
            ? Math.min(totalAdvanceBalance, totalBillAmount)
            : 0;
      const returnAmount = toNumber(b.returnAmount) || (linkedRet ? toNumber(linkedRet.returnAmount) : 0);
      const remainingAmount =
        toNumber(b.remainingAmount) ||
        Math.max(0, toNumber(totalAdvanceBalance - totalAdvanceSettlement - returnAmount));

      return {
        id: b.id,
        docNo: b.docNo,
        docDate: formatIsoDate(b.docDate),
        companyId: b.companyId,
        company: b.company.name,
        branchId: b.branchId,
        branch: b.branch.name,
        outletId: b.outletId,
        outlet: b.outlet?.name || '',
        departmentId: b.departmentId ?? null,
        department: b.departmentName,
        employeeDbId: b.employeeId ?? null,
        employeeName: b.employeeName,
        employeeId: b.employeeNo,
        submissionType: b.submissionType,
        directSubmissionType: b.directSubmissionType || '',
        requestId: b.requestId,
        pettyCashRequestNo: b.request?.requestId || 'N/A (Direct Bill)',
        advanceId: b.advanceId,
        pettyVoucherNo: b.advance?.docNo || 'DIR-EXP',
        baseCurrency: b.baseCurrencyCode || 'MVR',
        totalAdvanceBalance,
        advanceAmount: totalAdvanceBalance,
        totalBillAmount,
        totalAdvanceSettlement,
        remainingAmount,
        returnAmount,
        autoAdjustedBillId: b.autoAdjustedBillId ?? null,
        autoAdjustedBillNo: b.autoAdjustedBillNo || null,
        taxTotal: toNumber(b.taxTotal),
        balanceToReturn: toNumber(b.balanceToReturn),
        dueDays: b.dueDays,
        cashierNotified: b.cashierNotified,
        approverAction: b.approverAction,
        approverRemark: b.approverRemark || '',
        status: b.status,
        approvalStatus: meta?.approvalStatus || 'Approved',
        approvalInstanceId: meta?.approvalInstanceId ?? null,
        approvalStageName: meta?.approvalStageName ?? null,
        linkedReturn: linkedRet
          ? {
            id: linkedRet.id,
            docNo: linkedRet.docNo,
            docDate: formatIsoDate(linkedRet.docDate),
            returnAmount: toNumber(linkedRet.returnAmount),
            status: linkedRet.status,
          }
          : null,
        expenseItems: b.lines.map((l) => ({
          id: l.id,
          billDate: formatIsoDate(l.billDate),
          billNo: l.billNo,
          vendorId: l.vendorId ?? null,
          supplier: l.supplierName,
          supplierGstNo: l.supplierGstNo || l.vendor?.taxId || '',
          expenseCategoryId: l.expenseCategoryId ?? null,
          expenseCategory: l.expenseCategoryName,
          location: l.location || '',
          description: l.description,
          currency: l.currency.code,
          amount: toNumber(l.amount),
          exRate: toNumber(l.exRate, 6),
          baseAmount: toNumber(l.baseAmount),
          taxRate: toNumber(l.taxRate),
          tax: toNumber(l.taxAmount),
          attachmentName: l.attachmentName || '',
        })),
        adjustments: b.adjustments.map((adj) => ({
          id: adj.id,
          paymentNo: adj.paymentNo,
          paymentDate: formatIsoDate(adj.paymentDate),
          balanceAmount: toNumber(adj.balanceAmount),
          adjustedAmount: toNumber(adj.adjustedAmount),
          returnAmount: toNumber(adj.returnAmount),
          remainingAmount: toNumber(adj.remainingAmount),
          autoAdjustedToBillNo: adj.autoAdjustedToBillNo || '',
          adjustedAmountLocal: toNumber(adj.adjustedAmountLocal),
          localCurrencyCode: adj.localCurrencyCode,
          remark: adj.remark || '',
        })),
      };
    });
  }

  async createBillSubmission(user: AuthenticatedUser, dto: CreateBillSubmissionDto) {
    const scope = await assertEntityScope(this.prisma, user, {
      companyId: dto.companyId,
      branchId: dto.branchId,
      outletId: dto.outletId,
    });
    if (!dto.expenseItems || dto.expenseItems.length === 0) {
      throw new BadRequestException('At least one supplier bill / expense line is required.');
    }
    if (
      dto.submissionType === 'Direct' &&
      (!dto.directSubmissionType || !["Directors' Expenses", 'Direct Petty Cash'].includes(dto.directSubmissionType))
    ) {
      throw new BadRequestException(
        'Direct Submission Type is mandatory when Submission Type is Direct ("Directors\' Expenses" or "Direct Petty Cash").',
      );
    }

    const baseInfo = await this.fxResolver.getSystemBaseCurrency();
    const mvrCurrency = await this.resolveCurrency(undefined, 'MVR');
    const localRate = await this.fxResolver.resolveRate('MVR', baseInfo.operationalCurrency || 'MVR');

    const advance = dto.advanceId
      ? await this.prisma.pettyCashAdvance.findUnique({ where: { id: dto.advanceId } })
      : dto.pettyVoucherNo
        ? await this.prisma.pettyCashAdvance.findUnique({ where: { docNo: dto.pettyVoucherNo } })
        : null;

    const advanceBalanceBase =
      dto.submissionType === 'Advance Settlement Direct'
        ? toDecimal(advance ? advance.balanceDue : dto.totalAdvanceBalance ?? 0)
        : new Decimal(0);

    let totalBillBase = new Decimal(0);
    let totalTaxBase = new Decimal(0);
    const preparedLines: Array<{
      billDate: Date;
      billNo: string;
      vendorId: number | null;
      supplierName: string;
      supplierGstNo: string | null;
      expenseCategoryId: number | null;
      expenseCategoryName: string;
      location: string;
      description: string;
      currencyId: number;
      amount: Decimal;
      rate: Decimal;
      baseAmount: Decimal;
      taxRate: Decimal;
      taxAmount: Decimal;
      attachmentName: string | null;
    }> = [];

    for (const item of dto.expenseItems) {
      const requestedCode = (item.currency || 'MVR').trim().toUpperCase();
      if (requestedCode !== 'MVR') {
        throw new BadRequestException('Bill Submission Transaction supports MVR currency only.');
      }
      const lineAmount = roundMoney(toDecimal(item.amount), baseInfo.decimalPrecision, baseInfo.roundingMethod);
      const taxRate = item.taxRate !== undefined ? toDecimal(item.taxRate) : baseInfo.pettyCashGstRate;
      const taxAmount = roundMoney(lineAmount.times(taxRate).div(100), baseInfo.decimalPrecision, baseInfo.roundingMethod);
      totalBillBase = totalBillBase.plus(lineAmount);
      totalTaxBase = totalTaxBase.plus(taxAmount);

      let matchedVendor = null;
      if (item.vendorId && this.prisma.vendor?.findUnique) {
        matchedVendor = await this.prisma.vendor.findUnique({ where: { id: item.vendorId } });
      } else if (item.supplier && this.prisma.vendor?.findFirst) {
        matchedVendor = await this.prisma.vendor.findFirst({
          where: { name: { equals: item.supplier.trim(), mode: 'insensitive' } },
        });
      }

      preparedLines.push({
        billDate: parseDateOnly(item.billDate),
        billNo: item.billNo.trim(),
        vendorId: matchedVendor?.id || item.vendorId || null,
        supplierName: matchedVendor?.name || item.supplier.trim(),
        supplierGstNo: (item.supplierGstNo || matchedVendor?.taxId || '').trim() || null,
        expenseCategoryId: item.expenseCategoryId || null,
        expenseCategoryName: item.expenseCategory || 'General Expense',
        location: item.location || '',
        description: item.description.trim(),
        currencyId: mvrCurrency.id,
        amount: lineAmount,
        rate: new Decimal(1),
        baseAmount: lineAmount,
        taxRate,
        taxAmount,
        attachmentName: item.attachmentName || null,
      });
    }

    const isAdvanceMode = dto.submissionType === 'Advance Settlement Direct';
    const rawAdjTotal =
      dto.adjustments && dto.adjustments.length > 0
        ? dto.adjustments.reduce((acc, a) => acc.plus(toDecimal(a.adjustedAmount || 0)), new Decimal(0))
        : dto.totalAdvanceSettlement !== undefined
          ? toDecimal(dto.totalAdvanceSettlement)
          : isAdvanceMode
            ? Decimal.min(advanceBalanceBase, totalBillBase)
            : new Decimal(0);
    const totalAdvanceSettlement = isAdvanceMode
      ? roundMoney(Decimal.max(0, Decimal.min(advanceBalanceBase, rawAdjTotal)))
      : new Decimal(0);

    const unsettledAfterAdvance = isAdvanceMode
      ? roundMoney(Decimal.max(0, advanceBalanceBase.minus(totalAdvanceSettlement)))
      : new Decimal(0);

    const rawReturnFromAdj =
      dto.adjustments && dto.adjustments.some((a) => a.returnAmount !== undefined)
        ? dto.adjustments.reduce((acc, a) => acc.plus(toDecimal(a.returnAmount || 0)), new Decimal(0))
        : toDecimal(dto.returnAmount || 0);
    const enteredReturnAmount = isAdvanceMode ? roundMoney(Decimal.max(0, rawReturnFromAdj)) : new Decimal(0);

    if (isAdvanceMode && enteredReturnAmount.gt(unsettledAfterAdvance.plus(0.009))) {
      throw new BadRequestException(
        `Return Amount (MVR ${toNumber(enteredReturnAmount).toFixed(2)}) cannot exceed remaining advance balance after settlement (MVR ${toNumber(unsettledAfterAdvance).toFixed(2)}).`,
      );
    }

    const initialRemaining = isAdvanceMode
      ? roundMoney(Decimal.max(0, unsettledAfterAdvance.minus(enteredReturnAmount)))
      : new Decimal(0);

    const createdId = await this.prisma.$transaction(async (tx) => {
      const docNo =
        typeof this.numberSeries.resolveDocumentNumber === 'function'
          ? await this.numberSeries.resolveDocumentNumber('FRM-BSUB-BILL', {
              branchId: scope.branchId,
              seriesId: dto.seriesId,
              manualDocNo: dto.docNo,
              tx,
              fallbackPrefix: 'BSUB-2026-',
              existsFn: async (candidate) =>
                Boolean(await tx.pettyCashBillSubmission.findUnique({ where: { docNo: candidate } })),
            })
          : dto.docNo && dto.docNo !== 'AUTO' && !(await tx.pettyCashBillSubmission.findUnique({ where: { docNo: dto.docNo } }))
            ? dto.docNo
            : await this.numberSeries.allocateNextNumber('FRM-BSUB-BILL', {
                branchId: scope.branchId,
                tx,
                fallbackPrefix: 'BSUB-2026-',
              });

      let finalTotalAdvanceSettlement = totalAdvanceSettlement;
      let finalRemaining = initialRemaining;
      let autoAdjustedBillId: number | null = null;
      let autoAdjustedBillNo: string | null = null;
      let autoAdjustedApplied = new Decimal(0);

      // Case B: No Return Amount entered & remaining balance > 0 -> automatically adjust against another outstanding bill
      if (isAdvanceMode && enteredReturnAmount.eq(0) && initialRemaining.gt(0)) {
        const candidateBills = dto.adjustAgainstBillId
          ? await tx.pettyCashBillSubmission.findMany({
            where: {
              id: dto.adjustAgainstBillId,
              companyId: scope.companyId,
              status: { notIn: ['Rejected', 'Cancelled'] },
            },
          })
          : await tx.pettyCashBillSubmission.findMany({
            where: {
              companyId: scope.companyId,
              status: { notIn: ['Rejected', 'Cancelled'] },
              ...(dto.employeeId
                ? { employeeId: dto.employeeId }
                : { employeeName: { equals: dto.employeeName.trim(), mode: 'insensitive' } }),
            },
            orderBy: { docDate: 'asc' },
          });

        const targetBill = candidateBills.find((cand) => {
          const candOutstanding = toDecimal(cand.totalBillAmount).minus(toDecimal(cand.totalAdvanceSettlement));
          return candOutstanding.gt(0.009);
        });

        if (targetBill) {
          const targetOutstanding = roundMoney(
            toDecimal(targetBill.totalBillAmount).minus(toDecimal(targetBill.totalAdvanceSettlement)),
          );
          autoAdjustedApplied = roundMoney(Decimal.min(initialRemaining, targetOutstanding));
          if (autoAdjustedApplied.gt(0)) {
            autoAdjustedBillId = targetBill.id;
            autoAdjustedBillNo = targetBill.docNo;
            finalTotalAdvanceSettlement = roundMoney(totalAdvanceSettlement.plus(autoAdjustedApplied));
            finalRemaining = roundMoney(Decimal.max(0, initialRemaining.minus(autoAdjustedApplied)));

            const nextTargetSettled = roundMoney(
              toDecimal(targetBill.totalAdvanceSettlement).plus(autoAdjustedApplied),
            );
            await tx.pettyCashBillSubmission.update({
              where: { id: targetBill.id },
              data: {
                totalAdvanceSettlement: toPrismaDecimal(nextTargetSettled),
                approverRemark: `${targetBill.approverRemark ? `${targetBill.approverRemark} | ` : ''}Auto-adjusted MVR ${toNumber(autoAdjustedApplied).toFixed(2)} from ${docNo}`,
                updateUserId: user.id,
              },
            });
          }
        }
      }

      const sub = await tx.pettyCashBillSubmission.create({
        data: {
          docNo,
          docDate: parseDateOnly(dto.docDate),
          companyId: scope.companyId,
          branchId: scope.branchId,
          outletId: scope.outletId,
          departmentId: dto.departmentId || advance?.departmentId || null,
          departmentName: dto.department || advance?.departmentName || 'Operations',
          employeeId: dto.employeeId || advance?.requesterId || null,
          employeeName: dto.employeeName,
          employeeNo: dto.employeeNo || advance?.employeeNo || 'EMP',
          submissionType: dto.submissionType,
          directSubmissionType:
            dto.submissionType === 'Direct' ? dto.directSubmissionType || null : null,
          requestId: dto.requestId || advance?.requestId || null,
          advanceId: advance?.id || null,
          baseCurrencyCode: 'MVR',
          totalAdvanceBalance: toPrismaDecimal(advanceBalanceBase),
          totalBillAmount: toPrismaDecimal(totalBillBase),
          totalAdvanceSettlement: toPrismaDecimal(finalTotalAdvanceSettlement),
          remainingAmount: toPrismaDecimal(finalRemaining),
          returnAmount: toPrismaDecimal(enteredReturnAmount),
          autoAdjustedBillId,
          autoAdjustedBillNo,
          taxTotal: toPrismaDecimal(totalTaxBase),
          balanceToReturn: toPrismaDecimal(enteredReturnAmount.gt(0) ? enteredReturnAmount : finalRemaining),
          dueDays: advance
            ? Math.max(0, Math.floor((Date.now() - advance.docDate.getTime()) / (1000 * 60 * 60 * 24)))
            : 0,
          approverRemark: dto.approverRemark || '',
          status: dto.status === 'Draft' ? 'Draft' : 'Pending Verification',
          createdById: user.id,
          createUserId: user.id,
          updateUserId: user.id,
        },
      });

      if (this.changeLogService) {
        await this.changeLogService.logCreate({
          tableName: 'PettyCashBillSubmission',
          recordId: sub.id,
          recordCode: sub.docNo,
          newValues: { ...sub, lineCount: preparedLines.length },
          actor: user,
          tx,
        });
      }

      await tx.pettyCashBillLine.createMany({
        data: preparedLines.map((l) => ({
          billSubmissionId: sub.id,
          billDate: l.billDate,
          billNo: l.billNo,
          vendorId: l.vendorId,
          supplierName: l.supplierName,
          supplierGstNo: l.supplierGstNo,
          expenseCategoryId: l.expenseCategoryId,
          expenseCategoryName: l.expenseCategoryName,
          location: l.location,
          description: l.description,
          currencyId: l.currencyId,
          amount: toPrismaDecimal(l.amount),
          exRate: toPrismaRate(l.rate),
          baseAmount: toPrismaDecimal(l.baseAmount),
          taxRate: toPrismaDecimal(l.taxRate, 2),
          taxAmount: toPrismaDecimal(l.taxAmount),
          attachmentName: l.attachmentName,
        })),
      });

      const adjustments =
        dto.adjustments && dto.adjustments.length > 0
          ? dto.adjustments.map((a, idx) => ({
            paymentNo: a.paymentNo,
            paymentDate: a.paymentDate,
            balanceAmount: a.balanceAmount,
            adjustedAmount:
              idx === 0 && autoAdjustedApplied.gt(0)
                ? toNumber(toDecimal(a.adjustedAmount || 0).plus(autoAdjustedApplied))
                : a.adjustedAmount,
            returnAmount: a.returnAmount ?? (idx === 0 ? toNumber(enteredReturnAmount) : 0),
            remainingAmount:
              idx === 0
                ? toNumber(finalRemaining)
                : (a.remainingAmount ?? 0),
            autoAdjustedToBillNo:
              idx === 0 && autoAdjustedBillNo
                ? autoAdjustedBillNo
                : (a.autoAdjustedToBillNo || null),
            remark:
              idx === 0 && autoAdjustedBillNo
                ? `${a.remark ? `${a.remark} | ` : ''}Auto-adjusted MVR ${toNumber(autoAdjustedApplied).toFixed(2)} against ${autoAdjustedBillNo}`
                : a.remark || '',
          }))
          : advance
            ? [
              {
                paymentNo: advance.docNo,
                paymentDate: formatIsoDate(advance.docDate) || undefined,
                balanceAmount: toNumber(advanceBalanceBase),
                adjustedAmount: toNumber(finalTotalAdvanceSettlement),
                returnAmount: toNumber(enteredReturnAmount),
                remainingAmount: toNumber(finalRemaining),
                autoAdjustedToBillNo: autoAdjustedBillNo,
                remark: autoAdjustedBillNo
                  ? `Auto-adjusted MVR ${toNumber(autoAdjustedApplied).toFixed(2)} against outstanding bill ${autoAdjustedBillNo}`
                  : enteredReturnAmount.gt(0)
                    ? `Return MVR ${toNumber(enteredReturnAmount).toFixed(2)} auto-posted to Return Transaction`
                    : finalRemaining.gt(0)
                      ? 'Remaining balance carried forward for adjustment against next outstanding bill'
                      : 'Auto-linked settlement adjustment',
              },
            ]
            : [];

      if (adjustments.length > 0) {
        await tx.pettyCashBillAdjustment.createMany({
          data: adjustments.map((a) => ({
            billSubmissionId: sub.id,
            paymentNo: a.paymentNo,
            paymentDate: a.paymentDate ? parseDateOnly(a.paymentDate) : null,
            balanceAmount: toPrismaDecimal(a.balanceAmount),
            adjustedAmount: toPrismaDecimal(a.adjustedAmount),
            returnAmount: toPrismaDecimal(a.returnAmount || 0),
            remainingAmount: toPrismaDecimal(a.remainingAmount || 0),
            autoAdjustedToBillNo: a.autoAdjustedToBillNo || null,
            adjustedAmountLocal: toPrismaDecimal(toDecimal(a.adjustedAmount).times(localRate)),
            localCurrencyCode: 'MVR',
            remark: a.remark || '',
          })),
        });
      }

      // Case A: User entered Return Amount > 0 -> automatically post linked Return Transaction
      if (isAdvanceMode && enteredReturnAmount.gt(0)) {
        const retDocNo = await this.numberSeries.allocateNextNumber('FRM-RET-CASH', {
          branchId: scope.branchId,
          tx,
          fallbackPrefix: 'RET-2026-',
        });
        const { baseCurrency: retBaseCur, rate: retRate, baseAmount: retBaseAmt } =
          await this.fxResolver.convertToBase(toNumber(enteredReturnAmount), 'MVR');

        const ret = await tx.pettyCashReturn.create({
          data: {
            docNo: retDocNo,
            docDate: parseDateOnly(dto.docDate),
            companyId: scope.companyId,
            branchId: scope.branchId,
            outletId: scope.outletId,
            requestId: sub.requestId,
            advanceId: advance?.id || null,
            billSubmissionId: sub.id,
            departmentId: sub.departmentId,
            departmentName: sub.departmentName,
            requesterName: sub.employeeName,
            employeeNo: sub.employeeNo,
            receivedByName: user.fullName,
            advanceAmount: toPrismaDecimal(advanceBalanceBase),
            settledAmount: toPrismaDecimal(finalTotalAdvanceSettlement),
            balance: toPrismaDecimal(unsettledAfterAdvance),
            receiptType: dto.receiptType || 'Cash',
            bankOrCashAccount: dto.bankOrCash || advance?.bankOrCashAccount || 'Treasury Counter Physical Vault',
            returnAmount: toPrismaDecimal(enteredReturnAmount),
            currencyId: mvrCurrency.id,
            exRate: toPrismaRate(retRate),
            baseCurrencyCode: retBaseCur,
            baseReturnAmount: toPrismaDecimal(retBaseAmt),
            narration: `Auto-posted unspent cash return from Bill Submission ${sub.docNo}.`,
            status: 'Receipt Issued & Settled',
            createdById: user.id,
            createUserId: user.id,
            updateUserId: user.id,
          },
        });

        if (this.changeLogService) {
          await this.changeLogService.logCreate({
            tableName: 'PettyCashReturn',
            recordId: ret.id,
            recordCode: ret.docNo,
            newValues: ret,
            description: `Auto-posted Return Transaction ${ret.docNo} from Bill Submission ${sub.docNo}`,
            actor: user,
            tx,
          });
        }

        if (advance?.floatAccountId) {
          const floatBefore = await tx.floatAccount.findUnique({ where: { id: advance.floatAccountId } });
          if (floatBefore && floatBefore.currencyId === mvrCurrency.id) {
            await tx.floatAccount.update({
              where: { id: advance.floatAccountId },
              data: {
                currentBalance: { increment: toPrismaDecimal(enteredReturnAmount) },
                updateUserId: user.id,
              },
            });
          }
        }

        if (advance) {
          const nextRefund = toDecimal(advance.refundAmount).plus(enteredReturnAmount);
          const nextDue = Decimal.max(
            0,
            toDecimal(advance.amountPaid).minus(toDecimal(advance.settledAmount)).minus(nextRefund),
          );
          const closed = nextDue.lt(0.01);
          await tx.pettyCashAdvance.update({
            where: { id: advance.id },
            data: {
              refundAmount: toPrismaDecimal(nextRefund),
              refundDate: parseDateOnly(dto.docDate),
              balanceDue: toPrismaDecimal(nextDue),
              settledStatus: closed ? 'Fully Settled' : 'Half Settled',
              status: closed ? 'Settled' : advance.status,
              updateUserId: user.id,
            },
          });

          const existingIou = await tx.pettyCashIOU.findFirst({ where: { advanceId: advance.id } });
          if (existingIou) {
            const nextIouRetBase = toDecimal(existingIou.returnAmount).plus(retBaseAmt);
            const nextIouPendingBase = closed
              ? new Decimal(0)
              : Decimal.max(
                0,
                toDecimal(existingIou.advAmount)
                  .minus(toDecimal(existingIou.settledAmount))
                  .minus(nextIouRetBase),
              );
            await tx.pettyCashIOU.update({
              where: { id: existingIou.id },
              data: {
                returnAmount: toPrismaDecimal(nextIouRetBase),
                pendingAmount: toPrismaDecimal(nextIouPendingBase),
                settledVfApproved: closed ? 'Verified' : 'Half Settled',
                status: closed ? 'Fully Closed' : 'Active Advance',
                updateUserId: user.id,
              },
            });
          }
          if (advance.requestId) {
            await tx.pettyCashRequest.update({
              where: { id: advance.requestId },
              data: {
                refundAmount: toPrismaDecimal(nextRefund),
                refundDate: parseDateOnly(dto.docDate),
                ...(closed ? { status: 'Settled' } : {}),
                updateUserId: user.id,
              },
            });
          }
        }

        await this.auditService.log({
          entityType: 'petty_cash_return',
          entityId: ret.id,
          docNo: ret.docNo,
          action: 'AUTO_RETURN_POST',
          step: `Auto-created Return Receipt ${ret.docNo} (MVR ${toNumber(enteredReturnAmount).toFixed(2)}) linked to Bill Submission ${sub.docNo}`,
          toStatus: ret.status,
          performedById: user.id,
          performedByName: user.fullName,
          tx,
        });
      }

      let effectiveBillStatus = sub.status;
      let isBillAutoApproved = false;
      if (typeof this.approvalsService?.initiateApproval === 'function') {
        const { baseCurrency: billBaseCur, baseAmount: billBaseAmt } = await this.fxResolver.convertToBase(
          toNumber(totalBillBase),
          'MVR',
        );
        const approvalRes = await this.approvalsService.initiateApproval({
          entityType: 'petty_cash_bill',
          documentKey: 'pettyCashBillSettlement',
          entityId: sub.id,
          docNo: sub.docNo,
          title: `Petty Cash Bill Settlement: ${sub.employeeName} (${preparedLines.length} bills)`,
          companyId: scope.companyId,
          branchId: scope.branchId,
          outletId: scope.outletId,
          submittedById: user.id,
          amountBase: toNumber(billBaseAmt),
          baseCurrencyCode: billBaseCur,
          department: sub.departmentName,
          currency: 'MVR',
          iouAgeDays: sub.dueDays || 0,
          originatorRemarks: dto.approverRemark || undefined,
          tx,
        });
        if (approvalRes?.autoApproved) {
          isBillAutoApproved = true;
          effectiveBillStatus = 'Verified & Settled';
          await tx.pettyCashBillSubmission.update({
            where: { id: sub.id },
            data: { status: 'Verified & Settled', verifiedById: user.id, verifiedAt: new Date(), updateUserId: user.id },
          });
          await this.postBillSettlementJournal(sub.id, user.id, tx);
        }
      }

      // If inline return was auto-created above, ONLY post its GL once the bill is Approved (never while Pending Verification/Approval)
      if (enteredReturnAmount.gt(0) && typeof tx.pettyCashReturn?.findFirst === 'function') {
        const inlineRet = await tx.pettyCashReturn.findFirst({ where: { billSubmissionId: sub.id }, orderBy: { id: 'desc' } });
        if (inlineRet) {
          if (isBillAutoApproved) {
            await postApprovedPettyCashReturnGl(tx, this.glAccounting, inlineRet.id, user.id);
          } else if (typeof tx.pettyCashReturn?.update === 'function') {
            await tx.pettyCashReturn.update({
              where: { id: inlineRet.id },
              data: { status: 'Pending Approval', updateUserId: user.id },
            });
          }
        }
      }

      await this.auditService.log({
        entityType: 'petty_cash_bill_submission',
        entityId: sub.id,
        docNo: sub.docNo,
        action: effectiveBillStatus === 'Verified & Settled' ? 'AUTO_APPROVE' : 'CREATE',
        step: `Submitted ${preparedLines.length} expense bill(s) totaling MVR ${toNumber(totalBillBase).toFixed(2)} (GST: ${toNumber(totalTaxBase).toFixed(2)}, Return: ${toNumber(enteredReturnAmount).toFixed(2)}, Remaining: ${toNumber(finalRemaining).toFixed(2)})`,
        toStatus: effectiveBillStatus,
        performedById: user.id,
        performedByName: user.fullName,
        tx,
      });

      return sub.id;
    });

    const list = await this.listBillSubmissions(user);
    return list.find((b) => b.id === createdId);
  }

  async postBillReturn(user: AuthenticatedUser, billSubmissionId: number, dto: PostBillReturnDto) {
    const bill = await this.prisma.pettyCashBillSubmission.findUnique({
      where: { id: billSubmissionId },
      include: { advance: true, returns: true },
    });
    if (!bill) throw new NotFoundException(`Bill Submission #${billSubmissionId} not found.`);
    await assertEntityScope(this.prisma, user, bill);

    if (bill.returns && bill.returns.length > 0) {
      throw new BadRequestException(
        `Duplicate return posting blocked: Return Transaction ${bill.returns[0].docNo} is already posted for Bill Submission ${bill.docNo}.`,
      );
    }
    const maxReturnable = Math.max(
      0,
      toNumber(bill.totalAdvanceBalance) - toNumber(bill.totalAdvanceSettlement),
    );
    if (toDecimal(dto.returnAmount).gt(toDecimal(maxReturnable).plus(0.009))) {
      throw new BadRequestException(
        `Return Amount (MVR ${dto.returnAmount.toFixed(2)}) exceeds remaining unsettled balance (MVR ${maxReturnable.toFixed(2)}).`,
      );
    }

    const ret = await this.createReturn(user, {
      docDate: formatIsoDate(new Date()) || undefined,
      companyId: bill.companyId,
      branchId: bill.branchId,
      outletId: bill.outletId || undefined,
      requestId: bill.requestId || undefined,
      advanceId: bill.advanceId || undefined,
      billSubmissionId: bill.id,
      department: bill.departmentName,
      requester: bill.employeeName,
      employeeNo: bill.employeeNo,
      receivedBy: user.fullName,
      advanceAmount: toNumber(bill.totalAdvanceBalance),
      settledAmount: toNumber(bill.totalAdvanceSettlement),
      receiptType: (dto.receiptType as 'Cash' | 'Bank' | 'Cash Handover' | 'Bank Deposit') || 'Cash',
      bankOrCash: dto.bankOrCash || bill.advance?.bankOrCashAccount || 'Treasury Counter Physical Vault',
      returnAmount: dto.returnAmount,
      currency: 'MVR',
      narration: dto.narration || `Return posted from Bill Submission ${bill.docNo}.`,
    });

    const list = await this.listBillSubmissions(user);
    return {
      billSubmission: list.find((b) => b.id === billSubmissionId),
      returnTransaction: ret,
    };
  }

  async verifyBillSubmission(
    user: AuthenticatedUser,
    id: number,
    body?: { decision?: 'approve' | 'reject'; remark?: string },
  ) {
    const bill = await this.prisma.pettyCashBillSubmission.findUnique({ where: { id } });
    if (!bill) throw new NotFoundException(`Bill Submission #${id} not found.`);
    await assertEntityScope(this.prisma, user, bill);
    if (bill.createdById === user.id) {
      throw new ForbiddenException(
        'Maker-Checker control violation: the submitter cannot verify their own bill submission.',
      );
    }
    if (bill.status !== 'Pending Verification') {
      throw new BadRequestException(
        `Bill Submission ${bill.docNo} cannot be verified in status "${bill.status}".`,
      );
    }

    const decision = body?.decision || 'approve';
    const nextStatus = decision === 'approve' ? 'Verified & Settled' : 'Rejected';

    await this.prisma.$transaction(async (tx) => {
      const transitioned = await tx.pettyCashBillSubmission.updateMany({
        where: { id, status: 'Pending Verification' },
        data: {
          status: nextStatus,
          approverAction: decision === 'approve' ? 'Approved' : 'Rejected',
          approverRemark: body?.remark || bill.approverRemark,
          verifiedById: user.id,
          verifiedAt: new Date(),
          updateUserId: user.id,
        },
      });
      if (transitioned.count === 0) {
        throw new BadRequestException(
          `Bill Submission ${bill.docNo} has already been verified or changed status concurrently.`,
        );
      }
      const nextBill = await tx.pettyCashBillSubmission.findUnique({ where: { id } });

      if (this.changeLogService && nextBill) {
        await this.changeLogService.logAction({
          action: decision === 'approve' ? 'APPROVE' : 'REJECT',
          tableName: 'PettyCashBillSubmission',
          recordId: id,
          recordCode: bill.docNo,
          oldValues: bill,
          newValues: nextBill,
          description: `${nextStatus} by ${user.roleName}`,
          actor: user,
          tx,
        });
      }

      if (decision === 'approve' && bill.advanceId) {
        const adv = await tx.pettyCashAdvance.findUnique({ where: { id: bill.advanceId } });
        if (adv) {
          // Convert base-currency bill total to advance's native currency using advance's exRate
          const advRate = toDecimal(adv.exRate).gt(0) ? toDecimal(adv.exRate) : new Decimal(1);
          const billInAdvNative = roundMoney(toDecimal(bill.totalBillAmount).div(advRate));
          const nextSettledNative = toDecimal(adv.settledAmount).plus(billInAdvNative);
          const nextDueNative = Decimal.max(
            0,
            toDecimal(adv.amountPaid).minus(nextSettledNative).minus(toDecimal(adv.refundAmount)),
          );
          const fullyClosed = nextDueNative.lt(0.01);
          const updatedAdv = await tx.pettyCashAdvance.update({
            where: { id: adv.id },
            data: {
              settledAmount: toPrismaDecimal(nextSettledNative),
              balanceDue: toPrismaDecimal(nextDueNative),
              settledStatus: fullyClosed ? 'Fully Settled' : 'Half Settled',
              status: fullyClosed ? 'Settled' : 'Paid',
              updateUserId: user.id,
            },
          });
          if (this.changeLogService) {
            await this.changeLogService.logUpdate({
              tableName: 'PettyCashAdvance',
              recordId: adv.id,
              recordCode: adv.docNo,
              oldValues: adv,
              newValues: updatedAdv,
              actor: user,
              tx,
            });
          }

          // Keep PettyCashIOU strictly in base currency
          const existingIou = await tx.pettyCashIOU.findFirst({ where: { advanceId: adv.id } });
          if (existingIou) {
            const nextIouSettledBase = toDecimal(existingIou.settledAmount).plus(
              toDecimal(bill.totalBillAmount),
            );
            const nextIouPendingBase = Decimal.max(
              0,
              toDecimal(existingIou.advAmount)
                .minus(nextIouSettledBase)
                .minus(toDecimal(existingIou.returnAmount)),
            );
            await tx.pettyCashIOU.update({
              where: { id: existingIou.id },
              data: {
                settledAmount: toPrismaDecimal(nextIouSettledBase),
                pendingAmount: toPrismaDecimal(nextIouPendingBase),
                settledVfApproved: fullyClosed ? 'Verified' : 'Pending Return',
                status: fullyClosed ? 'Fully Closed' : 'Active Advance',
                updateUserId: user.id,
              },
            });
          }

          if (adv.requestId) {
            await tx.pettyCashRequest.update({
              where: { id: adv.requestId },
              data: {
                settledAmount: toPrismaDecimal(nextSettledNative),
                settledDate: new Date(),
                status: fullyClosed ? 'Settled' : 'Paid',
                updateUserId: user.id,
              },
            });
          }
        }
      }

      if (decision === 'approve') {
        await this.postBillSettlementJournal(bill.id, user.id, tx);
        // Also finalize and post GL for any inline cash return that awaited this bill's approval
        if (typeof tx.pettyCashReturn?.findMany === 'function') {
          const pendingReturns = await tx.pettyCashReturn.findMany({
            where: { billSubmissionId: bill.id, status: 'Pending Approval' },
          });
          for (const pr of pendingReturns) {
            if (typeof tx.pettyCashReturn?.update === 'function') {
              await tx.pettyCashReturn.update({
                where: { id: pr.id },
                data: { status: 'Receipt Issued & Settled', updateUserId: user.id },
              });
            }
            await postApprovedPettyCashReturnGl(tx, this.glAccounting, pr.id, user.id);
          }
        }
      } else if (this.glAccounting) {
        await this.glAccounting.reverseBySource(
          {
            sourceEntityType: 'petty_cash_bill',
            sourceEntityId: bill.id,
            reason: body?.remark || `Bill Submission ${bill.docNo} rejected`,
            userId: user.id,
          },
          tx,
        );
      }

      await this.auditService.log({
        entityType: 'petty_cash_bill_submission',
        entityId: id,
        docNo: bill.docNo,
        action: decision === 'approve' ? 'VERIFY_SETTLE' : 'REJECT',
        step: `${nextStatus} by ${user.roleName}`,
        fromStatus: bill.status,
        toStatus: nextStatus,
        performedById: user.id,
        performedByName: user.fullName,
        remarks: body?.remark || null,
        tx,
      });
    });

    // Sync any open Approval Center workflow instance for this bill submission so
    // approvalStatus never stays stale as "Pending" after direct register verification.
    if (this.approvalsService && typeof this.approvalsService.decideByEntity === 'function') {
      try {
        await this.approvalsService.decideByEntity(user, 'petty_cash_bill', id, {
          decision,
          comment: body?.remark || `${nextStatus} from Bill Submission register`,
        });
      } catch {
        // Ignore if no pending approval workflow instance exists for this bill
      }
    }

    const list = await this.listBillSubmissions(user);
    return list.find((b) => b.id === id);
  }

  async notifyCashierForBill(user: AuthenticatedUser, id: number) {
    const bill = await this.prisma.pettyCashBillSubmission.findUnique({ where: { id } });
    if (!bill) throw new NotFoundException(`Bill Submission #${id} not found.`);
    await assertEntityScope(this.prisma, user, bill);
    await this.prisma.$transaction(async (tx) => {
      const next = await tx.pettyCashBillSubmission.update({
        where: { id },
        data: { cashierNotified: true, updateUserId: user.id },
      });
      if (this.changeLogService) {
        await this.changeLogService.logUpdate({
          tableName: 'PettyCashBillSubmission',
          recordId: id,
          recordCode: bill.docNo,
          oldValues: bill,
          newValues: next,
          actor: user,
          tx,
        });
      }
    });
    await this.notificationsService.createSystemAlert({
      title: `Cashier Notification: ${bill.docNo}`,
      message: `Bill submission ${bill.docNo} by ${bill.employeeName} has balance to return of ${bill.baseCurrencyCode} ${toNumber(bill.balanceToReturn).toFixed(2)}.`,
      severity: 'info',
      entityType: 'petty_cash_bill_submission',
      entityId: id,
    });
    return { notified: true, id };
  }

  // ============================================================================
  // STEP 4: EMPLOYEE ADVANCE RETURN RECEIPT
  // ============================================================================

  async listReturns(
    user: AuthenticatedUser,
    query?: { companyId?: number; outletId?: string; search?: string },
  ) {
    const scope = await getEffectiveScope(this.prisma, user);
    const where: Prisma.PettyCashReturnWhereInput = {};
    applyEntityScopeToWhere(
      where as Record<string, unknown>,
      scope,
      { companyId: query?.companyId, outletId: query?.outletId },
      { includeBranch: true, includeOutlet: true, allowNullOutlet: true },
    );
    if (query?.search) {
      where.OR = [
        { docNo: { contains: query.search, mode: 'insensitive' } },
        { requesterName: { contains: query.search, mode: 'insensitive' } },
      ];
    }

    const rows = await this.prisma.pettyCashReturn.findMany({
      where,
      include: { company: true, branch: true, outlet: true, request: true, advance: true, billSubmission: true, currency: true },
      orderBy: [{ docDate: 'desc' }, { id: 'desc' }],
    });

    const approvalMap = await resolveApprovalStatusMap(
      this.prisma,
      'petty_cash_return',
      rows.map((r) => r.id),
    );

    return rows.map((r) => {
      const meta = approvalMap.get(r.id);
      return {
        id: r.id,
        docNo: r.docNo,
        docDate: formatIsoDate(r.docDate),
        requestId: r.requestId ?? null,
        advanceId: r.advanceId ?? null,
        billSubmissionId: r.billSubmissionId ?? null,
        pettyCashRequestNo: r.request?.requestId || '-',
        pettyCashVoucherNo: r.advance?.docNo || '-',
        billSubmissionNo: r.billSubmission?.docNo || '-',
        companyId: r.companyId,
        company: r.company.name,
        branchId: r.branchId,
        branch: r.branch.name,
        outletId: r.outletId ?? null,
        outlet: r.outlet?.name || '',
        departmentId: r.departmentId ?? null,
        department: r.departmentName,
        requester: r.requesterName,
        employeeNo: r.employeeNo,
        receivedBy: r.receivedByName,
        advanceAmount: toNumber(r.advanceAmount),
        settledAmount: toNumber(r.settledAmount),
        balance: toNumber(r.balance),
        receiptType: r.receiptType,
        bankOrCash: r.bankOrCashAccount,
        returnAmount: toNumber(r.returnAmount),
        currency: r.currency.code,
        amountInWords: r.amountInWords || '',
        narration: r.narration || '',
        status: r.status,
        approvalStatus: meta?.approvalStatus || 'Approved',
        approvalInstanceId: meta?.approvalInstanceId ?? null,
        approvalStageName: meta?.approvalStageName ?? null,
      };
    });
  }

  async createReturn(user: AuthenticatedUser, dto: CreatePettyCashReturnDto) {
    const scope = await assertEntityScope(this.prisma, user, {
      companyId: dto.companyId,
      branchId: dto.branchId,
      outletId: dto.outletId,
    });
    const cur = await this.resolveCurrency(undefined, dto.currency || 'MVR');
    const { baseCurrency, rate, baseAmount } = await this.fxResolver.convertToBase(dto.returnAmount, cur.code);

    const createdId = await this.prisma.$transaction(async (tx) => {
      // Prevent duplicate return postings for the same Bill Submission
      if (dto.billSubmissionId) {
        const existingForBill = await tx.pettyCashReturn.findFirst({
          where: { billSubmissionId: dto.billSubmissionId },
        });
        if (existingForBill) {
          throw new BadRequestException(
            `Duplicate return posting blocked: Return Transaction ${existingForBill.docNo} already exists for Bill Submission #${dto.billSubmissionId}.`,
          );
        }
      }

      const adv = dto.advanceId
        ? await tx.pettyCashAdvance.findUnique({ where: { id: dto.advanceId } })
        : dto.pettyCashVoucherNo
          ? await tx.pettyCashAdvance.findUnique({ where: { docNo: dto.pettyCashVoucherNo } })
          : null;

      if (adv) {
        if (adv.status === 'Settled' || toDecimal(adv.balanceDue).lte(0)) {
          throw new BadRequestException(
            `Advance ${adv.docNo} is already fully settled with zero balance due.`,
          );
        }
        if (adv.currencyId !== cur.id) {
          throw new BadRequestException(
            `Return currency (${cur.code}) must match advance currency.`,
          );
        }
        if (toDecimal(dto.returnAmount).gt(toDecimal(adv.balanceDue))) {
          throw new BadRequestException(
            `Return amount (${dto.returnAmount}) exceeds remaining advance balance due (${toNumber(adv.balanceDue)}).`,
          );
        }
      }

      const docNo =
        typeof this.numberSeries.resolveDocumentNumber === 'function'
          ? await this.numberSeries.resolveDocumentNumber('FRM-RET-CASH', {
              branchId: scope.branchId,
              seriesId: dto.seriesId,
              manualDocNo: dto.docNo,
              tx,
              fallbackPrefix: 'RET-2026-',
              existsFn: async (candidate) =>
                Boolean(await tx.pettyCashReturn.findUnique({ where: { docNo: candidate } })),
            })
          : dto.docNo && dto.docNo !== 'AUTO' && !(await tx.pettyCashReturn.findUnique({ where: { docNo: dto.docNo } }))
            ? dto.docNo
            : await this.numberSeries.allocateNextNumber('FRM-RET-CASH', {
                branchId: scope.branchId,
                tx,
                fallbackPrefix: 'RET-2026-',
              });

      const advAmt = toDecimal(dto.advanceAmount ?? adv?.amountPaid ?? 0);
      const settledAmt = toDecimal(dto.settledAmount ?? adv?.settledAmount ?? 0);
      const balance = Decimal.max(0, advAmt.minus(settledAmt));

      const ret = await tx.pettyCashReturn.create({
        data: {
          docNo,
          docDate: parseDateOnly(dto.docDate),
          companyId: scope.companyId,
          branchId: scope.branchId,
          outletId: scope.outletId,
          requestId: dto.requestId || adv?.requestId || null,
          advanceId: adv?.id || null,
          billSubmissionId: dto.billSubmissionId || null,
          departmentId: dto.departmentId ?? adv?.departmentId ?? null,
          departmentName: dto.department || adv?.departmentName || 'Operations',
          requesterName: dto.requester,
          employeeNo: dto.employeeNo || adv?.employeeNo || 'EMP',
          receivedByName: dto.receivedBy || user.fullName,
          advanceAmount: toPrismaDecimal(advAmt),
          settledAmount: toPrismaDecimal(settledAmt),
          balance: toPrismaDecimal(balance),
          receiptType: dto.receiptType,
          bankOrCashAccount: dto.bankOrCash || 'Treasury Counter Physical Vault',
          returnAmount: toPrismaDecimal(dto.returnAmount),
          currencyId: cur.id,
          exRate: toPrismaRate(rate),
          baseCurrencyCode: baseCurrency,
          baseReturnAmount: toPrismaDecimal(baseAmount),
          amountInWords: dto.amountInWords || null,
          narration: dto.narration || '',
          status: dto.status === 'Draft' ? 'Draft' : 'Receipt Issued & Settled',
          createdById: user.id,
          createUserId: user.id,
          updateUserId: user.id,
        },
      });

      if (this.changeLogService) {
        await this.changeLogService.logCreate({
          tableName: 'PettyCashReturn',
          recordId: ret.id,
          recordCode: ret.docNo,
          newValues: ret,
          actor: user,
          tx,
        });
      }

      // Credit float account & close advance/IOU atomically (skip while Draft)
      if (dto.status !== 'Draft' && adv?.floatAccountId) {
        const floatBefore = await tx.floatAccount.findUnique({ where: { id: adv.floatAccountId } });
        if (floatBefore) {
          if (floatBefore.currencyId !== cur.id) {
            throw new BadRequestException(
              `Return currency (${cur.code}) does not match float account "${floatBefore.name}".`,
            );
          }
          const floatAfter = await tx.floatAccount.update({
            where: { id: adv.floatAccountId },
            data: {
              currentBalance: { increment: toPrismaDecimal(dto.returnAmount) },
              updateUserId: user.id,
            },
          });
          if (this.changeLogService) {
            await this.changeLogService.logUpdate({
              tableName: 'FloatAccount',
              recordId: floatBefore.id,
              recordCode: floatBefore.code,
              oldValues: floatBefore,
              newValues: floatAfter,
              description: `Credited ${cur.code} ${dto.returnAmount} from Advance Return ${ret.docNo}`,
              actor: user,
              tx,
            });
          }
        }
      }

      if (adv) {
        const nextRefund = toDecimal(adv.refundAmount).plus(toDecimal(dto.returnAmount));
        const nextDue = Decimal.max(
          0,
          toDecimal(adv.amountPaid).minus(toDecimal(adv.settledAmount)).minus(nextRefund),
        );
        const closed = nextDue.lt(0.01);
        const updatedAdv = await tx.pettyCashAdvance.update({
          where: { id: adv.id },
          data: {
            refundAmount: toPrismaDecimal(nextRefund),
            refundDate: parseDateOnly(dto.docDate),
            balanceDue: toPrismaDecimal(nextDue),
            settledStatus: closed ? 'Fully Settled' : 'Half Settled',
            status: closed ? 'Settled' : adv.status,
            updateUserId: user.id,
          },
        });
        if (this.changeLogService) {
          await this.changeLogService.logUpdate({
            tableName: 'PettyCashAdvance',
            recordId: adv.id,
            recordCode: adv.docNo,
            oldValues: adv,
            newValues: updatedAdv,
            actor: user,
            tx,
          });
        }
        const existingIou = await tx.pettyCashIOU.findFirst({ where: { advanceId: adv.id } });
        if (existingIou) {
          const nextIouRetBase = toDecimal(existingIou.returnAmount).plus(baseAmount);
          // Prevent FX rate drift from leaving orphan non-zero pending amounts on fully closed advances
          const nextIouPendingBase = closed
            ? new Decimal(0)
            : Decimal.max(
              0,
              toDecimal(existingIou.advAmount)
                .minus(toDecimal(existingIou.settledAmount))
                .minus(nextIouRetBase),
            );
          await tx.pettyCashIOU.update({
            where: { id: existingIou.id },
            data: {
              returnAmount: toPrismaDecimal(nextIouRetBase),
              pendingAmount: toPrismaDecimal(nextIouPendingBase),
              settledVfApproved: closed ? 'Verified' : 'Partially Refunded',
              status: closed ? 'Fully Closed' : 'Active Advance',
              updateUserId: user.id,
            },
          });
        }
        if (adv.requestId) {
          await tx.pettyCashRequest.update({
            where: { id: adv.requestId },
            data: {
              refundAmount: toPrismaDecimal(nextRefund),
              refundDate: parseDateOnly(dto.docDate),
              ...(closed ? { status: 'Settled' } : {}),
              updateUserId: user.id,
            },
          });
        }
      }

      if (dto.billSubmissionId) {
        const linkedBill = await tx.pettyCashBillSubmission.findUnique({
          where: { id: dto.billSubmissionId },
        });
        if (linkedBill) {
          const nextBillRet = toDecimal(linkedBill.returnAmount).plus(toDecimal(dto.returnAmount));
          const nextBillRem = Decimal.max(
            0,
            toDecimal(linkedBill.totalAdvanceBalance)
              .minus(toDecimal(linkedBill.totalAdvanceSettlement))
              .minus(nextBillRet),
          );
          await tx.pettyCashBillSubmission.update({
            where: { id: linkedBill.id },
            data: {
              returnAmount: toPrismaDecimal(nextBillRet),
              remainingAmount: toPrismaDecimal(nextBillRem),
              balanceToReturn: toPrismaDecimal(nextBillRem),
              updateUserId: user.id,
            },
          });
        }
      }

      const isReturnDraft = dto.status === 'Draft';
      let isReturnApproved = !isReturnDraft;
      let effectiveReturnStatus = ret.status;
      if (!isReturnDraft && typeof this.approvalsService?.initiateApproval === 'function') {
        const approvalRes = await this.approvalsService.initiateApproval({
          entityType: 'petty_cash_return',
          documentKey: 'pettyCashReturn',
          entityId: ret.id,
          docNo: ret.docNo,
          title: `Petty Cash Return: ${ret.requesterName}`,
          companyId: scope.companyId,
          branchId: scope.branchId,
          outletId: scope.outletId,
          submittedById: user.id,
          amountBase: toNumber(baseAmount),
          baseCurrencyCode: baseCurrency,
          department: ret.departmentName,
          currency: cur.code,
          originatorRemarks: dto.narration || undefined,
          tx,
        });
        if (approvalRes?.autoApproved) {
          isReturnApproved = true;
          effectiveReturnStatus = 'Receipt Issued & Settled';
        } else {
          isReturnApproved = false;
          effectiveReturnStatus = 'Pending Approval';
          if (typeof tx.pettyCashReturn?.update === 'function') {
            await tx.pettyCashReturn.update({
              where: { id: ret.id },
              data: { status: 'Pending Approval', updateUserId: user.id },
            });
          }
        }
      }

      // Only hit Journal / General Ledger once Approved (never while Draft or Pending Approval)
      if (!isReturnDraft && isReturnApproved && this.glAccounting) {
        const retFloat =
          adv?.floatAccountId && tx.floatAccount?.findUnique
            ? await tx.floatAccount.findUnique({ where: { id: adv.floatAccountId } })
            : null;
        const isBankReturn = String(dto.receiptType || '').toLowerCase().includes('bank');
        await this.glAccounting.postJournalEntry({
          postingDate: ret.docDate,
          documentDate: ret.docDate,
          companyId: scope.companyId,
          branchId: scope.branchId,
          outletId: scope.outletId,
          sourceEntityType: 'petty_cash_return',
          sourceEntityId: ret.id,
          sourceDocNo: ret.docNo,
          sourceEventKey: `petty_cash_return:${ret.id}:POST`,
          memo: `Petty Cash Unused Return ${ret.docNo} (${ret.requesterName})`,
          userId: user.id,
          enforceCashGlBalance: false,
          lines: [
            {
              ...(isBankReturn
                ? { mappingKey: GL_MAPPING_KEYS.BANK_MAIN_ACCOUNT }
                : retFloat?.glAccountId
                  ? { glAccountId: retFloat.glAccountId }
                  : { mappingKey: GL_MAPPING_KEYS.PETTY_CASH_FLOAT }),
              currencyCode: cur.code,
              exRate: rate,
              debitAmount: toDecimal(dto.returnAmount),
              branchId: scope.branchId,
              outletId: scope.outletId,
              floatAccountId: retFloat?.id || null,
              description: `Unused Petty Cash returned to ${ret.bankOrCashAccount} (${ret.docNo})`,
            },
            {
              mappingKey: GL_MAPPING_KEYS.EMPLOYEE_PETTY_CASH_ADVANCE,
              currencyCode: cur.code,
              exRate: rate,
              creditAmount: toDecimal(dto.returnAmount),
              branchId: scope.branchId,
              outletId: scope.outletId,
              departmentId: ret.departmentId,
              description: `Clear Employee Advance via Return Receipt ${ret.docNo}`,
            },
          ],
          tx,
        });
      }

      await this.auditService.log({
        entityType: 'petty_cash_return',
        entityId: ret.id,
        docNo: ret.docNo,
        action: isReturnDraft ? 'SAVE_DRAFT' : isReturnApproved ? 'RETURN_RECEIPT' : 'SUBMIT',
        step: `${isReturnDraft ? 'Saved Draft' : isReturnApproved ? 'Issued' : 'Submitted (Pending Approval)'} Advance Return Receipt ${ret.docNo} (${cur.code} ${dto.returnAmount})`,
        toStatus: effectiveReturnStatus,
        performedById: user.id,
        performedByName: user.fullName,
        tx,
      });

      return ret.id;
    });

    const list = await this.listReturns(user);
    return list.find((r) => r.id === createdId);
  }

  // ============================================================================
  // STEP 5: FLOAT REIMBURSEMENT & RECONCILIATION
  // ============================================================================

  async listPendingBillsForReimbursement(
    user: AuthenticatedUser,
    query?: {
      companyId?: number;
      branchId?: number;
      outletId?: string;
      floatAccountId?: number;
      reimbursementType?: string;
      includeDirect?: boolean;
      fromDate?: string;
      toDate?: string;
      search?: string;
    },
  ) {
    const scope = await getEffectiveScope(this.prisma, user);
    const isDirectPettyCash =
      String(query?.reimbursementType || '').trim().toLowerCase() === 'direct petty cash';
    const where: Prisma.PettyCashBillSubmissionWhereInput = {
      status: 'Verified & Settled',
      ...(isDirectPettyCash
        ? {
            submissionType: { equals: 'Direct', mode: 'insensitive' },
            directSubmissionType: { equals: 'Direct Petty Cash', mode: 'insensitive' },
          }
        : {}),
      reimbItems: {
        none: {
          reimbursement: {
            status: { notIn: ['Rejected', 'Cancelled'] },
          },
        },
      },
    };
    applyEntityScopeToWhere(
      where as Record<string, unknown>,
      scope,
      {
        companyId: query?.companyId,
        branchId: query?.branchId,
        outletId: query?.outletId,
      },
      { includeBranch: true, includeOutlet: true, allowNullOutlet: true },
    );

    const trimmedFrom = query?.fromDate?.trim();
    const trimmedTo = query?.toDate?.trim();
    if (trimmedFrom || trimmedTo) {
      where.docDate = {
        ...(trimmedFrom ? { gte: parseDateOnly(trimmedFrom) } : {}),
        ...(trimmedTo ? { lte: parseDateOnly(trimmedTo) } : {}),
      };
    }

    const andConditions: Prisma.PettyCashBillSubmissionWhereInput[] = [];
    if (Array.isArray(where.AND)) {
      andConditions.push(...where.AND);
    } else if (where.AND) {
      andConditions.push(where.AND);
    }

    if (!isDirectPettyCash && query?.floatAccountId && Number.isInteger(query.floatAccountId) && query.floatAccountId > 0) {
      const floatId = query.floatAccountId;
      const floatAcc = this.prisma.floatAccount?.findUnique
        ? await this.prisma.floatAccount.findUnique({
            where: { id: floatId },
            select: { id: true, name: true },
          })
        : null;
      const floatOr: Prisma.PettyCashBillSubmissionWhereInput[] = [
        { advance: { floatAccountId: floatId } },
        { advanceId: null, request: { advances: { some: { floatAccountId: floatId } } } },
      ];
      if (floatAcc?.name) {
        floatOr.push({
          advance: {
            floatAccountId: null,
            bankOrCashAccount: { equals: floatAcc.name, mode: 'insensitive' },
          },
        });
      }
      if (query.includeDirect) {
        floatOr.push({ advanceId: null, requestId: null });
      }
      andConditions.push({ OR: floatOr });
    }

    const search = query?.search?.trim();
    if (search) {
      andConditions.push({
        OR: [
          { docNo: { contains: search, mode: 'insensitive' } },
          { employeeName: { contains: search, mode: 'insensitive' } },
          { departmentName: { contains: search, mode: 'insensitive' } },
          { request: { requestId: { contains: search, mode: 'insensitive' } } },
          { advance: { docNo: { contains: search, mode: 'insensitive' } } },
          {
            lines: {
              some: {
                OR: [
                  { billNo: { contains: search, mode: 'insensitive' } },
                  { supplierName: { contains: search, mode: 'insensitive' } },
                  { expenseCategoryName: { contains: search, mode: 'insensitive' } },
                ],
              },
            },
          },
        ],
      });
    }

    if (andConditions.length > 0) {
      where.AND = andConditions;
    }

    const rows = await this.prisma.pettyCashBillSubmission.findMany({
      where,
      include: {
        company: true,
        branch: true,
        outlet: true,
        request: {
          select: {
            id: true,
            requestId: true,
            advances: {
              select: {
                id: true,
                docNo: true,
                floatAccountId: true,
                bankOrCashAccount: true,
                floatAccount: { select: { id: true, name: true } },
              },
              orderBy: { id: 'asc' },
            },
          },
        },
        advance: {
          select: {
            id: true,
            docNo: true,
            floatAccountId: true,
            bankOrCashAccount: true,
            floatAccount: { select: { id: true, name: true } },
          },
        },
        lines: { orderBy: { id: 'asc' } },
      },
      orderBy: [{ docDate: 'desc' }, { id: 'desc' }],
    });

    const approvalMap = await resolveApprovalStatusMap(
      this.prisma,
      'petty_cash_bill',
      rows.map((b) => b.id),
    );

    return rows.map((b) => {
      const meta = approvalMap.get(b.id);
      const uniqueCategories = Array.from(
        new Set(b.lines.map((l) => l.expenseCategoryName).filter(Boolean)),
      );
      const uniqueSuppliers = Array.from(
        new Set(b.lines.map((l) => l.supplierName).filter(Boolean)),
      );
      const uniqueBillNos = Array.from(
        new Set(b.lines.map((l) => l.billNo).filter(Boolean)),
      );
      const firstLineDesc = b.lines.find((l) => l.description)?.description || '';
      const requestAdvances = Array.isArray(b.request?.advances) ? b.request.advances : [];
      const resolvedAdvance =
        b.advance ||
        requestAdvances.find((a) => a.floatAccountId) ||
        requestAdvances[0] ||
        null;

      return {
        id: b.id,
        docNo: b.docNo,
        docDate: formatIsoDate(b.docDate),
        companyId: b.companyId,
        company: b.company.name,
        branchId: b.branchId,
        branch: b.branch.name,
        outletId: b.outletId,
        outlet: b.outlet?.name || '',
        department: b.departmentName,
        employeeName: b.employeeName,
        employeeId: b.employeeNo,
        submissionType: b.submissionType,
        directSubmissionType: b.directSubmissionType || '',
        requestId: b.requestId,
        pettyCashRequestNo: b.request?.requestId || '',
        advanceId: b.advanceId,
        pettyVoucherNo: b.advance?.docNo || '',
        floatAccountId: resolvedAdvance?.floatAccountId ?? null,
        floatAccountName:
          resolvedAdvance?.floatAccount?.name || resolvedAdvance?.bankOrCashAccount || '',
        baseCurrency: b.baseCurrencyCode || 'MVR',
        totalBillAmount: toNumber(b.totalBillAmount),
        totalAdvanceSettlement: toNumber(b.totalAdvanceSettlement),
        taxTotal: toNumber(b.taxTotal),
        billCount: b.lines.length,
        expenseCategory: uniqueCategories.join(', ') || 'General Expense',
        supplierSummary: uniqueSuppliers.join(', '),
        billNos: uniqueBillNos,
        status: b.status,
        approvalStatus: meta?.approvalStatus || 'Approved',
        remark: firstLineDesc || b.approverRemark || '',
      };
    });
  }

  async listReimbursements(
    user: AuthenticatedUser,
    query?: { companyId?: number; outletId?: string },
  ) {
    const scope = await getEffectiveScope(this.prisma, user);
    const where: Prisma.FloatReimbursementWhereInput = {};
    applyEntityScopeToWhere(
      where as Record<string, unknown>,
      scope,
      { companyId: query?.companyId, outletId: query?.outletId },
      { includeBranch: true, includeOutlet: true, allowNullOutlet: true },
    );

    const rows = await this.prisma.floatReimbursement.findMany({
      where,
      include: { company: true, branch: true, outlet: true, bankAccount: true, vouchers: { orderBy: { id: 'asc' } } },
      orderBy: [{ docDate: 'desc' }, { id: 'desc' }],
    });

    const approvalMap = await resolveApprovalStatusMap(
      this.prisma,
      'float_reimbursement',
      rows.map((r) => r.id),
    );

    return rows.map((r) => {
      const meta = approvalMap.get(r.id);
      const reimbAmt = toNumber(r.reimburseAmount);
      const alreadyReimbursed = toNumber(r.reimbursedAmount);
      const outstandingAmt = Math.max(0, toNumber(toDecimal(r.reimburseAmount).minus(toDecimal(r.reimbursedAmount || 0))));
      return {
        id: r.id,
        docNo: r.docNo,
        docDate: formatIsoDate(r.docDate),
        fromDate: formatIsoDate(r.fromDate),
        toDate: formatIsoDate(r.toDate),
        companyId: r.companyId,
        company: r.company.name,
        branchId: r.branchId,
        branch: r.branch.name,
        outletId: r.outletId,
        outlet: r.outlet?.name || '',
        location: r.locationName || '',
        reimbursementType: r.reimbursementType || 'Petty Cash Advance',
        floatAccountId: r.floatAccountId ?? null,
        bankAccountId: r.bankAccountId ?? null,
        bankAccountName: r.bankAccount?.name || null,
        floatAccountName: r.floatAccountName,
        baseCurrency: r.baseCurrencyCode,
        floatAmount: toNumber(r.floatAmount),
        reimburseAmount: reimbAmt,
        reimbursedAmount: alreadyReimbursed,
        outstandingAmount: outstandingAmt,
        isPayoutReimbursed: Boolean(r.isPayoutReimbursed),
        settledAmount: toNumber(r.settledAmount),
        balanceCashInHand: toNumber(r.balanceCashInHand),
        narration: r.narration || '',
        formula: `Float Amount (${toNumber(r.floatAmount).toFixed(2)}) = Reimbursement (${reimbAmt.toFixed(2)}) + Settlement (${toNumber(r.settledAmount).toFixed(2)}) + Cash in Hand (${toNumber(r.balanceCashInHand).toFixed(2)})`,
        status: r.status,
        approvalStatus: meta?.approvalStatus || 'Approved',
        approvalInstanceId: meta?.approvalInstanceId ?? null,
        approvalStageName: meta?.approvalStageName ?? null,
        vouchers: r.vouchers.map((v) => ({
          id: v.id,
          billSubmissionId: v.billSubmissionId ?? null,
          voucherNo: v.voucherNo,
          pcrNo: v.requestRef || '',
          date: v.voucherDate,
          expense: v.expenseCategoryName,
          emp: v.employeeName,
          remark: v.remark || '',
          amount: toNumber(v.amount),
          runningTotal: toNumber(v.runningTotal),
        })),
      };
    });
  }

  async createReimbursement(user: AuthenticatedUser, dto: CreateFloatReimbursementDto) {
    const scope = await assertEntityScope(this.prisma, user, {
      companyId: dto.companyId,
      branchId: dto.branchId,
      outletId: dto.outletId,
    });
    const baseInfo = await this.fxResolver.getSystemBaseCurrency();

    let running = new Decimal(0);
    const vouchers = (dto.vouchers || []).map((v) => {
      running = running.plus(toDecimal(v.amount));
      return {
        billSubmissionId: v.billSubmissionId || null,
        requestRef: v.pcrNo || null,
        voucherNo: v.voucherNo,
        voucherDate: v.date || formatIsoDate(new Date())!,
        employeeName: v.emp,
        expenseCategoryName: v.expense,
        remark: v.remark || '',
        amount: toPrismaDecimal(v.amount),
        runningTotal: toPrismaDecimal(running),
        createUserId: user.id,
        updateUserId: user.id,
      };
    });

    const createdId = await this.prisma.$transaction(async (tx) => {
      const linkedBillIds = (dto.vouchers || [])
        .map((v) => v.billSubmissionId)
        .filter((id): id is number => Boolean(id));
      if (linkedBillIds.length > 0) {
        const uniqueBillIds = new Set(linkedBillIds);
        if (uniqueBillIds.size !== linkedBillIds.length) {
          throw new BadRequestException(
            'Duplicate Bill Submission selected in the same Float Reimbursement claim.',
          );
        }
        if (tx.pettyCashBillSubmission?.findMany) {
          const bills = await tx.pettyCashBillSubmission.findMany({
            where: { id: { in: Array.from(uniqueBillIds) } },
            select: { id: true, docNo: true, status: true },
          });
          if (bills.length !== uniqueBillIds.size) {
            throw new BadRequestException('One or more selected Bill Submissions do not exist.');
          }
          const unverified = bills.find((b) => b.status !== 'Verified & Settled');
          if (unverified) {
            throw new BadRequestException(
              `Bill Submission ${unverified.docNo} is "${unverified.status}". Only "Verified & Settled" bills can be reimbursed.`,
            );
          }
        }
        if (tx.floatReimbursementVoucher?.findFirst) {
          const existingClaim = await tx.floatReimbursementVoucher.findFirst({
            where: {
              billSubmissionId: { in: Array.from(uniqueBillIds) },
              reimbursement: { status: { notIn: ['Rejected', 'Cancelled'] } },
            },
            include: { reimbursement: { select: { docNo: true } } },
          });
          if (existingClaim) {
            throw new BadRequestException(
              `Bill Submission #${existingClaim.billSubmissionId} is already included in Float Reimbursement ${existingClaim.reimbursement?.docNo || existingClaim.reimbursementId}.`,
            );
          }
        }
      }

      const docNo =
        typeof this.numberSeries.resolveDocumentNumber === 'function'
          ? await this.numberSeries.resolveDocumentNumber('FRM-FLT-REIMB', {
              branchId: scope.branchId,
              seriesId: dto.seriesId,
              manualDocNo: dto.docNo,
              tx,
              fallbackPrefix: 'REIMB-2026-',
              existsFn: async (candidate) =>
                Boolean(await tx.floatReimbursement.findUnique({ where: { docNo: candidate } })),
            })
          : dto.docNo && dto.docNo !== 'AUTO' && !(await tx.floatReimbursement.findUnique({ where: { docNo: dto.docNo } }))
            ? dto.docNo
            : await this.numberSeries.allocateNextNumber('FRM-FLT-REIMB', {
                branchId: scope.branchId,
                tx,
                fallbackPrefix: 'REIMB-2026-',
              });

      const resolvedBankAccount =
        dto.bankAccountId && tx.bankAccount?.findUnique
          ? await tx.bankAccount.findUnique({ where: { id: dto.bankAccountId } })
          : null;
      if (dto.bankAccountId && !resolvedBankAccount) {
        throw new BadRequestException(`Bank Account ID ${dto.bankAccountId} does not exist.`);
      }
      const created = await tx.floatReimbursement.create({
        data: {
          docNo,
          docDate: parseDateOnly(dto.docDate),
          fromDate: parseDateOnly(dto.fromDate),
          toDate: parseDateOnly(dto.toDate),
          companyId: scope.companyId,
          branchId: scope.branchId,
          outletId: scope.outletId,
          locationName: dto.locationName?.trim() || null,
          reimbursementType: dto.reimbursementType || 'Petty Cash Advance',
          floatAccountId: resolvedBankAccount ? null : dto.floatAccountId || null,
          bankAccountId: resolvedBankAccount?.id || null,
          floatAccountName: resolvedBankAccount
            ? `${resolvedBankAccount.accountNo} - ${resolvedBankAccount.name}`
            : dto.floatAccountName,
          baseCurrencyCode: baseInfo.code,
          floatAmount: toPrismaDecimal(dto.floatAmount),
          reimburseAmount: toPrismaDecimal(running),
          settledAmount: toPrismaDecimal(dto.settledAmount),
          balanceCashInHand: toPrismaDecimal(dto.balanceCashInHand),
          narration: dto.narration || '',
          status: dto.status === 'Draft' ? 'Draft' : (dto.status || 'Submitted'),
          createdById: user.id,
          createUserId: user.id,
          updateUserId: user.id,
          vouchers: { create: vouchers },
        },
      });

      if (this.changeLogService) {
        await this.changeLogService.logCreate({
          tableName: 'FloatReimbursement',
          recordId: created.id,
          recordCode: created.docNo,
          newValues: created,
          actor: user,
          tx,
        });
      }

      let effectiveFloatReimbStatus = created.status;
      if (created.status !== 'Draft' && created.status !== 'Approved' && typeof this.approvalsService?.initiateApproval === 'function') {
        const approvalRes = await this.approvalsService.initiateApproval({
          entityType: 'float_reimbursement',
          documentKey: 'floatReimbursement',
          entityId: created.id,
          docNo: created.docNo,
          title: `Float Reimbursement: ${created.floatAccountName}`,
          companyId: scope.companyId,
          branchId: scope.branchId,
          outletId: scope.outletId,
          submittedById: user.id,
          amountBase: toNumber(running),
          baseCurrencyCode: baseInfo.code,
          originatorRemarks: dto.narration || undefined,
          tx,
        });
        if (approvalRes?.autoApproved) {
          effectiveFloatReimbStatus = 'Approved';
          if (typeof tx.floatReimbursement?.update === 'function') {
            await tx.floatReimbursement.update({
              where: { id: created.id },
              data: { status: 'Approved', updateUserId: user.id },
            });
          }
        }
      }

      if (effectiveFloatReimbStatus === 'Approved') {
        await this.postFloatReimbursementJournal(created.id, user.id, tx);
      }

      await this.auditService.log({
        entityType: 'float_reimbursement',
        entityId: created.id,
        docNo: created.docNo,
        action: effectiveFloatReimbStatus === 'Approved' ? 'AUTO_APPROVE' : 'CREATE',
        step: `Created Float Reimbursement Claim ${created.docNo} (${baseInfo.code} ${toNumber(running)})`,
        toStatus: effectiveFloatReimbStatus,
        performedById: user.id,
        performedByName: user.fullName,
        tx,
      });

      return created.id;
    });

    const list = await this.listReimbursements(user);
    return list.find((r) => r.id === createdId);
  }

  async updateReimbursement(
    user: AuthenticatedUser,
    id: number,
    dto: UpdateFloatReimbursementDto,
  ) {
    const existing = await this.prisma.floatReimbursement.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`Float Reimbursement #${id} not found.`);
    await assertEntityScope(this.prisma, user, existing);
    if (existing.status !== 'Draft') {
      throw new BadRequestException(
        `Float Reimbursement ${existing.docNo} cannot be modified in status "${existing.status}".`,
      );
    }

    const nextScope =
      dto.companyId !== undefined || dto.branchId !== undefined || dto.outletId !== undefined
        ? await assertEntityScope(this.prisma, user, {
            companyId: dto.companyId ?? existing.companyId,
            branchId: dto.branchId ?? existing.branchId,
            outletId: dto.outletId === undefined ? existing.outletId : dto.outletId,
          })
        : {
            companyId: existing.companyId,
            branchId: existing.branchId,
            outletId: existing.outletId,
          };

    let nextFloatAccountId = existing.floatAccountId;
    let nextBankAccountId = existing.bankAccountId;
    let nextFloatAccountName = dto.floatAccountName?.trim() || existing.floatAccountName;
    let nextFloatAmount =
      dto.floatAmount !== undefined ? toPrismaDecimal(dto.floatAmount) : existing.floatAmount;
    let nextCashInHand =
      dto.balanceCashInHand !== undefined
        ? toPrismaDecimal(dto.balanceCashInHand)
        : existing.balanceCashInHand;

    if (dto.bankAccountId) {
      const bankAcc = await this.prisma.bankAccount.findUnique({
        where: { id: dto.bankAccountId },
      });
      if (!bankAcc) {
        throw new BadRequestException(`Bank Account ID ${dto.bankAccountId} does not exist.`);
      }
      nextBankAccountId = bankAcc.id;
      nextFloatAccountId = null;
      nextFloatAccountName = `${bankAcc.accountNo} - ${bankAcc.name}`;
    } else if (dto.floatAccountId) {
      const floatAcc = await this.prisma.floatAccount.findUnique({
        where: { id: dto.floatAccountId },
      });
      if (!floatAcc) {
        throw new BadRequestException(`Float Account ID ${dto.floatAccountId} does not exist.`);
      }
      nextFloatAccountId = floatAcc.id;
      nextBankAccountId = null;
      nextFloatAccountName = floatAcc.name;
      nextFloatAmount =
        dto.floatAmount !== undefined
          ? toPrismaDecimal(dto.floatAmount)
          : toPrismaDecimal(toNumber(floatAcc.baseLimit) || toNumber(floatAcc.currentBalance));
      nextCashInHand =
        dto.balanceCashInHand !== undefined
          ? toPrismaDecimal(dto.balanceCashInHand)
          : toPrismaDecimal(toNumber(floatAcc.currentBalance));
    }

    await this.prisma.$transaction(async (tx) => {
      const updated = await tx.floatReimbursement.update({
        where: { id },
        data: {
          companyId: nextScope.companyId,
          branchId: nextScope.branchId,
          outletId: nextScope.outletId,
          ...(dto.locationName !== undefined ? { locationName: dto.locationName.trim() || null } : {}),
          ...(dto.reimbursementType !== undefined ? { reimbursementType: dto.reimbursementType } : {}),
          ...(dto.fromDate !== undefined ? { fromDate: parseDateOnly(dto.fromDate) } : {}),
          ...(dto.toDate !== undefined ? { toDate: parseDateOnly(dto.toDate) } : {}),
          floatAccountId: nextFloatAccountId,
          bankAccountId: nextBankAccountId,
          floatAccountName: nextFloatAccountName,
          floatAmount: nextFloatAmount,
          balanceCashInHand: nextCashInHand,
          ...(dto.narration !== undefined ? { narration: dto.narration } : {}),
          updateUserId: user.id,
        },
      });
      if (this.changeLogService) {
        await this.changeLogService.logUpdate({
          tableName: 'FloatReimbursement',
          recordId: id,
          recordCode: existing.docNo,
          oldValues: existing,
          newValues: updated,
          actor: user,
          tx,
        });
      }
    });

    const list = await this.listReimbursements(user);
    return list.find((r) => r.id === id);
  }

  async addReimbursementVoucher(
    user: AuthenticatedUser,
    reimbursementId: number,
    dto: FloatVoucherInputDto,
  ) {
    const existing = await this.prisma.floatReimbursement.findUnique({
      where: { id: reimbursementId },
      include: { vouchers: { orderBy: { id: 'asc' } } },
    });
    if (!existing) throw new NotFoundException(`Float Reimbursement #${reimbursementId} not found.`);
    await assertEntityScope(this.prisma, user, existing);
    if (existing.status !== 'Draft') {
      throw new BadRequestException(
        `Cannot add vouchers to Float Reimbursement ${existing.docNo} in status "${existing.status}".`,
      );
    }
    if (dto.billSubmissionId) {
      if (this.prisma.pettyCashBillSubmission?.findUnique) {
        const bill = await this.prisma.pettyCashBillSubmission.findUnique({
          where: { id: dto.billSubmissionId },
          select: { id: true, docNo: true, status: true },
        });
        if (!bill) {
          throw new BadRequestException(`Bill Submission #${dto.billSubmissionId} does not exist.`);
        }
        if (bill.status !== 'Verified & Settled') {
          throw new BadRequestException(
            `Bill Submission ${bill.docNo} is "${bill.status}". Only "Verified & Settled" bills can be reimbursed.`,
          );
        }
      }
      const duplicateClaim = await this.prisma.floatReimbursementVoucher.findFirst({
        where: {
          billSubmissionId: dto.billSubmissionId,
          reimbursement: { status: { notIn: ['Rejected', 'Cancelled'] } },
        },
        include: { reimbursement: { select: { docNo: true } } },
      });
      if (duplicateClaim) {
        throw new BadRequestException(
          `Bill Submission #${dto.billSubmissionId} is already included in Float Reimbursement ${duplicateClaim.reimbursement?.docNo || duplicateClaim.reimbursementId}.`,
        );
      }
    }

    const prevTotal = existing.vouchers.reduce(
      (sum, v) => sum.plus(toDecimal(v.amount)),
      new Decimal(0),
    );
    const nextTotal = prevTotal.plus(toDecimal(dto.amount));

    await this.prisma.$transaction(async (tx) => {
      await tx.floatReimbursementVoucher.create({
        data: {
          reimbursementId,
          billSubmissionId: dto.billSubmissionId || null,
          requestRef: dto.pcrNo || null,
          voucherNo: dto.voucherNo,
          voucherDate: dto.date || formatIsoDate(new Date())!,
          employeeName: dto.emp,
          expenseCategoryName: dto.expense,
          remark: dto.remark || '',
          amount: toPrismaDecimal(dto.amount),
          runningTotal: toPrismaDecimal(nextTotal),
          createUserId: user.id,
          updateUserId: user.id,
        },
      });
      const updated = await tx.floatReimbursement.update({
        where: { id: reimbursementId },
        data: { reimburseAmount: toPrismaDecimal(nextTotal), updateUserId: user.id },
      });
      if (this.changeLogService) {
        await this.changeLogService.logUpdate({
          tableName: 'FloatReimbursement',
          recordId: reimbursementId,
          recordCode: existing.docNo,
          oldValues: existing,
          newValues: updated,
          actor: user,
          tx,
        });
      }
    });

    const list = await this.listReimbursements(user);
    return list.find((r) => r.id === reimbursementId);
  }

  async removeReimbursementVoucher(
    user: AuthenticatedUser,
    reimbursementId: number,
    voucherId: number,
  ) {
    const existing = await this.prisma.floatReimbursement.findUnique({
      where: { id: reimbursementId },
      include: { vouchers: { orderBy: { id: 'asc' } } },
    });
    if (!existing) throw new NotFoundException(`Float Reimbursement #${reimbursementId} not found.`);
    await assertEntityScope(this.prisma, user, existing);
    if (existing.status !== 'Draft') {
      throw new BadRequestException(
        `Cannot remove vouchers from Float Reimbursement ${existing.docNo} in status "${existing.status}".`,
      );
    }
    const targetVoucher = existing.vouchers.find((v) => v.id === voucherId);
    if (!targetVoucher) {
      throw new NotFoundException(
        `Voucher #${voucherId} not found on Float Reimbursement ${existing.docNo}.`,
      );
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.floatReimbursementVoucher.delete({ where: { id: voucherId } });
      const remaining = existing.vouchers.filter((v) => v.id !== voucherId);
      let running = new Decimal(0);
      for (const v of remaining) {
        running = running.plus(toDecimal(v.amount));
        await tx.floatReimbursementVoucher.update({
          where: { id: v.id },
          data: { runningTotal: toPrismaDecimal(running), updateUserId: user.id },
        });
      }
      const updated = await tx.floatReimbursement.update({
        where: { id: reimbursementId },
        data: { reimburseAmount: toPrismaDecimal(running), updateUserId: user.id },
      });
      if (this.changeLogService) {
        await this.changeLogService.logUpdate({
          tableName: 'FloatReimbursement',
          recordId: reimbursementId,
          recordCode: existing.docNo,
          oldValues: existing,
          newValues: updated,
          actor: user,
          tx,
        });
      }
    });

    const list = await this.listReimbursements(user);
    return list.find((r) => r.id === reimbursementId);
  }

  async submitReimbursement(user: AuthenticatedUser, id: number) {
    const existing = await this.prisma.floatReimbursement.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`Float Reimbursement #${id} not found.`);
    await assertEntityScope(this.prisma, user, existing);
    if (existing.status !== 'Draft') {
      throw new BadRequestException(
        `Float Reimbursement ${existing.docNo} cannot be submitted in status "${existing.status}".`,
      );
    }

    await this.prisma.$transaction(async (tx) => {
      const next = await tx.floatReimbursement.update({
        where: { id },
        data: { status: 'Submitted for Treasury Clearing', updateUserId: user.id },
      });
      let effectiveReimbStatus = 'Submitted for Treasury Clearing';
      let reimbStep = `Submitted Float Reimbursement ${existing.docNo} for Treasury Clearing`;
      if (typeof this.approvalsService?.initiateApproval === 'function') {
        const baseInfo = await this.fxResolver.getSystemBaseCurrency();
        const approvalRes = await this.approvalsService.initiateApproval({
          entityType: 'float_reimbursement',
          documentKey: 'floatReimbursement',
          entityId: id,
          docNo: existing.docNo,
          title: `Float Reimbursement: ${existing.floatAccountName}`,
          companyId: existing.companyId,
          branchId: existing.branchId,
          outletId: existing.outletId,
          submittedById: user.id,
          amountBase: toNumber(existing.reimburseAmount),
          baseCurrencyCode: existing.baseCurrencyCode || baseInfo.code,
          tx,
        });
        if (approvalRes?.autoApproved) {
          effectiveReimbStatus = 'Approved';
          reimbStep = `Float Reimbursement ${existing.docNo} — ${approvalRes.triggerSummary}`;
          await tx.floatReimbursement.update({
            where: { id },
            data: { status: 'Approved', updateUserId: user.id },
          });
          await this.postFloatReimbursementJournal(id, user.id, tx);
        }
      }
      if (this.changeLogService) {
        await this.changeLogService.logAction({
          action: 'STATUS_CHANGE',
          tableName: 'FloatReimbursement',
          recordId: id,
          recordCode: existing.docNo,
          oldValues: existing,
          newValues: { ...next, status: effectiveReimbStatus },
          description: reimbStep,
          actor: user,
          tx,
        });
      }
      await this.auditService.log({
        entityType: 'float_reimbursement',
        entityId: id,
        docNo: existing.docNo,
        action: effectiveReimbStatus === 'Approved' ? 'AUTO_APPROVE' : 'SUBMIT',
        step: reimbStep,
        fromStatus: existing.status,
        toStatus: effectiveReimbStatus,
        performedById: user.id,
        performedByName: user.fullName,
        tx,
      });
    });

    const list = await this.listReimbursements(user);
    return list.find((r) => r.id === id);
  }

  // ============================================================================
  // FLOAT OVERVIEW HEADER SUMMARY (Bill Submission & Float Reimbursement)
  // ============================================================================

  async getFloatOverview(
    user: AuthenticatedUser,
    query?: { companyId?: number; outletId?: string },
  ) {
    const scope = await getEffectiveScope(this.prisma, user);
    const advWhere: Prisma.PettyCashAdvanceWhereInput = {};
    applyEntityScopeToWhere(
      advWhere as Record<string, unknown>,
      scope,
      { companyId: query?.companyId, outletId: query?.outletId },
      { includeBranch: true, includeOutlet: true, allowNullOutlet: true },
    );

    const reimbWhere: Prisma.FloatReimbursementWhereInput = {};
    applyEntityScopeToWhere(
      reimbWhere as Record<string, unknown>,
      scope,
      { companyId: query?.companyId, outletId: query?.outletId },
      { includeBranch: true, includeOutlet: true, allowNullOutlet: true },
    );

    const billWhere: Prisma.PettyCashBillSubmissionWhereInput = {};
    applyEntityScopeToWhere(
      billWhere as Record<string, unknown>,
      scope,
      { companyId: query?.companyId, outletId: query?.outletId },
      { includeBranch: true, includeOutlet: true, allowNullOutlet: true },
    );

    const floats = await this.prisma.floatAccount.findMany({
      where: {
        isActive: true,
        ...(query?.outletId && query.outletId !== 'all' ? { outletId: Number(query.outletId) } : {}),
      },
      include: { currency: { select: { code: true } } },
      orderBy: { id: 'asc' },
    });
    const advAgg = await this.prisma.pettyCashAdvance.aggregate({
      where: advWhere,
      _sum: { settledAmount: true },
    });
    const reimbAgg = await this.prisma.floatReimbursement.aggregate({
      where: { ...reimbWhere, status: { notIn: ['Cleared', 'Completed'] } },
      _sum: { reimburseAmount: true },
    });
    const verifiedBillsAgg = await this.prisma.pettyCashBillSubmission.aggregate({
      where: { ...billWhere, status: 'Verified & Settled' },
      _sum: { totalBillAmount: true },
    });

    const mvrFloats = floats.filter((f) => f.currency?.code === 'MVR');
    const activeFloats = mvrFloats.length > 0 ? mvrFloats : floats;
    const primaryFloat =
      activeFloats.find((f) => toNumber(f.baseLimit) > 0 || toNumber(f.currentBalance) > 0) ||
      activeFloats[0];

    const floatAmount = activeFloats.reduce((s, f) => s + toNumber(f.baseLimit), 0);
    const cashInHand = activeFloats.reduce((s, f) => s + toNumber(f.currentBalance), 0);
    const settledAdvances = toNumber(advAgg._sum.settledAmount);
    const reimbFromClaims = toNumber(reimbAgg._sum.reimburseAmount);
    const verifiedBillsTotal = toNumber(verifiedBillsAgg._sum.totalBillAmount);
    const reimbursementClaim = reimbFromClaims > 0 ? reimbFromClaims : verifiedBillsTotal;

    return {
      currency: primaryFloat?.currency?.code || 'MVR',
      floatAccountName: primaryFloat?.name || 'Petty Cash Float (MVR)',
      floatAmount: toNumber(floatAmount),
      reimbursementClaim: toNumber(reimbursementClaim),
      settledAdvances: toNumber(settledAdvances),
      cashInHand: toNumber(cashInHand),
    };
  }

  // ============================================================================
  // STEP 6: DYNAMIC SERVER-COMPUTED IOU AGING MATRIX
  // ============================================================================

  async getIouAging(
    user?: AuthenticatedUser,
    query?: { companyId?: number; outletId?: string },
  ) {
    let where: Prisma.PettyCashIOUWhereInput | undefined = undefined;
    if (user) {
      const scope = await getEffectiveScope(this.prisma, user);
      const advWhere: Prisma.PettyCashAdvanceWhereInput = {};
      applyEntityScopeToWhere(
        advWhere as Record<string, unknown>,
        scope,
        { companyId: query?.companyId, outletId: query?.outletId },
        { includeBranch: true, includeOutlet: true, allowNullOutlet: true },
      );
      if (Object.keys(advWhere).length > 0) {
        where = {
          OR: [
            { advance: advWhere },
            ...(scope.unrestricted && !query?.companyId && (!query?.outletId || query.outletId === 'all')
              ? [{ advanceId: null }]
              : []),
          ],
        };
      }
    }

    const [ious, baseInfo] = await Promise.all([
      this.prisma.pettyCashIOU.findMany({ where, orderBy: { docDate: 'asc' } }),
      this.fxResolver.getSystemBaseCurrency(),
    ]);

    const todayMs = Date.now();
    return ious.map((iou) => {
      const adv = toDecimal(iou.advAmount);
      const settled = toDecimal(iou.settledAmount);
      const ret = toDecimal(iou.returnAmount);
      const pending = Decimal.max(0, adv.minus(settled).minus(ret));
      const ageDays = Math.max(
        0,
        Math.floor((todayMs - iou.docDate.getTime()) / (1000 * 60 * 60 * 24)),
      );
      const pendingNum = toNumber(pending);

      // Place strictly the open pending balance into the single matching bucket
      const bucket0_30 = pendingNum > 0 && ageDays <= 30 ? pendingNum : 0;
      const bucket30_60 = pendingNum > 0 && ageDays > 30 && ageDays <= 60 ? pendingNum : 0;
      const bucket60_90 = pendingNum > 0 && ageDays > 60 && ageDays <= 90 ? pendingNum : 0;
      const bucket90_120 = pendingNum > 0 && ageDays > 90 && ageDays <= 120 ? pendingNum : 0;
      const bucket120Plus = pendingNum > 0 && ageDays > 120 ? pendingNum : 0;

      const agingBucket =
        pendingNum === 0
          ? 'Settled'
          : ageDays <= 15
            ? '0-15 Days'
            : ageDays <= 30
              ? '16-30 Days'
              : ageDays <= 60
                ? '31-60 Days'
                : '>60 Days Overdue';

      return {
        id: iou.id,
        docId: iou.docId,
        docDate: formatIsoDate(iou.docDate),
        name: iou.employeeName,
        employeeId: iou.employeeNo,
        department: iou.departmentName || 'Operations',
        purpose: iou.purpose || '',
        baseCurrency: iou.baseCurrencyCode || baseInfo.code,
        advAmount: toNumber(adv),
        settledAmount: toNumber(settled),
        settledVfApproved: iou.settledVfApproved,
        returnAmount: toNumber(ret),
        pending: pendingNum,
        ageDays,
        agingBucket,
        bucket0_30,
        bucket30_60,
        bucket60_90,
        bucket90_120,
        bucket120Plus,
        status: pendingNum === 0 ? 'Fully Closed' : iou.status,
      };
    });
  }
}
