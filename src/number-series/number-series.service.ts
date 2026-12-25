import { BadRequestException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { AuditService } from '../audit/audit.service';
import { ChangeLogService } from '../common/audit/audit.service';
import { NumberSeriesGeneratorService } from '../common/services/number-series-generator.service';
import { AuthenticatedUser } from '../common/interfaces/authenticated-user.interface';
import { SaveFormMasterDto, SaveNumberSeriesDto } from './dto/number-series.dto';

@Injectable()
export class NumberSeriesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    private readonly generator: NumberSeriesGeneratorService,
    @Optional() private readonly changeLogService?: ChangeLogService,
  ) {}

  private serializeSeries(s: {
    id: number;
    seriesId: string;
    seriesName: string;
    formId: string;
    prefix: string;
    suffix: string;
    initialNumber: number;
    nextNumber: number;
    lastNumber: number;
    numDigits: number;
    periodIndicator: string;
    branchId: number | null;
    isDefault: boolean;
    isManual?: boolean;
    isLocked: boolean;
    status: string;
    formMaster?: { formName: string; category: string; module: string } | null;
    branch?: { name: string } | null;
  }) {
    const isManual = Boolean(s.isManual);
    return {
      id: s.id,
      seriesId: s.seriesId,
      seriesName: s.seriesName,
      formId: s.formId,
      formName: s.formMaster?.formName || s.formId,
      category: s.formMaster?.category || 'Operations',
      module: s.formMaster?.module || 'General',
      prefix: s.prefix,
      suffix: s.suffix,
      initialNumber: s.initialNumber,
      nextNumber: s.nextNumber,
      lastNumber: s.lastNumber,
      numDigits: s.numDigits,
      periodIndicator: s.periodIndicator,
      branchId: s.branchId,
      branch: s.branch?.name || 'All Branches',
      isDefault: s.isDefault,
      isManual,
      isLocked: s.isLocked,
      status: s.status,
      preview: this.generator.formatDocumentNo({ ...s, isManual }),
    };
  }

  async listSeries(query?: { formId?: string; branchId?: number; activeOnly?: boolean }) {
    const rows = await this.prisma.numberSeries.findMany({
      where: {
        ...(query?.formId ? { formId: query.formId } : {}),
        ...(query?.activeOnly ? { isLocked: false, status: 'Active' } : {}),
        ...(query?.branchId ? { OR: [{ branchId: null }, { branchId: query.branchId }] } : {}),
      },
      include: { formMaster: true, branch: true },
      orderBy: [{ formId: 'asc' }, { isDefault: 'desc' }, { id: 'asc' }],
    });
    return rows.map((r) => this.serializeSeries(r));
  }

  async listSeriesByForm(formId: string, branchId?: number | null) {
    const cleanFormId = formId.trim().toUpperCase();
    const rows = await this.prisma.numberSeries.findMany({
      where: {
        formId: cleanFormId,
        isLocked: false,
        status: 'Active',
        ...(branchId ? { OR: [{ branchId: null }, { branchId }] } : {}),
      },
      include: { formMaster: true, branch: true },
      orderBy: [{ isDefault: 'desc' }, { id: 'asc' }],
    });
    const sorted = [...rows].sort((a, b) => {
      const aBr = branchId && a.branchId === branchId ? 0 : 1;
      const bBr = branchId && b.branchId === branchId ? 0 : 1;
      if (aBr !== bBr) return aBr - bBr;
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      if (Boolean(a.isManual) !== Boolean(b.isManual)) return a.isManual ? 1 : -1;
      return a.id - b.id;
    });
    const series = sorted.map((r) => this.serializeSeries(r));
    const defaultPick =
      (branchId ? series.find((s) => s.branchId === branchId) : undefined) ||
      series.find((s) => s.isDefault) ||
      series[0] ||
      null;
    return {
      formId: cleanFormId,
      defaultSeriesId: defaultPick?.seriesId || null,
      series,
    };
  }

  async ensureManualSeriesForAllForms(actor: AuthenticatedUser) {
    const forms = await this.prisma.formMaster.findMany({
      where: { isTransactional: true, isActive: true },
      orderBy: { formId: 'asc' },
    });
    const existing = await this.prisma.numberSeries.findMany({
      where: { isManual: true },
      select: { formId: true, seriesId: true },
    });
    const formsWithManual = new Set(existing.map((e) => e.formId));
    const created: Array<{ formId: string; seriesId: string }> = [];

    for (const fm of forms) {
      if (formsWithManual.has(fm.formId)) continue;
      let seriesId = `SER-MAN-${fm.formId.replace(/^FRM-/, '').toUpperCase()}`;
      let attempt = 1;
      while (await this.prisma.numberSeries.findUnique({ where: { seriesId } })) {
        attempt += 1;
        seriesId = `SER-MAN-${fm.formId.replace(/^FRM-/, '').toUpperCase()}-${attempt}`;
      }
      await this.prisma.numberSeries.create({
        data: {
          seriesId,
          seriesName: `Manual - ${fm.formName}`,
          formId: fm.formId,
          prefix: 'MANUAL',
          suffix: '',
          initialNumber: 1,
          nextNumber: 1,
          lastNumber: 999999,
          numDigits: fm.defaultNumDigits || 4,
          periodIndicator: `FY${new Date().getFullYear()}`,
          branchId: null,
          isDefault: false,
          isManual: true,
          isLocked: false,
          status: 'Active',
          createUserId: actor.id,
          updateUserId: actor.id,
        },
      });
      created.push({ formId: fm.formId, seriesId });
    }

    return { createdCount: created.length, created };
  }

  private async generateUniqueSeriesId(formId: string): Promise<string> {
    const base = `SER-${formId.replace(/^FRM-/, '').slice(0, 8).toUpperCase()}`;
    const count = await this.prisma.numberSeries.count();
    let seq = count + 1;
    let candidate = `${base}-${String(seq).padStart(3, '0')}`;
    if (!this.prisma.numberSeries.findUnique) return candidate;
    while (await this.prisma.numberSeries.findUnique({ where: { seriesId: candidate } })) {
      seq += 1;
      candidate = `${base}-${String(seq).padStart(3, '0')}`;
    }
    return candidate;
  }

  async createSeries(actor: AuthenticatedUser, dto: SaveNumberSeriesDto) {
    const form = await this.prisma.formMaster.findUnique({ where: { formId: dto.formId } });
    if (!form) {
      throw new BadRequestException(`Form Master "${dto.formId}" does not exist.`);
    }

    const isManual = Boolean(dto.isManual);
    const effectivePrefix = isManual ? (dto.prefix?.trim() || 'MANUAL') : dto.prefix?.trim();
    if (!isManual && !effectivePrefix) {
      throw new BadRequestException('Prefix is required for an Auto number series.');
    }

    const initVal = dto.initialNumber ?? 1;
    const nextVal = isManual ? (dto.nextNumber ?? 1) : (dto.nextNumber ?? 1);
    const lastVal = dto.lastNumber ?? (isManual ? 999999 : 99999);
    const numDigits = dto.numDigits ?? form.defaultNumDigits ?? 4;
    if (!isManual && (nextVal < initVal || nextVal > lastVal || initVal > lastVal)) {
      throw new BadRequestException(
        `Invalid series bounds: must satisfy initialNumber (${initVal}) <= nextNumber (${nextVal}) <= lastNumber (${lastVal}).`,
      );
    }

    let branchId: number | null = dto.branchId ?? null;
    if (!branchId && dto.branch && dto.branch !== 'All Branches') {
      const br = await this.prisma.branch.findFirst({
        where: { name: { equals: dto.branch, mode: 'insensitive' } },
      });
      branchId = br?.id ?? null;
    }

    const seriesId = dto.seriesId?.trim() || (await this.generateUniqueSeriesId(dto.formId));

    const created = await this.prisma.$transaction(async (tx) => {
      if (dto.isDefault) {
        await tx.numberSeries.updateMany({
          where: { formId: dto.formId },
          data: { isDefault: false },
        });
      }
      const s = await tx.numberSeries.create({
        data: {
          seriesId,
          seriesName: dto.seriesName.trim(),
          formId: dto.formId,
          prefix: effectivePrefix || 'MANUAL',
          suffix: isManual ? '' : (dto.suffix || ''),
          initialNumber: initVal,
          nextNumber: nextVal,
          lastNumber: lastVal,
          numDigits,
          periodIndicator: dto.periodIndicator || 'FY2026',
          branchId,
          isDefault: Boolean(dto.isDefault),
          isManual,
          isLocked: Boolean(dto.isLocked),
          status: dto.isLocked ? 'Locked' : 'Active',
          createUserId: actor.id,
          updateUserId: actor.id,
        },
        include: { formMaster: true, branch: true },
      });

      if (this.changeLogService) {
        await this.changeLogService.logCreate({
          tableName: 'NumberSeries',
          recordId: s.id,
          recordCode: s.seriesId,
          newValues: s,
          actor,
          tx,
        });
      }

      await this.auditService.log({
        entityType: 'number_series',
        entityId: s.id,
        docNo: s.seriesId,
        action: 'CREATE',
        step: `Created Number Series ${s.seriesName} for ${s.formId}`,
        performedById: actor.id,
        performedByName: actor.fullName,
        tx,
      });
      return s;
    });

    return this.serializeSeries(created);
  }

  async updateSeries(actor: AuthenticatedUser, id: number, dto: SaveNumberSeriesDto) {
    const existing = await this.prisma.numberSeries.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`Number series #${id} not found.`);
    if (existing.isLocked && dto.isLocked !== false) {
      throw new BadRequestException(
        `Number series "${existing.seriesName}" is locked. Unlock it before modifying configuration.`,
      );
    }
    const nextIsManual = dto.isManual ?? existing.isManual;
    const effectivePrefix = nextIsManual
      ? (dto.prefix?.trim() || existing.prefix || 'MANUAL')
      : (dto.prefix?.trim() || existing.prefix);
    if (!nextIsManual && !effectivePrefix) {
      throw new BadRequestException('Prefix is required for an Auto number series.');
    }
    const nextInit = dto.initialNumber ?? existing.initialNumber;
    const nextVal = dto.nextNumber ?? existing.nextNumber;
    const nextLast = dto.lastNumber ?? existing.lastNumber;
    const nextDigits = dto.numDigits ?? existing.numDigits;
    if (!nextIsManual && (nextVal < nextInit || nextVal > nextLast || nextInit > nextLast)) {
      throw new BadRequestException(
        `Invalid series bounds: must satisfy initialNumber (${nextInit}) <= nextNumber (${nextVal}) <= lastNumber (${nextLast}).`,
      );
    }
    const formExists = await this.prisma.formMaster.findUnique({ where: { formId: dto.formId } });
    if (!formExists) {
      throw new BadRequestException(`Form Master "${dto.formId}" does not exist.`);
    }

    let branchId: number | null = dto.branchId ?? null;
    if (!branchId && dto.branch && dto.branch !== 'All Branches') {
      const br = await this.prisma.branch.findFirst({
        where: { name: { equals: dto.branch, mode: 'insensitive' } },
      });
      branchId = br?.id ?? null;
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      if (dto.isDefault) {
        await tx.numberSeries.updateMany({
          where: { formId: dto.formId, id: { not: id } },
          data: { isDefault: false },
        });
      }
      const s = await tx.numberSeries.update({
        where: { id },
        data: {
          seriesName: dto.seriesName.trim(),
          formId: dto.formId,
          prefix: effectivePrefix,
          suffix: nextIsManual ? '' : (dto.suffix || ''),
          initialNumber: nextInit,
          nextNumber: nextVal,
          lastNumber: nextLast,
          numDigits: nextDigits,
          periodIndicator: dto.periodIndicator !== undefined ? dto.periodIndicator : existing.periodIndicator,
          branchId,
          isDefault: dto.isDefault ?? existing.isDefault,
          isManual: nextIsManual,
          isLocked: dto.isLocked ?? existing.isLocked,
          status: (dto.isLocked ?? existing.isLocked) ? 'Locked' : 'Active',
          updateUserId: actor.id,
        },
        include: { formMaster: true, branch: true },
      });
      if (this.changeLogService) {
        await this.changeLogService.logUpdate({
          tableName: 'NumberSeries',
          recordId: s.id,
          recordCode: s.seriesId,
          oldValues: existing,
          newValues: s,
          actor,
          tx,
        });
      }
      await this.auditService.log({
        entityType: 'number_series',
        entityId: s.id,
        docNo: s.seriesId,
        action: 'UPDATE',
        step: `Updated Number Series ${s.seriesName}`,
        performedById: actor.id,
        performedByName: actor.fullName,
        tx,
      });
      return s;
    });

    return this.serializeSeries(updated);
  }

  async deleteSeries(actor: AuthenticatedUser, id: number) {
    await this.prisma.$transaction(async (tx) => {
      const existing = await tx.numberSeries.findUnique({ where: { id } });
      if (!existing) throw new NotFoundException(`Number series #${id} not found.`);
      if (existing.isLocked) {
        throw new BadRequestException('Unlock this series before deleting it.');
      }
      await tx.numberSeries.delete({ where: { id } });
      if (this.changeLogService) {
        await this.changeLogService.logDelete({
          tableName: 'NumberSeries',
          recordId: id,
          recordCode: existing.seriesId,
          oldValues: existing,
          actor,
          tx,
        });
      }
      await this.auditService.log({
        entityType: 'number_series',
        entityId: id,
        docNo: existing.seriesId,
        action: 'DELETE',
        step: `Deleted Number Series ${existing.seriesName}`,
        performedById: actor.id,
        performedByName: actor.fullName,
        tx,
      });
    });
    return { deleted: true, id };
  }

  async toggleLock(actor: AuthenticatedUser, id: number) {
    const updated = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.numberSeries.findUnique({ where: { id } });
      if (!existing) throw new NotFoundException(`Number series #${id} not found.`);
      const nextLocked = !existing.isLocked;
      const next = await tx.numberSeries.update({
        where: { id },
        data: { isLocked: nextLocked, status: nextLocked ? 'Locked' : 'Active', updateUserId: actor.id },
        include: { formMaster: true, branch: true },
      });
      if (this.changeLogService) {
        await this.changeLogService.logAction({
          action: nextLocked ? 'CLOSE' : 'REOPEN',
          tableName: 'NumberSeries',
          recordId: id,
          recordCode: existing.seriesId,
          oldValues: { isLocked: existing.isLocked, status: existing.status },
          newValues: { isLocked: next.isLocked, status: next.status },
          description: `${nextLocked ? 'Locked' : 'Unlocked'} Number Series ${existing.seriesName}`,
          actor,
          tx,
        });
      }
      await this.auditService.log({
        entityType: 'number_series',
        entityId: id,
        docNo: existing.seriesId,
        action: nextLocked ? 'LOCK' : 'UNLOCK',
        step: `${nextLocked ? 'Locked' : 'Unlocked'} Number Series ${existing.seriesName}`,
        performedById: actor.id,
        performedByName: actor.fullName,
        tx,
      });
      return next;
    });
    return this.serializeSeries(updated);
  }

  async setDefault(actor: AuthenticatedUser, id: number) {
    const updated = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.numberSeries.findUnique({ where: { id } });
      if (!existing) throw new NotFoundException(`Number series #${id} not found.`);
      await tx.numberSeries.updateMany({
        where: { formId: existing.formId },
        data: { isDefault: false, updateUserId: actor.id },
      });
      const next = await tx.numberSeries.update({
        where: { id },
        data: { isDefault: true, updateUserId: actor.id },
        include: { formMaster: true, branch: true },
      });
      if (this.changeLogService) {
        await this.changeLogService.logUpdate({
          tableName: 'NumberSeries',
          recordId: id,
          recordCode: existing.seriesId,
          oldValues: existing,
          newValues: next,
          description: `Set ${existing.seriesName} as default series for ${existing.formId}`,
          actor,
          tx,
        });
      }
      await this.auditService.log({
        entityType: 'number_series',
        entityId: id,
        docNo: existing.seriesId,
        action: 'SET_DEFAULT',
        step: `Set ${existing.seriesName} as default series for ${existing.formId}`,
        performedById: actor.id,
        performedByName: actor.fullName,
        tx,
      });
      return next;
    });
    return this.serializeSeries(updated);
  }

  async incrementNext(actor: AuthenticatedUser, id: number) {
    const result = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.numberSeries.findUnique({
        where: { id },
        include: { formMaster: true, branch: true },
      });
      if (!existing) throw new NotFoundException(`Number series #${id} not found.`);
      if (existing.isLocked) {
        throw new BadRequestException(`Number series "${existing.seriesName}" is locked.`);
      }
      if (existing.isManual) {
        throw new BadRequestException(
          `Number series "${existing.seriesName}" is Manual and cannot auto-increment.`,
        );
      }
      const generatedNumber = await this.generator.allocateNextNumber(existing.formId, {
        preferredSeriesId: existing.seriesId,
        tx,
      });
      const refreshed = await tx.numberSeries.findUnique({
        where: { id },
        include: { formMaster: true, branch: true },
      });
      if (this.changeLogService && refreshed) {
        await this.changeLogService.logUpdate({
          tableName: 'NumberSeries',
          recordId: id,
          recordCode: existing.seriesId,
          oldValues: { nextNumber: existing.nextNumber },
          newValues: { nextNumber: refreshed.nextNumber },
          description: `Allocated document number ${generatedNumber} from ${existing.seriesName}`,
          actor,
          tx,
        });
      }
      await this.auditService.log({
        entityType: 'number_series',
        entityId: id,
        docNo: generatedNumber,
        action: 'ALLOCATE_NUMBER',
        step: `Allocated document number ${generatedNumber} from ${existing.seriesName}`,
        performedById: actor.id,
        performedByName: actor.fullName,
        tx,
      });
      return {
        generatedNumber,
        series: refreshed ? this.serializeSeries(refreshed) : null,
      };
    });
    return result;
  }

  // ---- Form Master ----
  async listFormMasters() {
    const rows = await this.prisma.formMaster.findMany({ orderBy: { id: 'asc' } });
    return rows.map((f) => ({
      id: f.id,
      formId: f.formId,
      formName: f.formName,
      category: f.category,
      module: f.module,
      screenId: f.screenId || '',
      routeKey: f.routeKey || '',
      defaultPrefix: f.defaultPrefix,
      defaultNumDigits: f.defaultNumDigits,
      isTransactional: f.isTransactional,
      makerCheckerType: f.makerCheckerType,
      status: f.isActive ? 'Active' : 'Inactive',
      description: f.description || '',
    }));
  }

  async saveFormMaster(actor: AuthenticatedUser, dto: SaveFormMasterDto) {
    const formId = dto.formId.trim().toUpperCase();
    const isActive = dto.status ? dto.status === 'Active' : true;

    const saved = await this.prisma.$transaction(async (tx) => {
      const existingForm = await tx.formMaster.findUnique({ where: { formId } });
      const form = await tx.formMaster.upsert({
        where: { formId },
        create: {
          formId,
          formName: dto.formName.trim(),
          category: dto.category,
          module: dto.module,
          screenId: dto.screenId || null,
          routeKey: dto.routeKey || null,
          defaultPrefix: dto.defaultPrefix.trim().toUpperCase(),
          defaultNumDigits: dto.defaultNumDigits || 4,
          isTransactional: dto.isTransactional ?? true,
          makerCheckerType: dto.makerCheckerType || 'Standard',
          description: dto.description || '',
          isActive,
          createUserId: actor.id,
          updateUserId: actor.id,
        },
        update: {
          formName: dto.formName.trim(),
          category: dto.category,
          module: dto.module,
          screenId: dto.screenId || null,
          routeKey: dto.routeKey || null,
          defaultPrefix: dto.defaultPrefix.trim().toUpperCase(),
          defaultNumDigits: dto.defaultNumDigits || 4,
          isTransactional: dto.isTransactional ?? true,
          makerCheckerType: dto.makerCheckerType || 'Standard',
          description: dto.description || '',
          isActive,
          updateUserId: actor.id,
        },
      });

      if (this.changeLogService) {
        if (existingForm) {
          await this.changeLogService.logUpdate({
            tableName: 'FormMaster',
            recordId: form.id,
            recordCode: form.formId,
            oldValues: existingForm,
            newValues: form,
            actor,
            tx,
          });
        } else {
          await this.changeLogService.logCreate({
            tableName: 'FormMaster',
            recordId: form.id,
            recordCode: form.formId,
            newValues: form,
            actor,
            tx,
          });
        }
      }

      if (dto.screenId) {
        const screenId = dto.screenId.trim().toUpperCase();
        const existingScreen = await tx.screen.findUnique({ where: { screenId } });
        if (!existingScreen) {
          await tx.screen.create({
            data: {
              screenId,
              formId,
              screenName: dto.formName.trim(),
              category: dto.category,
              routeKey: dto.routeKey || 'custom',
              description: dto.description || '',
              makerCheckerType: dto.makerCheckerType || 'Standard',
              isActive,
            },
          });
        } else if (existingScreen.formId === formId) {
          await tx.screen.update({
            where: { screenId },
            data: {
              screenName: dto.formName.trim(),
              category: dto.category,
              ...(dto.routeKey ? { routeKey: dto.routeKey } : {}),
              description: dto.description || '',
              makerCheckerType: dto.makerCheckerType || 'Standard',
              isActive,
            },
          });
        }
      }

      await this.auditService.log({
        entityType: 'form_master',
        entityId: form.id,
        docNo: form.formId,
        action: 'SAVE',
        step: `Saved Form Master ${form.formId} (${form.formName})`,
        performedById: actor.id,
        performedByName: actor.fullName,
        tx,
      });

      return form;
    });

    return {
      id: saved.id,
      formId: saved.formId,
      formName: saved.formName,
      category: saved.category,
      module: saved.module,
      screenId: saved.screenId || '',
      routeKey: saved.routeKey || '',
      defaultPrefix: saved.defaultPrefix,
      defaultNumDigits: saved.defaultNumDigits,
      isTransactional: saved.isTransactional,
      makerCheckerType: saved.makerCheckerType,
      status: saved.isActive ? 'Active' : 'Inactive',
      description: saved.description || '',
    };
  }
}
