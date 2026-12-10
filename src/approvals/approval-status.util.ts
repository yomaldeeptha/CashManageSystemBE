import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';

export type CanonicalApprovalStatus = 'Approved' | 'Rejected' | 'Pending' | 'Hold';

export interface ResolvedApprovalMeta {
  approvalStatus: CanonicalApprovalStatus;
  approvalInstanceId: number | null;
  approvalStageName: string | null;
  approvalStageOrder: number | null;
  approvalTotalStages: number | null;
  rawApprovalStatus: string | null;
}

const DEFAULT_NO_APPROVAL_META: ResolvedApprovalMeta = {
  approvalStatus: 'Approved',
  approvalInstanceId: null,
  approvalStageName: null,
  approvalStageOrder: null,
  approvalTotalStages: null,
  rawApprovalStatus: null,
};

/**
 * Maps any ApprovalInstance status into the 4 canonical transaction approval statuses:
 * Approved | Rejected | Pending | Hold.
 * If no approval instance exists for the document, defaults to 'Approved'.
 */
export function mapInstanceStatusToCanonical(
  instanceStatus?: string | null,
): CanonicalApprovalStatus {
  if (!instanceStatus) return 'Approved';
  const norm = String(instanceStatus).trim().toLowerCase();
  if (!norm) return 'Approved';

  if (norm === 'approved') return 'Approved';
  if (
    norm === 'pending' ||
    norm === 'in review' ||
    norm === 'in_review' ||
    norm === 'inreview' ||
    norm === 'submitted'
  ) {
    return 'Pending';
  }
  if (
    norm === 'hold' ||
    norm === 'on hold' ||
    norm === 'on_hold' ||
    norm === 'onhold' ||
    norm === 'clarification' ||
    norm === 'rework' ||
    norm === 'returned'
  ) {
    return 'Hold';
  }
  if (
    norm === 'rejected' ||
    norm === 'reject' ||
    norm === 'not approved' ||
    norm === 'cancelled' ||
    norm === 'canceled'
  ) {
    return 'Rejected';
  }
  return 'Approved';
}

/**
 * Batch-resolves the live canonical approval status for a set of transaction records
 * directly from the ApprovalInstance table (single source of truth).
 *
 * - Uses the latest non-Superseded ApprovalInstance per entityId.
 * - Any record with no ApprovalInstance automatically resolves to 'Approved'.
 * - Gracefully falls back when running against partial unit-test Prisma mocks.
 */
export async function resolveApprovalStatusMap(
  prisma: PrismaService | Prisma.TransactionClient | undefined | null,
  entityType: string | string[],
  entityIds: number[],
): Promise<Map<number, ResolvedApprovalMeta>> {
  const result = new Map<number, ResolvedApprovalMeta>();
  const uniqueIds = Array.from(
    new Set(
      (entityIds || [])
        .map((id) => Number(id))
        .filter((id) => Number.isInteger(id) && id > 0),
    ),
  );

  for (const id of uniqueIds) {
    result.set(id, { ...DEFAULT_NO_APPROVAL_META });
  }
  if (uniqueIds.length === 0) return result;

  const delegate = (prisma as unknown as {
    approvalInstance?: { findMany?: Function };
  })?.approvalInstance;
  if (typeof delegate?.findMany !== 'function') {
    return result;
  }

  const rows = (await delegate.findMany({
    where: {
      entityType: Array.isArray(entityType) ? { in: entityType } : entityType,
      entityId: { in: uniqueIds },
      status: { not: 'Superseded' },
    },
    select: {
      id: true,
      entityId: true,
      status: true,
      currentStageOrder: true,
      totalStages: true,
      template: {
        select: {
          stages: {
            select: {
              stageOrder: true,
              stage: { select: { name: true } },
            },
            orderBy: { stageOrder: 'asc' },
          },
        },
      },
    },
    orderBy: { id: 'desc' },
  })) as Array<{
    id: number;
    entityId: number;
    status: string;
    currentStageOrder: number;
    totalStages: number;
    template?: {
      stages?: Array<{ stageOrder: number; stage?: { name?: string } }>;
    } | null;
  }>;

  const seen = new Set<number>();
  for (const row of rows || []) {
    if (seen.has(row.entityId)) continue;
    seen.add(row.entityId);
    const activeStage =
      row.template?.stages?.find((s) => s.stageOrder === row.currentStageOrder) ||
      row.template?.stages?.[0];
    result.set(row.entityId, {
      approvalStatus: mapInstanceStatusToCanonical(row.status),
      approvalInstanceId: row.id,
      approvalStageName: activeStage?.stage?.name || null,
      approvalStageOrder: row.currentStageOrder ?? null,
      approvalTotalStages: row.totalStages ?? null,
      rawApprovalStatus: row.status,
    });
  }

  return result;
}

export async function resolveSingleApprovalStatus(
  prisma: PrismaService | Prisma.TransactionClient | undefined | null,
  entityType: string | string[],
  entityId: number,
): Promise<ResolvedApprovalMeta> {
  const map = await resolveApprovalStatusMap(prisma, entityType, [entityId]);
  return map.get(Number(entityId)) || { ...DEFAULT_NO_APPROVAL_META };
}
