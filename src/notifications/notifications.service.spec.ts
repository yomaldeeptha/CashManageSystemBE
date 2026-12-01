import { NotFoundException } from '@nestjs/common';
import { NotificationsService } from './notifications.service';
import { PrismaService } from '../database/prisma.service';
import { AuditService } from '../audit/audit.service';
import { ChangeLogService } from '../common/audit/audit.service';
import { AuthenticatedUser } from '../common/interfaces/authenticated-user.interface';

const actor: AuthenticatedUser = {
  id: 7,
  username: 'manager',
  fullName: 'Branch Manager',
  email: 'mgr@bnf.mv',
  empNo: 'EMP-007',
  designation: 'Manager',
  roleId: 3,
  roleCode: 'MGR',
  roleName: 'Branch Manager',
  employeeId: 7,
  companyIds: [1],
  branchIds: [1],
  outletIds: [1],
  departmentIds: [],
  permissions: {},
  screenAuthorizations: {},
};

const sampleTemplate = {
  id: 4,
  code: 'NTF-APPROVAL',
  name: 'Approval Required',
  triggerEvent: 'DOCUMENT_SUBMITTED',
  emailEnabled: true,
  systemAlertEnabled: true,
  mobilePushEnabled: false,
  targetRoles: ['MGR', 'FIN'],
  subject: 'Approval Needed',
  body: 'Please review {{docNo}}',
  variables: ['docNo'],
  isActive: true,
};

function createMocks() {
  const tx = {
    notificationTemplate: { update: jest.fn() },
  };
  const prisma = {
    notificationTemplate: { findMany: jest.fn(), findFirst: jest.fn() },
    notificationLog: {
      create: jest.fn(),
      findMany: jest.fn(),
      updateMany: jest.fn(),
    },
    $transaction: jest.fn((fn: (client: typeof tx) => unknown) => fn(tx)),
  } as unknown as PrismaService;
  const auditService = { log: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;
  const changeLogService = { logUpdate: jest.fn().mockResolvedValue(undefined) } as unknown as ChangeLogService;
  return { prisma, tx, auditService, changeLogService };
}

describe('NotificationsService', () => {
  it('lists serialized templates with nested channel flags', async () => {
    const { prisma, auditService, changeLogService } = createMocks();
    (prisma.notificationTemplate.findMany as jest.Mock).mockResolvedValue([sampleTemplate]);
    const service = new NotificationsService(prisma, auditService, changeLogService);

    const list = await service.listTemplates();
    expect(list[0]).toMatchObject({
      dbId: 4,
      code: 'NTF-APPROVAL',
      channels: { email: true, systemAlert: true, mobilePush: false },
      status: 'Active',
    });
  });

  it('looks up templates safely by positive numeric id or string code (not treating empty string as id 0)', async () => {
    const { prisma, auditService, changeLogService } = createMocks();
    (prisma.notificationTemplate.findFirst as jest.Mock).mockResolvedValue(null);
    const service = new NotificationsService(prisma, auditService, changeLogService);

    await expect(service.triggerTest(actor, '')).rejects.toThrow(NotFoundException);
    expect(prisma.notificationTemplate.findFirst).toHaveBeenCalledWith({
      where: { code: '' },
    });

    await expect(service.triggerTest(actor, '4')).rejects.toThrow(NotFoundException);
    expect(prisma.notificationTemplate.findFirst).toHaveBeenLastCalledWith({
      where: { id: 4 },
    });
  });

  it('updates notification template channels and logs change history', async () => {
    const { prisma, tx, auditService, changeLogService } = createMocks();
    (prisma.notificationTemplate.findFirst as jest.Mock).mockResolvedValue(sampleTemplate);
    tx.notificationTemplate.update.mockResolvedValue({
      ...sampleTemplate,
      mobilePushEnabled: true,
      subject: 'Updated Subject',
    });

    const service = new NotificationsService(prisma, auditService, changeLogService);
    const updated = await service.updateTemplate(actor, 'NTF-APPROVAL', {
      subject: 'Updated Subject',
      channels: { mobilePush: true },
    });

    expect(updated.subject).toBe('Updated Subject');
    expect(updated.channels.mobilePush).toBe(true);
    expect(changeLogService.logUpdate).toHaveBeenCalled();
  });

  it('triggers test notification across enabled channels and returns log metadata', async () => {
    const { prisma, auditService, changeLogService } = createMocks();
    (prisma.notificationTemplate.findFirst as jest.Mock).mockResolvedValue(sampleTemplate);
    (prisma.notificationLog.create as jest.Mock).mockResolvedValue({ id: 55 });

    const service = new NotificationsService(prisma, auditService, changeLogService);
    const res = await service.triggerTest(actor, 'NTF-APPROVAL');

    expect(res).toEqual({
      sent: true,
      channels: ['system', 'email'],
      logId: 55,
      message: 'Test notification logged across system, email.',
    });
  });

  it('fetches user inbox with unread count and scopes markRead / markAllRead to user or broadcast alerts', async () => {
    const { prisma, auditService, changeLogService } = createMocks();
    const now = new Date('2026-12-01T05:00:00Z');
    (prisma.notificationLog.findMany as jest.Mock).mockResolvedValue([
      { id: 1, title: 'A', message: 'm1', channel: 'system', severity: 'info', entityType: null, entityId: null, isRead: false, createdAt: now },
      { id: 2, title: 'B', message: 'm2', channel: 'system', severity: 'warning', entityType: null, entityId: null, isRead: true, createdAt: now },
    ]);

    const service = new NotificationsService(prisma, auditService, changeLogService);
    const inbox = await service.getInbox(actor);
    expect(inbox.unreadCount).toBe(1);
    expect(inbox.items).toHaveLength(2);

    await service.markRead(actor, 1);
    expect(prisma.notificationLog.updateMany).toHaveBeenCalledWith({
      where: { id: 1, OR: [{ recipientUserId: 7 }, { recipientUserId: null }] },
      data: { isRead: true },
    });

    await service.markAllRead(actor);
    expect(prisma.notificationLog.updateMany).toHaveBeenLastCalledWith({
      where: { isRead: false, OR: [{ recipientUserId: 7 }, { recipientUserId: null }] },
      data: { isRead: true },
    });
  });
});
