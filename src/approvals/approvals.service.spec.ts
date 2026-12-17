import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ApprovalsService } from './approvals.service';
import { PrismaService } from '../database/prisma.service';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { GlAccountingService } from '../common/services/gl-accounting.service';
import { AuthenticatedUser } from '../common/interfaces/authenticated-user.interface';

describe('ApprovalsService (SAP B1 Multi-Stage Approval Engine)', () => {
  const makerUser: AuthenticatedUser = {
    id: 1,
    username: 'ashujau',
    fullName: 'Ahmed Shujau',
    email: 'ashujau@brewfeast.mv',
    empNo: 'CSH-104',
    designation: 'Head Cashier',
    roleId: 5,
    roleCode: 'OUT-CSH',
    roleName: 'Outlet Cashier',
    employeeId: 1,
    companyIds: [1],
    branchIds: [1],
    outletIds: [1],
    departmentIds: [1],
    permissions: {},
    screenAuthorizations: {},
  };

  const approverPerms = {
    approvals: { read: true, create: false, update: false, delete: false, approve: true, unblock: false },
  };

  const supervisorUser: AuthenticatedUser = {
    ...makerUser,
    id: 3,
    username: 'freema',
    fullName: 'Fathimath Reema',
    empNo: 'CSH-012',
    roleId: 4,
    roleCode: 'MAIN-CSH',
    roleName: 'Main Cashier',
    permissions: approverPerms,
  };

  const checkerUser: AuthenticatedUser = {
    ...makerUser,
    id: 4,
    username: 'hshareef',
    fullName: 'Hassan Shareef',
    empNo: 'FIN-091',
    roleId: 3,
    roleCode: 'FIN-CHK',
    roleName: 'Finance Checker',
    permissions: approverPerms,
  };

  const managerUser: AuthenticatedUser = {
    ...makerUser,
    id: 5,
    username: 'anawaal',
    fullName: 'Aishath Nawaal',
    empNo: 'FIN-002',
    roleId: 2,
    roleCode: 'FIN-MGR',
    roleName: 'Finance Manager',
    permissions: approverPerms,
  };

  const adminUser: AuthenticatedUser = {
    ...makerUser,
    id: 6,
    username: 'superadmin',
    fullName: 'Super Administrator',
    empNo: 'ADM-001',
    roleId: 1,
    roleCode: 'ADM',
    roleName: 'System Administrator',
    permissions: {
      approvals: { read: true, create: true, update: true, delete: true, approve: true, unblock: true },
    },
  };

  const createService = (
    instanceMock?: Record<string, unknown> | null,
    extraPrisma?: Record<string, unknown>,
    glMock?: any,
  ) => {
    const tx: Record<string, any> = {
      approvalDecision: { create: jest.fn() },
      approvalInstance: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
          id: instanceMock?.id ?? 10,
          ...data,
          totalStages: instanceMock?.totalStages ?? 1,
        })),
        create: jest.fn().mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
          id: 501,
          ...data,
        })),
      },
      cashDeposit: {
        findUnique: jest.fn().mockResolvedValue({ id: 99, docNo: 'CCD-2026-0099', status: 'Pending' }),
        update: jest.fn().mockResolvedValue({ id: 99, docNo: 'CCD-2026-0099', status: 'In Review' }),
      },
      pettyCashRequest: {
        findUnique: jest.fn().mockResolvedValue({ id: 22, docNo: 'PCV-2026-0022', status: 'Submitted' }),
        update: jest.fn().mockResolvedValue({ id: 22, docNo: 'PCV-2026-0022', status: 'Approved' }),
      },
      pettyCashBillSubmission: {
        findUnique: jest.fn().mockResolvedValue({ id: 33, docNo: 'PCB-2026-0033', status: 'Pending Verification' }),
        update: jest.fn().mockResolvedValue({ id: 33, docNo: 'PCB-2026-0033', status: 'Verified & Settled' }),
      },
      salesReconciliation: {
        findUnique: jest.fn().mockResolvedValue({ id: 44, docNo: 'SREC-2026-0044', status: 'Submitted' }),
        update: jest.fn().mockResolvedValue({ id: 44, docNo: 'SREC-2026-0044', status: 'Approved' }),
      },
      cashierPayment: {
        findUnique: jest.fn().mockResolvedValue({ id: 55, docNo: 'CPY-2026-0055', approvalStatus: 'Submitted', narration: '' }),
        update: jest.fn().mockResolvedValue({ id: 55, docNo: 'CPY-2026-0055', approvalStatus: 'Approved' }),
      },
      floatReimbursement: {
        findUnique: jest.fn().mockResolvedValue({ id: 66, docNo: 'FRB-2026-0066', status: 'Submitted' }),
        update: jest.fn().mockResolvedValue({ id: 66, docNo: 'FRB-2026-0066', status: 'Approved' }),
      },
      approvalStage: {
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
      },
      approvalStageUser: { deleteMany: jest.fn(), createMany: jest.fn() },
    };

    if (glMock && extraPrisma) {
      Object.assign(tx, extraPrisma);
    }

    const prisma = {
      approvalInstance: {
        findUnique: jest.fn().mockResolvedValue(instanceMock ?? null),
        updateMany: tx.approvalInstance.updateMany,
        create: tx.approvalInstance.create,
      },
      approvalTemplate: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      approvalStage: {
        findUnique: jest.fn().mockResolvedValue(null),
        delete: jest.fn(),
      },
      $transaction: jest.fn(async (cb: (client: typeof tx) => unknown) => cb(tx)),
      ...(extraPrisma || {}),
    } as unknown as PrismaService;

    const audit = { log: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;
    const notif = { createSystemAlert: jest.fn().mockResolvedValue(undefined) } as unknown as NotificationsService;
    return { service: new ApprovalsService(prisma, audit, notif, undefined, glMock), tx, prisma, audit, notif };
  };

  // =========================================================================
  // 1. CORE MAKER-CHECKER & STAGE DECISION RULES
  // =========================================================================

  it('blocks Maker from self-approving their own submitted document', async () => {
    const { service } = createService({
      id: 10,
      entityType: 'cash_deposit',
      entityId: 99,
      docNo: 'CCD-2026-0099',
      submittedById: makerUser.id,
      amountBase: new Prisma.Decimal(1500),
      baseCurrencyCode: 'USD',
      currentStageOrder: 1,
      totalStages: 2,
      status: 'Pending',
      decisions: [],
      template: { stages: [] },
    });

    await expect(
      service.decide(makerUser, 10, { decision: 'approve' }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('blocks approver when document amount exceeds stage maxLimitBase', async () => {
    const { service } = createService({
      id: 10,
      entityType: 'cash_deposit',
      entityId: 99,
      docNo: 'CCD-2026-0099',
      submittedById: makerUser.id,
      amountBase: new Prisma.Decimal(20000),
      baseCurrencyCode: 'USD',
      currentStageOrder: 1,
      totalStages: 2,
      status: 'Pending',
      decisions: [],
      template: {
        stages: [
          {
            stageOrder: 1,
            stage: {
              id: 2,
              name: 'Finance Checker Audit',
              noOfApproval: 1,
              noOfReject: 1,
              approvers: [
                {
                  userId: checkerUser.id,
                  maxLimitBase: new Prisma.Decimal(15000),
                  user: { fullName: 'Hassan Shareef', empNo: 'EMP-02' },
                },
              ],
            },
          },
        ],
      },
    });

    await expect(
      service.decide(checkerUser, 10, { decision: 'approve' }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('advances Stage 1 to Stage 2 (In Review) and notifies next-stage authorizers', async () => {
    const { service, tx, notif } = createService({
      id: 10,
      entityType: 'cash_deposit',
      entityId: 99,
      docNo: 'CCD-2026-0099',
      submittedById: makerUser.id,
      amountBase: new Prisma.Decimal(3189),
      baseCurrencyCode: 'USD',
      currentStageOrder: 1,
      totalStages: 2,
      status: 'Pending',
      decisions: [],
      template: {
        stages: [
          {
            stageOrder: 1,
            stage: {
              id: 2,
              name: 'Finance Checker Audit',
              noOfApproval: 1,
              noOfReject: 1,
              approvers: [
                {
                  userId: checkerUser.id,
                  maxLimitBase: new Prisma.Decimal(15000),
                  user: { fullName: 'Hassan Shareef', empNo: 'EMP-02' },
                },
              ],
            },
          },
          {
            stageOrder: 2,
            stage: {
              id: 3,
              name: 'Finance Manager Sign-off',
              noOfApproval: 1,
              noOfReject: 1,
              approvers: [{ userId: managerUser.id, maxLimitBase: new Prisma.Decimal(50000) }],
            },
          },
        ],
      },
    });

    const stage1Result = await service.decide(checkerUser, 10, { decision: 'approve', comment: 'Verified denominations' });
    expect(stage1Result.status).toBe('In Review');
    expect(stage1Result.documentStatus).toBe('In Review');
    expect(stage1Result.currentStageOrder).toBe(2);
    expect(tx.cashDeposit.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'In Review' }) }),
    );
    expect(notif.createSystemAlert).toHaveBeenCalledWith(
      expect.objectContaining({ recipientUserId: managerUser.id }),
    );
  });

  it('requires a reason comment when rejecting or returning for clarification', async () => {
    const { service } = createService({
      id: 10,
      entityType: 'cash_deposit',
      entityId: 99,
      docNo: 'CCD-2026-0099',
      submittedById: makerUser.id,
      amountBase: new Prisma.Decimal(500),
      baseCurrencyCode: 'USD',
      currentStageOrder: 1,
      totalStages: 1,
      status: 'Pending',
      decisions: [],
      template: { stages: [] },
    });

    await expect(
      service.decide(checkerUser, 10, { decision: 'reject', comment: '   ' }),
    ).rejects.toThrow(BadRequestException);
    await expect(
      service.decide(checkerUser, 10, { decision: 'clarify', comment: '' }),
    ).rejects.toThrow(BadRequestException);
  });

  it('completes final-stage approval and marks underlying cash deposit as Approved', async () => {
    const { service, tx } = createService({
      id: 10,
      entityType: 'cash_deposit',
      entityId: 99,
      docNo: 'CCD-2026-0099',
      submittedById: makerUser.id,
      amountBase: new Prisma.Decimal(3189),
      baseCurrencyCode: 'MVR',
      currentStageOrder: 1,
      totalStages: 1,
      status: 'Pending',
      decisions: [],
      template: {
        stages: [
          {
            stageOrder: 1,
            stage: {
              id: 2,
              name: 'Finance Manager Sign-off',
              noOfApproval: 1,
              noOfReject: 1,
              approvers: [{ userId: managerUser.id, maxLimitBase: new Prisma.Decimal(50000) }],
            },
          },
        ],
      },
    });

    const result = await service.decide(managerUser, 10, { decision: 'approve', comment: 'All verified' });
    expect(result.status).toBe('Approved');
    expect(result.documentStatus).toBe('Approved');
    expect(tx.cashDeposit.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'Approved' }) }),
    );
  });

  it('rejects document with comment and marks both instance and cash deposit Rejected', async () => {
    const { service, tx } = createService({
      id: 10,
      entityType: 'cash_deposit',
      entityId: 99,
      docNo: 'CCD-2026-0099',
      submittedById: makerUser.id,
      amountBase: new Prisma.Decimal(1500),
      baseCurrencyCode: 'MVR',
      currentStageOrder: 1,
      totalStages: 1,
      status: 'Pending',
      decisions: [],
      template: {
        stages: [
          {
            stageOrder: 1,
            stage: {
              id: 2,
              name: 'Finance Checker Audit',
              noOfApproval: 1,
              noOfReject: 1,
              approvers: [
                {
                  userId: checkerUser.id,
                  maxLimitBase: new Prisma.Decimal(15000),
                  user: { fullName: 'Hassan Shareef', empNo: 'EMP-02' },
                },
              ],
            },
          },
        ],
      },
    });

    const result = await service.decide(checkerUser, 10, {
      decision: 'reject',
      comment: 'Mismatch in USD count',
    });
    expect(result.status).toBe('Rejected');
    expect(result.documentStatus).toBe('Rejected');
    expect(tx.cashDeposit.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'Rejected' }) }),
    );
  });

  it('blocks duplicate decisions on an already finalized approval instance', async () => {
    const { service } = createService({
      id: 10,
      entityType: 'cash_deposit',
      entityId: 99,
      docNo: 'CCD-2026-0099',
      submittedById: makerUser.id,
      amountBase: new Prisma.Decimal(1500),
      baseCurrencyCode: 'MVR',
      currentStageOrder: 1,
      totalStages: 1,
      status: 'Approved',
      decisions: [],
      template: { stages: [] },
    });

    await expect(
      service.decide(checkerUser, 10, { decision: 'approve' }),
    ).rejects.toThrow(BadRequestException);
  });

  // =========================================================================
  // 2. SAP B1 QUORUM, DEADLOCK RESOLUTION & CLARIFICATION
  // =========================================================================

  it('enforces multi-approver quorum (noOfApproval=2): stays In Review on 1st vote, approves on 2nd', async () => {
    const stageDef = {
      id: 10,
      name: 'Dual Sign-Off Stage',
      noOfApproval: 2,
      noOfReject: 2,
      approvers: [
        { userId: supervisorUser.id, maxLimitBase: new Prisma.Decimal(10000) },
        { userId: checkerUser.id, maxLimitBase: new Prisma.Decimal(20000) },
      ],
    };

    // Vote 1 by supervisor -> stays In Review (1/2)
    const { service: s1 } = createService({
      id: 11,
      entityType: 'cash_deposit',
      entityId: 99,
      docNo: 'CCD-2026-0100',
      submittedById: makerUser.id,
      amountBase: new Prisma.Decimal(3000),
      baseCurrencyCode: 'USD',
      currentStageOrder: 1,
      totalStages: 1,
      status: 'Pending',
      decisions: [],
      template: { stages: [{ stageOrder: 1, stage: stageDef }] },
    });
    const res1 = await s1.decide(supervisorUser, 11, { decision: 'approve', comment: 'First check OK' });
    expect(res1.status).toBe('In Review');
    expect(res1.message).toContain('1/2');

    // Duplicate vote by supervisor blocked
    const { service: sDup } = createService({
      id: 11,
      entityType: 'cash_deposit',
      entityId: 99,
      docNo: 'CCD-2026-0100',
      submittedById: makerUser.id,
      amountBase: new Prisma.Decimal(3000),
      baseCurrencyCode: 'USD',
      currentStageOrder: 1,
      totalStages: 1,
      status: 'In Review',
      decisions: [{ stageOrder: 1, decidedById: supervisorUser.id, decision: 'approve' }],
      template: { stages: [{ stageOrder: 1, stage: stageDef }] },
    });
    await expect(sDup.decide(supervisorUser, 11, { decision: 'approve' })).rejects.toThrow(BadRequestException);

    // Vote 2 by checker -> meets quorum 2/2 -> Approved
    const res2 = await sDup.decide(checkerUser, 11, { decision: 'approve', comment: 'Second check OK' });
    expect(res2.status).toBe('Approved');
    expect(res2.documentStatus).toBe('Approved');
  });

  it('auto-resolves quorum deadlock to Rejected when required approvals become unreachable', async () => {
    const stageDef = {
      id: 10,
      name: 'Unanimous 2-of-2 Stage',
      noOfApproval: 2,
      noOfReject: 2,
      approvers: [
        { userId: supervisorUser.id, maxLimitBase: new Prisma.Decimal(10000) },
        { userId: checkerUser.id, maxLimitBase: new Prisma.Decimal(20000) },
      ],
    };

    // Supervisor approved; now Checker rejects -> only 1 approval possible out of 2 required -> Deadlock resolves to Rejected!
    const { service } = createService({
      id: 12,
      entityType: 'cash_deposit',
      entityId: 99,
      docNo: 'CCD-2026-0101',
      submittedById: makerUser.id,
      amountBase: new Prisma.Decimal(3000),
      baseCurrencyCode: 'USD',
      currentStageOrder: 1,
      totalStages: 1,
      status: 'In Review',
      decisions: [{ stageOrder: 1, decidedById: supervisorUser.id, decision: 'approve' }],
      template: { stages: [{ stageOrder: 1, stage: stageDef }] },
    });

    const res = await service.decide(checkerUser, 12, { decision: 'reject', comment: 'Variance found' });
    expect(res.status).toBe('Rejected');
    expect(res.documentStatus).toBe('Rejected');
    expect(res.message).toContain('no longer reachable');
  });

  it('handles Return for Clarification and syncs parent status to Rejected while instance is Clarification', async () => {
    const { service, tx } = createService({
      id: 13,
      entityType: 'petty_cash_request',
      entityId: 22,
      docNo: 'PCV-2026-0022',
      submittedById: makerUser.id,
      amountBase: new Prisma.Decimal(500),
      baseCurrencyCode: 'USD',
      currentStageOrder: 1,
      totalStages: 1,
      status: 'Pending',
      decisions: [],
      template: {
        stages: [
          {
            stageOrder: 1,
            stage: {
              id: 2,
              name: 'Finance Checker Audit',
              noOfApproval: 1,
              noOfReject: 1,
              approvers: [
                {
                  userId: checkerUser.id,
                  maxLimitBase: new Prisma.Decimal(15000),
                  user: { fullName: 'Hassan Shareef', empNo: 'EMP-02' },
                },
              ],
            },
          },
        ],
      },
    });

    const res = await service.decide(checkerUser, 13, {
      decision: 'clarify',
      comment: 'Attach supplier quotation',
    });
    expect(res.status).toBe('Clarification');
    expect(res.documentStatus).toBe('Rejected');
    expect(tx.pettyCashRequest.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'Rejected' }) }),
    );
  });

  // =========================================================================
  // 3. SAP B1 STAGE VALIDATION & SAFE DELETE
  // =========================================================================

  it('rejects saving a stage when noOfApproval or noOfReject exceeds assigned authorizers', async () => {
    const { service } = createService();
    await expect(
      service.saveStage(adminUser, {
        code: 'STG-BAD',
        name: 'Invalid Quorum Stage',
        noOfApproval: 3,
        noOfReject: 1,
        users: [{ userId: checkerUser.id, maxLimit: 5000 }],
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.saveStage(adminUser, {
        code: 'STG-BAD2',
        name: 'Invalid Reject Quorum Stage',
        noOfApproval: 1,
        noOfReject: 2,
        users: [{ userId: checkerUser.id, maxLimit: 5000 }],
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('blocks deleting an approval stage that is referenced by an active template', async () => {
    const { service, tx } = createService();
    (tx.approvalStage.findUnique as jest.Mock).mockResolvedValue({
      id: 2,
      code: 'STG-02',
      name: 'Finance Checker Audit',
      approvers: [],
    });
    (tx as Record<string, unknown>).approvalTemplateStage = {
      count: jest.fn().mockResolvedValue(1),
    };

    await expect(service.deleteStage(adminUser, 2)).rejects.toThrow(BadRequestException);
  });

  // =========================================================================
  // 4. SAP B1 RULE ENGINE (ALWAYS, CONDITIONAL AND/OR, ORIGINATORS, ON-UPDATE)
  // =========================================================================

  it('auto-approves directly when conditional template terms do NOT match', async () => {
    const tpl = {
      id: 1,
      code: 'TPL-CCD-HIGH',
      name: 'High-Value Deposit',
      isActive: true,
      governedDocuments: ['cashCollectionDeposit', '__mode:conditional', '__logic:AND', '__onUpdate:false'],
      stages: [
        {
          stageId: 1,
          stageOrder: 1,
          stage: { id: 1, code: 'STG-01', name: 'Stage 1', noOfApproval: 1, noOfReject: 1, approvers: [{ userId: checkerUser.id, maxLimitBase: new Prisma.Decimal(15000) }] },
        },
      ],
      originators: [],
      terms: [{ field: 'Total Base', operator: '>=', value: '1000', description: 'High value' }],
    };

    const { service, tx } = createService(null, {
      approvalTemplate: { findMany: jest.fn().mockResolvedValue([tpl]) },
    });

    // Amount 450 < 1000 -> Auto-Approved!
    const lowRes = await service.initiateApproval({
      entityType: 'cash_deposit',
      entityId: 101,
      docNo: 'CCD-LOW-01',
      title: 'Low Value Deposit',
      documentKey: 'cashCollectionDeposit',
      companyId: 1,
      submittedById: makerUser.id,
      amountBase: 450,
      baseCurrencyCode: 'USD',
    });
    expect(lowRes.triggered).toBe(false);
    expect(lowRes.autoApproved).toBe(true);
    expect(lowRes.instance).toBeNull();
    expect(tx.approvalInstance.create).not.toHaveBeenCalled();

    // Amount 1500 >= 1000 -> Triggers ApprovalInstance!
    const highRes = await service.initiateApproval({
      entityType: 'cash_deposit',
      entityId: 102,
      docNo: 'CCD-HIGH-01',
      title: 'High Value Deposit',
      documentKey: 'cashCollectionDeposit',
      companyId: 1,
      submittedById: makerUser.id,
      amountBase: 1500,
      baseCurrencyCode: 'USD',
    });
    expect(highRes.triggered).toBe(true);
    expect(highRes.autoApproved).toBe(false);
    expect(highRes.instance).toBeTruthy();
    expect(tx.approvalInstance.create).toHaveBeenCalledTimes(1);
  });

  it('respects Originators (WTM1), OR logic, Always mode, and Active When Updating Documents', async () => {
    const tplOr = {
      id: 2,
      code: 'TPL-OR',
      name: 'OR Variance or High Value',
      isActive: true,
      governedDocuments: ['salesReconciliation', '__mode:conditional', '__logic:OR', '__onUpdate:true'],
      stages: [
        {
          stageId: 2,
          stageOrder: 1,
          stage: { id: 2, code: 'STG-02', name: 'Checker', noOfApproval: 1, noOfReject: 1, approvers: [{ userId: checkerUser.id, maxLimitBase: new Prisma.Decimal(15000) }] },
        },
      ],
      originators: [{ userId: makerUser.id }],
      terms: [
        { field: 'Total Base', operator: '>=', value: '5000', description: 'High total' },
        { field: 'Variance Diff', operator: '!=', value: '0', description: 'Any variance' },
      ],
    };

    const { service } = createService(null, {
      approvalTemplate: { findMany: jest.fn().mockResolvedValue([tplOr]) },
    });

    // Different originator (supervisorUser) -> Skipped & Auto-Approved
    const otherOrig = await service.initiateApproval({
      entityType: 'sales_reconciliation',
      entityId: 201,
      docNo: 'SREC-01',
      title: 'Recon 1',
      documentKey: 'salesReconciliation',
      companyId: 1,
      submittedById: supervisorUser.id,
      amountBase: 9000,
      varianceBase: 50,
      baseCurrencyCode: 'USD',
    });
    expect(otherOrig.autoApproved).toBe(true);

    // Matching originator + Update mode + small amount BUT non-zero variance (OR matches!) -> Triggered
    const matchedOr = await service.initiateApproval({
      entityType: 'sales_reconciliation',
      entityId: 202,
      docNo: 'SREC-02',
      title: 'Recon 2',
      documentKey: 'salesReconciliation',
      companyId: 1,
      submittedById: makerUser.id,
      amountBase: 100,
      varianceBase: -12.5,
      isUpdate: true,
      baseCurrencyCode: 'USD',
    });
    expect(matchedOr.triggered).toBe(true);
    expect(matchedOr.autoApproved).toBe(false);
  });

  it('triggers Always mode unconditionally and skips non-update templates when isUpdate=true', async () => {
    const tplAlwaysNoUpdate = {
      id: 3,
      code: 'TPL-ALWAYS',
      name: 'Always Govern New Docs',
      isActive: true,
      governedDocuments: ['pettyCashAdvance', '__mode:always', '__logic:AND', '__onUpdate:false'],
      stages: [
        {
          stageId: 2,
          stageOrder: 1,
          stage: { id: 2, code: 'STG-02', name: 'Checker', noOfApproval: 1, noOfReject: 1, approvers: [{ userId: checkerUser.id, maxLimitBase: new Prisma.Decimal(15000) }] },
        },
      ],
      originators: [],
      terms: [],
    };

    const { service } = createService(null, {
      approvalTemplate: { findMany: jest.fn().mockResolvedValue([tplAlwaysNoUpdate]) },
    });

    // New document with tiny amount $5 -> Always triggers!
    const created = await service.initiateApproval({
      entityType: 'petty_cash_request',
      entityId: 301,
      docNo: 'PCV-01',
      title: 'Tiny Petty Cash',
      documentKey: 'pettyCashAdvance',
      companyId: 1,
      submittedById: makerUser.id,
      amountBase: 5,
      baseCurrencyCode: 'USD',
    });
    expect(created.triggered).toBe(true);

    // Update of existing document when __onUpdate:false -> Skipped & Auto-Approved!
    const updated = await service.initiateApproval({
      entityType: 'petty_cash_request',
      entityId: 301,
      docNo: 'PCV-01',
      title: 'Tiny Petty Cash',
      documentKey: 'pettyCashAdvance',
      companyId: 1,
      submittedById: makerUser.id,
      amountBase: 5,
      isUpdate: true,
      baseCurrencyCode: 'USD',
    });
    expect(updated.autoApproved).toBe(true);
  });

  // =========================================================================
  // 5. SAP B1 BATCH DECIDE, CANCEL, RESTORE, SIMULATE & PARENT SYNC
  // =========================================================================

  it('processes batchDecide with per-item success and error isolation', async () => {
    const validInstance = {
      id: 10,
      entityType: 'petty_cash_bill',
      entityId: 33,
      docNo: 'PCB-2026-0033',
      submittedById: makerUser.id,
      amountBase: new Prisma.Decimal(400),
      baseCurrencyCode: 'USD',
      currentStageOrder: 1,
      totalStages: 1,
      status: 'Pending',
      decisions: [],
      template: {
        stages: [
          {
            stageOrder: 1,
            stage: {
              id: 2,
              name: 'Finance Checker Audit',
              noOfApproval: 1,
              noOfReject: 1,
              approvers: [
                {
                  userId: checkerUser.id,
                  maxLimitBase: new Prisma.Decimal(15000),
                  user: { fullName: 'Hassan Shareef', empNo: 'EMP-02' },
                },
              ],
            },
          },
        ],
      },
    };

    const { service, tx } = createService(validInstance);
    (service as unknown as { prisma: { approvalInstance: { findUnique: jest.Mock } } }).prisma.approvalInstance.findUnique
      .mockResolvedValueOnce(validInstance)
      .mockResolvedValueOnce(null);

    const batchRes = await service.batchDecide(checkerUser, {
      decisions: [
        { instanceId: 10, decision: 'approve', comment: 'Verified bill' },
        { instanceId: 9999, decision: 'approve' },
      ],
    });

    expect(batchRes.total).toBe(2);
    expect(batchRes.succeeded).toBe(1);
    expect(batchRes.failed).toBe(1);
    expect(tx.pettyCashBillSubmission.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'Verified & Settled' }) }),
    );
  });

  it('allows Originator to cancel pending approval and restore rejected document to Draft, blocking third parties', async () => {
    const pendingInst = {
      id: 20,
      entityType: 'cashier_payment',
      entityId: 55,
      docNo: 'CPY-2026-0055',
      submittedById: makerUser.id,
      status: 'Pending',
    };

    const { service, tx } = createService(pendingInst);

    // Non-originator non-admin blocked
    await expect(service.cancelApprovalRequest(checkerUser, 20, 'Nope')).rejects.toThrow(ForbiddenException);

    // Originator cancels -> reverts parent to Draft
    const cancelled = await service.cancelApprovalRequest(makerUser, 20, 'Wrong amount entered');
    expect(cancelled.status).toBe('Cancelled');
    expect(cancelled.documentStatus).toBe('Draft');
    expect(tx.cashierPayment.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ approvalStatus: 'Draft' }) }),
    );

    // Restore rejected/cancelled doc to Draft
    const { service: sRestore, tx: txRestore } = createService({
      ...pendingInst,
      entityType: 'float_reimbursement',
      entityId: 66,
      docNo: 'FRB-2026-0066',
      status: 'Rejected',
    });
    await expect(sRestore.restoreApprovalRequest(checkerUser, 20)).rejects.toThrow(ForbiddenException);
    const restored = await sRestore.restoreApprovalRequest(makerUser, 20);
    expect(restored.documentStatus).toBe('Draft');
    expect(txRestore.floatReimbursement.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'Draft' }) }),
    );
  });

  it('simulates SAP B1 approval routing without writing to database', async () => {
    const tpl = {
      id: 1,
      code: 'TPL-SIM',
      name: 'Simulation Template',
      isActive: true,
      governedDocuments: ['cashCollectionDeposit', '__mode:conditional', '__logic:AND', '__onUpdate:false'],
      stages: [
        {
          stageId: 1,
          stageOrder: 1,
          stage: {
            id: 1,
            code: 'STG-01',
            name: 'Supervisor Stage',
            noOfApproval: 1,
            noOfReject: 1,
            approvers: [
              { userId: supervisorUser.id, maxLimitBase: new Prisma.Decimal(5000), user: { fullName: 'Fathimath Reema' } },
              { userId: checkerUser.id, maxLimitBase: new Prisma.Decimal(15000), user: { fullName: 'Hassan Shareef' } },
            ],
          },
        },
      ],
      originators: [],
      terms: [{ field: 'Total Base', operator: '>=', value: '1000', description: null }],
    };

    const { service, tx } = createService(null, {
      approvalTemplate: { findMany: jest.fn().mockResolvedValue([tpl]) },
    });

    const sim = await service.simulateApproval(adminUser, {
      documentKey: 'cashCollectionDeposit',
      originatorUserId: makerUser.id,
      amountBase: 8000,
    });

    expect(sim.willTriggerApproval).toBe(true);
    expect(sim.matchedTemplate?.code).toBe('TPL-SIM');
    expect(sim.stageChain[0].approvers[0].withinLimit).toBe(false); // 5000 < 8000
    expect(sim.stageChain[0].approvers[1].withinLimit).toBe(true);  // 15000 >= 8000
    expect(tx.approvalInstance.create).not.toHaveBeenCalled();
  });

  it('allows explicitly assigned Stage Authorizer to decide even without global approvals.approve role flag', async () => {
    const stageOnlyAuthorizer: AuthenticatedUser = {
      ...supervisorUser,
      permissions: { approvals: { read: true, create: false, update: false, delete: false, approve: false, unblock: false } },
    };

    const { service } = createService({
      id: 30,
      entityType: 'cash_deposit',
      entityId: 99,
      docNo: 'CCD-2026-0130',
      submittedById: makerUser.id,
      amountBase: new Prisma.Decimal(2500),
      baseCurrencyCode: 'MVR',
      currentStageOrder: 1,
      totalStages: 1,
      status: 'Pending',
      decisions: [],
      template: {
        stages: [
          {
            stageOrder: 1,
            stage: {
              id: 1,
              name: 'Cashier Supervisor Verification',
              noOfApproval: 1,
              noOfReject: 1,
              approvers: [{ userId: stageOnlyAuthorizer.id, maxLimitBase: new Prisma.Decimal(5000) }],
            },
          },
        ],
      },
    });

    const res = await service.decide(stageOnlyAuthorizer, 30, { decision: 'approve', comment: 'Stage authorizer verified' });
    expect(res.status).toBe('Approved');
    expect(res.documentStatus).toBe('Approved');
  });

  it('notifies ONLY relevant Stage 1 approvers even when initiateApproval runs inside a Prisma transaction', async () => {
    const tplMasterVendor = {
      id: 41,
      code: 'TPL-VEND-01',
      name: 'Vendor Master Governance',
      isActive: true,
      governedDocuments: ['master:vendor', '__mode:always', '__logic:AND', '__onUpdate:true'],
      stages: [
        {
          stageId: 2,
          stageOrder: 1,
          stage: {
            id: 2,
            code: 'STG-02',
            name: 'Finance Checker Audit',
            noOfApproval: 1,
            noOfReject: 1,
            approvers: [
              { userId: makerUser.id, maxLimitBase: new Prisma.Decimal(15000) }, // Originator must NOT be notified!
              { userId: checkerUser.id, maxLimitBase: new Prisma.Decimal(15000) }, // Relevant approver MUST be notified!
            ],
          },
        },
      ],
      originators: [],
      terms: [],
    };

    const { service } = createService(null, {
      approvalTemplate: { findMany: jest.fn().mockResolvedValue([tplMasterVendor]) },
    });

    const txMock = {
      approvalInstance: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        create: jest.fn().mockResolvedValue({
          id: 501,
          docNo: 'VND-009',
          status: 'Pending',
          currentStageOrder: 1,
          totalStages: 1,
          templateId: 41,
          triggerSummary: 'Terms Mode: Always',
        }),
      },
      notificationLog: {
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    } as unknown as Prisma.TransactionClient;

    const res = await service.initiateApproval({
      entityType: 'master_data:vendor',
      documentKey: 'master:vendor',
      entityId: 9,
      docNo: 'VND-009',
      title: 'Vendor: Acme Logistics',
      companyId: 1,
      submittedById: makerUser.id,
      amountBase: 0,
      baseCurrencyCode: 'USD',
      tx: txMock,
    });

    expect(res.triggered).toBe(true);
    expect((txMock.notificationLog.createMany as jest.Mock)).toHaveBeenCalledTimes(1);
    const createdNotifs = (txMock.notificationLog.createMany as jest.Mock).mock.calls[0][0].data;
    expect(createdNotifs).toHaveLength(1);
    expect(createdNotifs[0]).toMatchObject({
      recipientUserId: checkerUser.id,
      entityType: 'master_data:vendor',
      entityId: 9,
      severity: 'warning',
    });
    expect(createdNotifs[0].title).toContain('VND-009');
  });

  it('matches granular document keys (cashierPayment) against legacy aggregate templates (cashierTransfer)', async () => {
    const legacyTpl = {
      id: 42,
      code: 'TPL-LEGACY-TRF',
      name: 'Legacy Cashier Transfers',
      isActive: true,
      governedDocuments: ['cashierTransfer', '__mode:always', '__logic:AND', '__onUpdate:false'],
      stages: [
        {
          stageId: 2,
          stageOrder: 1,
          stage: {
            id: 2,
            code: 'STG-02',
            name: 'Finance Checker Audit',
            noOfApproval: 1,
            noOfReject: 1,
            approvers: [
              {
                userId: checkerUser.id,
                maxLimitBase: new Prisma.Decimal(15000),
                user: { fullName: 'Hassan Shareef', empNo: 'EMP-02' },
              },
            ],
          },
        },
      ],
      originators: [],
      terms: [],
    };

    const { service } = createService(null, {
      approvalTemplate: { findMany: jest.fn().mockResolvedValue([legacyTpl]) },
    });

    const sim = await service.simulateApproval(adminUser, {
      documentKey: 'cashierPayment',
      originatorUserId: makerUser.id,
      amountBase: 2000,
    });

    expect(sim.willTriggerApproval).toBe(true);
    expect(sim.matchedTemplate?.code).toBe('TPL-LEGACY-TRF');
    expect(sim.notifiedUsers).toEqual(
      expect.arrayContaining([expect.objectContaining({ userId: checkerUser.id })]),
    );
  });

  it('reverses posted GL entry and refunds only bounded imprest float capacity when a CashierPayment is rejected', async () => {
    const instanceMock = {
      id: 77,
      entityType: 'cashier_payment',
      entityId: 55,
      docNo: 'CPY-2026-0055',
      submittedById: makerUser.id,
      amountBase: new Prisma.Decimal(1500),
      baseCurrencyCode: 'MVR',
      currentStageOrder: 1,
      totalStages: 1,
      status: 'Pending',
      decisions: [],
      template: {
        stages: [
          {
            stageOrder: 1,
            stage: {
              id: 2,
              name: 'Finance Checker Audit',
              noOfApproval: 1,
              noOfReject: 1,
              approvers: [{ userId: checkerUser.id, maxLimitBase: new Prisma.Decimal(15000) }],
            },
          },
        ],
      },
    };
    const tx = {
      approvalDecision: { create: jest.fn() },
      approvalInstance: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue({ id: 77, status: 'Rejected', totalStages: 1 }),
      },
      cashierPayment: {
        findUnique: jest.fn().mockResolvedValue({
          id: 55,
          docNo: 'CPY-2026-0055',
          approvalStatus: 'Submitted',
          floatAccountId: 1,
          amount: new Prisma.Decimal(1500),
          narration: '',
        }),
        update: jest.fn().mockResolvedValue({ id: 55, docNo: 'CPY-2026-0055', approvalStatus: 'Rejected' }),
      },
      floatAccount: {
        // Imprest float had baseLimit 1000, currentBalance 0 -> should refund capped at 1000 (not 1500!)
        findUnique: jest.fn().mockResolvedValue({
          id: 1,
          baseLimit: new Prisma.Decimal(1000),
          currentBalance: new Prisma.Decimal(0),
        }),
        update: jest.fn().mockResolvedValue({ id: 1, currentBalance: new Prisma.Decimal(1000) }),
      },
    };
    const prisma = {
      approvalInstance: { findUnique: jest.fn().mockResolvedValue(instanceMock) },
      $transaction: jest.fn(async (cb: (client: typeof tx) => unknown) => cb(tx)),
    } as unknown as PrismaService;
    const audit = { log: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;
    const notif = { createSystemAlert: jest.fn().mockResolvedValue(undefined) } as unknown as NotificationsService;
    const glAccounting = { reverseBySource: jest.fn().mockResolvedValue([99]) } as unknown as GlAccountingService;

    const service = new ApprovalsService(prisma, audit, notif, undefined, glAccounting);
    const res = await service.decide(checkerUser, 77, { decision: 'reject', comment: 'Incorrect vendor invoice' });

    expect(res.status).toBe('Rejected');
    expect(glAccounting.reverseBySource).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceEntityType: 'cashier_payment',
        sourceEntityId: 55,
      }),
      tx,
    );
    expect(tx.floatAccount.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { currentBalance: { increment: new Prisma.Decimal(1000) }, updateUserId: checkerUser.id },
    });
  });

  it('treats maxLimitBase = 0 as unlimited signing authority and lets stage approvers read their lifecycle in getStatusReport', async () => {
    const unlimitedStage = {
      id: 2,
      name: 'Executive Sign-Off',
      noOfApproval: 1,
      noOfReject: 1,
      approvers: [{ userId: checkerUser.id, maxLimitBase: new Prisma.Decimal(0), user: { fullName: 'Hassan Shareef', empNo: 'FIN-091' } }],
    };
    const instanceMock = {
      id: 88,
      entityType: 'cash_deposit',
      entityId: 99,
      docNo: 'CCD-2026-0088',
      title: 'High Value Deposit',
      companyId: 1,
      branchId: 1,
      outletId: 1,
      submittedById: makerUser.id,
      submittedBy: { id: makerUser.id, fullName: makerUser.fullName, empNo: makerUser.empNo },
      amountBase: new Prisma.Decimal(250000),
      baseCurrencyCode: 'MVR',
      currentStageOrder: 1,
      totalStages: 1,
      status: 'Pending',
      createdAt: new Date('2026-12-10T00:00:00Z'),
      completedAt: null,
      decisions: [],
      templateId: 1,
      template: {
        id: 1,
        code: 'TPL-1',
        name: 'Cash Collection Approval',
        governedDocuments: ['cashCollectionDeposit', '__mode:always'],
        terms: [],
        stages: [{ stageId: 2, stageOrder: 1, stage: unlimitedStage }],
      },
    };

    const { service } = createService(instanceMock, {
      approvalInstance: {
        findUnique: jest.fn().mockResolvedValue(instanceMock),
        findMany: jest.fn().mockResolvedValue([instanceMock]),
      },
      branch: { findMany: jest.fn().mockResolvedValue([{ id: 1, companyId: 1 }]) },
      outlet: { findMany: jest.fn().mockResolvedValue([{ id: 1, branchId: 1, name: 'Outlet 1' }]) },
    });

    const stageApproverWithoutGlobalRead: AuthenticatedUser = {
      ...checkerUser,
      permissions: { approvals: { read: false, create: false, update: false, delete: false, approve: true, unblock: false } },
    };

    const report = await service.getStatusReport(stageApproverWithoutGlobalRead, {});
    expect(report.items).toHaveLength(1);
    expect(report.items[0].canCurrentUserApprove).toBe(true);

    const decision = await service.decide(stageApproverWithoutGlobalRead, 88, {
      decision: 'approve',
      comment: 'Unlimited executive sign-off verified',
    });
    expect(decision.status).toBe('Approved');
  });

  it('posts GL Journal Entries ONLY on final stage approval (never during intermediate In Review stage) for Cash Deposit, Cashier Payment, and Outlet Bank Deposit', async () => {
    const postJournalEntry = jest.fn().mockResolvedValue({
      entry: { id: 501, entryNo: 'JE-2026-0501' },
      lines: [
        { account: '401 - Bank', code: '401', type: 'Debit (+)', amount: 400, currency: 'USD', baseAmount: 400 },
        { account: '1030 - Deposit Control', code: '1030', type: 'Credit (-)', amount: 400, currency: 'USD', baseAmount: 400 },
      ],
    });
    const resolveGlAccount = jest.fn(async (p: { explicitGlAccountId?: number | null }) => ({
      id: p.explicitGlAccountId ?? 10,
      code: 'ASAC',
      name: 'Cash Account',
    }));
    const glMock = {
      postJournalEntry,
      reverseBySource: jest.fn().mockResolvedValue([]),
      resolveGlAccount,
    } as any;

    const twoStageTemplate = {
      id: 10,
      code: 'TPL-2S',
      name: '2-Stage Approval',
      governedDocuments: ['cashCollectionDeposit', '__mode:always'],
      terms: [],
      stages: [
        {
          stageId: 1,
          stageOrder: 1,
          stage: {
            id: 1,
            name: 'Stage 1',
            noOfApproval: 1,
            noOfReject: 1,
            approvers: [{ userId: checkerUser.id, maxLimitBase: new Prisma.Decimal(0), user: { fullName: 'Checker', empNo: 'C-1' } }],
          },
        },
        {
          stageId: 2,
          stageOrder: 2,
          stage: {
            id: 2,
            name: 'Stage 2',
            noOfApproval: 1,
            noOfReject: 1,
            approvers: [{ userId: adminUser.id, maxLimitBase: new Prisma.Decimal(0), user: { fullName: 'Admin', empNo: 'A-1' } }],
          },
        },
      ],
    };

    const depositDoc = {
      id: 99,
      docNo: 'CCD-2026-0099',
      docDate: new Date('2026-12-15T00:00:00Z'),
      collectionDate: new Date('2026-12-15T00:00:00Z'),
      companyId: 1,
      branchId: 1,
      outletId: 1,
      fromOutletId: 2,
      cashierId: 10,
      cashCollectorId: 20,
      envelopeNo: 'ENV-99',
      collectionMode: 'manual',
      baseCurrencyCode: 'USD',
      status: 'Submitted',
      cashier: { id: 10, glAccountId: 101 },
      cashCollector: { id: 20, glAccountId: 201 },
      fromOutlet: { id: 2, glAccountId: 301 },
      outlet: { id: 1, glAccountId: 300 },
      paymentType: { id: 1, glAccountId: null },
      currencies: [
        {
          currency: { code: 'USD' },
          submittedAmount: new Prisma.Decimal(500),
          amount: new Prisma.Decimal(500),
          difference: new Prisma.Decimal(0),
          exRate: new Prisma.Decimal(1),
        },
      ],
    };

    // 1a. Stage 1 approval of a 2-stage deposit -> In Review (NOT finally approved yet) -> ZERO GL!
    const stage1Instance = {
      id: 501,
      entityType: 'cash_deposit',
      entityId: 99,
      docNo: 'CCD-2026-0099',
      title: 'Cash Handover',
      companyId: 1,
      branchId: 1,
      outletId: 1,
      submittedById: makerUser.id,
      amountBase: new Prisma.Decimal(500),
      baseCurrencyCode: 'USD',
      currentStageOrder: 1,
      totalStages: 2,
      status: 'Pending',
      decisions: [],
      templateId: 10,
      template: twoStageTemplate,
    };
    const { service: s1 } = createService(stage1Instance, {
      glJournalEntry: { findFirst: jest.fn().mockResolvedValue(null) },
      cashDeposit: {
        findUnique: jest.fn().mockResolvedValue(depositDoc),
        update: jest.fn().mockResolvedValue({ ...depositDoc, status: 'Submitted' }),
      },
    }, glMock);

    const stage1Res = await s1.decide(checkerUser, 501, { decision: 'approve', comment: 'Stage 1 ok' });
    expect(stage1Res.status).toBe('In Review');
    expect(postJournalEntry).not.toHaveBeenCalled();

    // 1b. Stage 2 final approval -> Approved -> GL MUST post!
    const stage2Instance = {
      ...stage1Instance,
      currentStageOrder: 2,
      status: 'In Review',
      decisions: [{ stageOrder: 1, decidedById: checkerUser.id, decision: 'Approved' }],
    };
    const { service: s2 } = createService(stage2Instance, {
      glJournalEntry: { findFirst: jest.fn().mockResolvedValue(null) },
      cashDeposit: {
        findUnique: jest.fn().mockResolvedValue(depositDoc),
        update: jest.fn().mockResolvedValue({ ...depositDoc, status: 'Approved' }),
      },
    }, glMock);

    const stage2Res = await s2.decide(adminUser, 501, { decision: 'approve', comment: 'Final approval' });
    expect(stage2Res.status).toBe('Approved');
    expect(postJournalEntry).toHaveBeenCalledTimes(1);
    expect(postJournalEntry.mock.calls[0][0]).toMatchObject({
      sourceEntityType: 'cash_deposit',
      sourceEntityId: 99,
    });
    expect(postJournalEntry.mock.calls[0][0].lines[0].glAccountId).toBe(101);
    expect(postJournalEntry.mock.calls[0][0].lines[1].glAccountId).toBe(201);

    // 2. Final approval of Cashier Payment -> GL posts with cross-company balance check!
    postJournalEntry.mockClear();
    const payInst = {
      ...stage1Instance,
      id: 502,
      entityType: 'cashier_payment',
      entityId: 55,
      docNo: 'CPAY-2026-0055',
      currentStageOrder: 1,
      totalStages: 1,
      template: { ...twoStageTemplate, stages: [twoStageTemplate.stages[0]] },
    };
    const payDoc = {
      id: 55,
      docNo: 'CPAY-2026-0055',
      docDate: new Date('2026-12-15T00:00:00Z'),
      paymentDate: new Date('2026-12-15T00:00:00Z'),
      paymentVoucherNo: 'PV-0055',
      companyId: 1,
      branchId: 1,
      outletId: 1,
      toOutletId: 3,
      cashierId: 10,
      vendorName: 'Supplier X',
      cashAdvanceType: 'Gen Purchase',
      amount: new Prisma.Decimal(250),
      baseAmount: new Prisma.Decimal(250),
      approvalStatus: 'Submitted',
      narration: '',
      floatAccountId: null,
      floatAccount: null,
      currency: { code: 'USD' },
    };
    const { service: sPay } = createService(payInst, {
      glJournalEntry: { findFirst: jest.fn().mockResolvedValue(null) },
      cashierPayment: {
        findUnique: jest.fn().mockResolvedValue(payDoc),
        update: jest.fn().mockResolvedValue({ ...payDoc, approvalStatus: 'Approved' }),
      },
      employee: { findUnique: jest.fn().mockResolvedValue({ glAccountId: 101 }) },
      outlet: { findUnique: jest.fn().mockResolvedValue({ glAccountId: 302 }) },
    }, glMock);

    const payRes = await sPay.decide(checkerUser, 502, { decision: 'approve', comment: 'Approved payout' });
    expect(payRes.status).toBe('Approved');
    expect(postJournalEntry).toHaveBeenCalledTimes(1);
    expect(postJournalEntry.mock.calls[0][0]).toMatchObject({
      sourceEntityType: 'cashier_payment',
      sourceEntityId: 55,
      enforceCashGlBalance: true,
      checkCashGlAcrossCompanies: true,
    });
    expect(postJournalEntry.mock.calls[0][0].lines[0].glAccountId).toBe(302);
    expect(postJournalEntry.mock.calls[0][0].lines[1].glAccountId).toBe(101);

    // 3. Final approval of Outlet Bank Deposit -> GL posts, glAccounting saved, BankReconciliation created!
    postJournalEntry.mockClear();
    const bdUpdate = jest.fn().mockResolvedValue({ id: 60, status: 'Completed Deposit' });
    const brecCreate = jest.fn().mockResolvedValue({ id: 700 });
    const bdInst = {
      ...payInst,
      id: 503,
      entityType: 'outlet_bank_deposit',
      entityId: 60,
      docNo: 'BD-2026-0060',
    };
    const bdDoc = {
      id: 60,
      docNo: 'BD-2026-0060',
      docDate: new Date('2026-12-15T00:00:00Z'),
      depositDate: new Date('2026-12-15T00:00:00Z'),
      depositBankRefNo: 'REF-0060',
      companyId: 1,
      branchId: 1,
      outletId: 1,
      currencyId: 1,
      fromBankAccountId: 10,
      fromBankAccountName: 'Common Bank',
      bankAccountId: 11,
      depositAccountName: 'Airport Bank',
      useOutletWiseBank: false,
      processFlowDecision: 'bank',
      settledAmount: new Prisma.Decimal(400),
      status: 'Pending Approval',
      currency: { code: 'USD' },
      fromBankAccount: { id: 10, name: 'Common Bank', glAccountId: 400 },
      bankAccount: { id: 11, name: 'Airport Bank', glAccountId: 401, outletId: 2 },
      collectionItems: [],
    };
    const { service: sBd } = createService(bdInst, {
      glJournalEntry: { findFirst: jest.fn().mockResolvedValue(null) },
      outletBankDeposit: {
        findUnique: jest.fn().mockResolvedValue(bdDoc),
        update: bdUpdate,
      },
      bankReconciliation: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: brecCreate,
      },
    }, glMock);

    const bdRes = await sBd.decide(checkerUser, 503, { decision: 'approve', comment: 'Approved deposit' });
    expect(bdRes.status).toBe('Approved');
    expect(postJournalEntry).toHaveBeenCalledTimes(1);
    expect(postJournalEntry.mock.calls[0][0]).toMatchObject({
      sourceEntityType: 'outlet_bank_deposit',
      sourceEntityId: 60,
    });
    expect(postJournalEntry.mock.calls[0][0].lines[0].glAccountId).toBe(401);
    expect(postJournalEntry.mock.calls[0][0].lines[1].glAccountId).toBe(400);
    expect(brecCreate).toHaveBeenCalledTimes(1);
  });

  it('allows explicitly assigned cross-company Stage Approver to view, preview, and approve Head Office Cashier Settlements while blocking unassigned out-of-scope users', async () => {
    const financeApprover: AuthenticatedUser = {
      ...checkerUser,
      id: 13,
      username: 'approver',
      fullName: 'Finance Approver',
      roleCode: 'FIN-APR',
      roleName: 'Finance Approver',
      companyIds: [1, 2, 4, 5],
      branchIds: [3, 4],
      outletIds: [1, 2],
      permissions: {
        approvals: { read: true, create: false, update: false, delete: false, approve: true, unblock: false },
      },
    };
    const unassignedOutOfScopeUser: AuthenticatedUser = {
      ...supervisorUser,
      id: 99,
      username: 'other_user',
      fullName: 'Unassigned Scoped User',
      companyIds: [1],
      branchIds: [3],
      outletIds: [1],
      permissions: {
        approvals: { read: false, create: false, update: false, delete: false, approve: true, unblock: false },
      },
    };

    const hoSettlementStage = {
      id: 2,
      name: 'Finance & Admin Stage 1 Review',
      noOfApproval: 1,
      noOfReject: 1,
      approvers: [
        { userId: adminUser.id, maxLimitBase: new Prisma.Decimal(500000), user: { fullName: 'Super Admin', empNo: 'ADM-1' } },
        { userId: financeApprover.id, maxLimitBase: new Prisma.Decimal(100000), user: { fullName: 'Finance Approver', empNo: 'FIN-13' } },
      ],
    };

    const hoSettlementInstance = {
      id: 610,
      entityType: 'cashier_settlement',
      entityId: 2,
      docNo: 'DS-2026-0002',
      title: 'Cashier Settlement: Assistant Cashier -> Main Cashier',
      companyId: 6, // Head Office — NOT in financeApprover.companyIds [1,2,4,5]
      branchId: 9,
      outletId: 3,
      submittedById: adminUser.id,
      submittedBy: { id: adminUser.id, fullName: adminUser.fullName, empNo: adminUser.empNo },
      amountBase: new Prisma.Decimal(35410),
      baseCurrencyCode: 'MVR',
      currentStageOrder: 1,
      totalStages: 1,
      status: 'Pending',
      triggerSummary: 'Terms Mode: Always (Unconditional Approval)',
      createdAt: new Date('2026-12-17T14:00:00Z'),
      completedAt: null,
      decisions: [],
      templateId: 3,
      template: {
        id: 3,
        code: 'TPL-PAY-ALL',
        name: 'Cashier & Main Cashier Payment Approval',
        governedDocuments: ['cashierSettlement', '__mode:always', '__logic:AND', '__onUpdate:false'],
        terms: [],
        stages: [{ stageId: 2, stageOrder: 1, stage: hoSettlementStage }],
      },
    };

    const highValueHoInstance = {
      ...hoSettlementInstance,
      id: 611,
      entityId: 3,
      docNo: 'DS-2026-0003',
      amountBase: new Prisma.Decimal(400000), // exceeds financeApprover's 100,000 limit
    };

    const findManyMock = jest.fn().mockResolvedValue([hoSettlementInstance, highValueHoInstance]);
    const settlementDocMock = {
      id: 2,
      docNo: 'DS-2026-0002',
      docDate: new Date('2026-12-17T00:00:00Z'),
      fromDate: new Date('2026-12-17T00:00:00Z'),
      toDate: new Date('2026-12-17T00:00:00Z'),
      companyId: 6,
      branchId: 9,
      outletId: 3,
      fromCashierName: 'Assistant Cashier',
      toCashierName: 'Main Cashier',
      floatAccountName: 'Main Float',
      baseCurrencyCode: 'MVR',
      totalTransferBase: new Prisma.Decimal(35410),
      narration: 'Daily handover',
      status: 'Pending Approval',
      company: { name: 'Head Office' },
      branch: { name: 'Head office branch' },
      outlet: { name: 'HO Outlet' },
      lines: [
        {
          currency: { code: 'MVR' },
          openingBalance: new Prisma.Decimal(35410),
          collection: new Prisma.Decimal(0),
          cashOut: new Prisma.Decimal(0),
          closingBalance: new Prisma.Decimal(35410),
          transferAmount: new Prisma.Decimal(35410),
          baseTransferAmt: new Prisma.Decimal(35410),
          denominations: {},
        },
      ],
    };

    const cashierSettlementMock = {
      findUnique: jest.fn().mockResolvedValue(settlementDocMock),
      update: jest.fn().mockResolvedValue({ ...settlementDocMock, status: 'Accepted & Settled' }),
    };

    const { service, tx } = createService(hoSettlementInstance, {
      approvalInstance: {
        findUnique: jest.fn(async ({ where }: { where: { id: number } }) =>
          where.id === 611 ? highValueHoInstance : hoSettlementInstance,
        ),
        findMany: findManyMock,
      },
      branch: { findMany: jest.fn().mockResolvedValue([{ id: 3, companyId: 1 }, { id: 4, companyId: 2 }]) },
      outlet: { findMany: jest.fn().mockResolvedValue([{ id: 1, branchId: 3, name: 'Outlet 1' }, { id: 3, branchId: 9, name: 'HO Outlet' }]) },
      cashierSettlement: cashierSettlementMock,
      documentAttachment: { findMany: jest.fn().mockResolvedValue([]) },
      glJournalEntry: { findMany: jest.fn().mockResolvedValue([]) },
    });
    tx.cashierSettlement = cashierSettlementMock;

    // 1. getQueue builds an OR scope that includes explicit stage approver assignment + search without colliding
    const queue = await service.getQueue(financeApprover, undefined, undefined, undefined, false, 'DS-2026');
    expect(queue).toHaveLength(2);
    expect(queue[0]).toMatchObject({ docNo: 'DS-2026-0002', canCurrentUserApprove: true });
    expect(queue[1]).toMatchObject({ docNo: 'DS-2026-0003', canCurrentUserApprove: false });
    expect(queue[1].cannotApproveReason).toContain('Exceeds signing limit');

    const queueWhereArg = findManyMock.mock.calls[0][0].where;
    expect(Array.isArray(queueWhereArg.AND)).toBe(true);
    expect(queueWhereArg.AND).toHaveLength(2); // [scopeOrClause, searchOrClause]
    expect(JSON.stringify(queueWhereArg.AND[0])).toContain('"userId":13');

    // 2. getStatusReport also includes assigned cross-company instances
    const report = await service.getStatusReport(financeApprover, {});
    expect(report.items).toHaveLength(2);

    // 3. getDocumentPreview allows explicitly assigned Finance Approver across company scope
    findManyMock.mockResolvedValueOnce([hoSettlementInstance]);
    const preview = await service.getDocumentPreview(financeApprover, 610);
    expect(preview.document.found).toBe(true);
    expect(preview.instance.docNo).toBe('DS-2026-0002');

    // 4. getDocumentPreview STILL blocks unassigned out-of-scope user
    findManyMock.mockResolvedValueOnce([hoSettlementInstance]);
    await expect(service.getDocumentPreview(unassignedOutOfScopeUser, 610)).rejects.toThrow(ForbiddenException);

    // 5. decide() allows explicitly assigned Finance Approver to approve Head Office DS-2026-0002 (within limit)
    const approved = await service.decide(financeApprover, 610, { decision: 'approve', comment: 'Verified settlement' });
    expect(approved.status).toBe('Approved');
    expect(approved.documentStatus).toBe('Approved');
    expect(tx.cashierSettlement.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'Accepted & Settled' }) }),
    );

    // 6. decide() on DS-2026-0003 (400,000 > 100,000 limit) reports signing limit error (NOT company scope error)
    await expect(
      service.decide(financeApprover, 611, { decision: 'approve' }),
    ).rejects.toThrow(/exceeds your signing limit/i);

    // 7. decide() STILL blocks unassigned out-of-scope user with company scope error
    await expect(
      service.decide(unassignedOutOfScopeUser, 610, { decision: 'approve' }),
    ).rejects.toThrow(/outside your assigned Company scope/i);
  });
});
