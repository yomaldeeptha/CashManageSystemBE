import { BadRequestException, NotFoundException } from '@nestjs/common';
import { NumberSeriesService } from './number-series.service';
import { NumberSeriesGeneratorService } from '../common/services/number-series-generator.service';
import { PrismaService } from '../database/prisma.service';
import { AuditService } from '../audit/audit.service';
import { ChangeLogService } from '../common/audit/audit.service';
import { AuthenticatedUser } from '../common/interfaces/authenticated-user.interface';

const actor: AuthenticatedUser = {
  id: 1,
  username: 'admin',
  fullName: 'System Admin',
  email: 'admin@bnf.mv',
  empNo: 'EMP-001',
  designation: 'Admin',
  roleId: 1,
  roleCode: 'ADM',
  roleName: 'System Administrator',
  employeeId: 1,
  companyIds: [],
  branchIds: [],
  outletIds: [],
  departmentIds: [],
  permissions: {},
  screenAuthorizations: {},
};

const sampleSeries = {
  id: 1,
  seriesId: 'SER-CCD-001',
  seriesName: 'Main Collection 2026',
  formId: 'FRM-CCD-COLLECT',
  prefix: 'CCD-2026-',
  suffix: '',
  initialNumber: 1,
  nextNumber: 5,
  lastNumber: 99999,
  numDigits: 4,
  periodIndicator: 'FY2026',
  branchId: null,
  isDefault: true,
  isLocked: false,
  status: 'Active',
  formMaster: { formName: 'Outlet Cash Collection', category: 'Operations', module: 'Cash Deposit' },
  branch: null,
};

function createMocks() {
  const tx = {
    numberSeries: {
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      delete: jest.fn(),
    },
    formMaster: { findUnique: jest.fn(), upsert: jest.fn() },
    screen: { findUnique: jest.fn(), create: jest.fn(), update: jest.fn(), upsert: jest.fn() },
  };
  const prisma = {
    numberSeries: {
      findMany: jest.fn(),
      findUnique: jest.fn(),
      count: jest.fn(),
    },
    formMaster: { findUnique: jest.fn(), findMany: jest.fn() },
    branch: { findFirst: jest.fn() },
    $transaction: jest.fn((fn: (client: typeof tx) => unknown) => fn(tx)),
  } as unknown as PrismaService;
  const auditService = { log: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;
  const generator = new NumberSeriesGeneratorService(prisma);
  jest.spyOn(generator, 'allocateNextNumber').mockResolvedValue('CCD-2026-0005');
  const changeLogService = {
    logCreate: jest.fn().mockResolvedValue(undefined),
    logUpdate: jest.fn().mockResolvedValue(undefined),
    logDelete: jest.fn().mockResolvedValue(undefined),
    logAction: jest.fn().mockResolvedValue(undefined),
  } as unknown as ChangeLogService;
  return { prisma, tx, auditService, generator, changeLogService };
}

describe('NumberSeriesService', () => {
  it('lists number series with computed live document preview', async () => {
    const { prisma, auditService, generator, changeLogService } = createMocks();
    (prisma.numberSeries.findMany as jest.Mock).mockResolvedValue([sampleSeries]);
    const service = new NumberSeriesService(prisma, auditService, generator, changeLogService);

    const list = await service.listSeries();
    expect(list[0].preview).toBe('CCD-2026-0005');
    expect(list[0].branch).toBe('All Branches');
  });

  it('rejects createSeries when FormMaster does not exist or bounds are invalid', async () => {
    const { prisma, auditService, generator, changeLogService } = createMocks();
    (prisma.formMaster.findUnique as jest.Mock).mockResolvedValueOnce(null);
    const service = new NumberSeriesService(prisma, auditService, generator, changeLogService);

    await expect(
      service.createSeries(actor, {
        seriesName: 'Bad Form',
        formId: 'FRM-MISSING',
        prefix: 'X-',
        nextNumber: 1,
        numDigits: 4,
      }),
    ).rejects.toThrow(BadRequestException);

    (prisma.formMaster.findUnique as jest.Mock).mockResolvedValueOnce({ formId: 'FRM-CCD-COLLECT' });
    await expect(
      service.createSeries(actor, {
        seriesName: 'Invalid Bounds',
        formId: 'FRM-CCD-COLLECT',
        prefix: 'CCD-',
        initialNumber: 50,
        nextNumber: 10,
        lastNumber: 100,
        numDigits: 4,
      }),
    ).rejects.toThrow(/Invalid series bounds/);
  });

  it('creates default series and clears previous default on same formId', async () => {
    const { prisma, tx, auditService, generator, changeLogService } = createMocks();
    (prisma.formMaster.findUnique as jest.Mock).mockResolvedValue({ formId: 'FRM-CCD-COLLECT' });
    (prisma.numberSeries.count as jest.Mock).mockResolvedValue(2);
    tx.numberSeries.create.mockResolvedValue({ ...sampleSeries, seriesId: 'SER-CCD--003', nextNumber: 1 });

    const service = new NumberSeriesService(prisma, auditService, generator, changeLogService);
    const res = await service.createSeries(actor, {
      seriesName: 'Primary 2026',
      formId: 'FRM-CCD-COLLECT',
      prefix: 'CCD-2026-',
      initialNumber: 1,
      nextNumber: 1,
      lastNumber: 99999,
      numDigits: 4,
      isDefault: true,
    });

    expect(tx.numberSeries.updateMany).toHaveBeenCalledWith({
      where: { formId: 'FRM-CCD-COLLECT' },
      data: { isDefault: false },
    });
    expect(res.preview).toBe('CCD-2026-0001');
  });

  it('blocks updateSeries on locked series unless explicitly unlocking, and blocks invalid bounds', async () => {
    const { prisma, auditService, generator, changeLogService } = createMocks();
    (prisma.numberSeries.findUnique as jest.Mock).mockResolvedValueOnce({ ...sampleSeries, isLocked: true });
    const service = new NumberSeriesService(prisma, auditService, generator, changeLogService);

    await expect(
      service.updateSeries(actor, 1, {
        seriesName: 'Locked Edit',
        formId: 'FRM-CCD-COLLECT',
        prefix: 'CCD-',
        nextNumber: 5,
        numDigits: 4,
      }),
    ).rejects.toThrow(/is locked/);

    (prisma.numberSeries.findUnique as jest.Mock).mockResolvedValueOnce(sampleSeries);
    await expect(
      service.updateSeries(actor, 1, {
        seriesName: 'Bad Bounds',
        formId: 'FRM-CCD-COLLECT',
        prefix: 'CCD-',
        initialNumber: 10,
        nextNumber: 5,
        lastNumber: 100,
        numDigits: 4,
      }),
    ).rejects.toThrow(/Invalid series bounds/);
  });

  it('prevents deleting a locked series and allows deleting an unlocked series', async () => {
    const { prisma, tx, auditService, generator, changeLogService } = createMocks();
    tx.numberSeries.findUnique.mockResolvedValueOnce({ ...sampleSeries, isLocked: true });
    const service = new NumberSeriesService(prisma, auditService, generator, changeLogService);

    await expect(service.deleteSeries(actor, 1)).rejects.toThrow(/Unlock this series/);

    tx.numberSeries.findUnique.mockResolvedValueOnce(sampleSeries);
    const res = await service.deleteSeries(actor, 1);
    expect(tx.numberSeries.delete).toHaveBeenCalledWith({ where: { id: 1 } });
    expect(res).toEqual({ deleted: true, id: 1 });
  });

  it('toggles lock state, sets default, and allocates next number while blocking locked allocation', async () => {
    const { prisma, tx, auditService, generator, changeLogService } = createMocks();
    const service = new NumberSeriesService(prisma, auditService, generator, changeLogService);

    tx.numberSeries.findUnique.mockResolvedValueOnce(sampleSeries);
    tx.numberSeries.update.mockResolvedValueOnce({ ...sampleSeries, isLocked: true, status: 'Locked' });
    const locked = await service.toggleLock(actor, 1);
    expect(locked.isLocked).toBe(true);

    tx.numberSeries.findUnique.mockResolvedValueOnce({ ...sampleSeries, isLocked: true });
    await expect(service.incrementNext(actor, 1)).rejects.toThrow(/is locked/);

    tx.numberSeries.findUnique
      .mockResolvedValueOnce(sampleSeries)
      .mockResolvedValueOnce({ ...sampleSeries, nextNumber: 6 });
    const allocated = await service.incrementNext(actor, 1);
    expect(allocated.generatedNumber).toBe('CCD-2026-0005');
    expect(allocated.series?.nextNumber).toBe(6);
  });

  it('saveFormMaster upserts FormMaster and syncs linked Screen record when screenId is supplied', async () => {
    const { prisma, tx, auditService, generator, changeLogService } = createMocks();
    tx.formMaster.findUnique.mockResolvedValue(null);
    tx.formMaster.upsert.mockResolvedValue({
      id: 9,
      formId: 'FRM-NEW-01',
      formName: 'Custom Receipt',
      category: 'Operations',
      module: 'Cash Deposit',
      screenId: 'SCR-NEW-01',
      routeKey: 'cash-deposit',
      defaultPrefix: 'CR-',
      defaultNumDigits: 4,
      isTransactional: true,
      makerCheckerType: 'Maker',
      isActive: true,
      description: '',
    });

    tx.screen.findUnique.mockResolvedValue(null);
    const service = new NumberSeriesService(prisma, auditService, generator, changeLogService);
    const saved = await service.saveFormMaster(actor, {
      formId: 'frm-new-01',
      formName: 'Custom Receipt',
      category: 'Operations',
      module: 'Cash Deposit',
      screenId: 'scr-new-01',
      defaultPrefix: 'cr-',
      defaultNumDigits: 4,
    });

    expect(tx.screen.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ screenId: 'SCR-NEW-01', formId: 'FRM-NEW-01' }) }),
    );
    expect(saved.formId).toBe('FRM-NEW-01');
  });

  it('throws NotFoundException when toggling lock or setting default on missing series', async () => {
    const { prisma, tx, auditService, generator, changeLogService } = createMocks();
    tx.numberSeries.findUnique.mockResolvedValue(null);
    const service = new NumberSeriesService(prisma, auditService, generator, changeLogService);

    await expect(service.toggleLock(actor, 999)).rejects.toThrow(NotFoundException);
    await expect(service.setDefault(actor, 999)).rejects.toThrow(NotFoundException);
  });

  it('lists active series by form with auto before manual and correct defaultSeriesId', async () => {
    const { prisma, auditService, generator, changeLogService } = createMocks();
    (prisma.numberSeries.findMany as jest.Mock).mockResolvedValue([
      { ...sampleSeries, id: 2, seriesId: 'SER-MAN-CCD', seriesName: 'Manual - CCD', isDefault: false, isManual: true, prefix: 'MANUAL' },
      { ...sampleSeries, id: 1, seriesId: 'SER-CCD-001', seriesName: 'Primary CCD', isDefault: true, isManual: false, nextNumber: 12 },
    ]);
    const service = new NumberSeriesService(prisma, auditService, generator, changeLogService);

    const res = await service.listSeriesByForm('frm-ccd-collect');
    expect(res.formId).toBe('FRM-CCD-COLLECT');
    expect(res.defaultSeriesId).toBe('SER-CCD-001');
    expect(res.series[0].preview).toBe('CCD-2026-0012');
    expect(res.series[1].isManual).toBe(true);
    expect(res.series[1].preview).toBe('Manual Entry');
  });

  it('ensureManualSeriesForAllForms creates manual series only for forms missing one', async () => {
    const { prisma, auditService, generator, changeLogService } = createMocks();
    (prisma.formMaster.findMany as jest.Mock).mockResolvedValue([
      { formId: 'FRM-CCD-COLLECT', formName: 'Outlet Cash Collection', defaultNumDigits: 4 },
      { formId: 'FRM-MAIN-SETTLE', formName: 'Main Cashier Settlement', defaultNumDigits: 4 },
    ]);
    (prisma.numberSeries.findMany as jest.Mock).mockResolvedValue([
      { formId: 'FRM-CCD-COLLECT', seriesId: 'SER-MAN-CCD-COLLECT' },
    ]);
    (prisma.numberSeries as unknown as { findUnique: jest.Mock }).findUnique = jest.fn().mockResolvedValue(null);
    (prisma.numberSeries as unknown as { create: jest.Mock }).create = jest.fn().mockResolvedValue({});

    const service = new NumberSeriesService(prisma, auditService, generator, changeLogService);
    const res = await service.ensureManualSeriesForAllForms(actor);

    expect(res.createdCount).toBe(1);
    expect(res.created[0]).toEqual({ formId: 'FRM-MAIN-SETTLE', seriesId: 'SER-MAN-MAIN-SETTLE' });
  });

  it('allows creating a manual series without prefix and blocks incrementNext on manual series', async () => {
    const { prisma, tx, auditService, generator, changeLogService } = createMocks();
    (prisma.formMaster.findUnique as jest.Mock).mockResolvedValue({ formId: 'FRM-MAIN-SETTLE', defaultNumDigits: 4 });
    (prisma.numberSeries.count as jest.Mock).mockResolvedValue(5);
    tx.numberSeries.create.mockResolvedValue({
      ...sampleSeries,
      seriesId: 'SER-MAIN-SET-006',
      seriesName: 'Manual Override',
      formId: 'FRM-MAIN-SETTLE',
      prefix: 'MANUAL',
      isManual: true,
      isDefault: false,
    });
    const service = new NumberSeriesService(prisma, auditService, generator, changeLogService);

    const created = await service.createSeries(actor, {
      seriesName: 'Manual Override',
      formId: 'FRM-MAIN-SETTLE',
      isManual: true,
    });
    expect(created.isManual).toBe(true);
    expect(created.preview).toBe('Manual Entry');

    tx.numberSeries.findUnique.mockResolvedValueOnce({ ...sampleSeries, isManual: true });
    await expect(service.incrementNext(actor, 1)).rejects.toThrow(/manual/i);
  });
});
