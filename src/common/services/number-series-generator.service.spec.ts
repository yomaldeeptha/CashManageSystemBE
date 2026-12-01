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
});
