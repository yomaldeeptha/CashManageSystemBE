import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { AuditService } from '../audit/audit.service';
import { ChangeLogService } from '../common/audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { GlAccountingService } from '../common/services/gl-accounting.service';
import { AuthenticatedUser } from '../common/interfaces/authenticated-user.interface';
import { applyEntityScopeToWhere, getEffectiveScope, isUnrestrictedAdmin } from '../common/utils/scope.util';
import { parseDateOnly, toDecimal, toNumber, toPrismaDecimal } from '../common/utils/decimal.util';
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
        step: `${id ? 'Updated' : 'Created'} SAP B1 approval stage ${saved.name} (Approvals: ${saved.noOfApproval}, Rejects: ${saved.noOfReject})`,
        performedById: actor.id,
        performedByName: actor.fullName,
        tx,
      });

      return saved;
    });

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
      throw new BadRequestException('Select at least one Governed Document for this SAP B1 Approval Template.');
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
        step: `${id ? 'Updated' : 'Created'} SAP B1 approval template ${saved.name} (${termMode}/${termLogic}, onUpdate=${triggerOnUpdate})`,
        performedById: actor.id,
        performedByName: actor.fullName,
        tx,
      });

      return saved;
    });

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
            const withinLimit = limit >= ctx.amountBase;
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
        : 'Direct Auto-Approval — No Active SAP B1 Approval Template Triggered',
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

    const templates = await this.prisma.approvalTemplate.findMany({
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

    // Close any previous open approval instance for the same document (e.g., resubmission after rejection)
    await db.approvalInstance.updateMany({
      where: {
        entityType: params.entityType,
        entityId: params.entityId,
        status: { in: ['Pending', 'In Review'] },
      },
      data: { status: 'Superseded' },
    });

    // SAP B1 Rule: If NO active template matches (and not forced by variance control), Auto-Approve directly!
    if (matchedEvaluations.length === 0 && !params.forceApproval) {
      return {
        triggered: false,
        autoApproved: true,
        instance: null,
        templateName: null,
        totalStages: 0,
        triggerSummary: 'Auto-Approved (No SAP B1 Approval Template Conditions Triggered)',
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
    if (stage1ApproverIds.length === 0 && !stage1) {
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
      } else if (toDecimal(assigned.maxLimit).lt(toDecimal(inst.amountBase))) {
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

    applyEntityScopeToWhere(
      where as Record<string, unknown>,
      scope,
      { companyId, outletId },
      { includeBranch: true, includeOutlet: true, allowNullOutlet: true },
    );

    const entityFilter = this.buildEntityTypeFilter(filterType);
    if (entityFilter) where.entityType = entityFilter;

    if (search?.trim()) {
      const q = search.trim();
      where.OR = [
        { docNo: { contains: q, mode: 'insensitive' } },
        { title: { contains: q, mode: 'insensitive' } },
        { submittedBy: { fullName: { contains: q, mode: 'insensitive' } } },
      ];
    }

    const { instances, outletNameMap } = await this.fetchEnrichedInstances(where);
    const hasGlobalQueueRead = user.roleCode === 'ADM' || Boolean(user.permissions?.approvals?.read);
    const serialized = instances
      .map((inst) => this.serializeInstance(inst, user, outletNameMap))
      .filter((item) => hasGlobalQueueRead || item.canCurrentUserApprove || item.submittedById === user.id);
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

    applyEntityScopeToWhere(
      where as Record<string, unknown>,
      scope,
      { companyId: query?.companyId, outletId: query?.outletId },
      { includeBranch: true, includeOutlet: true, allowNullOutlet: true },
    );

    if (query?.status && query.status !== 'all') {
      where.status = { equals: query.status, mode: 'insensitive' };
    }
    const entityFilter = this.buildEntityTypeFilter(query?.type);
    if (entityFilter) where.entityType = entityFilter;
    const hasGlobalStatusRead = user.roleCode === 'ADM' || Boolean(user.permissions?.approvals?.read);
    if (query?.mineOriginated || !hasGlobalStatusRead) {
      where.submittedById = user.id;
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
      where.OR = [
        { docNo: { contains: q, mode: 'insensitive' } },
        { title: { contains: q, mode: 'insensitive' } },
        { submittedBy: { fullName: { contains: q, mode: 'insensitive' } } },
        { triggerSummary: { contains: q, mode: 'insensitive' } },
      ];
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
      if (this.glAccounting && ['Rejected', 'Draft', 'Cancelled'].includes(nextDocStatus)) {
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
      const bill = await tx.pettyCashBillSubmission.findUnique({ where: { id: instance.entityId } });
      if (!bill) return;
      const mappedStatus =
        nextDocStatus === 'Approved'
          ? 'Verified & Settled'
          : nextDocStatus === 'Draft'
            ? 'Draft / Pending'
            : nextDocStatus;
      const nextBill = await tx.pettyCashBillSubmission.update({
        where: { id: instance.entityId },
        data: {
          status: mappedStatus,
          ...(nextDocStatus === 'Approved' ? { verifiedById: actor.id, verifiedAt: new Date() } : {}),
          updateUserId: actor.id,
        },
      });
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
      if (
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
      if (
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
    } else if (instance.entityType === 'main_cashier_settlement') {
      const oldSet = await tx.mainCashierSettlement.findUnique({ where: { id: instance.entityId } });
      if (!oldSet) return;
      const nextSet = await tx.mainCashierSettlement.update({
        where: { id: instance.entityId },
        data: { status: nextDocStatus, updateUserId: actor.id },
      });
      if (this.glAccounting && ['Rejected', 'Draft', 'Cancelled'].includes(nextDocStatus)) {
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
      if (this.glAccounting && ['Rejected', 'Draft', 'Cancelled'].includes(nextDocStatus)) {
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
      if (nextDocStatus === 'Approved' && oldBd.processFlowDecision === 'bank' && oldBd.collectionItems.length > 0) {
        const fullySettledIds = oldBd.collectionItems
          .filter((item) => item.cashDepositId != null && toDecimal(item.balance).lte(0.009))
          .map((item) => item.cashDepositId as number);
        if (fullySettledIds.length > 0) {
          await tx.cashDeposit.updateMany({
            where: { id: { in: fullySettledIds }, status: 'Approved' },
            data: { status: 'Posted', updateUserId: actor.id },
          });
        }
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
      const nextFr = await tx.floatReimbursement.update({
        where: { id: instance.entityId },
        data: {
          status: nextDocStatus,
          updateUserId: actor.id,
        },
      });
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

    // Entity scope enforcement for non-ADM approvers
    if (!isUnrestrictedAdmin(actor)) {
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

    if ((dto.decision === 'reject' || dto.decision === 'clarify') && !dto.comment?.trim()) {
      throw new BadRequestException(
        'A clear operational reason/comment is required when rejecting or returning a document for clarification.',
      );
    }

    const activeTemplateStage = instance.template?.stages.find(
      (s) => s.stageOrder === instance.currentStageOrder,
    );
    const activeStage = activeTemplateStage?.stage || null;

    // Enforce SAP B1 stage assignment & max signing limit for non-ADM approvers
    if (actor.roleCode !== 'ADM') {
      if (activeStage) {
        const assigned = activeStage.approvers.find((a) => a.userId === actor.id);
        if (!assigned) {
          throw new ForbiddenException(
            `You are not an authorized approver for Stage ${instance.currentStageOrder} ("${activeStage.name}").`,
          );
        }
        if (dto.decision === 'approve' && toDecimal(assigned.maxLimitBase).lt(toDecimal(instance.amountBase))) {
          throw new ForbiddenException(
            `Document amount (${instance.baseCurrencyCode} ${toNumber(instance.amountBase).toFixed(2)}) exceeds your signing limit (${instance.baseCurrencyCode} ${toNumber(assigned.maxLimitBase).toFixed(2)}) for stage "${activeStage.name}".`,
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
          decision: dto.decision,
          comment: dto.comment?.trim() || null,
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

      if (dto.decision === 'approve') {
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
      } else if (dto.decision === 'clarify') {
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

      const remarkNote = dto.comment?.trim()
        ? `${dto.decision === 'approve' ? 'Approver' : 'Returned'}: ${dto.comment.trim()}`
        : undefined;
      const changeAction = dto.decision === 'approve' ? 'APPROVE' : 'REJECT';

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
        action: dto.decision.toUpperCase(),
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
          dto.decision === 'approve'
            ? 'info'
            : dto.decision === 'reject'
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
}
