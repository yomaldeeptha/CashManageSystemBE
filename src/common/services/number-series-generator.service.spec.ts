import { BadRequestException } from '@nestjs/common';
import { NumberSeriesGeneratorService } from './number-series-generator.service';
import { PrismaService } from '../../database/prisma.service';

describe('NumberSeriesGeneratorService', () => {
  const createMockPrisma = () =>
    ({
      numberSeries: {
        findMany: jest.fn(),
        update: jest.fn(),
      },
    }) as unknown as PrismaService;

  it('formats document numbers with zero-padding and optional suffix', () => {
    const service = new NumberSeriesGeneratorService(createMockPrisma());

    expect(
      service.formatDocumentNo({
        prefix: 'CCD-2026-',
        suffix: '/MLE',
        nextNumber: 42,
        numDigits: 4,
      }),
    ).toBe('CCD-2026-0042/MLE');

    expect(
      service.formatDocumentNo({
        prefix: 'REQ-',
        suffix: '',
        nextNumber: 7,
        numDigits: 0,
      }),
    ).toBe('REQ-0007');
  });

  it('prioritizes preferredSeriesId > branchId > isDefault > first active series', async () => {
    const prisma = createMockPrisma();
    const candidates = [
      { id: 1, seriesId: 'SER-DEF', seriesName: 'Default', formId: 'FRM-1', branchId: null, isDefault: true, prefix: 'DEF-', suffix: '', nextNumber: 10, lastNumber: 999, numDigits: 3 },
      { id: 2, seriesId: 'SER-BR2', seriesName: 'Branch 2', formId: 'FRM-1', branchId: 2, isDefault: false, prefix: 'BR2-', suffix: '', nextNumber: 5, lastNumber: 999, numDigits: 4 },
      { id: 3, seriesId: 'SER-PREF', seriesName: 'Preferred', formId: 'FRM-1', branchId: 3, isDefault: false, prefix: 'PRF-', suffix: '-X', nextNumber: 1, lastNumber: 999, numDigits: 3 },
    ];
    (prisma.numberSeries.findMany as jest.Mock).mockResolvedValue(candidates);
    (prisma.numberSeries.update as jest.Mock).mockImplementation(async ({ where }) => {
      const target = candidates.find((c) => c.id === where.id)!;
      return { ...target, nextNumber: target.nextNumber + 1 };
    });

    const service = new NumberSeriesGeneratorService(prisma);

    // 1. Preferred series wins
    expect(
      await service.allocateNextNumber('FRM-1', { branchId: 2, preferredSeriesId: 'SER-PREF' }),
    ).toBe('PRF-001-X');

    // 2. Branch-scoped series wins over global default
    expect(await service.allocateNextNumber('FRM-1', { branchId: 2 })).toBe('BR2-0005');

    // 3. Default series used when branch has no dedicated series
    expect(await service.allocateNextNumber('FRM-1', { branchId: 99 })).toBe('DEF-010');
  });

  it('generates fallback number when no active unlocked series exists', async () => {
    const prisma = createMockPrisma();
    (prisma.numberSeries.findMany as jest.Mock).mockResolvedValue([]);
    const service = new NumberSeriesGeneratorService(prisma);

    const docNo = await service.allocateNextNumber('FRM-NONE', { fallbackPrefix: 'PAY-' });
    expect(docNo).toMatch(/^PAY-\d{5}$/);
    expect(prisma.numberSeries.update).not.toHaveBeenCalled();
  });

  it('throws BadRequestException when series nextNumber already exceeds lastNumber', async () => {
    const prisma = createMockPrisma();
    (prisma.numberSeries.findMany as jest.Mock).mockResolvedValue([
      { id: 1, seriesId: 'SER-EXH', seriesName: 'Exhausted', formId: 'FRM-1', branchId: null, isDefault: true, prefix: 'DOC-', suffix: '', nextNumber: 1000, lastNumber: 999, numDigits: 3 },
    ]);
    const service = new NumberSeriesGeneratorService(prisma);

    await expect(service.allocateNextNumber('FRM-1')).rejects.toThrow(BadRequestException);
    expect(prisma.numberSeries.update).not.toHaveBeenCalled();
  });

  it('throws BadRequestException if concurrent increment pushes allocated sequence past lastNumber', async () => {
    const prisma = createMockPrisma();
    (prisma.numberSeries.findMany as jest.Mock).mockResolvedValue([
      { id: 1, seriesId: 'SER-RACE', seriesName: 'Race Series', formId: 'FRM-1', branchId: null, isDefault: true, prefix: 'DOC-', suffix: '', nextNumber: 999, lastNumber: 999, numDigits: 3 },
    ]);
    // Simulate another concurrent writer already advancing nextNumber from 999 -> 1000 -> 1001
    (prisma.numberSeries.update as jest.Mock).mockResolvedValue({
      id: 1,
      seriesId: 'SER-RACE',
      seriesName: 'Race Series',
      prefix: 'DOC-',
      suffix: '',
      nextNumber: 1001,
      lastNumber: 999,
      numDigits: 3,
    });
    const service = new NumberSeriesGeneratorService(prisma);

    await expect(service.allocateNextNumber('FRM-1')).rejects.toThrow(BadRequestException);
  });

  it('returns "Manual Entry" from formatDocumentNo when isManual is true', () => {
    const service = new NumberSeriesGeneratorService(createMockPrisma());
    expect(
      service.formatDocumentNo({
        prefix: 'MANUAL',
        suffix: '',
        nextNumber: 1,
        numDigits: 4,
        isManual: true,
      }),
    ).toBe('Manual Entry');
  });

  it('excludes manual series from automatic allocation and rejects explicit manual seriesId', async () => {
    const prisma = createMockPrisma();
    const candidates = [
      { id: 1, seriesId: 'SER-MAN', seriesName: 'Manual Series', formId: 'FRM-1', branchId: null, isDefault: true, isManual: true, prefix: 'MANUAL', suffix: '', nextNumber: 1, lastNumber: 999999, numDigits: 4 },
      { id: 2, seriesId: 'SER-AUTO', seriesName: 'Auto Series', formId: 'FRM-1', branchId: null, isDefault: false, isManual: false, prefix: 'AUTO-', suffix: '', nextNumber: 250, lastNumber: 9999, numDigits: 4 },
    ];
    (prisma.numberSeries.findMany as jest.Mock).mockResolvedValue(candidates);
    (prisma.numberSeries.update as jest.Mock).mockResolvedValue({ ...candidates[1], nextNumber: 251 });

    const service = new NumberSeriesGeneratorService(prisma);

    await expect(
      service.allocateNextNumber('FRM-1', { preferredSeriesId: 'SER-MAN' }),
    ).rejects.toThrow(BadRequestException);

    expect(await service.allocateNextNumber('FRM-1')).toBe('AUTO-0250');
  });

  it('resolveDocumentNumber ignores stale preview docNo for Auto series and enforces unique non-empty docNo for Manual series', async () => {
    const prisma = createMockPrisma();
    const autoSeries = {
      id: 10,
      seriesId: 'SER-MSET-014',
      seriesName: 'Primary-MSET-2026',
      formId: 'FRM-MAIN-SETTLE',
      branchId: null,
      isDefault: true,
      isManual: false,
      prefix: 'MSET-2026-',
      suffix: '',
      nextNumber: 250,
      lastNumber: 99999,
      numDigits: 4,
    };
    const manualSeries = {
      id: 11,
      seriesId: 'SER-MAN-MAIN-SETTLE',
      seriesName: 'Manual - Main Cashier Settlement',
      formId: 'FRM-MAIN-SETTLE',
      branchId: null,
      isDefault: false,
      isManual: true,
      prefix: 'MANUAL',
      suffix: '',
      nextNumber: 1,
      lastNumber: 999999,
      numDigits: 4,
    };
    const service = new NumberSeriesGeneratorService(prisma);

    // Auto series ignores frontend preview 'MSET-2026-0001' and allocates 'MSET-2026-0250'
    (prisma.numberSeries.findMany as jest.Mock).mockResolvedValue([autoSeries]);
    (prisma.numberSeries.update as jest.Mock).mockResolvedValue({ ...autoSeries, nextNumber: 251 });
    expect(
      await service.resolveDocumentNumber('FRM-MAIN-SETTLE', {
        seriesId: 'SER-MSET-014',
        manualDocNo: 'MSET-2026-0001',
      }),
    ).toBe('MSET-2026-0250');

    // Manual series rejects empty or 'AUTO'
    (prisma.numberSeries.findMany as jest.Mock).mockResolvedValue([manualSeries]);
    await expect(
      service.resolveDocumentNumber('FRM-MAIN-SETTLE', { seriesId: 'SER-MAN-MAIN-SETTLE', manualDocNo: '' }),
    ).rejects.toThrow(/required/i);
    await expect(
      service.resolveDocumentNumber('FRM-MAIN-SETTLE', { seriesId: 'SER-MAN-MAIN-SETTLE', manualDocNo: 'AUTO' }),
    ).rejects.toThrow(/required/i);

    // Manual series rejects duplicate docNo
    await expect(
      service.resolveDocumentNumber('FRM-MAIN-SETTLE', {
        seriesId: 'SER-MAN-MAIN-SETTLE',
        manualDocNo: 'MAN-001',
        existsFn: async () => true,
      }),
    ).rejects.toThrow(/already exists/i);

    // Manual series accepts unique typed docNo without advancing counter
    (prisma.numberSeries.update as jest.Mock).mockClear();
    expect(
      await service.resolveDocumentNumber('FRM-MAIN-SETTLE', {
        seriesId: 'SER-MAN-MAIN-SETTLE',
        manualDocNo: 'MAN-001',
        existsFn: async () => false,
      }),
    ).toBe('MAN-001');
    expect(prisma.numberSeries.update).not.toHaveBeenCalled();

    // Omitted seriesId with Manual default rejects empty docNo
    (prisma.numberSeries.findMany as jest.Mock).mockResolvedValue([{ ...manualSeries, isDefault: true }]);
    await expect(
      service.resolveDocumentNumber('FRM-MAIN-SETTLE', { manualDocNo: '' }),
    ).rejects.toThrow(/Manual/i);
  });
});
