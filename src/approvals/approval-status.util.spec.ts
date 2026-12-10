import {
  mapInstanceStatusToCanonical,
  resolveApprovalStatusMap,
  resolveSingleApprovalStatus,
} from './approval-status.util';

describe('approval-status.util', () => {
  describe('mapInstanceStatusToCanonical', () => {
    it('defaults to Approved when no approval instance status exists', () => {
      expect(mapInstanceStatusToCanonical(null)).toBe('Approved');
      expect(mapInstanceStatusToCanonical(undefined)).toBe('Approved');
      expect(mapInstanceStatusToCanonical('')).toBe('Approved');
    });

    it('maps Pending and In Review to Pending', () => {
      expect(mapInstanceStatusToCanonical('Pending')).toBe('Pending');
      expect(mapInstanceStatusToCanonical('In Review')).toBe('Pending');
    });

    it('maps Clarification / Hold / On Hold to Hold', () => {
      expect(mapInstanceStatusToCanonical('Clarification')).toBe('Hold');
      expect(mapInstanceStatusToCanonical('Hold')).toBe('Hold');
      expect(mapInstanceStatusToCanonical('On Hold')).toBe('Hold');
      expect(mapInstanceStatusToCanonical('Rework')).toBe('Hold');
    });

    it('maps Rejected and Cancelled to Rejected', () => {
      expect(mapInstanceStatusToCanonical('Rejected')).toBe('Rejected');
      expect(mapInstanceStatusToCanonical('Reject')).toBe('Rejected');
      expect(mapInstanceStatusToCanonical('Cancelled')).toBe('Rejected');
    });

    it('maps Approved to Approved', () => {
      expect(mapInstanceStatusToCanonical('Approved')).toBe('Approved');
    });
  });

  describe('resolveApprovalStatusMap', () => {
    it('returns Approved for documents with no approval instance and latest canonical status for governed docs', async () => {
      const mockPrisma = {
        approvalInstance: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 20,
              entityId: 101,
              status: 'Clarification',
              currentStageOrder: 1,
              totalStages: 2,
              template: { stages: [{ stageOrder: 1, stage: { name: 'Stage 1 Review' } }] },
            },
            {
              id: 19,
              entityId: 102,
              status: 'Pending',
              currentStageOrder: 1,
              totalStages: 1,
              template: { stages: [{ stageOrder: 1, stage: { name: 'Finance Review' } }] },
            },
            {
              id: 18,
              entityId: 101,
              status: 'Rejected',
              currentStageOrder: 1,
              totalStages: 2,
              template: null,
            },
          ]),
        },
      };

      const map = await resolveApprovalStatusMap(mockPrisma as never, 'cash_deposit', [101, 102, 103]);

      // Latest instance (#20 Clarification -> Hold) wins over older #18
      expect(map.get(101)?.approvalStatus).toBe('Hold');
      expect(map.get(101)?.approvalInstanceId).toBe(20);
      expect(map.get(101)?.approvalStageName).toBe('Stage 1 Review');

      // Pending instance
      expect(map.get(102)?.approvalStatus).toBe('Pending');
      expect(map.get(102)?.approvalInstanceId).toBe(19);

      // No approval instance -> Approved
      expect(map.get(103)?.approvalStatus).toBe('Approved');
      expect(map.get(103)?.approvalInstanceId).toBeNull();
    });

    it('gracefully falls back to Approved when Prisma mock omits approvalInstance', async () => {
      const res = await resolveSingleApprovalStatus({} as never, 'cash_deposit', 55);
      expect(res.approvalStatus).toBe('Approved');
      expect(res.approvalInstanceId).toBeNull();
    });
  });
});
