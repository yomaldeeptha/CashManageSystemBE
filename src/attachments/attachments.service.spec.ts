import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AttachmentsService } from './attachments.service';
import { PrismaService } from '../database/prisma.service';
import { AuditService } from '../audit/audit.service';
import { ChangeLogService } from '../common/audit/audit.service';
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

const readOnlyCashier: AuthenticatedUser = {
  ...adminUser,
  id: 5,
  username: 'cashier1',
  roleId: 3,
  roleCode: 'CSH',
  roleName: 'Cashier',
  companyIds: [1],
  branchIds: [10],
  outletIds: [101],
  permissions: {
    cashDeposit: { read: true, create: false, update: false, delete: false, approve: false, unblock: false },
  },
};

function makeFile(overrides: Partial<Express.Multer.File> = {}): Express.Multer.File {
  return {
    fieldname: 'file',
    originalname: 'bank-slip.pdf',
    encoding: '7bit',
    mimetype: 'application/pdf',
    size: 2048,
    buffer: Buffer.from('%PDF-1.4 test content'),
    destination: '',
    filename: '',
    path: '',
    stream: null as unknown as Express.Multer.File['stream'],
    ...overrides,
  };
}

describe('AttachmentsService', () => {
  let tmpUploadDir: string;

  beforeEach(() => {
    tmpUploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cms-att-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpUploadDir, { recursive: true, force: true });
  });

  function createService() {
    const tx = {
      documentAttachment: {
        create: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
      },
    };
    const prisma = {
      company: { findMany: jest.fn().mockResolvedValue([{ id: 1 }]) },
      branch: { findMany: jest.fn().mockResolvedValue([{ id: 10, companyId: 1 }]) },
      outlet: { findMany: jest.fn().mockResolvedValue([{ id: 101, branchId: 10 }]) },
      cashDeposit: { findUnique: jest.fn() },
      documentAttachment: { findMany: jest.fn(), findUnique: jest.fn() },
      $transaction: jest.fn((fn: (client: typeof tx) => unknown) => fn(tx)),
    } as unknown as PrismaService;
    const configService = {
      get: jest.fn((key: string) => {
        if (key === 'UPLOAD_DIR') return tmpUploadDir;
        if (key === 'MAX_UPLOAD_SIZE_BYTES') return 5 * 1024 * 1024;
        return undefined;
      }),
    } as unknown as ConfigService;
    const auditService = { log: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;
    const changeLogService = {
      logCreate: jest.fn().mockResolvedValue(undefined),
      logUpdate: jest.fn().mockResolvedValue(undefined),
      logDelete: jest.fn().mockResolvedValue(undefined),
    } as unknown as ChangeLogService;

    const service = new AttachmentsService(prisma, configService, auditService, changeLogService);
    return { service, prisma, tx, auditService, changeLogService };
  }

  it('rejects missing file, oversized file, disallowed MIME type, or unsupported entityType', async () => {
    const { service } = createService();

    await expect(
      service.uploadFile(adminUser, undefined as unknown as Express.Multer.File, { entityType: 'cash_deposit', entityId: 1 }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.uploadFile(adminUser, makeFile({ size: 10 * 1024 * 1024 }), { entityType: 'cash_deposit', entityId: 1 }),
    ).rejects.toThrow(/exceeds maximum/);

    await expect(
      service.uploadFile(adminUser, makeFile({ mimetype: 'application/x-msdownload' }), { entityType: 'cash_deposit', entityId: 1 }),
    ).rejects.toThrow(/Unsupported file type/);

    await expect(
      service.uploadFile(adminUser, makeFile(), { entityType: 'malicious_table', entityId: 1 }),
    ).rejects.toThrow(/Unsupported attachment entityType/);
  });

  it('blocks users without write permission and blocks modifications on Approved/Posted/Locked documents', async () => {
    const { service, prisma } = createService();

    await expect(
      service.uploadFile(readOnlyCashier, makeFile(), { entityType: 'cash_deposit', entityId: 1 }),
    ).rejects.toThrow(ForbiddenException);

    (prisma.cashDeposit.findUnique as jest.Mock).mockResolvedValue({
      companyId: 1,
      branchId: 10,
      outletId: 101,
      status: 'Posted',
    });

    await expect(
      service.uploadFile(adminUser, makeFile(), { entityType: 'cash_deposit', entityId: 1 }),
    ).rejects.toThrow(/Cannot modify attachments on "Posted" document/);
  });

  it('uploads valid PDF to disk, records DB row, and cleans up file if DB transaction fails', async () => {
    const { service, prisma, tx } = createService();
    (prisma.cashDeposit.findUnique as jest.Mock).mockResolvedValue({
      companyId: 1,
      branchId: 10,
      outletId: 101,
      status: 'Draft',
    });
    tx.documentAttachment.create.mockImplementation(async ({ data }) => ({
      id: 77,
      ...data,
      createdAt: new Date('2026-12-01T00:00:00Z'),
    }));

    const uploaded = await service.uploadFile(adminUser, makeFile(), {
      entityType: 'cash_deposit',
      entityId: 1,
      remark: 'Front scan',
    });

    expect(uploaded).toMatchObject({
      id: 77,
      fileName: 'bank-slip.pdf',
      docType: 'PDF Document',
      downloadUrl: '/api/v1/attachments/77/download',
    });
    expect(fs.readdirSync(tmpUploadDir)).toHaveLength(1);

    // Now force transaction error and verify orphan disk file is removed
    tx.documentAttachment.create.mockRejectedValueOnce(new Error('DB write failed'));
    await expect(
      service.uploadFile(adminUser, makeFile({ originalname: 'orphan.pdf' }), {
        entityType: 'cash_deposit',
        entityId: 1,
      }),
    ).rejects.toThrow('DB write failed');
    // Still only the 1 file from the first successful upload
    expect(fs.readdirSync(tmpUploadDir)).toHaveLength(1);
  });

  it('throws NotFoundException on download when DB row or stored disk file is missing', async () => {
    const { service, prisma } = createService();
    (prisma.documentAttachment.findUnique as jest.Mock).mockResolvedValueOnce(null);
    await expect(service.getFileForDownload(adminUser, 404)).rejects.toThrow(NotFoundException);

    (prisma.documentAttachment.findUnique as jest.Mock).mockResolvedValueOnce({
      id: 5,
      entityType: 'general',
      entityId: 1,
      storagePath: path.join(tmpUploadDir, 'missing.pdf'),
    });
    await expect(service.getFileForDownload(adminUser, 5)).rejects.toThrow(/unavailable on disk/);
  });

  it('removes attachment from DB and unlinks disk file cleanly', async () => {
    const { service, prisma, tx } = createService();
    const diskPath = path.join(tmpUploadDir, 'to-delete.pdf');
    fs.writeFileSync(diskPath, 'dummy');

    const record = {
      id: 9,
      entityType: 'general',
      entityId: 1,
      fileName: 'to-delete.pdf',
      storagePath: diskPath,
    };
    (prisma.documentAttachment.findUnique as jest.Mock).mockResolvedValue(record);
    tx.documentAttachment.findUnique.mockResolvedValue(record);

    const res = await service.remove(adminUser, 9);
    expect(res).toEqual({ deleted: true, id: 9 });
    expect(fs.existsSync(diskPath)).toBe(false);
  });
});
