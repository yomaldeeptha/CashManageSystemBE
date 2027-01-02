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
import { NotificationsService } from '../notifications/notifications.service';
import {
  GL_MAPPING_KEYS,
  GlAccountingService,
  GlPostingLineInput,
} from '../common/services/gl-accounting.service';
import {
  finalizeAndPostApprovedPayoutReimbursementGl,
  postApprovedCashDepositGl,
  postApprovedCashierPaymentGl,
  postApprovedCashierSettlementGl,
  postApprovedMainCashReceiptGl,
  postApprovedMainCashierPaymentGl,
  postApprovedMainCashierSettlementGl,
  postApprovedOutletBankDepositGl,
  postApprovedPettyCashAdvanceGl,
  postApprovedPettyCashReturnGl,
} from '../common/services/document-gl-posting.helper';
import { AuthenticatedUser } from '../common/interfaces/authenticated-user.interface';
import { applyEntityScopeToWhere, getEffectiveScope, isUnrestrictedAdmin } from '../common/utils/scope.util';
import {
  approvalTemplatesCache,
  invalidateApprovalTemplatesCache,
} from '../common/utils/app-cache.util';
import { formatIsoDate, parseDateOnly, roundMoney, toDecimal, toNumber, toPrismaDecimal } from '../common/utils/decimal.util';
import { mapInstanceStatusToCanonical } from './approval-status.util';
import {
  ApprovalDecisionDto,
  BatchApprovalDecisionDto,
  SaveApprovalStageDto,
  SaveApprovalTemplateDto,
  SimulateApprovalDto,
} from './dto/approvals.dto';
import {
  ALL_GOVERNED_DOC_KEYS,
  getMatchingDocumentKeys,
  resolveGovernedLabel,
} from './approval-catalog';

export { ALL_GOVERNED_DOC_KEYS };

export type ApprovalEntityType =
  | 'cash_deposit'
  | 'cashier_payment'
  | 'main_cashier_payment'
  | 'cashier_settlement'
  | 'main_cashier_settlement'
  | 'main_cash_collection'
  | 'payout_reimbursement'
  | 'outlet_bank_deposit'
  | 'bank_reconciliation'
  | 'petty_cash_request'
  | 'petty_cash_advance_payment'
  | 'petty_cash_bill'
  | 'petty_cash_return'
  | 'float_reimbursement'
  | 'sales_day_end'
  | 'sales_reconciliation'
  | 'manual_journal'
  | `master_data:${string}`;

export interface InitiateApprovalParams {
  entityType: ApprovalEntityType;
  documentKey: string;
  entityId: number;
  docNo: string;
  title: string;
  companyId: number;
  branchId?: number | null;
  outletId?: number | null;
  submittedById: number;
  amountBase: number;
  baseCurrencyCode: string;
  varianceBase?: number;
  department?: string;
  currency?: string;
  iouAgeDays?: number;
  originatorRemarks?: string;
  isUpdate?: boolean;
  isResubmission?: boolean;
  forceApproval?: boolean;
  tx?: Prisma.TransactionClient;
}

export interface InitiateApprovalResult {
  triggered: boolean;
  autoApproved: boolean;
  instance: {
    id: number;
    docNo: string;
    status: string;
    currentStageOrder: number;
    totalStages: number;
    templateId: number | null;
    triggerSummary: string | null;
  } | null;
  templateName: string | null;
  totalStages: number;
  triggerSummary: string;
}

const ENTITY_TO_GROUP: Record<string, { itemType: string; label: string }> = {
  cash_deposit: { itemType: 'deposit', label: 'Outlet Cash Collection' },
  cashier_payment: { itemType: 'cashier_transfer', label: 'Cashier Payment Voucher' },
  main_cash_collection: { itemType: 'cashier_transfer', label: 'Main Cash Collection Receipt' },
  main_cashier_payment: { itemType: 'cashier_transfer', label: 'Main Cashier Payment' },
  cashier_settlement: { itemType: 'cashier_transfer', label: 'Cashier Settlement Handover' },
  main_cashier_settlement: { itemType: 'cashier_transfer', label: 'Main Cashier Bank Settlement' },
  payout_reimbursement: { itemType: 'cashier_transfer', label: 'Payout Reimbursement' },
  outlet_bank_deposit: { itemType: 'bank_deposit', label: 'Outlet Bank Deposit Batch' },
  bank_reconciliation: { itemType: 'bank_deposit', label: 'Bank Reconciliation Control' },
  petty_cash_request: { itemType: 'petty', label: 'Petty Cash Request' },
  petty_cash_advance_payment: { itemType: 'petty', label: 'Petty Cash Advance Payment' },
  petty_cash_bill: { itemType: 'petty_bill', label: 'Petty Cash Bill Submission' },
  petty_cash_return: { itemType: 'petty', label: 'Petty Cash Return Amount' },
  float_reimbursement: { itemType: 'bank_deposit', label: 'Float Reimbursement Claim' },
  sales_day_end: { itemType: 'recon', label: 'Daily Sales Day-End Summary' },
  sales_reconciliation: { itemType: 'recon', label: 'Sales Day-End Reconciliation' },
  manual_journal: { itemType: 'accounting', label: 'Manual Journal Entry' },
};

@Injectable()
export class ApprovalsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    private readonly notificationsService: NotificationsService,
    @Optional() private readonly changeLogService?: ChangeLogService,
    @Optional() private readonly glAccounting?: GlAccountingService,
  ) {}

  // ==========================================================================
  // SAP B1 TEMPLATE METADATA HELPERS (Zero-Migration Storage on governedDocuments)
  // ==========================================================================

  private parseTemplateMeta(
    governedDocuments: string[] = [],
    terms: Array<{ id?: number; field: string; operator: string; value: string; description?: string | null }> = [],
  ) {
    const cleanDocKeys = governedDocuments.filter((k) => !k.startsWith('__'));
    const modeTag = governedDocuments.find((k) => k.startsWith('__mode:'));
    const logicTag = governedDocuments.find((k) => k.startsWith('__logic:'));
    const updateTag = governedDocuments.find((k) => k.startsWith('__onUpdate:'));

    const termMode: 'always' | 'conditional' =
      modeTag === '__mode:always'
        ? 'always'
        : modeTag === '__mode:conditional'
          ? 'conditional'
          : terms.length > 0
            ? 'conditional'
            : 'always';

    const termLogic: 'AND' | 'OR' = logicTag === '__logic:OR' ? 'OR' : 'AND';
    const triggerOnUpdate = updateTag === '__onUpdate:true';

    return { cleanDocKeys, termMode, termLogic, triggerOnUpdate };
  }

  private encodeGovernedDocuments(
    documents: Record<string, boolean>,
    meta: { termMode: 'always' | 'conditional'; termLogic: 'AND' | 'OR'; triggerOnUpdate: boolean },
  ): string[] {
    const docKeys = Object.entries(documents || {})
      .filter(([key, enabled]) => Boolean(enabled) && !key.startsWith('__'))
      .map(([key]) => key);

    return [
      ...docKeys,
      `__mode:${meta.termMode}`,
      `__logic:${meta.termLogic}`,
      `__onUpdate:${meta.triggerOnUpdate ? 'true' : 'false'}`,
    ];
  }

  // ==========================================================================
  // 1. SAP B1 APPROVAL STAGES (OWST / WST1)
  // ==========================================================================

  async listStages() {
    const stages = await this.prisma.approvalStage.findMany({
      include: {
        approvers: {
          include: { user: { select: { id: true, empNo: true, fullName: true, designation: true } } },
        },
        _count: { select: { templateStages: true } },
      },
      orderBy: { id: 'asc' },
    });

    return stages.map((s) => ({
      approvalStageId: s.id,
      id: s.id,
      code: s.code,
      name: s.name,
      noOfApproval: s.noOfApproval,
      noOfReject: s.noOfReject,
      description: s.description || '',
      linkedTemplatesCount: s._count?.templateStages ?? 0,
      users: s.approvers.map((a) => ({
        userId: a.userId,
        code: a.user.empNo || `USR-${a.userId}`,
        name: a.user.fullName,
        designation: a.user.designation || '',
        maxLimit: toNumber(a.maxLimitBase),
      })),
    }));
  }

  async saveStage(actor: AuthenticatedUser, dto: SaveApprovalStageDto, id?: number) {
    if (!dto.users || dto.users.length === 0) {
      throw new BadRequestException('At least one authorized approver must be assigned to the stage.');
    }
    const uniqueUsers = Array.from(
      new Map(dto.users.map((u) => [Number(u.userId), u])).values(),
    );
    if (dto.noOfApproval > uniqueUsers.length) {
      throw new BadRequestException(
        `No. of Approvals Required (${dto.noOfApproval}) cannot exceed the number of assigned authorizers (${uniqueUsers.length}).`,
      );
    }
    if (dto.noOfReject > uniqueUsers.length) {
      throw new BadRequestException(
        `No. of Rejections Required (${dto.noOfReject}) cannot exceed the number of assigned authorizers (${uniqueUsers.length}).`,
      );
    }

    const stage = await this.prisma.$transaction(async (tx) => {
      const existing = id
        ? await tx.approvalStage.findUnique({ where: { id }, include: { approvers: true } })
        : null;
      const saved = id
        ? await tx.approvalStage.update({
            where: { id },
            data: {
              code: dto.code.trim().toUpperCase(),
              name: dto.name.trim(),
              noOfApproval: dto.noOfApproval,
              noOfReject: dto.noOfReject,
              description: dto.description || '',
              updateUserId: actor.id,
            },
          })
        : await tx.approvalStage.create({
            data: {
              code: dto.code.trim().toUpperCase(),
              name: dto.name.trim(),
              noOfApproval: dto.noOfApproval,
              noOfReject: dto.noOfReject,
              description: dto.description || '',
              createUserId: actor.id,
              updateUserId: actor.id,
            },
          });

      await tx.approvalStageApprover.deleteMany({ where: { stageId: saved.id } });
      await tx.approvalStageApprover.createMany({
        data: uniqueUsers.map((u) => ({
          stageId: saved.id,
          userId: u.userId,
          maxLimitBase: toPrismaDecimal(u.maxLimit),
          createUserId: actor.id,
          updateUserId: actor.id,
        })),
        skipDuplicates: true,
      });

      if (this.changeLogService) {
        if (existing) {
          await this.changeLogService.logUpdate({
            tableName: 'ApprovalStage',
            recordId: saved.id,
            recordCode: saved.code,
            oldValues: existing,
            newValues: { ...saved, approvers: uniqueUsers },
            actor,
            tx,
          });
        } else {
          await this.changeLogService.logCreate({
            tableName: 'ApprovalStage',
            recordId: saved.id,
            recordCode: saved.code,
            newValues: { ...saved, approvers: uniqueUsers },
            actor,
            tx,
          });
        }
      }

      await this.auditService.log({
        entityType: 'approval_stage',
        entityId: saved.id,
        docNo: saved.code,
        action: id ? 'UPDATE' : 'CREATE',
        step: `${id ? 'Updated' : 'Created'} approval stage ${saved.name} (Approvals: ${saved.noOfApproval}, Rejects: ${saved.noOfReject})`,
        performedById: actor.id,
        performedByName: actor.fullName,
        tx,
      });

      return saved;
    });

    invalidateApprovalTemplatesCache();
    const all = await this.listStages();
    return all.find((s) => s.id === stage.id);
  }

  async deleteStage(actor: AuthenticatedUser, id: number) {
    await this.prisma.$transaction(async (tx) => {
      const existing = await tx.approvalStage.findUnique({
        where: { id },
        include: { approvers: true },
      });
      if (!existing) throw new NotFoundException(`Approval stage #${id} not found.`);

      const linkedCount = await tx.approvalTemplateStage.count({ where: { stageId: id } });
      if (linkedCount > 0) {
        throw new BadRequestException(
          `Cannot delete Approval Stage "${existing.name}" because it is linked to ${linkedCount} Approval Template(s). Unlink it first.`,
        );
      }

      await tx.approvalStage.delete({ where: { id } });
      if (this.changeLogService) {
        await this.changeLogService.logDelete({
          tableName: 'ApprovalStage',
          recordId: id,
          recordCode: existing.code,
          oldValues: existing,
          actor,
          tx,
        });
      }
      await this.auditService.log({
        entityType: 'approval_stage',
        entityId: id,
        docNo: existing.code,
        action: 'DELETE',
        step: `Deleted approval stage ${existing.name}`,
        performedById: actor.id,
        performedByName: actor.fullName,
        tx,
      });
    });
    invalidateApprovalTemplatesCache();
    return { deleted: true, id };
  }

  // ==========================================================================
  // 2. SAP B1 APPROVAL TEMPLATES (OWTM / WTM1–WTM4)
  // ==========================================================================

  async listTemplates() {
    const templates = await this.prisma.approvalTemplate.findMany({
      include: {
        stages: {
          include: {
            stage: {
              include: { _count: { select: { approvers: true } } },
            },
          },
          orderBy: { stageOrder: 'asc' },
        },
        originators: { include: { user: { include: { role: true } } } },
        terms: { orderBy: { id: 'asc' } },
      },
      orderBy: { id: 'asc' },
    });

    return templates.map((t) => {
      const meta = this.parseTemplateMeta(t.governedDocuments, t.terms);
      const docMap: Record<string, boolean> = {};
      for (const key of ALL_GOVERNED_DOC_KEYS) {
        docMap[key] = meta.cleanDocKeys.includes(key);
      }
      for (const key of meta.cleanDocKeys) {
        docMap[key] = true;
      }
      return {
        approvalTemplateId: t.id,
        id: t.id,
        code: t.code,
        name: t.name,
        description: t.description || '',
        status: t.isActive ? 1 : 0,
        isActive: t.isActive,
        termMode: meta.termMode,
        termLogic: meta.termLogic,
        triggerOnUpdate: meta.triggerOnUpdate,
        documents: docMap,
        stages: t.stages.map((st) => ({
          stageId: st.stageId,
          stageCode: st.stage.code,
          stageName: st.stage.name,
          noOfApproval: st.stage.noOfApproval,
          noOfReject: st.stage.noOfReject,
          approversCount: st.stage._count?.approvers ?? 0,
          order: st.stageOrder,
        })),
        originators: t.originators.map((o) => ({
          userId: o.userId,
          name: o.user.fullName,
          role: o.user.role.name,
        })),
        terms: t.terms.map((tm) => ({
          id: tm.id,
          field: tm.field,
          operator: tm.operator,
          value: tm.value,
          description: tm.description || '',
        })),
      };
    });
  }

  async saveTemplate(actor: AuthenticatedUser, dto: SaveApprovalTemplateDto, id?: number) {
    if (!dto.stages || dto.stages.length === 0) {
      throw new BadRequestException('At least one approval stage must be linked to the template.');
    }

    const activeDocCount = Object.entries(dto.documents || {}).filter(
      ([k, v]) => !k.startsWith('__') && Boolean(v),
    ).length;
    if (activeDocCount === 0) {
      throw new BadRequestException('Select at least one Governed Document for this Approval Template.');
    }

    const termsInput = dto.terms || [];
    const termMode: 'always' | 'conditional' =
      dto.termMode ?? (termsInput.length > 0 ? 'conditional' : 'always');
    const termLogic: 'AND' | 'OR' = dto.termLogic === 'OR' ? 'OR' : 'AND';
    const triggerOnUpdate = Boolean(dto.triggerOnUpdate);

    if (termMode === 'conditional' && termsInput.length === 0) {
      throw new BadRequestException(
        'At least one Term condition is required when Terms Mode is set to "When the Following Applies". Switch to "Always" for unconditional approval.',
      );
    }

    const governedDocuments = this.encodeGovernedDocuments(dto.documents || {}, {
      termMode,
      termLogic,
      triggerOnUpdate,
    });

    const template = await this.prisma.$transaction(async (tx) => {
      const existing = id
        ? await tx.approvalTemplate.findUnique({
            where: { id },
            include: { stages: true, originators: true, terms: true },
          })
        : null;
      const nextIsActive =
        dto.isActive !== undefined
          ? dto.isActive
          : dto.status !== undefined
            ? dto.status === 1
            : existing?.isActive ?? true;

      const saved = id
        ? await tx.approvalTemplate.update({
            where: { id },
            data: {
              code: dto.code.trim().toUpperCase(),
              name: dto.name.trim(),
              description: dto.description || '',
              governedDocuments,
              isActive: nextIsActive,
              updateUserId: actor.id,
            },
          })
        : await tx.approvalTemplate.create({
            data: {
              code: dto.code.trim().toUpperCase(),
              name: dto.name.trim(),
              description: dto.description || '',
              governedDocuments,
              isActive: nextIsActive,
              createUserId: actor.id,
              updateUserId: actor.id,
            },
          });

      await tx.approvalTemplateStage.deleteMany({ where: { templateId: saved.id } });
      await tx.approvalTemplateStage.createMany({
        data: dto.stages.map((st, idx) => ({
          templateId: saved.id,
          stageId: st.stageId,
          stageOrder: idx + 1,
          createUserId: actor.id,
          updateUserId: actor.id,
        })),
      });

      await tx.approvalTemplateOriginator.deleteMany({ where: { templateId: saved.id } });
      if (dto.originators && dto.originators.length > 0) {
        await tx.approvalTemplateOriginator.createMany({
          data: dto.originators.map((o) => ({
            templateId: saved.id,
            userId: o.userId,
            createUserId: actor.id,
            updateUserId: actor.id,
          })),
          skipDuplicates: true,
        });
      }

      await tx.approvalTemplateTerm.deleteMany({ where: { templateId: saved.id } });
      if (termsInput.length > 0) {
        await tx.approvalTemplateTerm.createMany({
          data: termsInput.map((tm) => ({
            templateId: saved.id,
            field: tm.field,
            operator: tm.operator,
            value: tm.value,
            description: tm.description || '',
            createUserId: actor.id,
            updateUserId: actor.id,
          })),
        });
      }

      if (this.changeLogService) {
        if (existing) {
          await this.changeLogService.logUpdate({
            tableName: 'ApprovalTemplate',
            recordId: saved.id,
            recordCode: saved.code,
            oldValues: existing,
            newValues: { ...saved, termMode, termLogic, triggerOnUpdate, stages: dto.stages, originators: dto.originators, terms: termsInput },
            actor,
            tx,
          });
        } else {
          await this.changeLogService.logCreate({
            tableName: 'ApprovalTemplate',
            recordId: saved.id,
            recordCode: saved.code,
            newValues: { ...saved, termMode, termLogic, triggerOnUpdate, stages: dto.stages, originators: dto.originators, terms: termsInput },
            actor,
            tx,
          });
        }
      }

      await this.auditService.log({
        entityType: 'approval_template',
        entityId: saved.id,
        docNo: saved.code,
        action: id ? 'UPDATE' : 'CREATE',
        step: `${id ? 'Updated' : 'Created'} approval template ${saved.name} (${termMode}/${termLogic}, onUpdate=${triggerOnUpdate})`,
        performedById: actor.id,
        performedByName: actor.fullName,
        tx,
      });

      return saved;
    });

    invalidateApprovalTemplatesCache();
    const all = await this.listTemplates();
    return all.find((t) => t.id === template.id);
  }

  async deleteTemplate(actor: AuthenticatedUser, id: number) {
    await this.prisma.$transaction(async (tx) => {
      const existing = await tx.approvalTemplate.findUnique({ where: { id } });
      if (!existing) throw new NotFoundException(`Approval template #${id} not found.`);
      const activeInstances = await tx.approvalInstance.count({
        where: { templateId: id, status: { in: ['Pending', 'In Review'] } },
      });
      if (activeInstances > 0) {
        throw new BadRequestException(
          `Cannot delete approval template "${existing.name}" because ${activeInstances} pending approval request(s) currently depend on it.`,
        );
      }
      await tx.approvalTemplate.delete({ where: { id } });
      if (this.changeLogService) {
        await this.changeLogService.logDelete({
          tableName: 'ApprovalTemplate',
          recordId: id,
          recordCode: existing.code,
          oldValues: existing,
          actor,
          tx,
        });
      }
      await this.auditService.log({
        entityType: 'approval_template',
        entityId: id,
        docNo: existing.code,
        action: 'DELETE',
        step: `Deleted approval template ${existing.name}`,
        performedById: actor.id,
        performedByName: actor.fullName,
        tx,
      });
    });
    invalidateApprovalTemplatesCache();
    return { deleted: true, id };
  }

  // ==========================================================================
  // 3. SAP B1 RULE EVALUATION ENGINE & WORKFLOW SIMULATOR
  // ==========================================================================

  private evaluateTermCondition(
    term: { field: string; operator: string; value: string },
    context: {
      amountBase: number;
      varianceBase: number;
      department?: string;
      currency?: string;
      iouAgeDays?: number;
    },
  ): boolean {
    const fieldLower = (term.field || '').toLowerCase();
    const rawTarget = String(term.value ?? '').trim();

    // Text / Categorical conditions (Department, Currency)
    if (fieldLower.includes('department') || fieldLower.includes('currency')) {
      const actualStr = fieldLower.includes('department')
        ? String(context.department || '').trim().toLowerCase()
        : String(context.currency || '').trim().toLowerCase();
      const targetStr = rawTarget.toLowerCase();
      switch (term.operator) {
        case '==':
          return actualStr === targetStr;
        case '!=':
          return actualStr !== targetStr;
        case 'contains':
          return actualStr.includes(targetStr);
        default:
          return actualStr === targetStr;
      }
    }

    // Numeric conditions (Total Base Amount, Request Amount, Variance Diff, IOU Age Days)
    const numVal = Number(rawTarget);
    if (Number.isNaN(numVal)) return true;

    let actual = Number(context.amountBase) || 0;
    if (
      fieldLower.includes('variance') ||
      fieldLower.includes('shortage') ||
      fieldLower.includes('diff')
    ) {
      actual = Math.abs(Number(context.varianceBase) || 0);
    } else if (fieldLower.includes('age') || fieldLower.includes('days')) {
      actual = Number(context.iouAgeDays) || 0;
    }

    switch (term.operator) {
      case '>=':
        return actual >= numVal;
      case '>':
        return actual > numVal;
      case '<=':
        return actual <= numVal;
      case '<':
        return actual < numVal;
      case '==':
        return Math.abs(actual - numVal) < 0.0001;
      case '!=':
        return Math.abs(actual - numVal) >= 0.0001;
      default:
        return true;
    }
  }

  private evaluateSingleTemplate(
    tpl: {
      id: number;
      code: string;
      name: string;
      isActive: boolean;
      governedDocuments: string[];
      stages: Array<{
        stageId: number;
        stageOrder: number;
        stage?: {
          id: number;
          code: string;
          name: string;
          noOfApproval: number;
          noOfReject: number;
          approvers?: Array<{ userId: number; maxLimitBase?: Prisma.Decimal; user?: { fullName: string } }>;
        };
      }>;
      originators: Array<{ userId: number }>;
      terms: Array<{ field: string; operator: string; value: string; description: string | null }>;
    },
    ctx: {
      documentKey: string;
      submittedById: number;
      amountBase: number;
      varianceBase: number;
      department?: string;
      currency?: string;
      iouAgeDays?: number;
      isUpdate?: boolean;
      isResubmission?: boolean;
    },
  ) {
    const meta = this.parseTemplateMeta(tpl.governedDocuments, tpl.terms);

    if (!tpl.isActive) {
      return { matched: false, reason: 'Template is Inactive', meta, matchedTerms: [] as typeof tpl.terms };
    }
    const matchingDocKeys = getMatchingDocumentKeys(ctx.documentKey);
    if (!matchingDocKeys.some((k) => meta.cleanDocKeys.includes(k))) {
      return { matched: false, reason: `Document "${ctx.documentKey}" is not governed by this template`, meta, matchedTerms: [] as typeof tpl.terms };
    }
    if (tpl.stages.length === 0) {
      return { matched: false, reason: 'Template has no approval stages assigned', meta, matchedTerms: [] as typeof tpl.terms };
    }

    // SAP B1 Tab 1: Originators (empty = applies to all originators)
    if (tpl.originators.length > 0 && !tpl.originators.some((o) => o.userId === ctx.submittedById)) {
      return {
        matched: false,
        reason: 'Originator is not listed in this template’s Originators tab',
        meta,
        matchedTerms: [] as typeof tpl.terms,
      };
    }

    // SAP B1 Update Policy: "Active When Updating Documents"
    if (ctx.isUpdate && !ctx.isResubmission && !meta.triggerOnUpdate) {
      return {
        matched: false,
        reason: 'Template is not configured as "Active When Updating Documents"',
        meta,
        matchedTerms: [] as typeof tpl.terms,
      };
    }

    // SAP B1 Tab 4: Terms ("Always" vs "When the Following Applies")
    if (meta.termMode === 'always' || tpl.terms.length === 0) {
      return {
        matched: true,
        reason: 'Terms Mode: Always (Unconditional Approval)',
        meta,
        matchedTerms: [] as typeof tpl.terms,
      };
    }

    const evals = tpl.terms.map((tm) => ({
      term: tm,
      passed: this.evaluateTermCondition(tm, {
        amountBase: ctx.amountBase,
        varianceBase: ctx.varianceBase,
        department: ctx.department,
        currency: ctx.currency,
        iouAgeDays: ctx.iouAgeDays,
      }),
    }));

    const passedTerms = evals.filter((e) => e.passed).map((e) => e.term);
    const failedTerms = evals.filter((e) => !e.passed).map((e) => e.term);
    const overallMatch =
      meta.termLogic === 'OR'
        ? evals.some((e) => e.passed)
        : evals.every((e) => e.passed);

    if (!overallMatch) {
      const failedSummary = failedTerms
        .map((t) => `${t.field} ${t.operator} ${t.value}`)
        .join(` ${meta.termLogic} `);
      return {
        matched: false,
        reason: `Terms not met (${meta.termLogic}): ${failedSummary}`,
        meta,
        matchedTerms: passedTerms,
      };
    }

    const matchedSummary = passedTerms
      .map((t) => t.description || `${t.field} ${t.operator} ${t.value}`)
      .join(` ${meta.termLogic} `);

    return {
      matched: true,
      reason: `Matched Terms (${meta.termLogic}): ${matchedSummary}`,
      meta,
      matchedTerms: passedTerms,
    };
  }

  async simulateApproval(actor: AuthenticatedUser, dto: SimulateApprovalDto) {
    const originatorId = dto.originatorUserId || actor.id;
    const templates = await this.prisma.approvalTemplate.findMany({
      include: {
        stages: {
          include: {
            stage: {
              include: {
                approvers: {
                  include: { user: { select: { id: true, fullName: true, empNo: true } } },
                },
              },
            },
          },
          orderBy: { stageOrder: 'asc' },
        },
        originators: { select: { userId: true } },
        terms: { orderBy: { id: 'asc' } },
      },
      orderBy: { id: 'asc' },
    });

    const ctx = {
      documentKey: dto.documentKey,
      submittedById: originatorId,
      amountBase: Number(dto.amountBase) || 0,
      varianceBase: Number(dto.varianceBase) || 0,
      department: dto.department,
      currency: dto.currency,
      iouAgeDays: dto.iouAgeDays,
      isUpdate: Boolean(dto.isUpdate),
      isResubmission: false,
    };

    const evaluations = templates.map((tpl) => {
      const res = this.evaluateSingleTemplate(tpl, ctx);
      return {
        templateId: tpl.id,
        code: tpl.code,
        name: tpl.name,
        isActive: tpl.isActive,
        termMode: res.meta.termMode,
        termLogic: res.meta.termLogic,
        triggerOnUpdate: res.meta.triggerOnUpdate,
        matched: res.matched,
        reason: res.reason,
        stagesCount: tpl.stages.length,
        tpl,
      };
    });

    const matchedList = evaluations
      .filter((e) => e.matched)
      .sort((a, b) => b.stagesCount - a.stagesCount || a.templateId - b.templateId);

    const winner = matchedList[0] || null;

    const stageChain = winner
      ? winner.tpl.stages.map((ts) => ({
          order: ts.stageOrder,
          stageId: ts.stageId,
          code: ts.stage.code,
          name: ts.stage.name,
          noOfApproval: ts.stage.noOfApproval,
          noOfReject: ts.stage.noOfReject,
          approvers: ts.stage.approvers.map((a) => {
            const limit = toNumber(a.maxLimitBase);
            const isOriginator = a.userId === originatorId;
            const withinLimit = limit <= 0 || limit >= ctx.amountBase;
            return {
              userId: a.userId,
              name: a.user.fullName,
              empNo: a.user.empNo || '',
              maxLimit: limit,
              withinLimit,
              isOriginator,
              eligible: !isOriginator && withinLimit,
            };
          }),
        }))
      : [];

    const stage1 = stageChain[0] || null;
    const notifiedUsers = stage1
      ? stage1.approvers
          .filter((a) => !a.isOriginator)
          .map((a) => ({ userId: a.userId, name: a.name, empNo: a.empNo, withinLimit: a.withinLimit }))
      : [];

    return {
      willTriggerApproval: Boolean(winner),
      outcome: winner
        ? `Approval Required — Routed via "${winner.name}" (${winner.stagesCount} Stage${winner.stagesCount > 1 ? 's' : ''})`
        : 'Direct Auto-Approval — No Active Approval Template Triggered',
      matchedTemplate: winner
        ? {
            id: winner.templateId,
            code: winner.code,
            name: winner.name,
            termMode: winner.termMode,
            termLogic: winner.termLogic,
            reason: winner.reason,
          }
        : null,
      matchedCount: matchedList.length,
      stageChain,
      notifiedUsers,
      evaluations: evaluations.map(({ tpl: _ignored, ...rest }) => rest),
    };
  }

  private resolveRelevantStageApproverIds(
    approvers: Array<{ userId: number; maxLimitBase?: Prisma.Decimal | number }> | undefined,
    submittedById: number,
    amountBase: number,
  ): number[] {
    const nonMaker = (approvers || []).filter((a) => a.userId !== submittedById);
    if (nonMaker.length === 0) return [];
    const eligibleByLimit = nonMaker.filter((a) => {
      if (a.maxLimitBase === undefined || a.maxLimitBase === null) return true;
      const limit = toNumber(a.maxLimitBase);
      return limit <= 0 || limit >= amountBase;
    });
    const targets = eligibleByLimit.length > 0 ? eligibleByLimit : nonMaker;
    return Array.from(new Set(targets.map((a) => a.userId)));
  }

  private async resolveFallbackApproverIds(
    db: Prisma.TransactionClient | PrismaService,
    submittedById: number,
  ): Promise<number[]> {
    const userDelegate = (db as unknown as { user?: { findMany?: Function } })?.user;
    if (typeof userDelegate?.findMany !== 'function') return [];
    const users = (await userDelegate.findMany({
      where: {
        isActive: true,
        id: { not: submittedById },
        role: {
          OR: [
            { code: 'ADM' },
            { permissions: { some: { moduleKey: 'approvals', canApprove: true } } },
          ],
        },
      },
      select: { id: true },
      take: 25,
    })) as Array<{ id: number }>;
    return Array.from(new Set((users || []).map((u) => u.id)));
  }

  async initiateApproval(params: InitiateApprovalParams): Promise<InitiateApprovalResult> {
    const db = params.tx || this.prisma;
    const matchingDocKeys = getMatchingDocumentKeys(params.documentKey);

    const cacheKey = `tpl:${[...matchingDocKeys].sort().join(',')}`;
    const loadTemplates = () =>
      this.prisma.approvalTemplate.findMany({
        where: {
          isActive: true,
          governedDocuments: { hasSome: matchingDocKeys },
        },
        include: {
          stages: {
            include: {
              stage: {
                include: { approvers: { select: { userId: true, maxLimitBase: true } } },
              },
            },
            orderBy: { stageOrder: 'asc' },
          },
          originators: { select: { userId: true } },
          terms: { orderBy: { id: 'asc' } },
        },
        orderBy: { id: 'asc' },
      });
    const templates = (await approvalTemplatesCache.getOrSet(
      cacheKey,
      60_000,
      loadTemplates,
    )) as Awaited<ReturnType<typeof loadTemplates>>;

    const ctx = {
      documentKey: params.documentKey,
      submittedById: params.submittedById,
      amountBase: Number(params.amountBase) || 0,
      varianceBase: Number(params.varianceBase) || 0,
      department: params.department,
      currency: params.currency,
      iouAgeDays: params.iouAgeDays,
      isUpdate: Boolean(params.isUpdate),
      isResubmission: Boolean(params.isResubmission),
    };

    const matchedEvaluations = templates
      .map((tpl) => ({ tpl, evalResult: this.evaluateSingleTemplate(tpl, ctx) }))
      .filter((x) => x.evalResult.matched)
      .sort((a, b) => b.tpl.stages.length - a.tpl.stages.length || a.tpl.id - b.tpl.id);

    // Only supersede previous open approval instances on updates/resubmissions (skips redundant DB write on brand-new creates)
    if (params.isUpdate || params.isResubmission) {
      await db.approvalInstance.updateMany({
        where: {
          entityType: params.entityType,
          entityId: params.entityId,
          status: { in: ['Pending', 'In Review'] },
        },
        data: { status: 'Superseded' },
      });
    }

    // SAP B1 Rule: If NO active template matches (and not forced by variance control), Auto-Approve directly!
    if (matchedEvaluations.length === 0 && !params.forceApproval) {
      return {
        triggered: false,
        autoApproved: true,
        instance: null,
        templateName: null,
        totalStages: 0,
        triggerSummary: 'Auto-Approved (No Approval Template Conditions Triggered)',
      };
    }

    const winner = matchedEvaluations[0] || null;
    const fallbackTemplate = !winner && params.forceApproval ? templates.find((t) => t.stages.length > 0) || null : null;
    const matchedTemplate = winner?.tpl || fallbackTemplate;
    const totalStages = matchedTemplate ? Math.max(1, matchedTemplate.stages.length) : 1;

    const baseTriggerSummary = winner
      ? `${winner.evalResult.reason}${matchedEvaluations.length > 1 ? ` (+${matchedEvaluations.length - 1} matching template)` : ''}`
      : fallbackTemplate
        ? `Variance Dual-Control Exception (${fallbackTemplate.name})`
        : 'Dual-Control Exception Review';

    const triggerSummary = params.originatorRemarks?.trim()
      ? `${baseTriggerSummary} | Originator Note: ${params.originatorRemarks.trim()}`.slice(0, 255)
      : baseTriggerSummary.slice(0, 255);

    const instance = await db.approvalInstance.create({
      data: {
        templateId: matchedTemplate?.id || null,
        entityType: params.entityType,
        entityId: params.entityId,
        docNo: params.docNo,
        title: params.title,
        companyId: params.companyId,
        branchId: params.branchId ?? null,
        outletId: params.outletId ?? null,
        submittedById: params.submittedById,
        amountBase: toPrismaDecimal(params.amountBase),
        baseCurrencyCode: params.baseCurrencyCode,
        triggerSummary,
        currentStageOrder: 1,
        totalStages,
        status: 'Pending',
        createUserId: params.submittedById,
        updateUserId: params.submittedById,
      },
    });

    // Notify ONLY the relevant Stage 1 approvers (atomically inside tx when tx is provided, or via NotificationsService)
    const stage1 = matchedTemplate?.stages.find((s) => s.stageOrder === 1) || matchedTemplate?.stages[0];
    let stage1ApproverIds = this.resolveRelevantStageApproverIds(
      stage1?.stage?.approvers,
      params.submittedById,
      Number(params.amountBase) || 0,
    );
    if (stage1ApproverIds.length === 0) {
      stage1ApproverIds = await this.resolveFallbackApproverIds(db, params.submittedById).catch(() => []);
    }

    if (stage1ApproverIds.length > 0) {
      const stageName = stage1?.stage?.name || 'Stage 1 Review';
      const docLabel =
        ENTITY_TO_GROUP[params.entityType]?.label || resolveGovernedLabel(params.entityType);
      const amountSuffix =
        Number(params.amountBase) > 0
          ? ` (${params.baseCurrencyCode} ${Number(params.amountBase).toFixed(2)})`
          : '';
      const alertTitle = `Approval Required: ${instance.docNo}`;
      const alertMessage = `${docLabel} ${instance.docNo}${amountSuffix} is awaiting your approval at stage "${stageName}".`;

      if (
        params.tx &&
        typeof (params.tx as unknown as { notificationLog?: { createMany?: Function } })?.notificationLog?.createMany === 'function'
      ) {
        await params.tx.notificationLog.createMany({
          data: stage1ApproverIds.map((uid) => ({
            title: alertTitle,
            message: alertMessage,
            severity: 'warning',
            entityType: params.entityType,
            entityId: params.entityId,
            recipientUserId: uid,
            channel: 'system',
          })),
        });
      } else {
        await this.notifyStageApprovers(
          stage1ApproverIds,
          instance.docNo,
          params.entityType,
          params.entityId,
          stageName,
          params.amountBase,
          params.baseCurrencyCode,
        );
      }
    }

    return {
      triggered: true,
      autoApproved: false,
      instance,
      templateName: matchedTemplate?.name || 'Standard Dual-Control Review',
      totalStages,
      triggerSummary,
    };
  }

  private async notifyStageApprovers(
    userIds: number[],
    docNo: string,
    entityType: string,
    entityId: number,
    stageName: string,
    amountBase: number,
    baseCurrencyCode: string,
  ) {
    if (!this.notificationsService || userIds.length === 0) return;
    const docLabel = ENTITY_TO_GROUP[entityType]?.label || resolveGovernedLabel(entityType);
    const amountSuffix =
      Number(amountBase) > 0 ? ` (${baseCurrencyCode} ${Number(amountBase).toFixed(2)})` : '';
    const alerts = userIds.map((uid) => ({
      title: `Approval Required: ${docNo}`,
      message: `${docLabel} ${docNo}${amountSuffix} is awaiting your approval at stage "${stageName}".`,
      severity: 'warning',
      entityType,
      entityId,
      recipientUserId: uid,
      channel: 'system',
    }));

    if (typeof this.notificationsService.createBulkSystemAlerts === 'function') {
      await this.notificationsService.createBulkSystemAlerts(alerts).catch(() => undefined);
      return;
    }

    await Promise.all(
      alerts.map((alert) =>
        this.notificationsService.createSystemAlert(alert).catch(() => undefined),
      ),
    );
  }

  // ==========================================================================
  // 4. SHARED SERIALIZER & REPORTS (DECISION REPORT + STATUS REPORT)
  // ==========================================================================

  private buildEntityTypeFilter(filterType?: string): Prisma.ApprovalInstanceWhereInput['entityType'] | undefined {
    if (!filterType || filterType === 'all') return undefined;
    if (filterType === 'deposit') return 'cash_deposit';
    if (filterType === 'petty') return { in: ['petty_cash_request', 'petty_cash_advance_payment', 'petty_cash_bill', 'petty_cash_return'] };
    if (filterType === 'petty_bill') return 'petty_cash_bill';
    if (filterType === 'recon') return { in: ['sales_reconciliation', 'sales_day_end'] };
    if (filterType === 'cashier_transfer') {
      return { in: ['cashier_payment', 'main_cash_collection', 'main_cashier_payment', 'cashier_settlement', 'main_cashier_settlement', 'payout_reimbursement'] };
    }
    if (filterType === 'bank_deposit') {
      return { in: ['outlet_bank_deposit', 'bank_reconciliation', 'float_reimbursement'] };
    }
    if (filterType === 'master_data') {
      return { startsWith: 'master_data:' };
    }
    return filterType;
  }

  private async fetchEnrichedInstances(where: Prisma.ApprovalInstanceWhereInput, take = 200) {
    const instances = await this.prisma.approvalInstance.findMany({
      where,
      include: {
        submittedBy: { select: { id: true, fullName: true, empNo: true } },
        template: {
          include: {
            terms: true,
            stages: {
              include: {
                stage: {
                  include: {
                    approvers: {
                      include: { user: { select: { id: true, fullName: true, empNo: true } } },
                    },
                  },
                },
              },
              orderBy: { stageOrder: 'asc' },
            },
          },
        },
        decisions: {
          include: { decidedBy: { select: { id: true, fullName: true, empNo: true } } },
          orderBy: { decidedAt: 'asc' },
        },
      },
      orderBy: { createdAt: 'desc' },
      take,
    });

    const outletIdsToFetch = Array.from(
      new Set(instances.map((i) => i.outletId).filter((id): id is number => typeof id === 'number')),
    );
    const outletsList =
      outletIdsToFetch.length > 0
        ? await this.prisma.outlet.findMany({
            where: { id: { in: outletIdsToFetch } },
            select: { id: true, name: true },
          })
        : [];
    const outletNameMap = new Map(outletsList.map((o) => [o.id, o.name]));

    return { instances, outletNameMap };
  }

  private serializeInstance(
    inst: Awaited<ReturnType<ApprovalsService['fetchEnrichedInstances']>>['instances'][number],
    user: AuthenticatedUser,
    outletNameMap: Map<number, string>,
  ) {
    const stages =
      inst.template?.stages.map((ts) => ({
        stageId: ts.stageId,
        code: ts.stage.code,
        order: ts.stageOrder,
        name: ts.stage.name,
        noOfApproval: ts.stage.noOfApproval,
        noOfReject: ts.stage.noOfReject,
        approvers: ts.stage.approvers.map((a) => ({
          userId: a.userId,
          name: a.user.fullName,
          empNo: a.user.empNo || '',
          maxLimit: toNumber(a.maxLimitBase),
        })),
      })) || [];

    const activeStage = stages.find((s) => s.order === inst.currentStageOrder) || stages[0] || null;
    const mapping =
      ENTITY_TO_GROUP[inst.entityType] ||
      (inst.entityType.startsWith('master_data:')
        ? { itemType: 'master_data', label: resolveGovernedLabel(inst.entityType) }
        : { itemType: 'deposit', label: inst.entityType });
    const meta = inst.template
      ? this.parseTemplateMeta(inst.template.governedDocuments, inst.template.terms)
      : { termMode: 'always' as const, termLogic: 'AND' as const, triggerOnUpdate: false };

    const stageDecisions = inst.decisions.filter((d) => d.stageOrder === inst.currentStageOrder);
    const stageApprovalsCount = stageDecisions.filter((d) => d.decision === 'approve').length;
    const stageRejectsCount = stageDecisions.filter((d) => d.decision === 'reject').length;
    const stageApprovalsRequired = activeStage?.noOfApproval || 1;
    const stageRejectsRequired = activeStage?.noOfReject || 1;

    const isOpen = ['Pending', 'In Review'].includes(inst.status);
    const alreadyDecidedThisStage = stageDecisions.some((d) => d.decidedById === user.id);
    const hasApprovePerm = user.roleCode === 'ADM' || Boolean(user.permissions?.approvals?.approve);
    const isSelfMaker = inst.submittedById === user.id;

    let canCurrentUserApprove = false;
    let cannotApproveReason = '';

    if (!isOpen) {
      cannotApproveReason = `Already finalized (${inst.status})`;
    } else if (isSelfMaker) {
      cannotApproveReason = 'Maker cannot approve own document';
    } else if (alreadyDecidedThisStage) {
      cannotApproveReason = 'Already voted in this stage';
    } else if (user.roleCode === 'ADM') {
      canCurrentUserApprove = true;
    } else if (activeStage) {
      const assigned = activeStage.approvers.find((a) => a.userId === user.id);
      if (!assigned) {
        cannotApproveReason = `Not assigned to "${activeStage.name}"`;
      } else if (toDecimal(assigned.maxLimit).gt(0) && toDecimal(assigned.maxLimit).lt(toDecimal(inst.amountBase))) {
        cannotApproveReason = `Exceeds signing limit (${inst.baseCurrencyCode} ${assigned.maxLimit.toFixed(2)})`;
      } else {
        canCurrentUserApprove = true;
      }
    } else if (hasApprovePerm) {
      canCurrentUserApprove = true;
    } else {
      cannotApproveReason = 'No approval permission on role';
    }

    const canCancel = isOpen && (isSelfMaker || user.roleCode === 'ADM');
    const canRestore =
      ['Rejected', 'Clarification', 'Cancelled'].includes(inst.status) &&
      (isSelfMaker || user.roleCode === 'ADM');

    const stageName = activeStage?.name || 'Finance Review';
    return {
      id: inst.id,
      entityType: inst.entityType,
      entityId: inst.entityId,
      itemType: mapping.itemType,
      documentLabel: mapping.label,
      docNo: inst.docNo,
      title: inst.title,
      companyId: inst.companyId,
      branchId: inst.branchId,
      outletId: inst.outletId,
      outlet: inst.outletId ? outletNameMap.get(inst.outletId) || '' : 'Central / Head Office',
      requester: inst.submittedBy.fullName,
      requesterEmpNo: inst.submittedBy.empNo || '',
      submittedById: inst.submittedById,
      amount: toNumber(inst.amountBase),
      baseCurrency: inst.baseCurrencyCode,
      baseCurrencyCode: inst.baseCurrencyCode,
      currency: inst.baseCurrencyCode,
      templateId: inst.templateId,
      templateCode: inst.template?.code || '',
      templateName: inst.template?.name || 'Standard Approval Flow',
      termMode: meta.termMode,
      triggerTerm: inst.triggerSummary || 'Standard Workflow',
      triggerSummary: inst.triggerSummary || 'Standard Workflow',
      currentStageOrder: inst.currentStageOrder,
      totalStages: inst.totalStages,
      activeStageName: stageName,
      currentStageName: stageName,
      stageApprovalsCount,
      stageApprovalsRequired,
      stageRejectsCount,
      stageRejectsRequired,
      stages,
      status: inst.status,
      approvalStatus: mapInstanceStatusToCanonical(inst.status),
      isSelfMaker,
      canCurrentUserApprove,
      cannotApproveReason,
      canCancel,
      canRestore,
      createdAt: inst.createdAt.toISOString(),
      completedAt: inst.completedAt ? inst.completedAt.toISOString() : null,
      decisions: inst.decisions.map((d) => ({
        id: d.id,
        stageOrder: d.stageOrder,
        decision: d.decision,
        comment: d.comment,
        decidedBy: d.decidedBy.fullName,
        decidedByEmpNo: d.decidedBy.empNo || '',
        decidedAt: d.decidedAt.toISOString(),
      })),
    };
  }

  /**
   * Builds the visibility scope filter for Approval Queue & Approval Status Report.
   * When a scoped user queries without an explicit company/outlet filter, they must see BOTH:
   *  1) Approval instances inside their operational Company/Branch/Outlet scope, AND
   *  2) Any approval instance where they are explicitly assigned as an Approval Stage approver,
   *     are the submitter (originator), or have previously voted — even if the document was
   *     created under another company/outlet (e.g., Head Office).
   */
  private buildApprovalScopeWhere(
    user: AuthenticatedUser,
    scope: {
      unrestricted: boolean;
      companyIds: number[];
      branchIds: number[];
      outletIds: number[];
    },
    query?: { companyId?: number; outletId?: string },
  ): Prisma.ApprovalInstanceWhereInput {
    const hasExplicitCompany =
      query?.companyId !== undefined &&
      query?.companyId !== null &&
      !Number.isNaN(Number(query.companyId));
    const hasExplicitOutlet =
      query?.outletId !== undefined &&
      query?.outletId !== null &&
      query?.outletId !== '' &&
      query?.outletId !== 'all';

    if (scope.unrestricted || hasExplicitCompany || hasExplicitOutlet) {
      const scopedWhere: Prisma.ApprovalInstanceWhereInput = {};
      applyEntityScopeToWhere(
        scopedWhere as Record<string, unknown>,
        scope,
        { companyId: query?.companyId, outletId: query?.outletId },
        { includeBranch: true, includeOutlet: true, allowNullOutlet: true },
      );
      return scopedWhere;
    }

    const operationalScope: Prisma.ApprovalInstanceWhereInput = {};
    applyEntityScopeToWhere(
      operationalScope as Record<string, unknown>,
      scope,
      {},
      { includeBranch: true, includeOutlet: true, allowNullOutlet: true },
    );

    return {
      OR: [
        operationalScope,
        { submittedById: user.id },
        { decisions: { some: { decidedById: user.id } } },
        { template: { stages: { some: { stage: { approvers: { some: { userId: user.id } } } } } } },
      ],
    };
  }

  async getQueue(
    user: AuthenticatedUser,
    filterType?: string,
    companyId?: number,
    outletId?: string,
    mineOnly = false,
    search?: string,
  ) {
    const scope = await getEffectiveScope(this.prisma, user);
    const where: Prisma.ApprovalInstanceWhereInput = {
      status: { in: ['Pending', 'In Review'] },
    };
    const andClauses: Prisma.ApprovalInstanceWhereInput[] = [];

    const scopeClause = this.buildApprovalScopeWhere(user, scope, { companyId, outletId });
    if (Object.keys(scopeClause).length > 0) {
      andClauses.push(scopeClause);
    }

    const entityFilter = this.buildEntityTypeFilter(filterType);
    if (entityFilter) where.entityType = entityFilter;

    if (search?.trim()) {
      const q = search.trim();
      andClauses.push({
        OR: [
          { docNo: { contains: q, mode: 'insensitive' } },
          { title: { contains: q, mode: 'insensitive' } },
          { submittedBy: { fullName: { contains: q, mode: 'insensitive' } } },
        ],
      });
    }

    if (andClauses.length > 0) {
      where.AND = andClauses;
    }

    const { instances, outletNameMap } = await this.fetchEnrichedInstances(where);
    const hasGlobalQueueRead = user.roleCode === 'ADM' || Boolean(user.permissions?.approvals?.read);
    const serialized = instances
      .map((inst) => this.serializeInstance(inst, user, outletNameMap))
      .filter(
        (item) =>
          hasGlobalQueueRead ||
          item.canCurrentUserApprove ||
          item.submittedById === user.id ||
          item.stages.some((st) => st.approvers.some((a) => a.userId === user.id)),
      );
    return mineOnly ? serialized.filter((item) => item.canCurrentUserApprove) : serialized;
  }

  async getStatusReport(
    user: AuthenticatedUser,
    query?: {
      status?: string;
      type?: string;
      originatorId?: number;
      templateId?: number;
      mineOriginated?: boolean;
      fromDate?: string;
      toDate?: string;
      search?: string;
      companyId?: number;
      outletId?: string;
    },
  ) {
    const scope = await getEffectiveScope(this.prisma, user);
    const where: Prisma.ApprovalInstanceWhereInput = {};
    const andClauses: Prisma.ApprovalInstanceWhereInput[] = [];

    const scopeClause = this.buildApprovalScopeWhere(user, scope, {
      companyId: query?.companyId,
      outletId: query?.outletId,
    });
    if (Object.keys(scopeClause).length > 0) {
      andClauses.push(scopeClause);
    }

    if (query?.status && query.status !== 'all') {
      where.status = { equals: query.status, mode: 'insensitive' };
    }
    const entityFilter = this.buildEntityTypeFilter(query?.type);
    if (entityFilter) where.entityType = entityFilter;
    const hasGlobalStatusRead = user.roleCode === 'ADM' || Boolean(user.permissions?.approvals?.read);
    if (query?.mineOriginated) {
      where.submittedById = user.id;
    } else if (!hasGlobalStatusRead) {
      andClauses.push({
        OR: [
          { submittedById: user.id },
          { decisions: { some: { decidedById: user.id } } },
          { template: { stages: { some: { stage: { approvers: { some: { userId: user.id } } } } } } },
        ],
      });
    } else if (query?.originatorId) {
      where.submittedById = query.originatorId;
    }
    if (query?.templateId) {
      where.templateId = query.templateId;
    }
    if (query?.fromDate || query?.toDate) {
      where.createdAt = {};
      if (query.fromDate) where.createdAt.gte = parseDateOnly(query.fromDate);
      if (query.toDate) {
        const end = parseDateOnly(query.toDate);
        end.setUTCHours(23, 59, 59, 999);
        where.createdAt.lte = end;
      }
    }
    if (query?.search?.trim()) {
      const q = query.search.trim();
      andClauses.push({
        OR: [
          { docNo: { contains: q, mode: 'insensitive' } },
          { title: { contains: q, mode: 'insensitive' } },
          { submittedBy: { fullName: { contains: q, mode: 'insensitive' } } },
          { triggerSummary: { contains: q, mode: 'insensitive' } },
        ],
      });
    }
    if (andClauses.length > 0) {
      where.AND = andClauses;
    }

    const { instances, outletNameMap } = await this.fetchEnrichedInstances(where, 250);
    const items = instances.map((inst) => this.serializeInstance(inst, user, outletNameMap));
    const summary = {
      total: items.length,
      pending: items.filter((i) => i.status === 'Pending').length,
      inReview: items.filter((i) => i.status === 'In Review').length,
      approved: items.filter((i) => i.status === 'Approved').length,
      rejected: items.filter((i) => i.status === 'Rejected').length,
      clarification: items.filter((i) => i.status === 'Clarification').length,
      cancelled: items.filter((i) => i.status === 'Cancelled').length,
      superseded: items.filter((i) => i.status === 'Superseded').length,
    };
    return { items, summary };
  }

  // ==========================================================================
  // 5. PARENT DOCUMENT STATUS SYNCHRONIZATION (ALL 10 ENTITY TYPES)
  // ==========================================================================

  private async syncParentDocumentStatus(
    tx: Prisma.TransactionClient,
    instance: { entityType: string; entityId: number; docNo: string },
    nextDocStatus: string,
    actor: AuthenticatedUser,
    remarkNote: string | undefined,
    auditStep: string,
    changeAction: 'APPROVE' | 'REJECT' | 'CANCEL' | 'STATUS_CHANGE',
    comment?: string,
  ) {
    if (instance.entityType === 'cash_deposit') {
      const oldDep = await tx.cashDeposit.findUnique({ where: { id: instance.entityId } });
      if (!oldDep) return;
      const nextDep = await tx.cashDeposit.update({
        where: { id: instance.entityId },
        data: {
          status: nextDocStatus,
          ...(nextDocStatus === 'Approved' ? { approvedById: actor.id, approvedAt: new Date() } : {}),
          ...(remarkNote ? { remark: remarkNote } : {}),
          updateUserId: actor.id,
        },
      });
      if (this.glAccounting && nextDocStatus === 'Approved') {
        await postApprovedCashDepositGl(tx, this.glAccounting, instance.entityId, actor.id);
      } else if (this.glAccounting && ['Rejected', 'Draft', 'Cancelled'].includes(nextDocStatus)) {
        await this.glAccounting.reverseBySource(
          {
            sourceEntityType: 'cash_deposit',
            sourceEntityId: instance.entityId,
            reason: comment || auditStep,
            userId: actor.id,
          },
          tx,
        );
      }
      if (this.changeLogService) {
        await this.changeLogService.logAction({
          action: changeAction,
          tableName: 'CashDeposit',
          recordId: instance.entityId,
          recordCode: instance.docNo,
          oldValues: oldDep,
          newValues: nextDep,
          description: auditStep,
          actor,
          tx,
        });
      }
    } else if (instance.entityType === 'petty_cash_request') {
      const reqRecord = await tx.pettyCashRequest.findUnique({ where: { id: instance.entityId } });
      if (!reqRecord) return;
      const nextReq = await tx.pettyCashRequest.update({
        where: { id: instance.entityId },
        data: {
          status: nextDocStatus,
          ...(nextDocStatus === 'Approved'
            ? {
                approvedById: actor.id,
                approvedByName: actor.fullName,
                approvedDate: new Date(),
                approvedAmount: reqRecord.approvedAmount ?? reqRecord.requestAmount,
              }
            : {}),
          ...(remarkNote ? { remark: remarkNote } : {}),
          updateUserId: actor.id,
        },
      });
      if (this.changeLogService) {
        await this.changeLogService.logAction({
          action: changeAction,
          tableName: 'PettyCashRequest',
          recordId: instance.entityId,
          recordCode: instance.docNo,
          oldValues: reqRecord,
          newValues: nextReq,
          description: auditStep,
          actor,
          tx,
        });
      }
    } else if (instance.entityType === 'petty_cash_bill') {
      const bill = await tx.pettyCashBillSubmission.findUnique({
        where: { id: instance.entityId },
        include: { lines: true },
      });
      if (!bill) return;
      const mappedStatus =
        nextDocStatus === 'Approved'
          ? 'Verified & Settled'
          : nextDocStatus === 'Draft'
            ? 'Draft / Pending'
            : nextDocStatus;
      const wasAlreadySettled = bill.status === 'Verified & Settled';
      const nextBill = await tx.pettyCashBillSubmission.update({
        where: { id: instance.entityId },
        data: {
          status: mappedStatus,
          ...(nextDocStatus === 'Approved' ? { approverAction: 'Approved', verifiedById: actor.id, verifiedAt: new Date() } : {}),
          ...(nextDocStatus === 'Rejected' ? { approverAction: 'Rejected' } : {}),
          updateUserId: actor.id,
        },
      });
      // When approved directly via Approval Center (without prior register verify),
      // settle the linked Advance, IOU, and Request atomically (guarded by !wasAlreadySettled).
      if (nextDocStatus === 'Approved' && !wasAlreadySettled && bill.advanceId && typeof tx.pettyCashAdvance?.findUnique === 'function') {
        const adv = await tx.pettyCashAdvance.findUnique({ where: { id: bill.advanceId } });
        if (adv) {
          const advRate = toDecimal(adv.exRate).gt(0) ? toDecimal(adv.exRate) : new Decimal(1);
          const billInAdvNative = roundMoney(toDecimal(bill.totalBillAmount).div(advRate));
          const nextSettledNative = toDecimal(adv.settledAmount).plus(billInAdvNative);
          const nextDueNative = Decimal.max(
            0,
            toDecimal(adv.amountPaid).minus(nextSettledNative).minus(toDecimal(adv.refundAmount)),
          );
          const fullyClosed = nextDueNative.lt(0.01);
          await tx.pettyCashAdvance.update({
            where: { id: adv.id },
            data: {
              settledAmount: toPrismaDecimal(nextSettledNative),
              balanceDue: toPrismaDecimal(nextDueNative),
              settledStatus: fullyClosed ? 'Fully Settled' : 'Half Settled',
              status: fullyClosed ? 'Settled' : 'Paid',
              updateUserId: actor.id,
            },
          });
          if (typeof tx.pettyCashIOU?.findFirst === 'function') {
            const existingIou = await tx.pettyCashIOU.findFirst({ where: { advanceId: adv.id } });
            if (existingIou) {
              const nextIouSettledBase = toDecimal(existingIou.settledAmount).plus(toDecimal(bill.totalBillAmount));
              const nextIouPendingBase = Decimal.max(
                0,
                toDecimal(existingIou.advAmount).minus(nextIouSettledBase).minus(toDecimal(existingIou.returnAmount)),
              );
              await tx.pettyCashIOU.update({
                where: { id: existingIou.id },
                data: {
                  settledAmount: toPrismaDecimal(nextIouSettledBase),
                  pendingAmount: toPrismaDecimal(nextIouPendingBase),
                  settledVfApproved: fullyClosed ? 'Verified' : 'Pending Return',
                  status: fullyClosed ? 'Fully Closed' : 'Active Advance',
                  updateUserId: actor.id,
                },
              });
            }
          }
          if (adv.requestId && typeof tx.pettyCashRequest?.update === 'function') {
            await tx.pettyCashRequest.update({
              where: { id: adv.requestId },
              data: {
                settledAmount: toPrismaDecimal(nextSettledNative),
                settledDate: new Date(),
                status: fullyClosed ? 'Settled' : 'Paid',
                updateUserId: actor.id,
              },
            });
          }
        }
      }
      if (this.glAccounting && nextDocStatus === 'Approved' && bill.lines && bill.lines.length > 0) {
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
        if (totalDr.gt(0)) {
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
            userId: actor.id,
            enforceCashGlBalance: false,
            lines,
            tx,
          });
        }
        // Also finalize and post GL for any inline cash return that awaited this bill's approval
        if (typeof tx.pettyCashReturn?.findMany === 'function') {
          const pendingReturns = await tx.pettyCashReturn.findMany({
            where: { billSubmissionId: bill.id, status: 'Pending Approval' },
          });
          for (const pr of pendingReturns) {
            if (typeof tx.pettyCashReturn?.update === 'function') {
              await tx.pettyCashReturn.update({
                where: { id: pr.id },
                data: { status: 'Receipt Issued & Settled', updateUserId: actor.id },
              });
            }
            await postApprovedPettyCashReturnGl(tx, this.glAccounting, pr.id, actor.id);
          }
        }
      } else if (this.glAccounting && ['Rejected', 'Draft', 'Cancelled'].includes(nextDocStatus)) {
        await this.glAccounting.reverseBySource(
          {
            sourceEntityType: 'petty_cash_bill',
            sourceEntityId: instance.entityId,
            reason: comment || auditStep,
            userId: actor.id,
          },
          tx,
        );
      }
      if (this.changeLogService) {
        await this.changeLogService.logAction({
          action: changeAction,
          tableName: 'PettyCashBillSubmission',
          recordId: instance.entityId,
          recordCode: instance.docNo,
          oldValues: bill,
          newValues: nextBill,
          description: auditStep,
          actor,
          tx,
        });
      }
    } else if (instance.entityType === 'petty_cash_advance_payment') {
      const oldAdv = await tx.pettyCashAdvance.findUnique({ where: { id: instance.entityId } });
      if (!oldAdv) return;
      await tx.pettyCashAdvance.update({
        where: { id: instance.entityId },
        data: { status: nextDocStatus === 'Approved' ? 'Paid' : nextDocStatus, updateUserId: actor.id },
      });
      if (this.glAccounting && nextDocStatus === 'Approved') {
        await postApprovedPettyCashAdvanceGl(tx, this.glAccounting, instance.entityId, actor.id);
      } else if (this.glAccounting && ['Rejected', 'Draft', 'Cancelled'].includes(nextDocStatus)) {
        await this.glAccounting.reverseBySource(
          {
            sourceEntityType: 'petty_cash_advance_payment',
            sourceEntityId: instance.entityId,
            reason: comment || auditStep,
            userId: actor.id,
          },
          tx,
        );
      }
    } else if (instance.entityType === 'petty_cash_return') {
      const oldRet = await tx.pettyCashReturn.findUnique({ where: { id: instance.entityId } });
      if (!oldRet) return;
      await tx.pettyCashReturn.update({
        where: { id: instance.entityId },
        data: {
          status: nextDocStatus === 'Approved' ? 'Receipt Issued & Settled' : nextDocStatus,
          updateUserId: actor.id,
        },
      });
      if (this.glAccounting && nextDocStatus === 'Approved') {
        await postApprovedPettyCashReturnGl(tx, this.glAccounting, instance.entityId, actor.id);
      } else if (this.glAccounting && ['Rejected', 'Draft', 'Cancelled'].includes(nextDocStatus)) {
        await this.glAccounting.reverseBySource(
          {
            sourceEntityType: 'petty_cash_return',
            sourceEntityId: instance.entityId,
            reason: comment || auditStep,
            userId: actor.id,
          },
          tx,
        );
      }
    } else if (instance.entityType === 'sales_reconciliation') {
      const oldRecon = await tx.salesReconciliation.findUnique({ where: { id: instance.entityId } });
      if (!oldRecon) return;
      const nextRecon = await tx.salesReconciliation.update({
        where: { id: instance.entityId },
        data: {
          status: nextDocStatus,
          ...(nextDocStatus === 'Approved'
            ? {
                approvedById: actor.id,
                approverName: actor.fullName,
                approvedAt: new Date(),
                approverRemarks: comment?.trim() || 'Certified & Approved',
              }
            : {}),
          ...(remarkNote ? { remark: remarkNote } : {}),
          updateUserId: actor.id,
        },
      });
      if (this.changeLogService) {
        await this.changeLogService.logAction({
          action: changeAction,
          tableName: 'SalesReconciliation',
          recordId: instance.entityId,
          recordCode: instance.docNo,
          oldValues: oldRecon,
          newValues: nextRecon,
          description: auditStep,
          actor,
          tx,
        });
      }
    } else if (instance.entityType === 'cashier_payment') {
      const oldPay = await tx.cashierPayment.findUnique({ where: { id: instance.entityId } });
      if (!oldPay) return;
      const nextPay = await tx.cashierPayment.update({
        where: { id: instance.entityId },
        data: {
          approvalStatus: nextDocStatus,
          ...(nextDocStatus === 'Approved' ? { approvedByName: actor.fullName } : {}),
          ...(remarkNote ? { narration: `${oldPay.narration ? `${oldPay.narration} | ` : ''}${remarkNote}` } : {}),
          updateUserId: actor.id,
        },
      });
      if (this.glAccounting && nextDocStatus === 'Approved') {
        await postApprovedCashierPaymentGl(tx, this.glAccounting, instance.entityId, actor.id);
      } else if (
        ['Rejected', 'Draft', 'Cancelled'].includes(nextDocStatus) &&
        !['Rejected', 'Draft', 'Cancelled'].includes(oldPay.approvalStatus)
      ) {
        // Restore imprest float balance if it was drawn down from a funded float limit
        if (oldPay.floatAccountId && tx.floatAccount?.findUnique && tx.floatAccount?.update) {
          const fa = await tx.floatAccount.findUnique({ where: { id: oldPay.floatAccountId } });
          if (fa && toDecimal(fa.baseLimit).gt(0)) {
            const deficit = toDecimal(fa.baseLimit).minus(toDecimal(fa.currentBalance));
            const refundAmt = deficit.gt(0)
              ? (toDecimal(oldPay.amount).lt(deficit) ? toDecimal(oldPay.amount) : deficit)
              : toDecimal(0);
            if (refundAmt.gt(0)) {
              await tx.floatAccount.update({
                where: { id: fa.id },
                data: { currentBalance: { increment: toPrismaDecimal(refundAmt) }, updateUserId: actor.id },
              });
            }
          }
        }
        if (this.glAccounting) {
          await this.glAccounting.reverseBySource(
            {
              sourceEntityType: 'cashier_payment',
              sourceEntityId: instance.entityId,
              reason: comment || auditStep,
              userId: actor.id,
            },
            tx,
          );
        }
      }
      if (this.changeLogService) {
        await this.changeLogService.logAction({
          action: changeAction,
          tableName: 'CashierPayment',
          recordId: instance.entityId,
          recordCode: instance.docNo,
          oldValues: oldPay,
          newValues: nextPay,
          description: auditStep,
          actor,
          tx,
        });
      }
    } else if (instance.entityType === 'main_cashier_payment') {
      const oldPay = await tx.mainCashierPayment.findUnique({ where: { id: instance.entityId } });
      if (!oldPay) return;
      const nextPay = await tx.mainCashierPayment.update({
        where: { id: instance.entityId },
        data: {
          approvalStatus: nextDocStatus,
          ...(nextDocStatus === 'Approved' ? { approvedByName: actor.fullName } : {}),
          ...(remarkNote ? { narration: `${oldPay.narration ? `${oldPay.narration} | ` : ''}${remarkNote}` } : {}),
          updateUserId: actor.id,
        },
      });
      if (this.glAccounting && nextDocStatus === 'Approved') {
        await postApprovedMainCashierPaymentGl(tx, this.glAccounting, instance.entityId, actor.id);
      } else if (
        ['Rejected', 'Draft', 'Cancelled'].includes(nextDocStatus) &&
        !['Rejected', 'Draft', 'Cancelled'].includes(oldPay.approvalStatus)
      ) {
        if (oldPay.floatAccountId && tx.floatAccount?.findUnique && tx.floatAccount?.update) {
          const fa = await tx.floatAccount.findUnique({ where: { id: oldPay.floatAccountId } });
          if (fa && toDecimal(fa.baseLimit).gt(0)) {
            const deficit = toDecimal(fa.baseLimit).minus(toDecimal(fa.currentBalance));
            const refundAmt = deficit.gt(0)
              ? (toDecimal(oldPay.amount).lt(deficit) ? toDecimal(oldPay.amount) : deficit)
              : toDecimal(0);
            if (refundAmt.gt(0)) {
              await tx.floatAccount.update({
                where: { id: fa.id },
                data: { currentBalance: { increment: toPrismaDecimal(refundAmt) }, updateUserId: actor.id },
              });
            }
          }
        }
        if (this.glAccounting) {
          await this.glAccounting.reverseBySource(
            {
              sourceEntityType: 'main_cashier_payment',
              sourceEntityId: instance.entityId,
              reason: comment || auditStep,
              userId: actor.id,
            },
            tx,
          );
        }
      }
      if (this.changeLogService) {
        await this.changeLogService.logAction({
          action: changeAction,
          tableName: 'MainCashierPayment',
          recordId: instance.entityId,
          recordCode: instance.docNo,
          oldValues: oldPay,
          newValues: nextPay,
          description: auditStep,
          actor,
          tx,
        });
      }
    } else if (instance.entityType === 'cashier_settlement') {
      const oldSet = await tx.cashierSettlement.findUnique({ where: { id: instance.entityId } });
      if (!oldSet) return;
      const mappedStatus = nextDocStatus === 'Approved' ? 'Accepted & Settled' : nextDocStatus;
      const nextSet = await tx.cashierSettlement.update({
        where: { id: instance.entityId },
        data: {
          status: mappedStatus,
          ...(nextDocStatus === 'Approved' ? { acceptedById: actor.id, acceptedAt: new Date() } : {}),
          updateUserId: actor.id,
        },
      });
      if (this.glAccounting && nextDocStatus === 'Approved') {
        await postApprovedCashierSettlementGl(tx, this.glAccounting, instance.entityId, actor.id);
      } else if (this.glAccounting && ['Rejected', 'Draft', 'Cancelled'].includes(nextDocStatus)) {
        await this.glAccounting.reverseBySource(
          {
            sourceEntityType: 'cashier_settlement',
            sourceEntityId: instance.entityId,
            reason: comment || auditStep,
            userId: actor.id,
          },
          tx,
        );
      }
      if (this.changeLogService) {
        await this.changeLogService.logAction({
          action: changeAction,
          tableName: 'CashierSettlement',
          recordId: instance.entityId,
          recordCode: instance.docNo,
          oldValues: oldSet,
          newValues: nextSet,
          description: auditStep,
          actor,
          tx,
        });
      }
    } else if (instance.entityType === 'main_cash_collection') {
      const oldRec = await tx.cashCollectionReceipt.findUnique({ where: { id: instance.entityId } });
      if (!oldRec) return;
      const mappedRecStatus =
        nextDocStatus === 'Approved' ? 'Posted to General Ledger' : nextDocStatus;
      const nextRec = await tx.cashCollectionReceipt.update({
        where: { id: instance.entityId },
        data: {
          postedStatus: mappedRecStatus,
          ...(nextDocStatus === 'Approved' ? { postedById: actor.id, postedByName: actor.fullName } : {}),
          updateUserId: actor.id,
        },
      });
      if (nextDocStatus === 'Approved') {
        if (oldRec.settlementId && tx.cashierSettlement?.findUnique && tx.cashierSettlement?.update) {
          const linkedSet = await tx.cashierSettlement.findUnique({ where: { id: oldRec.settlementId } });
          if (linkedSet && ['Pending', 'Pending Acceptance', 'Submitted', 'Under Review'].includes(linkedSet.status)) {
            await tx.cashierSettlement.update({
              where: { id: linkedSet.id },
              data: {
                status: 'Accepted & Settled',
                acceptedById: actor.id,
                acceptedAt: new Date(),
                updateUserId: actor.id,
              },
            });
          }
        }
        if (this.glAccounting) {
          await postApprovedMainCashReceiptGl(
            tx,
            this.glAccounting,
            instance.entityId,
            actor.id,
            actor.employeeId ?? null,
          );
        }
      } else if (this.glAccounting && ['Rejected', 'Draft', 'Cancelled'].includes(nextDocStatus)) {
        await this.glAccounting.reverseBySource(
          {
            sourceEntityType: 'cash_collection_receipt',
            sourceEntityId: instance.entityId,
            reason: comment || auditStep,
            userId: actor.id,
          },
          tx,
        );
      }
      if (this.changeLogService) {
        await this.changeLogService.logAction({
          action: changeAction,
          tableName: 'CashCollectionReceipt',
          recordId: instance.entityId,
          recordCode: instance.docNo,
          oldValues: oldRec,
          newValues: nextRec,
          description: auditStep,
          actor,
          tx,
        });
      }
    } else if (instance.entityType === 'main_cashier_settlement') {
      const oldSet = await tx.mainCashierSettlement.findUnique({ where: { id: instance.entityId } });
      if (!oldSet) return;
      const nextSet = await tx.mainCashierSettlement.update({
        where: { id: instance.entityId },
        data: { status: nextDocStatus, updateUserId: actor.id },
      });
      if (this.glAccounting && nextDocStatus === 'Approved') {
        await postApprovedMainCashierSettlementGl(tx, this.glAccounting, instance.entityId, actor.id);
      } else if (this.glAccounting && ['Rejected', 'Draft', 'Cancelled'].includes(nextDocStatus)) {
        await this.glAccounting.reverseBySource(
          {
            sourceEntityType: 'main_cashier_settlement',
            sourceEntityId: instance.entityId,
            reason: comment || auditStep,
            userId: actor.id,
          },
          tx,
        );
      }
      if (this.changeLogService) {
        await this.changeLogService.logAction({
          action: changeAction,
          tableName: 'MainCashierSettlement',
          recordId: instance.entityId,
          recordCode: instance.docNo,
          oldValues: oldSet,
          newValues: nextSet,
          description: auditStep,
          actor,
          tx,
        });
      }
    } else if (instance.entityType === 'payout_reimbursement') {
      const oldReimb = await tx.cashierPayoutReimbursement.findUnique({ where: { id: instance.entityId } });
      if (!oldReimb) return;
      const mappedReimbStatus = nextDocStatus === 'Approved' ? 'Completed' : nextDocStatus;
      const nextReimb = await tx.cashierPayoutReimbursement.update({
        where: { id: instance.entityId },
        data: { status: mappedReimbStatus, updateUserId: actor.id },
      });
      if (nextDocStatus === 'Approved') {
        await finalizeAndPostApprovedPayoutReimbursementGl(
          tx,
          this.glAccounting,
          instance.entityId,
          actor.id,
        );
      } else if (['Rejected', 'Draft', 'Cancelled'].includes(nextDocStatus)) {
        // Release reserved items so rejected reimbursement vouchers can be included in a fresh reimbursement
        if (oldReimb.status === 'Pending Approval' && tx.cashierPayoutReimbursementItem?.deleteMany) {
          await tx.cashierPayoutReimbursementItem.deleteMany({
            where: { reimbursementId: instance.entityId },
          });
        }
        if (this.glAccounting) {
          await this.glAccounting.reverseBySource(
            {
              sourceEntityType: 'cashier_payout_reimbursement',
              sourceEntityId: instance.entityId,
              reason: comment || auditStep,
              userId: actor.id,
            },
            tx,
          );
        }
      }
      if (this.changeLogService) {
        await this.changeLogService.logAction({
          action: changeAction,
          tableName: 'CashierPayoutReimbursement',
          recordId: instance.entityId,
          recordCode: instance.docNo,
          oldValues: oldReimb,
          newValues: nextReimb,
          description: auditStep,
          actor,
          tx,
        });
      }
    } else if (instance.entityType === 'outlet_bank_deposit') {
      const oldBd = await tx.outletBankDeposit.findUnique({
        where: { id: instance.entityId },
        include: { collectionItems: true },
      });
      if (!oldBd) return;
      const mappedStatus =
        nextDocStatus === 'Approved'
          ? oldBd.processFlowDecision === 'bank'
            ? 'Completed Deposit'
            : 'Carried Forward'
          : nextDocStatus;
      const nextBd = await tx.outletBankDeposit.update({
        where: { id: instance.entityId },
        data: { status: mappedStatus, updateUserId: actor.id },
      });
      if (nextDocStatus === 'Approved') {
        if (oldBd.processFlowDecision === 'bank' && oldBd.collectionItems.length > 0) {
          const fullySettledIds = oldBd.collectionItems
            .filter((item) => item.cashDepositId != null && toDecimal(item.balance).lte(0.009))
            .map((item) => item.cashDepositId as number);
          if (fullySettledIds.length > 0) {
            await tx.cashDeposit.updateMany({
              where: { id: { in: fullySettledIds }, status: { in: ['Approved', 'Submitted', 'Handover Verified'] } },
              data: { status: 'Posted', updateUserId: actor.id },
            });
          }
        }
        if (this.glAccounting) {
          await postApprovedOutletBankDepositGl(
            tx,
            this.glAccounting,
            instance.entityId,
            actor.id,
            actor.employeeId ?? null,
          );
        }
      } else if (this.glAccounting && ['Rejected', 'Draft', 'Cancelled'].includes(nextDocStatus)) {
        await this.glAccounting.reverseBySource(
          {
            sourceEntityType: 'outlet_bank_deposit',
            sourceEntityId: instance.entityId,
            reason: comment || auditStep,
            userId: actor.id,
          },
          tx,
        );
      }
      if (this.changeLogService) {
        await this.changeLogService.logAction({
          action: changeAction,
          tableName: 'OutletBankDeposit',
          recordId: instance.entityId,
          recordCode: instance.docNo,
          oldValues: oldBd,
          newValues: nextBd,
          description: auditStep,
          actor,
          tx,
        });
      }
    } else if (instance.entityType === 'float_reimbursement') {
      const oldFr = await tx.floatReimbursement.findUnique({ where: { id: instance.entityId } });
      if (!oldFr) return;
      const wasAlreadyApproved = oldFr.status === 'Approved';
      const nextFr = await tx.floatReimbursement.update({
        where: { id: instance.entityId },
        data: {
          status: nextDocStatus,
          updateUserId: actor.id,
        },
      });
      if (nextDocStatus === 'Approved' && toDecimal(oldFr.reimburseAmount).gt(0)) {
        const floatAcc =
          oldFr.floatAccountId && tx.floatAccount?.findUnique
            ? await tx.floatAccount.findUnique({ where: { id: oldFr.floatAccountId } })
            : null;
        const bankAcc =
          oldFr.bankAccountId && tx.bankAccount?.findUnique
            ? await tx.bankAccount.findUnique({ where: { id: oldFr.bankAccountId } })
            : null;
        const isDirectPettyCash = oldFr.reimbursementType === 'Direct Petty Cash';
        if (!isDirectPettyCash && floatAcc && !wasAlreadyApproved && typeof tx.floatAccount?.update === 'function') {
          const nextFloatBal = roundMoney(toDecimal(floatAcc.currentBalance).plus(toDecimal(oldFr.reimburseAmount)));
          await tx.floatAccount.update({
            where: { id: floatAcc.id },
            data: {
              currentBalance: toPrismaDecimal(nextFloatBal),
              updateUserId: actor.id,
            },
          });
        }
        if (this.glAccounting) {
          await this.glAccounting.postJournalEntry({
            postingDate: oldFr.docDate,
            documentDate: oldFr.docDate,
            companyId: oldFr.companyId,
            branchId: oldFr.branchId,
            outletId: oldFr.outletId,
            sourceEntityType: 'float_reimbursement',
            sourceEntityId: oldFr.id,
            sourceDocNo: oldFr.docNo,
            sourceEventKey: `float_reimbursement:${oldFr.id}:POST`,
            memo: `Petty Cash Float Reimbursement ${oldFr.docNo} (${oldFr.floatAccountName})`,
            userId: actor.id,
            enforceCashGlBalance: false,
            lines: isDirectPettyCash
              ? [
                  {
                    mappingKey: GL_MAPPING_KEYS.EMPLOYEE_PAYABLE_CLEARING,
                    currencyCode: oldFr.baseCurrencyCode || 'MVR',
                    exRate: new Decimal(1),
                    debitAmount: toDecimal(oldFr.reimburseAmount),
                    branchId: oldFr.branchId,
                    outletId: oldFr.outletId,
                    description: `Clear Direct Petty Cash Bill Payable (${oldFr.docNo})`,
                  },
                  {
                    ...(bankAcc?.glAccountId
                      ? { glAccountId: bankAcc.glAccountId }
                      : floatAcc?.glAccountId
                        ? { glAccountId: floatAcc.glAccountId }
                        : { mappingKey: GL_MAPPING_KEYS.BANK_MAIN_ACCOUNT }),
                    currencyCode: oldFr.baseCurrencyCode || 'MVR',
                    exRate: new Decimal(1),
                    creditAmount: toDecimal(oldFr.reimburseAmount),
                    branchId: oldFr.branchId,
                    outletId: oldFr.outletId,
                    floatAccountId: oldFr.floatAccountId,
                    bankAccountId: oldFr.bankAccountId,
                    description: `Direct Petty Cash Reimbursement funding (${oldFr.floatAccountName})`,
                  },
                ]
              : [
                  {
                    ...(floatAcc?.glAccountId
                      ? { glAccountId: floatAcc.glAccountId }
                      : bankAcc?.glAccountId
                        ? { glAccountId: bankAcc.glAccountId }
                        : { mappingKey: GL_MAPPING_KEYS.PETTY_CASH_FLOAT }),
                    currencyCode: oldFr.baseCurrencyCode || 'MVR',
                    exRate: new Decimal(1),
                    debitAmount: toDecimal(oldFr.reimburseAmount),
                    branchId: oldFr.branchId,
                    outletId: oldFr.outletId,
                    floatAccountId: oldFr.floatAccountId,
                    bankAccountId: oldFr.bankAccountId,
                    description: `Replenish Petty Cash Float (${oldFr.floatAccountName})`,
                  },
                  {
                    mappingKey: GL_MAPPING_KEYS.BANK_MAIN_ACCOUNT,
                    currencyCode: oldFr.baseCurrencyCode || 'MVR',
                    exRate: new Decimal(1),
                    creditAmount: toDecimal(oldFr.reimburseAmount),
                    branchId: oldFr.branchId,
                    outletId: oldFr.outletId,
                    description: `Treasury Bank Funding for Float Reimbursement ${oldFr.docNo}`,
                  },
                ],
            tx,
          });
        }
      } else if (this.glAccounting && ['Rejected', 'Draft', 'Cancelled'].includes(nextDocStatus)) {
        await this.glAccounting.reverseBySource(
          {
            sourceEntityType: 'float_reimbursement',
            sourceEntityId: instance.entityId,
            reason: comment || auditStep,
            userId: actor.id,
          },
          tx,
        );
      }
      if (this.changeLogService) {
        await this.changeLogService.logAction({
          action: changeAction,
          tableName: 'FloatReimbursement',
          recordId: instance.entityId,
          recordCode: instance.docNo,
          oldValues: oldFr,
          newValues: nextFr,
          description: auditStep,
          actor,
          tx,
        });
      }
    } else if (instance.entityType === 'manual_journal') {
      const oldJe = await tx.glJournalEntry.findUnique({ where: { id: instance.entityId } });
      if (!oldJe) return;
      const mappedJeStatus =
        nextDocStatus === 'Approved'
          ? 'Approved'
          : nextDocStatus === 'In Review'
            ? 'Pending Approval'
            : nextDocStatus === 'Draft'
              ? 'Draft'
              : 'Rejected';
      const nextJe = await tx.glJournalEntry.update({
        where: { id: instance.entityId },
        data: {
          status: mappedJeStatus,
          ...(mappedJeStatus === 'Approved' ? { approvedById: actor.id, approvedAt: new Date() } : {}),
          ...(mappedJeStatus === 'Rejected' && comment ? { rejectionReason: comment } : {}),
          updateUserId: actor.id,
        },
      });
      if (this.changeLogService) {
        await this.changeLogService.logAction({
          action: changeAction,
          tableName: 'GlJournalEntry',
          recordId: instance.entityId,
          recordCode: instance.docNo,
          oldValues: oldJe,
          newValues: nextJe,
          description: auditStep,
          actor,
          tx,
        });
      }
    }
  }

  // ==========================================================================
  // 6. SAP B1 DECISION EXECUTION, BATCH DECIDE, CANCEL & RESTORE
  // ==========================================================================

  async decide(
    actor: AuthenticatedUser,
    instanceId: number,
    dto: ApprovalDecisionDto,
  ) {
    const instance = await this.prisma.approvalInstance.findUnique({
      where: { id: instanceId },
      include: {
        template: {
          include: {
            stages: {
              include: {
                stage: { include: { approvers: true } },
              },
              orderBy: { stageOrder: 'asc' },
            },
          },
        },
        decisions: true,
      },
    });

    if (!instance) {
      throw new NotFoundException(`Approval request #${instanceId} not found.`);
    }
    if (!['Pending', 'In Review'].includes(instance.status)) {
      throw new BadRequestException(
        `Approval request #${instanceId} is already finalized with status "${instance.status}".`,
      );
    }

    // Strict Maker != Checker enforcement
    if (instance.submittedById === actor.id) {
      throw new ForbiddenException(
        'Maker-Checker control violation: the submitter cannot approve or verify their own document.',
      );
    }

    const activeTemplateStage = instance.template?.stages.find(
      (s) => s.stageOrder === instance.currentStageOrder,
    );
    const activeStage = activeTemplateStage?.stage || null;
    const assignedActiveApprover = activeStage
      ? activeStage.approvers.find((a) => a.userId === actor.id) || null
      : null;

    // Entity scope enforcement for non-ADM approvers:
    // Explicitly assigned Stage Approvers are authorized by the SAP B1 Approval Stage definition
    // to decide approvals routed to them even across companies/outlets (e.g., central Finance Approver
    // approving Head Office / cross-company documents). Unassigned/fallback approvers stay bound to scope.
    if (!isUnrestrictedAdmin(actor) && !assignedActiveApprover) {
      if (instance.companyId && actor.companyIds.length > 0 && !actor.companyIds.includes(instance.companyId)) {
        throw new ForbiddenException(
          'You are not authorized to decide approvals outside your assigned Company scope.',
        );
      }
      if (instance.outletId && actor.outletIds.length > 0 && !actor.outletIds.includes(instance.outletId)) {
        throw new ForbiddenException(
          'You are not authorized to decide approvals outside your assigned Outlet scope.',
        );
      }
    }

    const normalizedDecision: 'approve' | 'clarify' | 'reject' =
      dto.decision === 'hold' ? 'clarify' : dto.decision;
    const effectiveDto: ApprovalDecisionDto = {
      ...dto,
      decision: normalizedDecision,
    };

    if ((effectiveDto.decision === 'reject' || effectiveDto.decision === 'clarify') && !effectiveDto.comment?.trim()) {
      throw new BadRequestException(
        'A clear operational reason/comment is required when rejecting or putting a document on hold / clarification.',
      );
    }

    // Enforce SAP B1 stage assignment & max signing limit for non-ADM approvers
    if (actor.roleCode !== 'ADM') {
      if (activeStage) {
        if (!assignedActiveApprover) {
          throw new ForbiddenException(
            `You are not an authorized approver for Stage ${instance.currentStageOrder} ("${activeStage.name}").`,
          );
        }
        if (
          effectiveDto.decision === 'approve' &&
          toDecimal(assignedActiveApprover.maxLimitBase).gt(0) &&
          toDecimal(assignedActiveApprover.maxLimitBase).lt(toDecimal(instance.amountBase))
        ) {
          throw new ForbiddenException(
            `Document amount (${instance.baseCurrencyCode} ${toNumber(instance.amountBase).toFixed(2)}) exceeds your signing limit (${instance.baseCurrencyCode} ${toNumber(assignedActiveApprover.maxLimitBase).toFixed(2)}) for stage "${activeStage.name}".`,
          );
        }
      } else if (!actor.permissions?.approvals?.approve) {
        throw new ForbiddenException('You do not have approval authorization for this document.');
      }
    }

    // Prevent duplicate decision by same user in the same stage
    const alreadyDecidedThisStage = instance.decisions.some(
      (d) => d.stageOrder === instance.currentStageOrder && d.decidedById === actor.id,
    );
    if (alreadyDecidedThisStage) {
      throw new BadRequestException('You have already recorded a decision for this approval stage.');
    }

    const result = await this.prisma.$transaction(async (tx) => {
      // Optimistic concurrency guard inside transaction
      const claimed = await tx.approvalInstance.updateMany({
        where: {
          id: instance.id,
          status: instance.status,
          currentStageOrder: instance.currentStageOrder,
        },
        data: { updateUserId: actor.id },
      });
      if (claimed.count === 0) {
        throw new BadRequestException(
          'This approval request was updated concurrently by another user. Please refresh and try again.',
        );
      }

      await tx.approvalDecision.create({
        data: {
          instanceId: instance.id,
          stageId: activeStage?.id || null,
          stageOrder: instance.currentStageOrder,
          decidedById: actor.id,
          decision: effectiveDto.decision,
          comment: effectiveDto.comment?.trim() || null,
          createUserId: actor.id,
          updateUserId: actor.id,
        },
      });

      const priorStageDecisions = instance.decisions.filter(
        (d) => d.stageOrder === instance.currentStageOrder,
      );
      let nextInstanceStatus = instance.status;
      let nextStageOrder = instance.currentStageOrder;
      let nextDocStatus: string;
      let auditStep: string;
      let advancedToStage = false;

      if (effectiveDto.decision === 'approve') {
        const approvalsInStage =
          priorStageDecisions.filter((d) => d.decision === 'approve').length + 1;
        const requiredInStage = activeStage?.noOfApproval || 1;

        if (approvalsInStage < requiredInStage) {
          nextInstanceStatus = 'In Review';
          nextDocStatus = 'In Review';
          auditStep = `Stage ${instance.currentStageOrder} partial approval (${approvalsInStage}/${requiredInStage}) by ${actor.roleName}`;
        } else if (instance.currentStageOrder < instance.totalStages) {
          nextStageOrder = instance.currentStageOrder + 1;
          nextInstanceStatus = 'In Review';
          nextDocStatus = 'In Review';
          advancedToStage = true;
          auditStep = `Stage ${instance.currentStageOrder} (${activeStage?.name || 'Review'}) approved — advanced to Stage ${nextStageOrder}/${instance.totalStages}`;
        } else {
          nextInstanceStatus = 'Approved';
          nextDocStatus = 'Approved';
          auditStep = `Final Stage ${instance.currentStageOrder}/${instance.totalStages} Approved by ${actor.roleName}`;
        }
      } else if (effectiveDto.decision === 'clarify') {
        nextInstanceStatus = 'Clarification';
        nextDocStatus = 'Rejected';
        auditStep = `Returned for Clarification at Stage ${instance.currentStageOrder}: ${dto.comment}`;
      } else {
        const rejectionsInStage =
          priorStageDecisions.filter((d) => d.decision === 'reject').length + 1;
        const approvalsInStage =
          priorStageDecisions.filter((d) => d.decision === 'approve').length;
        const requiredRejects = activeStage?.noOfReject || 1;
        const requiredApprovals = activeStage?.noOfApproval || 1;

        // Quorum deadlock check: can remaining undecided approvers still satisfy requiredApprovals?
        const eligibleApprovers = (activeStage?.approvers || []).filter(
          (a) => a.userId !== instance.submittedById,
        );
        const decidedUserIds = new Set([...priorStageDecisions.map((d) => d.decidedById), actor.id]);
        const remainingUndecided = eligibleApprovers.filter((a) => !decidedUserIds.has(a.userId)).length;
        const quorumUnreachable =
          eligibleApprovers.length > 0 && approvalsInStage + remainingUndecided < requiredApprovals;

        if (rejectionsInStage >= requiredRejects || quorumUnreachable) {
          nextInstanceStatus = 'Rejected';
          nextDocStatus = 'Rejected';
          auditStep =
            rejectionsInStage >= requiredRejects
              ? `Rejected at Stage ${instance.currentStageOrder}: ${dto.comment}`
              : `Rejected at Stage ${instance.currentStageOrder} (approval quorum ${requiredApprovals} no longer reachable): ${dto.comment}`;
        } else {
          nextInstanceStatus = 'In Review';
          nextDocStatus = 'In Review';
          auditStep = `Stage ${instance.currentStageOrder} partial rejection (${rejectionsInStage}/${requiredRejects}): ${dto.comment}`;
        }
      }

      const updatedInstance = await tx.approvalInstance.update({
        where: { id: instance.id },
        data: {
          currentStageOrder: nextStageOrder,
          status: nextInstanceStatus,
          completedAt: ['Approved', 'Rejected', 'Clarification'].includes(nextInstanceStatus)
            ? new Date()
            : null,
          updateUserId: actor.id,
        },
      });

      const remarkNote = effectiveDto.comment?.trim()
        ? `${effectiveDto.decision === 'approve' ? 'Approver' : effectiveDto.decision === 'clarify' ? 'Hold / Clarification' : 'Returned'}: ${effectiveDto.comment.trim()}`
        : undefined;
      const changeAction = effectiveDto.decision === 'approve' ? 'APPROVE' : 'REJECT';

      await this.syncParentDocumentStatus(
        tx,
        instance,
        nextDocStatus,
        actor,
        remarkNote,
        auditStep,
        changeAction,
        dto.comment,
      );

      await this.auditService.log({
        entityType: instance.entityType,
        entityId: instance.entityId,
        docNo: instance.docNo,
        action: effectiveDto.decision.toUpperCase(),
        step: auditStep,
        fromStatus: instance.status,
        toStatus: nextDocStatus,
        performedById: actor.id,
        performedByName: `${actor.fullName}${actor.empNo ? ` (${actor.empNo})` : ''}`,
        remarks: dto.comment || null,
        tx,
      });

      return { updatedInstance, nextDocStatus, auditStep, advancedToStage, nextStageOrder };
    });

    // Notify submitter with clear decision outcome & actor details
    const submitterTitle =
      result.updatedInstance.status === 'Approved'
        ? `Approved: ${instance.docNo}`
        : result.advancedToStage
          ? `Stage ${instance.currentStageOrder} Approved: ${instance.docNo}`
          : result.updatedInstance.status === 'Clarification'
            ? `Clarification Needed: ${instance.docNo}`
            : result.updatedInstance.status === 'Rejected'
              ? `Rejected: ${instance.docNo}`
              : `${instance.docNo} — ${result.nextDocStatus}`;

    await this.notificationsService
      .createSystemAlert({
        title: submitterTitle,
        message: `${actor.fullName}: ${result.auditStep}`,
        severity:
          effectiveDto.decision === 'approve'
            ? 'info'
            : effectiveDto.decision === 'reject'
              ? 'error'
              : 'warning',
        entityType: instance.entityType,
        entityId: instance.entityId,
        recipientUserId: instance.submittedById,
      })
      .catch(() => undefined);

    // Notify ONLY relevant next stage authorizers if stage advanced
    if (result.advancedToStage) {
      const nextStageRow = instance.template?.stages.find((s) => s.stageOrder === result.nextStageOrder);
      const nextApproverIds = this.resolveRelevantStageApproverIds(
        nextStageRow?.stage?.approvers,
        instance.submittedById,
        toNumber(instance.amountBase),
      );
      await this.notifyStageApprovers(
        nextApproverIds,
        instance.docNo,
        instance.entityType,
        instance.entityId,
        nextStageRow?.stage?.name || `Stage ${result.nextStageOrder}`,
        toNumber(instance.amountBase),
        instance.baseCurrencyCode,
      );
    }

    return {
      id: result.updatedInstance.id,
      docNo: instance.docNo,
      status: result.updatedInstance.status,
      documentStatus: result.nextDocStatus,
      currentStageOrder: result.updatedInstance.currentStageOrder,
      totalStages: result.updatedInstance.totalStages,
      message: result.auditStep,
    };
  }

  async batchDecide(actor: AuthenticatedUser, dto: BatchApprovalDecisionDto) {
    if (!dto.decisions || dto.decisions.length === 0) {
      throw new BadRequestException('Select at least one approval decision to process.');
    }
    const results: Array<{
      instanceId: number;
      success: boolean;
      docNo?: string;
      status?: string;
      documentStatus?: string;
      message?: string;
      error?: string;
    }> = [];

    for (const item of dto.decisions) {
      try {
        const res = await this.decide(actor, item.instanceId, {
          decision: item.decision,
          comment: item.comment,
        });
        results.push({
          instanceId: item.instanceId,
          success: true,
          docNo: res.docNo,
          status: res.status,
          documentStatus: res.documentStatus,
          message: res.message,
        });
      } catch (err) {
        results.push({
          instanceId: item.instanceId,
          success: false,
          error: err instanceof Error ? err.message : 'Decision failed',
        });
      }
    }

    const succeeded = results.filter((r) => r.success).length;
    const failed = results.length - succeeded;
    return { total: results.length, succeeded, failed, results };
  }

  async cancelApprovalRequest(actor: AuthenticatedUser, instanceId: number, reason?: string) {
    const instance = await this.prisma.approvalInstance.findUnique({
      where: { id: instanceId },
      include: {
        template: {
          include: {
            stages: {
              include: { stage: { include: { approvers: true } } },
            },
          },
        },
      },
    });
    if (!instance) throw new NotFoundException(`Approval request #${instanceId} not found.`);
    if (!['Pending', 'In Review'].includes(instance.status)) {
      throw new BadRequestException(`Only Pending or In Review approval requests can be cancelled (current: "${instance.status}").`);
    }
    if (instance.submittedById !== actor.id && actor.roleCode !== 'ADM') {
      throw new ForbiddenException('Only the Originator or a System Administrator can cancel this approval request.');
    }

    const note = reason?.trim() || 'Withdrawn / Cancelled by Originator';

    await this.prisma.$transaction(async (tx) => {
      await tx.approvalInstance.update({
        where: { id: instanceId },
        data: {
          status: 'Cancelled',
          completedAt: new Date(),
          updateUserId: actor.id,
        },
      });

      const auditStep = `Approval request cancelled (${note}) — source document reverted to Draft`;
      await this.syncParentDocumentStatus(
        tx,
        instance,
        'Draft',
        actor,
        `Approval Cancelled: ${note}`,
        auditStep,
        'CANCEL',
        note,
      );

      await this.auditService.log({
        entityType: instance.entityType,
        entityId: instance.entityId,
        docNo: instance.docNo,
        action: 'APPROVAL_CANCEL',
        step: auditStep,
        fromStatus: instance.status,
        toStatus: 'Draft',
        performedById: actor.id,
        performedByName: actor.fullName,
        remarks: note,
        tx,
      });
    });

    // Notify current stage authorizers that the pending approval was cancelled
    const activeStageRow = instance.template?.stages?.find(
      (s) => s.stageOrder === instance.currentStageOrder,
    );
    const activeApproverIds = this.resolveRelevantStageApproverIds(
      activeStageRow?.stage?.approvers,
      actor.id,
      toNumber(instance.amountBase),
    );
    if (activeApproverIds.length > 0 && this.notificationsService) {
      const alerts = activeApproverIds.map((uid) => ({
        title: `Approval Cancelled: ${instance.docNo}`,
        message: `${actor.fullName} cancelled approval request ${instance.docNo} (${note}).`,
        severity: 'info',
        entityType: instance.entityType,
        entityId: instance.entityId,
        recipientUserId: uid,
        channel: 'system',
      }));
      if (typeof this.notificationsService.createBulkSystemAlerts === 'function') {
        await this.notificationsService.createBulkSystemAlerts(alerts).catch(() => undefined);
      }
    }

    return {
      id: instanceId,
      docNo: instance.docNo,
      status: 'Cancelled',
      documentStatus: 'Draft',
      message: `Approval request for ${instance.docNo} cancelled; document reverted to Draft.`,
    };
  }

  async restoreApprovalRequest(actor: AuthenticatedUser, instanceId: number) {
    const instance = await this.prisma.approvalInstance.findUnique({ where: { id: instanceId } });
    if (!instance) throw new NotFoundException(`Approval request #${instanceId} not found.`);
    if (!['Rejected', 'Clarification', 'Cancelled'].includes(instance.status)) {
      throw new BadRequestException(`Only Rejected, Clarification, or Cancelled approval requests can be restored to Draft.`);
    }
    if (instance.submittedById !== actor.id && actor.roleCode !== 'ADM') {
      throw new ForbiddenException('Only the Originator or a System Administrator can restore this document to Draft.');
    }

    await this.prisma.$transaction(async (tx) => {
      const auditStep = `Restored ${instance.docNo} to Draft for revision and resubmission`;
      await this.syncParentDocumentStatus(
        tx,
        instance,
        'Draft',
        actor,
        'Restored to Draft for resubmission',
        auditStep,
        'STATUS_CHANGE',
      );

      await this.auditService.log({
        entityType: instance.entityType,
        entityId: instance.entityId,
        docNo: instance.docNo,
        action: 'APPROVAL_RESTORE',
        step: auditStep,
        fromStatus: instance.status,
        toStatus: 'Draft',
        performedById: actor.id,
        performedByName: actor.fullName,
        tx,
      });
    });

    return {
      id: instanceId,
      docNo: instance.docNo,
      documentStatus: 'Draft',
      message: `Document ${instance.docNo} restored to Draft and ready for revision & resubmission.`,
    };
  }

  /**
   * Direct helper when approve/reject is triggered from a module screen or RightDrawer
   * using (entityType, entityId) instead of approvalInstanceId.
   */
  async decideByEntity(
    actor: AuthenticatedUser,
    entityType: ApprovalEntityType,
    entityId: number,
    dto: ApprovalDecisionDto,
  ) {
    const open = await this.prisma.approvalInstance.findFirst({
      where: {
        entityType,
        entityId,
        status: { in: ['Pending', 'In Review'] },
      },
      orderBy: { createdAt: 'desc' },
    });

    if (open) {
      return this.decide(actor, open.id, dto);
    }

    throw new BadRequestException(
      `No active pending approval instance found for ${entityType} #${entityId}. Submit the document for review first.`,
    );
  }

  // ==========================================================================
  // 8. LIVE SOURCE-DOCUMENT PREVIEW FOR APPROVAL CENTER (ALL 16+ DOC TYPES)
  // ==========================================================================

  private normalizePreviewDenominations(
    raw: unknown,
    fallbackCurrency: string,
  ): Array<{ currency: string; breakdown: Array<{ denom: string; count: number; total: number }>; grandTotal: number }> {
    if (!raw || typeof raw !== 'object') return [];
    const results: Array<{ currency: string; breakdown: Array<{ denom: string; count: number; total: number }>; grandTotal: number }> = [];
    const entries = Object.entries(raw as Record<string, unknown>);
    if (entries.length === 0) return [];

    // Check if flat { "100": 5, "50": 2 } vs nested { "MVR": { "100": 5 } }
    const isFlat = entries.every(([, val]) => typeof val === 'number' || typeof val === 'string');
    const grouped: Record<string, Record<string, number>> = isFlat
      ? { [fallbackCurrency]: raw as Record<string, number> }
      : (raw as Record<string, Record<string, number>>);

    for (const [cur, map] of Object.entries(grouped)) {
      if (!map || typeof map !== 'object') continue;
      const breakdown = Object.entries(map)
        .map(([denom, qty]) => {
          const dNum = Number(denom);
          const count = Number(qty) || 0;
          return {
            denom,
            count,
            total: Number.isFinite(dNum) ? Number((dNum * count).toFixed(2)) : 0,
          };
        })
        .filter((item) => item.count > 0)
        .sort((a, b) => Number(b.denom) - Number(a.denom));
      if (breakdown.length > 0) {
        const grandTotal = Number(breakdown.reduce((acc, x) => acc + x.total, 0).toFixed(2));
        results.push({ currency: cur, breakdown, grandTotal });
      }
    }
    return results;
  }

  async getDocumentPreview(user: AuthenticatedUser, instanceId: number) {
    const { instances, outletNameMap } = await this.fetchEnrichedInstances({ id: instanceId }, 1);
    const inst = instances[0];
    if (!inst) {
      throw new NotFoundException(`Approval request #${instanceId} not found.`);
    }

    const scope = await getEffectiveScope(this.prisma, user);
    const isApproverOnAnyStage = (inst.template?.stages || []).some((ts) =>
      (ts.stage?.approvers || []).some((a) => a.userId === user.id),
    );
    const hasDecided = inst.decisions.some((d) => d.decidedById === user.id);
    const isDirectParticipant =
      inst.submittedById === user.id || isApproverOnAnyStage || hasDecided;

    if (!scope.unrestricted && !isDirectParticipant) {
      if (inst.companyId && scope.companyIds.length > 0 && !scope.companyIds.includes(inst.companyId)) {
        throw new ForbiddenException('You do not have access to preview documents outside your assigned Company scope.');
      }
      if (inst.outletId && scope.outletIds.length > 0 && !scope.outletIds.includes(inst.outletId)) {
        throw new ForbiddenException('You do not have access to preview documents outside your assigned Outlet scope.');
      }
    }

    const serializedInstance = this.serializeInstance(inst, user, outletNameMap);
    const hasGlobalRead = user.roleCode === 'ADM' || Boolean(user.permissions?.approvals?.read);
    if (!hasGlobalRead && !serializedInstance.canCurrentUserApprove && !isDirectParticipant) {
      throw new ForbiddenException('You do not have permission to preview this approval document.');
    }

    const canonicalApprovalStatus = mapInstanceStatusToCanonical(inst.status);

    const [rawAttachments, rawGlEntries] = await Promise.all([
      typeof this.prisma.documentAttachment?.findMany === 'function'
        ? this.prisma.documentAttachment
            .findMany({
              where: { entityType: inst.entityType, entityId: inst.entityId },
              orderBy: { createdAt: 'desc' },
            })
            .catch(() => [])
        : Promise.resolve([]),
      typeof (this.prisma as unknown as { glJournalEntry?: { findMany?: Function } }).glJournalEntry?.findMany === 'function'
        ? this.prisma.glJournalEntry
            .findMany({
              where: {
                sourceEntityType: inst.entityType,
                sourceEntityId: inst.entityId,
                status: { not: 'Reversed' },
              },
              include: {
                lines: {
                  include: { glAccount: true },
                  orderBy: { lineNo: 'asc' },
                },
              },
              orderBy: { id: 'asc' },
            })
            .catch(() => [])
        : Promise.resolve([]),
    ]);

    const attachments = (rawAttachments || []).map((a) => ({
      id: a.id,
      fileName: a.fileName,
      fileSize: a.fileSizeLabel,
      mimeType: a.mimeType,
      docType: a.docType,
      remark: a.remark || '',
      uploadedBy: a.uploadedByName || '',
      uploadedAt: formatIsoDate(a.createdAt),
      downloadUrl: `/api/v1/attachments/${a.id}/download`,
    }));

    const glJournals = (rawGlEntries || []).map((je) => ({
      id: je.id,
      journalNo: je.entryNo,
      postingDate: formatIsoDate(je.postingDate),
      memo: je.memo || '',
      baseCurrency: je.baseCurrencyCode,
      totalDebit: toNumber(je.totalDebitBase),
      totalCredit: toNumber(je.totalCreditBase),
      lines: (je.lines || []).map((l) => ({
        accountCode: l.glAccount?.code || '',
        accountName: l.glAccount?.name || '',
        currency: l.currencyCode,
        debit: toNumber(l.debitBase),
        credit: toNumber(l.creditBase),
        description: l.description || '',
      })),
    }));

    type PreviewField = { label: string; value: string; highlight?: boolean };
    type PreviewSection = {
      title: string;
      columns: Array<{ key: string; label: string; align?: 'left' | 'right' | 'center'; format?: 'currency' | 'number' | 'text' }>;
      rows: Array<Record<string, unknown>>;
      footer?: Record<string, unknown>;
    };

    let found = false;
    let documentStatus = inst.status;
    let docDate = formatIsoDate(inst.createdAt) || '';
    let currency = inst.baseCurrencyCode;
    let totalAmount = toNumber(inst.amountBase);
    let totalBaseAmount = toNumber(inst.amountBase);
    let remarks = '';
    const summaryFields: PreviewField[] = [];
    const sections: PreviewSection[] = [];
    let denominations: Array<{ currency: string; breakdown: Array<{ denom: string; count: number; total: number }>; grandTotal: number }> = [];

    const et = inst.entityType;
    const eid = inst.entityId;

    if (et === 'cash_deposit') {
      const doc = await this.prisma.cashDeposit.findUnique({
        where: { id: eid },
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
      if (doc) {
        found = true;
        documentStatus = doc.status;
        docDate = formatIsoDate(doc.collectionDate || doc.docDate) || '';
        currency = doc.baseCurrencyCode;
        totalAmount = toNumber(doc.totalBaseAmount);
        totalBaseAmount = toNumber(doc.totalBaseAmount);
        remarks = [doc.remark, doc.differenceNarration ? `Variance Note: ${doc.differenceNarration}` : ''].filter(Boolean).join(' | ');
        summaryFields.push(
          { label: 'Company', value: doc.company.name },
          { label: 'Branch', value: doc.branch.name },
          { label: 'Outlet', value: doc.outlet.name },
          { label: 'Collection Date / Time', value: `${formatIsoDate(doc.collectionDate)} ${doc.collectionTime || ''}`.trim() },
          { label: 'Envelope Reference', value: doc.envelopeNo || '-', highlight: true },
          { label: 'Collection Mode', value: doc.collectionMode === 'envelope' ? 'POS Envelope Handover' : 'Manual Collection' },
          { label: 'Assistant Cashier', value: `${doc.cashier.name} (${doc.cashier.empNo})` },
          { label: 'Cash Collector', value: `${doc.cashCollector.name} (${doc.cashCollector.empNo})` },
          { label: 'Payment Type', value: doc.paymentType.name },
          { label: 'Received From', value: doc.receiveFrom || '-' },
          { label: 'Total Difference', value: `${doc.baseCurrencyCode} ${toNumber(doc.totalDifferenceBase).toFixed(2)}`, highlight: Math.abs(toNumber(doc.totalDifferenceBase)) > 0.005 },
        );
        sections.push({
          title: 'Currency Collection Breakdown',
          columns: [
            { key: 'currency', label: 'Currency', align: 'left' },
            { key: 'submittedAmount', label: 'Submitted', align: 'right', format: 'number' },
            { key: 'amount', label: 'Collected', align: 'right', format: 'number' },
            { key: 'difference', label: 'Difference', align: 'right', format: 'number' },
            { key: 'exRate', label: 'Ex. Rate', align: 'right', format: 'number' },
            { key: 'baseAmount', label: 'Base Equivalent', align: 'right', format: 'currency' },
          ],
          rows: doc.currencies.map((c) => ({
            currency: c.currency.code,
            submittedAmount: toNumber(c.submittedAmount),
            amount: toNumber(c.amount),
            difference: toNumber(c.difference),
            exRate: toNumber(c.exRate, 4),
            baseAmount: toNumber(c.baseAmount),
          })),
          footer: {
            currency: 'Total',
            baseAmount: toNumber(doc.totalBaseAmount),
          },
        });
        const denomObj: Record<string, Record<string, number>> = {};
        for (const dn of doc.denominations) {
          const code = dn.currency.code;
          if (!denomObj[code]) denomObj[code] = {};
          const val = toNumber(dn.denominationValue, 2);
          denomObj[code][String(val)] = dn.noteCount;
        }
        denominations = this.normalizePreviewDenominations(denomObj, doc.baseCurrencyCode);
      }
    } else if (et === 'cashier_payment') {
      const doc = await this.prisma.cashierPayment.findUnique({
        where: { id: eid },
        include: { company: true, branch: true, outlet: true, currency: true },
      });
      if (doc) {
        found = true;
        documentStatus = doc.isReimbursed ? 'Reimbursed' : doc.approvalStatus;
        docDate = formatIsoDate(doc.paymentDate || doc.docDate) || '';
        currency = doc.currency.code;
        totalAmount = toNumber(doc.amount);
        totalBaseAmount = toNumber(doc.baseAmount);
        remarks = doc.narration || '';
        summaryFields.push(
          { label: 'Company', value: doc.company.name },
          { label: 'Branch', value: doc.branch.name },
          { label: 'Outlet', value: doc.outlet.name },
          { label: 'Payment Voucher No', value: doc.paymentVoucherNo, highlight: true },
          { label: 'Payment Date', value: formatIsoDate(doc.paymentDate) || '-' },
          { label: 'Cashier Level', value: doc.cashierLevel || 'Assistant Cashier' },
          { label: 'Cashier', value: doc.cashierName },
          { label: 'Float Account', value: doc.floatAccountName },
          { label: 'Cash Advance Type', value: doc.cashAdvanceType },
          { label: 'Payee / Supplier', value: `${doc.vendorName} (${doc.payeeType || 'Vendor'})`, highlight: true },
          { label: 'Requester', value: doc.requesterName },
          { label: 'Department', value: doc.departmentName },
          { label: 'Receipt Reference', value: doc.receiptNumber || '-' },
          { label: 'Balance After Payment', value: `${doc.currency.code} ${toNumber(doc.totalBalanceInHand).toFixed(2)}` },
        );
        denominations = this.normalizePreviewDenominations(doc.denominations, doc.currency.code);
      }
    } else if (et === 'main_cashier_payment') {
      const doc = await this.prisma.mainCashierPayment.findUnique({
        where: { id: eid },
        include: { company: true, branch: true, outlet: true, currency: true, floatAccount: { include: { assignedEmployee: true } } },
      });
      if (doc) {
        found = true;
        documentStatus = doc.isReimbursed ? 'Reimbursed' : doc.approvalStatus;
        docDate = formatIsoDate(doc.paymentDate || doc.docDate) || '';
        currency = doc.currency.code;
        totalAmount = toNumber(doc.amount);
        totalBaseAmount = toNumber(doc.baseAmount);
        remarks = doc.narration || '';
        summaryFields.push(
          { label: 'Company', value: doc.company.name },
          { label: 'Branch', value: doc.branch.name },
          { label: 'Outlet', value: doc.outlet.name },
          { label: 'Payment Voucher No', value: doc.paymentVoucherNo, highlight: true },
          { label: 'Payment Date', value: formatIsoDate(doc.paymentDate) || '-' },
          { label: 'Cashier Level', value: doc.cashierLevel || 'Main Cashier' },
          { label: 'Cashier', value: doc.floatAccount?.assignedEmployee?.name || 'Main Cashier' },
          { label: 'Float Account', value: doc.floatAccountName },
          { label: 'Cash Advance Type', value: doc.cashAdvanceType },
          { label: 'Payee / Supplier', value: `${doc.vendorName} (${doc.payeeType || 'Vendor'})`, highlight: true },
          { label: 'Requester', value: doc.requesterName },
          { label: 'Department', value: doc.departmentName },
          { label: 'Receipt Reference', value: doc.receiptNumber || '-' },
          { label: 'Balance After Payment', value: `${doc.balanceCurrency || doc.currency.code} ${toNumber(doc.totalBalanceInHand).toFixed(2)}` },
        );
        denominations = this.normalizePreviewDenominations(doc.denominations, doc.currency.code);
      }
    } else if (et === 'cashier_settlement') {
      const doc = await this.prisma.cashierSettlement.findUnique({
        where: { id: eid },
        include: { company: true, branch: true, outlet: true, lines: { include: { currency: true } } },
      });
      if (doc) {
        found = true;
        documentStatus = doc.status;
        docDate = formatIsoDate(doc.docDate) || '';
        currency = doc.baseCurrencyCode;
        totalAmount = toNumber(doc.totalTransferBase);
        totalBaseAmount = toNumber(doc.totalTransferBase);
        remarks = doc.narration || '';
        summaryFields.push(
          { label: 'Company', value: doc.company.name },
          { label: 'Branch', value: doc.branch.name },
          { label: 'Outlet', value: doc.outlet.name },
          { label: 'Settlement Period', value: `${formatIsoDate(doc.fromDate)} to ${formatIsoDate(doc.toDate)}` },
          { label: 'From Cashier', value: doc.fromCashierName, highlight: true },
          { label: 'To Cashier', value: doc.toCashierName, highlight: true },
          { label: 'Float Account', value: doc.floatAccountName || '-' },
        );
        sections.push({
          title: 'Currency Handover Breakdown',
          columns: [
            { key: 'currency', label: 'Currency', align: 'left' },
            { key: 'openingBalance', label: 'Opening', align: 'right', format: 'number' },
            { key: 'collection', label: 'Collected', align: 'right', format: 'number' },
            { key: 'cashOut', label: 'Cash Out', align: 'right', format: 'number' },
            { key: 'closingBalance', label: 'Closing', align: 'right', format: 'number' },
            { key: 'transferAmount', label: 'Handover', align: 'right', format: 'number' },
            { key: 'baseTransferAmt', label: 'Base Equivalent', align: 'right', format: 'currency' },
          ],
          rows: doc.lines.map((l) => ({
            currency: l.currency.code,
            openingBalance: toNumber(l.openingBalance),
            collection: toNumber(l.collection),
            cashOut: toNumber(l.cashOut),
            closingBalance: toNumber(l.closingBalance),
            transferAmount: toNumber(l.transferAmount),
            baseTransferAmt: toNumber(l.baseTransferAmt),
          })),
          footer: { currency: 'Total', baseTransferAmt: toNumber(doc.totalTransferBase) },
        });
        const denomObj: Record<string, Record<string, number>> = {};
        for (const l of doc.lines) {
          if (l.denominations && typeof l.denominations === 'object') {
            denomObj[l.currency.code] = l.denominations as Record<string, number>;
          }
        }
        denominations = this.normalizePreviewDenominations(denomObj, doc.baseCurrencyCode);
      }
    } else if (et === 'main_cash_collection') {
      const doc = await this.prisma.cashCollectionReceipt.findUnique({
        where: { id: eid },
        include: { company: true, branch: true, outlet: true, lines: { include: { currency: true } } },
      });
      if (doc) {
        found = true;
        documentStatus = doc.postedStatus;
        docDate = formatIsoDate(doc.receiptDate || doc.docDate) || '';
        currency = doc.baseCurrencyCode;
        totalAmount = toNumber(doc.receiptBaseAmt);
        totalBaseAmount = toNumber(doc.receiptBaseAmt);
        remarks = doc.narration || '';
        summaryFields.push(
          { label: 'Company', value: doc.company.name },
          { label: 'Branch', value: doc.branch.name },
          { label: 'Outlet', value: doc.outlet.name },
          { label: 'Receipt Voucher No', value: doc.receiptVoucherNo, highlight: true },
          { label: 'Linked Settlement Doc', value: doc.settledDocNo || '-' },
          { label: 'Received From', value: doc.receivedFromName },
          { label: 'Receipt Type', value: doc.receiptType },
          { label: 'Cash / Bank Account', value: doc.cashAccountName || doc.bankAccountName || '-' },
          { label: 'Difference', value: `${doc.baseCurrencyCode} ${toNumber(doc.differenceBaseAmt).toFixed(2)}` },
        );
        sections.push({
          title: 'Receipt Currency Lines',
          columns: [
            { key: 'currency', label: 'Currency', align: 'left' },
            { key: 'settlementAmount', label: 'Expected', align: 'right', format: 'number' },
            { key: 'receiptAmount', label: 'Received', align: 'right', format: 'number' },
            { key: 'difference', label: 'Difference', align: 'right', format: 'number' },
            { key: 'remark', label: 'Remark', align: 'left' },
          ],
          rows: doc.lines.map((l) => ({
            currency: l.currency.code,
            settlementAmount: toNumber(l.settlementAmount),
            receiptAmount: toNumber(l.receiptAmount),
            difference: toNumber(l.difference),
            remark: l.remark || '-',
          })),
        });
      }
    } else if (et === 'main_cashier_settlement') {
      const doc = await this.prisma.mainCashierSettlement.findUnique({
        where: { id: eid },
        include: { company: true, branch: true, outlet: true, lines: { include: { currency: true } } },
      });
      if (doc) {
        found = true;
        documentStatus = doc.status;
        docDate = formatIsoDate(doc.docDate) || '';
        currency = doc.baseCurrencyCode;
        totalAmount = toNumber(doc.totalTransferBase);
        totalBaseAmount = toNumber(doc.totalTransferBase);
        remarks = doc.narration || '';
        summaryFields.push(
          { label: 'Company', value: doc.company.name },
          { label: 'Branch', value: doc.branch.name },
          { label: 'Outlet', value: doc.outlet.name },
          { label: 'Settlement Period', value: `${formatIsoDate(doc.fromDate)} to ${formatIsoDate(doc.toDate)}` },
          { label: 'From Main Cashier', value: doc.fromCashierName, highlight: true },
          { label: 'Destination Bank', value: doc.toBankName, highlight: true },
        );
        sections.push({
          title: 'Bank Transfer Currency Lines',
          columns: [
            { key: 'currency', label: 'Currency', align: 'left' },
            { key: 'openingBalance', label: 'Opening', align: 'right', format: 'number' },
            { key: 'collection', label: 'Collected', align: 'right', format: 'number' },
            { key: 'cashOut', label: 'Cash Out', align: 'right', format: 'number' },
            { key: 'closingBalance', label: 'Closing', align: 'right', format: 'number' },
            { key: 'transferAmount', label: 'Bank Transfer', align: 'right', format: 'number' },
            { key: 'baseTransferAmt', label: 'Base Equivalent', align: 'right', format: 'currency' },
          ],
          rows: doc.lines.map((l) => ({
            currency: l.currency.code,
            openingBalance: toNumber(l.openingBalance),
            collection: toNumber(l.collection),
            cashOut: toNumber(l.cashOut),
            closingBalance: toNumber(l.closingBalance),
            transferAmount: toNumber(l.transferAmount),
            baseTransferAmt: toNumber(l.baseTransferAmt),
          })),
          footer: { currency: 'Total', baseTransferAmt: toNumber(doc.totalTransferBase) },
        });
      }
    } else if (et === 'payout_reimbursement') {
      const doc = await this.prisma.cashierPayoutReimbursement.findUnique({
        where: { id: eid },
        include: { company: true, branch: true, items: true },
      });
      if (doc) {
        found = true;
        documentStatus = doc.status;
        docDate = formatIsoDate(doc.docDate) || '';
        currency = doc.baseCurrencyCode;
        totalAmount = toNumber(doc.totalSettledAmount);
        totalBaseAmount = toNumber(doc.totalSettledAmount);
        remarks = doc.remark || '';
        summaryFields.push(
          { label: 'Company', value: doc.company.name },
          { label: 'Branch', value: doc.branch.name },
          { label: 'Period', value: `${formatIsoDate(doc.fromDate)} to ${formatIsoDate(doc.toDate)}` },
          { label: 'Reimbursement Bank / Cash Account', value: doc.bankAccountName, highlight: true },
          { label: 'Included Vouchers', value: `${doc.items.length} item(s)` },
        );
        sections.push({
          title: 'Reimbursed Payout Vouchers',
          columns: [
            { key: 'paymentDocNo', label: 'Voucher No', align: 'left' },
            { key: 'paymentDate', label: 'Date', align: 'left' },
            { key: 'cashierName', label: 'Cashier', align: 'left' },
            { key: 'cashAdvanceType', label: 'Type', align: 'left' },
            { key: 'currencyCode', label: 'Currency', align: 'left' },
            { key: 'settleAmount', label: 'Settled Amount', align: 'right', format: 'number' },
          ],
          rows: doc.items.map((i) => ({
            paymentDocNo: i.paymentDocNo,
            paymentDate: formatIsoDate(i.paymentDate),
            cashierName: i.cashierName,
            cashAdvanceType: i.cashAdvanceType,
            currencyCode: i.currencyCode,
            settleAmount: toNumber(i.settleAmount),
          })),
          footer: { paymentDocNo: 'Total', settleAmount: toNumber(doc.totalSettledAmount) },
        });
      }
    } else if (et === 'outlet_bank_deposit') {
      const doc = await this.prisma.outletBankDeposit.findUnique({
        where: { id: eid },
        include: { company: true, branch: true, outlet: true, currency: true, collectionItems: true },
      });
      if (doc) {
        found = true;
        documentStatus = doc.status;
        docDate = formatIsoDate(doc.depositDate || doc.docDate) || '';
        currency = doc.currency.code;
        totalAmount = toNumber(doc.settledAmount);
        totalBaseAmount = toNumber(doc.settledAmount);
        remarks = doc.remark || '';
        summaryFields.push(
          { label: 'Company', value: doc.company.name },
          { label: 'Branch', value: doc.branch.name },
          { label: 'Outlet', value: doc.outlet?.name || 'All Outlets' },
          { label: 'Bank Deposit Ref / Slip No', value: doc.depositBankRefNo, highlight: true },
          { label: 'Deposit Account', value: doc.depositAccountName, highlight: true },
          { label: 'Deposit Date', value: formatIsoDate(doc.depositDate) || '-' },
          { label: 'Process Decision', value: doc.processFlowDecision || '-' },
          { label: 'Total Collection', value: `${doc.currency.code} ${toNumber(doc.totalCollectionAmount).toFixed(2)}` },
          { label: 'Remaining Balance', value: `${doc.currency.code} ${toNumber(doc.balance).toFixed(2)}` },
        );
        if (doc.collectionItems.length > 0) {
          sections.push({
            title: 'Included Collection Documents',
            columns: [
              { key: 'docNo', label: 'Collection Doc No', align: 'left' },
              { key: 'date', label: 'Date', align: 'left' },
              { key: 'collectionAmount', label: 'Collected', align: 'right', format: 'number' },
              { key: 'settledAmount', label: 'Deposited', align: 'right', format: 'number' },
              { key: 'balance', label: 'Balance', align: 'right', format: 'number' },
            ],
            rows: doc.collectionItems.map((i) => ({
              docNo: i.collectionDocNo,
              date: formatIsoDate(i.collectionDate),
              collectionAmount: toNumber(i.collectionAmount),
              settledAmount: toNumber(i.settledAmount),
              balance: toNumber(i.balance),
            })),
          });
        }
      }
    } else if (et === 'bank_reconciliation') {
      const dcr = await this.prisma.depositControlReconciliation.findUnique({
        where: { id: eid },
        include: { company: true, items: true },
      });
      if (dcr) {
        found = true;
        documentStatus = dcr.status;
        docDate = formatIsoDate(dcr.reconciliationDate) || '';
        currency = dcr.currencyCode;
        totalAmount = toNumber(dcr.totalReceiveAmount);
        totalBaseAmount = toNumber(dcr.totalReceiveAmount);
        remarks = dcr.remarks || '';
        summaryFields.push(
          { label: 'Company', value: dcr.company.name },
          { label: 'Reconciliation Account', value: dcr.reconciliationAccountName, highlight: true },
          { label: 'Period', value: `${formatIsoDate(dcr.fromDate)} to ${formatIsoDate(dcr.toDate)}` },
          { label: 'Total Receipts', value: `${dcr.currencyCode} ${toNumber(dcr.totalReceiveAmount).toFixed(2)}` },
          { label: 'Total Payments', value: `${dcr.currencyCode} ${toNumber(dcr.totalPayAmount).toFixed(2)}` },
          { label: 'Net Balance', value: `${dcr.currencyCode} ${toNumber(dcr.balanceAmount).toFixed(2)}` },
        );
        sections.push({
          title: 'Reconciled Control Lines',
          columns: [
            { key: 'side', label: 'Side', align: 'left' },
            { key: 'documentType', label: 'Document Type', align: 'left' },
            { key: 'documentNo', label: 'Doc No', align: 'left' },
            { key: 'documentDate', label: 'Date', align: 'left' },
            { key: 'amount', label: 'Amount', align: 'right', format: 'number' },
          ],
          rows: dcr.items.map((i) => ({
            side: i.side,
            documentType: i.documentType,
            documentNo: i.documentNo,
            documentDate: formatIsoDate(i.documentDate),
            amount: toNumber(i.amount),
          })),
        });
      } else {
        const brec = await this.prisma.bankReconciliation.findUnique({
          where: { id: eid },
          include: { branch: true, outlet: true, currency: true },
        });
        if (brec) {
          found = true;
          documentStatus = brec.status;
          docDate = formatIsoDate(brec.depositDate) || '';
          currency = brec.currency.code;
          totalAmount = toNumber(brec.settledAmount);
          totalBaseAmount = toNumber(brec.settledAmount);
          summaryFields.push(
            { label: 'Branch', value: brec.branch.name },
            { label: 'Outlet', value: brec.outlet.name },
            { label: 'Deposit Bank', value: brec.depositBankName },
            { label: 'Bank Ref No', value: brec.depositBankRefNo, highlight: true },
            { label: 'Statement Ref', value: brec.statementRef || '-' },
            { label: 'Statement Amount', value: `${brec.currency.code} ${toNumber(brec.statementAmount).toFixed(2)}` },
            { label: 'Variance', value: `${brec.currency.code} ${toNumber(brec.variance).toFixed(2)}`, highlight: Math.abs(toNumber(brec.variance)) > 0.005 },
          );
        }
      }
    } else if (et === 'petty_cash_request') {
      const doc = await this.prisma.pettyCashRequest.findUnique({
        where: { id: eid },
        include: { company: true, branch: true, outlet: true, department: true, segment: true, requestedBy: true, expenseCategory: true, currency: true },
      });
      if (doc) {
        found = true;
        documentStatus = doc.status;
        docDate = formatIsoDate(doc.requestDate) || '';
        currency = doc.currency.code;
        totalAmount = toNumber(doc.requestAmount);
        totalBaseAmount = toNumber(doc.baseAmount);
        remarks = [doc.purpose, doc.remark].filter(Boolean).join(' — ');
        summaryFields.push(
          { label: 'Company', value: doc.company.name },
          { label: 'Branch', value: doc.branch.name },
          { label: 'Outlet', value: doc.outlet?.name || 'Head Office' },
          { label: 'Department', value: doc.department.name },
          { label: 'Segment', value: doc.segment?.name || doc.segmentName || '-' },
          { label: 'Requested By', value: `${doc.requestedBy.name} (${doc.requestedBy.empNo})`, highlight: true },
          { label: 'Expense Category', value: doc.expenseCategory.name, highlight: true },
          { label: 'Purpose', value: doc.purpose },
          { label: 'Requested Amount', value: `${doc.currency.code} ${toNumber(doc.requestAmount).toFixed(2)}` },
          { label: 'Approved Amount', value: doc.approvedAmount !== null ? `${doc.currency.code} ${toNumber(doc.approvedAmount).toFixed(2)}` : 'Pending' },
          { label: 'Paid Amount', value: `${doc.currency.code} ${toNumber(doc.paidAmount).toFixed(2)}` },
        );
      }
    } else if (et === 'petty_cash_advance_payment') {
      const doc = await this.prisma.pettyCashAdvance.findUnique({
        where: { id: eid },
        include: { company: true, branch: true, outlet: true, currency: true, request: true },
      });
      if (doc) {
        found = true;
        documentStatus = doc.status;
        docDate = formatIsoDate(doc.docDate) || '';
        currency = doc.currency.code;
        totalAmount = toNumber(doc.amountPaid);
        totalBaseAmount = toNumber(doc.baseAmountPaid);
        remarks = doc.narration || '';
        summaryFields.push(
          { label: 'Company', value: doc.company.name },
          { label: 'Branch', value: doc.branch.name },
          { label: 'Outlet', value: doc.outlet?.name || 'Head Office' },
          { label: 'Linked Request', value: doc.request?.requestId || doc.requestRefLabel || '-' },
          { label: 'Requester', value: `${doc.requesterName} (${doc.employeeNo})`, highlight: true },
          { label: 'Department', value: doc.departmentName },
          { label: 'Expense Category', value: doc.expenseCategory },
          { label: 'Payment Mode / Account', value: `${doc.paymentType} — ${doc.bankOrCashAccount}` },
          { label: 'Settled Amount', value: `${doc.currency.code} ${toNumber(doc.settledAmount).toFixed(2)}` },
          { label: 'Balance Due', value: `${doc.currency.code} ${toNumber(doc.balanceDue).toFixed(2)}` },
        );
      }
    } else if (et === 'petty_cash_bill') {
      const doc = await this.prisma.pettyCashBillSubmission.findUnique({
        where: { id: eid },
        include: { company: true, branch: true, outlet: true, request: true, advance: true, lines: { include: { currency: true } } },
      });
      if (doc) {
        found = true;
        documentStatus = doc.status;
        docDate = formatIsoDate(doc.docDate) || '';
        currency = doc.baseCurrencyCode || inst.baseCurrencyCode;
        totalAmount = toNumber(doc.totalBillAmount);
        totalBaseAmount = toNumber(doc.totalBillAmount);
        remarks = doc.approverRemark || '';
        summaryFields.push(
          { label: 'Company', value: doc.company.name },
          { label: 'Branch', value: doc.branch.name },
          { label: 'Outlet', value: doc.outlet?.name || 'Head Office' },
          { label: 'Employee', value: `${doc.employeeName} (${doc.employeeNo})`, highlight: true },
          { label: 'Department', value: doc.departmentName },
          { label: 'Submission Type', value: doc.submissionType },
          { label: 'Linked Request / Advance', value: `${doc.request?.requestId || '-'} / ${doc.advance?.docNo || '-'}` },
          { label: 'Total Advance Balance', value: `${currency} ${toNumber(doc.totalAdvanceBalance).toFixed(2)}` },
          { label: 'Total Bill Amount', value: `${currency} ${toNumber(doc.totalBillAmount).toFixed(2)}`, highlight: true },
          { label: 'Return / Balance', value: `${currency} ${toNumber(doc.balanceToReturn).toFixed(2)}` },
        );
        sections.push({
          title: 'Itemized Expense Bills',
          columns: [
            { key: 'billDate', label: 'Bill Date', align: 'left' },
            { key: 'billNo', label: 'Bill No', align: 'left' },
            { key: 'supplier', label: 'Supplier', align: 'left' },
            { key: 'category', label: 'Category', align: 'left' },
            { key: 'description', label: 'Description', align: 'left' },
            { key: 'baseAmount', label: 'Base Amount', align: 'right', format: 'currency' },
          ],
          rows: doc.lines.map((l) => ({
            billDate: formatIsoDate(l.billDate),
            billNo: l.billNo,
            supplier: l.supplierName,
            category: l.expenseCategoryName,
            description: l.description,
            baseAmount: toNumber(l.baseAmount),
          })),
          footer: { billDate: 'Total', baseAmount: toNumber(doc.totalBillAmount) },
        });
      }
    } else if (et === 'petty_cash_return') {
      const doc = await this.prisma.pettyCashReturn.findUnique({
        where: { id: eid },
        include: { company: true, branch: true, outlet: true, request: true, advance: true, billSubmission: true, currency: true },
      });
      if (doc) {
        found = true;
        documentStatus = doc.status;
        docDate = formatIsoDate(doc.docDate) || '';
        currency = doc.currency.code;
        totalAmount = toNumber(doc.returnAmount);
        totalBaseAmount = toNumber(doc.returnAmount);
        remarks = doc.narration || '';
        summaryFields.push(
          { label: 'Company', value: doc.company.name },
          { label: 'Branch', value: doc.branch.name },
          { label: 'Outlet', value: doc.outlet?.name || 'Head Office' },
          { label: 'Employee', value: `${doc.requesterName} (${doc.employeeNo})`, highlight: true },
          { label: 'Received By', value: doc.receivedByName },
          { label: 'Linked Advance / Bill', value: `${doc.advance?.docNo || '-'} / ${doc.billSubmission?.docNo || '-'}` },
          { label: 'Receipt Account', value: `${doc.receiptType} — ${doc.bankOrCashAccount}` },
          { label: 'Advance / Settled', value: `${doc.currency.code} ${toNumber(doc.advanceAmount).toFixed(2)} / ${toNumber(doc.settledAmount).toFixed(2)}` },
        );
      }
    } else if (et === 'float_reimbursement') {
      const doc = await this.prisma.floatReimbursement.findUnique({
        where: { id: eid },
        include: { company: true, branch: true, outlet: true, vouchers: { orderBy: { id: 'asc' } } },
      });
      if (doc) {
        found = true;
        documentStatus = doc.status;
        docDate = formatIsoDate(doc.docDate) || '';
        currency = doc.baseCurrencyCode;
        totalAmount = toNumber(doc.reimburseAmount);
        totalBaseAmount = toNumber(doc.reimburseAmount);
        remarks = doc.narration || '';
        summaryFields.push(
          { label: 'Company', value: doc.company.name },
          { label: 'Branch', value: doc.branch.name },
          { label: 'Outlet', value: doc.outlet?.name || 'Head Office' },
          { label: 'Float Account', value: doc.floatAccountName, highlight: true },
          { label: 'Claim Period', value: `${formatIsoDate(doc.fromDate)} to ${formatIsoDate(doc.toDate)}` },
          { label: 'Float Limit', value: `${doc.baseCurrencyCode} ${toNumber(doc.floatAmount).toFixed(2)}` },
          { label: 'Cash in Hand', value: `${doc.baseCurrencyCode} ${toNumber(doc.balanceCashInHand).toFixed(2)}` },
        );
        sections.push({
          title: 'Reimbursement Claim Vouchers',
          columns: [
            { key: 'voucherNo', label: 'Voucher No', align: 'left' },
            { key: 'date', label: 'Date', align: 'left' },
            { key: 'expense', label: 'Expense Category', align: 'left' },
            { key: 'emp', label: 'Employee', align: 'left' },
            { key: 'amount', label: 'Amount', align: 'right', format: 'currency' },
          ],
          rows: doc.vouchers.map((v) => ({
            voucherNo: v.voucherNo,
            date: v.voucherDate,
            expense: v.expenseCategoryName,
            emp: v.employeeName,
            amount: toNumber(v.amount),
          })),
          footer: { voucherNo: 'Total', amount: toNumber(doc.reimburseAmount) },
        });
      }
    } else if (et === 'sales_reconciliation' || et === 'sales_day_end') {
      const doc = await this.prisma.salesReconciliation.findUnique({
        where: { id: eid },
        include: { company: true, branch: true, outlet: true, shift: true, cashier: true, linkedCashDeposit: true, lines: { include: { currency: true } } },
      });
      if (doc) {
        found = true;
        documentStatus = doc.status;
        docDate = formatIsoDate(doc.docDate) || '';
        currency = doc.baseCurrencyCode;
        totalAmount = toNumber(doc.netSales);
        totalBaseAmount = toNumber(doc.netSales);
        remarks = [doc.remark, doc.overrideReason ? `Override: ${doc.overrideReason}` : ''].filter(Boolean).join(' | ');
        summaryFields.push(
          { label: 'Company', value: doc.company.name },
          { label: 'Branch', value: doc.branch.name },
          { label: 'Outlet', value: doc.outlet.name },
          { label: 'Shift', value: doc.shift?.name || '-' },
          { label: 'Cashier', value: doc.cashier?.name || '-' },
          { label: 'POS Gross Sales', value: `${doc.baseCurrencyCode} ${toNumber(doc.posGrossSales).toFixed(2)}` },
          { label: 'Returns / Deductions', value: `${doc.baseCurrencyCode} ${toNumber(doc.returnsAmount).toFixed(2)}` },
          { label: 'Net Sales', value: `${doc.baseCurrencyCode} ${toNumber(doc.netSales).toFixed(2)}`, highlight: true },
          { label: 'Total Collection', value: `${doc.baseCurrencyCode} ${toNumber(doc.totalCollectionBase).toFixed(2)}` },
          { label: 'Variance', value: `${doc.baseCurrencyCode} ${toNumber(doc.varianceAmount).toFixed(2)} (${doc.varianceStatus})`, highlight: Math.abs(toNumber(doc.varianceAmount)) > 0.005 },
          { label: 'Linked Envelope', value: doc.linkedCashDeposit?.envelopeNo || '-' },
        );
        sections.push({
          title: 'Payment Mode Settlement Lines',
          columns: [
            { key: 'mode', label: 'Payment Mode', align: 'left' },
            { key: 'subType', label: 'Sub-Type', align: 'left' },
            { key: 'bank', label: 'Bank / Safe', align: 'left' },
            { key: 'currency', label: 'Currency', align: 'left' },
            { key: 'amount', label: 'Amount', align: 'right', format: 'number' },
            { key: 'baseAmount', label: 'Base Equivalent', align: 'right', format: 'currency' },
          ],
          rows: doc.lines.map((l) => ({
            mode: l.paymentTypeName,
            subType: l.subTypeName || '-',
            bank: l.bankOrSafe || '-',
            currency: l.currency.code,
            amount: toNumber(l.amount),
            baseAmount: toNumber(l.baseAmount),
          })),
          footer: { mode: 'Total Collection', baseAmount: toNumber(doc.totalCollectionBase) },
        });
      }
    } else if (et === 'manual_journal') {
      const je = await this.prisma.glJournalEntry.findUnique({
        where: { id: eid },
        include: {
          company: true,
          period: true,
          lines: { include: { glAccount: true }, orderBy: { lineNo: 'asc' } },
        },
      });
      if (je) {
        found = true;
        documentStatus = je.status;
        docDate = formatIsoDate(je.postingDate) || '';
        currency = je.baseCurrencyCode;
        totalAmount = toNumber(je.totalDebitBase);
        totalBaseAmount = toNumber(je.totalDebitBase);
        remarks = je.memo || '';
        summaryFields.push(
          { label: 'Company', value: je.company.name },
          { label: 'Journal No', value: je.entryNo, highlight: true },
          { label: 'Posting Date', value: formatIsoDate(je.postingDate) || '-' },
          { label: 'Document Date', value: formatIsoDate(je.documentDate) || '-' },
          { label: 'Accounting Period', value: je.period ? `${je.period.periodCode} (${je.period.status})` : '-' },
          { label: 'External Ref', value: je.externalRef || '-' },
          { label: 'Total Debit (Base)', value: `${je.baseCurrencyCode} ${toNumber(je.totalDebitBase).toFixed(2)}`, highlight: true },
          { label: 'Total Credit (Base)', value: `${je.baseCurrencyCode} ${toNumber(je.totalCreditBase).toFixed(2)}`, highlight: true },
        );
        sections.push({
          title: 'Journal Entry Lines',
          columns: [
            { key: 'lineNo', label: '#', align: 'center' },
            { key: 'account', label: 'GL Account', align: 'left' },
            { key: 'currency', label: 'Currency', align: 'left' },
            { key: 'debitBase', label: 'Debit (Base)', align: 'right', format: 'currency' },
            { key: 'creditBase', label: 'Credit (Base)', align: 'right', format: 'currency' },
            { key: 'description', label: 'Description', align: 'left' },
          ],
          rows: je.lines.map((l) => ({
            lineNo: l.lineNo,
            account: `${l.glAccount.code} - ${l.glAccount.name}`,
            currency: l.currencyCode,
            debitBase: toNumber(l.debitBase),
            creditBase: toNumber(l.creditBase),
            description: l.description || '',
          })),
          footer: {
            account: 'Total',
            debitBase: toNumber(je.totalDebitBase),
            creditBase: toNumber(je.totalCreditBase),
          },
        });
      }
    } else if (et.startsWith('master_data:')) {
      const entityKey = et.replace('master_data:', '');
      const latestLog = await this.prisma.changeLog.findFirst({
        where: { recordId: String(eid) },
        orderBy: { createdAt: 'desc' },
      }).catch(() => null);
      found = true;
      summaryFields.push(
        { label: 'Master Catalog', value: resolveGovernedLabel(et), highlight: true },
        { label: 'Master Key', value: entityKey },
        { label: 'Record ID', value: String(eid) },
        { label: 'Document Code', value: inst.docNo },
        { label: 'Submitted By', value: serializedInstance.requester },
      );
      if (latestLog?.newValues && typeof latestLog.newValues === 'object') {
        const oldMap = (latestLog.oldValues && typeof latestLog.oldValues === 'object' ? latestLog.oldValues : {}) as Record<string, unknown>;
        const newMap = latestLog.newValues as Record<string, unknown>;
        const keys = Array.from(new Set([...Object.keys(oldMap), ...Object.keys(newMap)])).filter(
          (k) => !['passwordHash', 'createdAt', 'updatedAt', 'createUserId', 'updateUserId'].includes(k),
        );
        sections.push({
          title: 'Master Record Details / Changes',
          columns: [
            { key: 'field', label: 'Field', align: 'left' },
            { key: 'oldVal', label: 'Previous Value', align: 'left' },
            { key: 'newVal', label: 'Current / Proposed Value', align: 'left' },
          ],
          rows: keys.slice(0, 25).map((k) => ({
            field: k,
            oldVal: oldMap[k] !== undefined && oldMap[k] !== null ? String(oldMap[k]) : '-',
            newVal: newMap[k] !== undefined && newMap[k] !== null ? String(newMap[k]) : '-',
          })),
        });
      }
    }

    if (!found) {
      summaryFields.push(
        { label: 'Document Reference', value: inst.docNo, highlight: true },
        { label: 'Document Type', value: serializedInstance.documentLabel },
        { label: 'Outlet / Unit', value: serializedInstance.outlet },
        { label: 'Originator', value: serializedInstance.requester },
        { label: 'Summary', value: inst.title },
      );
    }

    return {
      instance: serializedInstance,
      document: {
        found,
        entityType: inst.entityType,
        entityId: inst.entityId,
        docNo: inst.docNo,
        documentLabel: serializedInstance.documentLabel,
        documentStatus,
        approvalStatus: canonicalApprovalStatus,
        docDate,
        currency,
        baseCurrency: inst.baseCurrencyCode,
        totalAmount,
        totalBaseAmount,
        remarks,
        summaryFields,
        sections,
        denominations,
        attachments,
        glJournals,
      },
    };
  }
}
