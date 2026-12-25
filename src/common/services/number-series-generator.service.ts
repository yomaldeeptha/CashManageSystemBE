import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';

@Injectable()
export class NumberSeriesGeneratorService {
  constructor(private readonly prisma: PrismaService) {}

  formatDocumentNo(series: {
    prefix: string;
    suffix: string;
    nextNumber: number;
    numDigits: number;
    isManual?: boolean;
  }): string {
    if (series.isManual) {
      return 'Manual Entry';
    }
    const padded = String(series.nextNumber).padStart(series.numDigits || 4, '0');
    return `${series.prefix}${padded}${series.suffix || ''}`;
  }

  /**
   * Lists active unlocked series available for a formId (branch-matched first, then default, auto before manual).
   */
  async listActiveSeriesForForm(
    formId: string,
    branchId?: number | null,
    tx?: Prisma.TransactionClient,
  ) {
    const db = tx || this.prisma;
    const rows = await db.numberSeries.findMany({
      where: {
        formId,
        isLocked: false,
        status: 'Active',
        ...(branchId ? { OR: [{ branchId: null }, { branchId }] } : {}),
      },
      orderBy: [{ isDefault: 'desc' }, { isManual: 'asc' }, { id: 'asc' }],
    });
    const sorted = [...rows].sort((a, b) => {
      const aBranch = branchId && a.branchId === branchId ? 0 : 1;
      const bBranch = branchId && b.branchId === branchId ? 0 : 1;
      if (aBranch !== bBranch) return aBranch - bBranch;
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      if (Boolean(a.isManual) !== Boolean(b.isManual)) return a.isManual ? 1 : -1;
      return a.id - b.id;
    });
    return sorted;
  }

  /**
   * Authoritative document number resolution for create flows:
   * - If `seriesId` is provided:
   *   - Manual series: requires non-empty unique `manualDocNo` (does not advance counter).
   *   - Auto series: atomically allocates from that exact series (ignores frontend preview `manualDocNo`).
   * - If `seriesId` is omitted:
   *   - Preserves backward compatibility with API callers supplying explicit `manualDocNo` (non-'AUTO'),
   *     otherwise auto-allocates from the active non-manual series.
   */
  async resolveDocumentNumber(
    formId: string,
    options: {
      branchId?: number | null;
      seriesId?: string | null;
      manualDocNo?: string | null;
      tx?: Prisma.TransactionClient;
      fallbackPrefix?: string;
      existsFn?: (docNo: string) => Promise<boolean>;
    },
  ): Promise<string> {
    const db = options.tx || this.prisma;
    const cleanSeriesId = options.seriesId?.trim() || '';
    const rawDocNo = options.manualDocNo?.trim() || '';
    const hasExplicitDocNo = Boolean(rawDocNo && rawDocNo.toUpperCase() !== 'AUTO');

    if (cleanSeriesId && db.numberSeries?.findMany) {
      const candidates = await db.numberSeries.findMany({
        where: {
          formId,
          seriesId: cleanSeriesId,
          isLocked: false,
          status: 'Active',
        },
        take: 1,
      });
      const selected = candidates[0];
      if (!selected) {
        throw new BadRequestException(
          `Number series "${cleanSeriesId}" is not active, locked, or does not belong to ${formId}.`,
        );
      }
      if (selected.isManual) {
        if (!hasExplicitDocNo) {
          throw new BadRequestException(
            `Document number is required when using Manual number series "${selected.seriesName}".`,
          );
        }
        if (options.existsFn && (await options.existsFn(rawDocNo))) {
          throw new BadRequestException(`Document number "${rawDocNo}" already exists.`);
        }
        return rawDocNo;
      }
      return this.allocateNextNumber(formId, {
        branchId: options.branchId,
        preferredSeriesId: selected.seriesId,
        tx: options.tx,
        fallbackPrefix: options.fallbackPrefix,
      });
    }

    if (hasExplicitDocNo && (!options.existsFn || !(await options.existsFn(rawDocNo)))) {
      return rawDocNo;
    }

    if (db.numberSeries?.findMany) {
      const candidates = await db.numberSeries.findMany({
        where: {
          formId,
          isLocked: false,
          status: 'Active',
        },
        orderBy: [{ isDefault: 'desc' }, { id: 'asc' }],
      });
      const defaultCand =
        (options.branchId ? candidates.find((c) => c.branchId === options.branchId) : undefined) ||
        candidates.find((c) => c.isDefault);
      if (defaultCand?.isManual) {
        throw new BadRequestException(
          `Default number series "${defaultCand.seriesName}" for ${formId} is Manual. Please enter a Document No or choose an Auto series.`,
        );
      }
    }

    return this.allocateNextNumber(formId, {
      branchId: options.branchId,
      tx: options.tx,
      fallbackPrefix: options.fallbackPrefix,
    });
  }

  /**
   * Atomically allocates the next document number for a formId (optionally branch-scoped).
   * Safe for concurrent multi-user transactions when executed inside a Prisma transaction.
   */
  async allocateNextNumber(
    formId: string,
    options?: {
      branchId?: number | null;
      preferredSeriesId?: string;
      tx?: Prisma.TransactionClient;
      fallbackPrefix?: string;
    },
  ): Promise<string> {
    const db = options?.tx || this.prisma;

    const candidates = await db.numberSeries.findMany({
      where: {
        formId,
        isLocked: false,
        status: 'Active',
      },
      orderBy: [{ isDefault: 'desc' }, { id: 'asc' }],
    });

    let selected = options?.preferredSeriesId
      ? candidates.find((c) => c.seriesId === options.preferredSeriesId)
      : undefined;

    if (selected?.isManual) {
      throw new BadRequestException(
        `Number series "${selected.seriesName}" (${selected.seriesId}) is Manual and cannot auto-generate a document number.`,
      );
    }

    const autoCandidates = candidates.filter((c) => !c.isManual);

    if (!selected && options?.branchId) {
      selected = autoCandidates.find((c) => c.branchId === options.branchId);
    }
    if (!selected) {
      selected = autoCandidates.find((c) => c.isDefault) || autoCandidates[0];
    }

    if (!selected) {
      const prefix = options?.fallbackPrefix || 'DOC-';
      const suffix = String(Date.now()).slice(-5);
      return `${prefix}${suffix}`;
    }

    if (selected.nextNumber > selected.lastNumber) {
      throw new BadRequestException(
        `Number series "${selected.seriesName}" (${selected.seriesId}) has exhausted its maximum limit (${selected.lastNumber}).`,
      );
    }

    // Increment atomically first so concurrent transactions receive strictly distinct sequence numbers
    const updated = await db.numberSeries.update({
      where: { id: selected.id },
      data: {
        nextNumber: { increment: 1 },
      },
    });

    const allocatedSeq = updated.nextNumber - 1;
    if (allocatedSeq > updated.lastNumber) {
      throw new BadRequestException(
        `Number series "${updated.seriesName}" (${updated.seriesId}) has exhausted its maximum limit (${updated.lastNumber}).`,
      );
    }

    return this.formatDocumentNo({
      prefix: updated.prefix,
      suffix: updated.suffix,
      nextNumber: allocatedSeq,
      numDigits: updated.numDigits,
    });
  }
}
