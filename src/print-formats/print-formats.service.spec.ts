import { NotFoundException } from '@nestjs/common';
import { PrintFormatsService } from './print-formats.service';
import { PrismaService } from '../database/prisma.service';
import { ExchangeRateResolverService } from '../common/services/exchange-rate-resolver.service';
import { AuthenticatedUser } from '../common/interfaces/authenticated-user.interface';

const adminUser: AuthenticatedUser = {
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

function createMocks() {
  const prisma = {
    printTemplate: { findMany: jest.fn(), findFirst: jest.fn() },
    company: { findMany: jest.fn().mockResolvedValue([{ id: 1 }]), findFirst: jest.fn().mockResolvedValue({ name: 'Brew & Feast Maldives', registrationNo: 'C-01', taxId: 'TIN-1', country: 'Maldives' }) },
    branch: { findMany: jest.fn().mockResolvedValue([{ id: 1 }]) },
    outlet: { findMany: jest.fn().mockResolvedValue([{ id: 1, name: 'Male Main', branch: { name: 'Male' } }]) },
    cashDeposit: { findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
    cashierPayment: { findFirst: jest.fn() },
    pettyCashAdvance: { findFirst: jest.fn() },
    pettyCashBillSubmission: { findFirst: jest.fn() },
    salesReconciliation: { findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
  } as unknown as PrismaService;
  const fxResolver = {
    getSystemBaseCurrency: jest.fn().mockResolvedValue({ code: 'MVR', symbol: 'Rf' }),
  } as unknown as ExchangeRateResolverService;
  return { prisma, fxResolver };
}

describe('PrintFormatsService', () => {
  it('lists print templates with default empty headerConfig', async () => {
    const { prisma, fxResolver } = createMocks();
    (prisma.printTemplate.findMany as jest.Mock).mockResolvedValue([
      {
        id: 1,
        templateKey: 'PRINT-01',
        code: 'P01',
        name: 'Cash Deposit Slip',
        process: 'Cash Deposit',
        orientation: 'Portrait',
        paperSize: 'A4',
        sections: ['header', 'lines'],
        sampleDoc: 'CCD-001',
        headerConfig: null,
      },
    ]);
    const service = new PrintFormatsService(prisma, fxResolver);
    const list = await service.listTemplates();

    expect(list[0].id).toBe('PRINT-01');
    expect(list[0].headerConfig).toEqual({});
  });

  it('throws NotFoundException when templateKey does not exist', async () => {
    const { prisma, fxResolver } = createMocks();
    (prisma.printTemplate.findFirst as jest.Mock).mockResolvedValue(null);
    const service = new PrintFormatsService(prisma, fxResolver);

    await expect(service.getPreviewData(adminUser, 'PRINT-99')).rejects.toThrow(NotFoundException);
  });

  it('builds PRINT-01 cash deposit preview with dynamic system base currency', async () => {
    const { prisma, fxResolver } = createMocks();
    (prisma.printTemplate.findFirst as jest.Mock).mockResolvedValue({
      templateKey: 'PRINT-01',
      code: 'P01',
      name: 'Cash Deposit Slip',
      process: 'Cash Deposit',
      orientation: 'Portrait',
      paperSize: 'A4',
      sections: [],
      sampleDoc: 'CCD-001',
    });
    (prisma.cashDeposit.findFirst as jest.Mock).mockResolvedValue({
      docNo: 'CCD-2026-0001',
      docDate: new Date('2026-12-01'),
      outlet: { name: 'Male Main' },
      branch: { name: 'Male' },
      cashier: { name: 'Cashier 1' },
      cashCollector: { name: 'Collector 1' },
      totalBaseAmount: 15420,
      baseCurrencyCode: 'MVR',
      status: 'Submitted',
      currencies: [{ currency: { code: 'USD' }, amount: 1000, exRate: 15.42, baseAmount: 15420 }],
    });

    const service = new PrintFormatsService(prisma, fxResolver);
    const preview = await service.getPreviewData(adminUser, 'PRINT-01');

    expect(preview.baseCurrency).toBe('MVR');
    expect(preview.baseSymbol).toBe('Rf');
    expect(preview.latestDocument).toMatchObject({
      docNo: 'CCD-2026-0001',
      totalBaseAmount: 15420,
      baseCurrency: 'MVR',
    });
  });

  it('builds PRINT-06 End-of-Day outlet readiness summary accurately', async () => {
    const { prisma, fxResolver } = createMocks();
    (prisma.printTemplate.findFirst as jest.Mock).mockResolvedValue({
      templateKey: 'PRINT-06',
      code: 'P06',
      name: 'EOD Readiness',
      process: 'Sales',
      orientation: 'Landscape',
      paperSize: 'A4',
      sections: [],
      sampleDoc: 'EOD',
    });
    (prisma.outlet.findMany as jest.Mock).mockResolvedValue([
      { id: 1, name: 'Outlet A', branch: { name: 'Male' } },
      { id: 2, name: 'Outlet B', branch: { name: 'Male' } },
    ]);
    (prisma.salesReconciliation.findMany as jest.Mock).mockResolvedValue([
      { outletId: 1, docNo: 'SR-001', netSales: 5000, isPeriodLocked: true, status: 'Approved' },
    ]);
    (prisma.cashDeposit.findMany as jest.Mock).mockResolvedValue([
      { outletId: 1, docNo: 'CCD-001', totalBaseAmount: 5000 },
    ]);

    const service = new PrintFormatsService(prisma, fxResolver);
    const preview = await service.getPreviewData(adminUser, 'PRINT-06');

    expect(preview.latestDocument).toMatchObject({
      totalOutlets: 2,
      closedOutlets: 1,
      readinessPercent: 50,
      status: 'In Progress',
    });
  });
});
