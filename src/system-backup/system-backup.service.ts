import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { spawn } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as tls from 'tls';
import { PrismaService } from '../database/prisma.service';
import { ChangeLogService } from '../common/audit/audit.service';
import { AuditService } from '../audit/audit.service';
import { AuthenticatedUser } from '../common/interfaces/authenticated-user.interface';
import {
  computeFileSha256,
  decryptFileAes256Gcm,
  decryptSecretToken,
  encryptFileAes256Gcm,
  encryptSecretToken,
  parseEncryptionKey,
  signOAuthState,
  verifyOAuthState,
} from './backup-crypto.util';
import {
  CloudAuthExpiredError,
  CloudProviderId,
  CloudStorageProvider,
} from './cloud-providers/cloud-provider.types';
import { GoogleDriveProvider } from './cloud-providers/google-drive.provider';
import { OneDriveProvider } from './cloud-providers/onedrive.provider';
import { EmailAlertService } from './email-alert.service';
import {
  BackupHistoryQueryDto,
  RestoreBackupDto,
  UpdateBackupConfigDto,
} from './dto/system-backup.dto';

interface ParsedPgUrl {
  host: string;
  port: string;
  user: string;
  password: string;
  database: string;
  sslMode: string;
}

function parsePgUrl(rawUrl: string): ParsedPgUrl {
  const u = new URL(rawUrl);
  return {
    host: u.hostname,
    port: u.port || '5432',
    user: decodeURIComponent(u.username || ''),
    password: decodeURIComponent(u.password || ''),
    database: decodeURIComponent(u.pathname.replace(/^\//, '') || 'postgres'),
    sslMode: u.searchParams.get('sslmode') || 'prefer',
  };
}

function formatBackupTimestamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}_${pad(date.getUTCHours())}-${pad(date.getUTCMinutes())}-${pad(date.getUTCSeconds())}`;
}

@Injectable()
export class SystemBackupService {
  private readonly logger = new Logger(SystemBackupService.name);
  private isBackupRunning = false;
  private lastScheduledDateKey = '';

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly googleDrive: GoogleDriveProvider,
    private readonly oneDrive: OneDriveProvider,
    private readonly emailAlert: EmailAlertService,
    @Optional() private readonly changeLogService?: ChangeLogService,
    @Optional() private readonly auditService?: AuditService,
  ) {}

  private get backupDir(): string {
    const dir = path.resolve(this.configService.get<string>('BACKUP_DIR') || './backups');
    fs.mkdirSync(path.join(dir, 'daily'), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(dir, 'tmp'), { recursive: true, mode: 0o700 });
    return dir;
  }

  private getProvider(provider: CloudProviderId): CloudStorageProvider {
    return provider === 'gdrive' ? this.googleDrive : this.oneDrive;
  }

  private getBackupEncryptionKey(): Buffer {
    return parseEncryptionKey(
      this.configService.get<string>('BACKUP_ENCRYPTION_KEY'),
      'BACKUP_ENCRYPTION_KEY',
    );
  }

  private getOAuthTokenKey(): Buffer {
    const raw =
      this.configService.get<string>('OAUTH_TOKEN_ENCRYPTION_KEY') ||
      this.configService.get<string>('BACKUP_ENCRYPTION_KEY');
    return parseEncryptionKey(raw, 'OAUTH_TOKEN_ENCRYPTION_KEY');
  }

  private getStateSecret(): string {
    return (
      this.configService.get<string>('OAUTH_TOKEN_ENCRYPTION_KEY') ||
      this.configService.get<string>('ACCESS_TOKEN_SECRET') ||
      ''
    );
  }

  private getDumpDatabaseUrl(): string {
    const url =
      this.configService.get<string>('BACKUP_DATABASE_URL')?.trim() ||
      this.configService.get<string>('DATABASE_URL_UNPOOLED')?.trim() ||
      this.configService.get<string>('DATABASE_URL')?.trim();
    if (!url) {
      throw new Error('No PostgreSQL connection string configured for backups.');
    }
    return url;
  }

  private runBinary(
    bin: string,
    args: string[],
    envOverrides: Record<string, string>,
    captureStdout = false,
  ): Promise<{ stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(bin, args, {
        env: { ...process.env, ...envOverrides },
        stdio: ['ignore', captureStdout ? 'pipe' : 'ignore', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      if (captureStdout && child.stdout) {
        child.stdout.on('data', (d) => {
          stdout += d.toString();
        });
      }
      if (child.stderr) {
        child.stderr.on('data', (d) => {
          stderr += d.toString();
        });
      }
      child.on('error', (err) => reject(err));
      child.on('close', (code) => {
        if (code === 0) {
          resolve({ stdout, stderr });
        } else {
          reject(new Error(`${bin} exited with code ${code}: ${stderr.trim().slice(0, 500)}`));
        }
      });
    });
  }

  async ensureConfig() {
    const existing = await this.prisma.systemBackupConfig.findUnique({ where: { id: 1 } });
    if (existing) return existing;
    return this.prisma.systemBackupConfig.create({
      data: {
        id: 1,
        enabled: true,
        scheduleTimeUtc: '02:00',
        displayTimezone: 'Indian/Maldives',
        retentionDays: 30,
        activeProvider: 'none',
        encryptionAlgorithm: 'AES-256-GCM',
        notifyOnSuccess: false,
        notifyOnFailure: true,
      },
    });
  }

  private sanitizeConnection(conn: {
    provider: string;
    status: string;
    accountEmail: string | null;
    accountName: string | null;
    folderId: string | null;
    folderName: string | null;
    tokenScope: string | null;
    lastError: string | null;
    connectedAt: Date | null;
    lastVerifiedAt: Date | null;
    encryptedRefreshToken: string | null;
  }) {
    const providerImpl = this.getProvider(conn.provider as CloudProviderId);
    return {
      provider: conn.provider,
      oauthAppConfigured: providerImpl.isConfigured(),
      status: conn.status,
      hasToken: Boolean(conn.encryptedRefreshToken),
      accountEmail: conn.accountEmail,
      accountName: conn.accountName,
      folderId: conn.folderId,
      folderName: conn.folderName || 'BNF-CMS-Backups',
      tokenScope: conn.tokenScope,
      lastError: conn.lastError,
      connectedAt: conn.connectedAt?.toISOString() || null,
      lastVerifiedAt: conn.lastVerifiedAt?.toISOString() || null,
    };
  }

  private serializeRun(r: {
    id: number;
    filename: string;
    triggerType: string;
    provider: string;
    remoteFileId: string | null;
    remoteFolder: string | null;
    status: string;
    uploadStatus: string;
    verificationStatus: string;
    sizeBytes: bigint | null;
    sha256Checksum: string | null;
    tocLines: number | null;
    durationMs: number | null;
    errorMessage: string | null;
    startedAt: Date;
    completedAt: Date | null;
    verifiedAt: Date | null;
    deletedAt: Date | null;
    isProtected: boolean;
    localPath: string | null;
    createdBy?: { id: number; username: string; fullName: string } | null;
  }) {
    return {
      id: r.id,
      filename: r.filename,
      triggerType: r.triggerType,
      provider: r.provider,
      remoteFileId: r.remoteFileId,
      remoteFolder: r.remoteFolder,
      status: r.status,
      uploadStatus: r.uploadStatus,
      verificationStatus: r.verificationStatus,
      sizeBytes: r.sizeBytes !== null ? Number(r.sizeBytes) : null,
      sha256Checksum: r.sha256Checksum,
      tocLines: r.tocLines,
      durationMs: r.durationMs,
      errorMessage: r.errorMessage,
      hasLocalCopy: Boolean(r.localPath && fs.existsSync(r.localPath)),
      isProtected: r.isProtected,
      startedAt: r.startedAt.toISOString(),
      completedAt: r.completedAt?.toISOString() || null,
      verifiedAt: r.verifiedAt?.toISOString() || null,
      deletedAt: r.deletedAt?.toISOString() || null,
      createdBy: r.createdBy
        ? { id: r.createdBy.id, username: r.createdBy.username, fullName: r.createdBy.fullName }
        : null,
    };
  }

  async getOverview() {
    const [config, connections, lastRun, totalVerified] = await Promise.all([
      this.ensureConfig(),
      this.prisma.backupCloudConnection.findMany({ orderBy: { provider: 'asc' } }),
      this.prisma.backupRun.findFirst({
        orderBy: { startedAt: 'desc' },
        include: { createdBy: { select: { id: true, username: true, fullName: true } } },
      }),
      this.prisma.backupRun.count({
        where: { status: 'successful', verificationStatus: 'verified', deletedAt: null },
      }),
    ]);

    const byProvider = new Map(connections.map((c) => [c.provider, c]));
    const formattedConnections = (['gdrive', 'onedrive'] as CloudProviderId[]).map((pid) => {
      const existing = byProvider.get(pid);
      if (existing) return this.sanitizeConnection(existing);
      return this.sanitizeConnection({
        provider: pid,
        status: 'disconnected',
        accountEmail: null,
        accountName: null,
        folderId: null,
        folderName: 'BNF-CMS-Backups',
        tokenScope: null,
        lastError: null,
        connectedAt: null,
        lastVerifiedAt: null,
        encryptedRefreshToken: null,
      });
    });

    let encryptionKeyConfigured = false;
    try {
      this.getBackupEncryptionKey();
      encryptionKeyConfigured = true;
    } catch {
      encryptionKeyConfigured = false;
    }

    return {
      config: {
        enabled: config.enabled,
        scheduleTimeUtc: config.scheduleTimeUtc,
        displayTimezone: config.displayTimezone,
        retentionDays: config.retentionDays,
        activeProvider: config.activeProvider,
        encryptionAlgorithm: config.encryptionAlgorithm,
        notifyOnSuccess: config.notifyOnSuccess,
        notifyOnFailure: config.notifyOnFailure,
        notifyEmailTo: config.notifyEmailTo || '',
        updatedAt: config.updatedAt.toISOString(),
      },
      capabilities: {
        encryptionKeyConfigured,
        smtpConfigured: this.emailAlert.isConfigured(),
        restoreDatabaseConfigured: Boolean(this.configService.get<string>('RESTORE_DATABASE_URL')?.trim()),
        isBackupRunning: this.isBackupRunning,
        serverUtcNow: new Date().toISOString(),
      },
      connections: formattedConnections,
      lastRun: lastRun ? this.serializeRun(lastRun) : null,
      verifiedBackupsCount: totalVerified,
    };
  }

  async updateConfig(dto: UpdateBackupConfigDto, user: AuthenticatedUser) {
    const before = await this.ensureConfig();
    if (dto.activeProvider && dto.activeProvider !== 'none') {
      const conn = await this.prisma.backupCloudConnection.findUnique({
        where: { provider: dto.activeProvider },
      });
      if (!conn || conn.status !== 'connected' || !conn.encryptedRefreshToken) {
        throw new BadRequestException(
          `Cannot activate ${dto.activeProvider} before connecting and authorizing the account.`,
        );
      }
    }

    const updated = await this.prisma.systemBackupConfig.update({
      where: { id: 1 },
      data: {
        ...(dto.enabled !== undefined ? { enabled: dto.enabled } : {}),
        ...(dto.scheduleTimeUtc !== undefined ? { scheduleTimeUtc: dto.scheduleTimeUtc } : {}),
        ...(dto.displayTimezone !== undefined ? { displayTimezone: dto.displayTimezone } : {}),
        ...(dto.retentionDays !== undefined ? { retentionDays: dto.retentionDays } : {}),
        ...(dto.activeProvider !== undefined ? { activeProvider: dto.activeProvider } : {}),
        ...(dto.notifyOnSuccess !== undefined ? { notifyOnSuccess: dto.notifyOnSuccess } : {}),
        ...(dto.notifyOnFailure !== undefined ? { notifyOnFailure: dto.notifyOnFailure } : {}),
        ...(dto.notifyEmailTo !== undefined ? { notifyEmailTo: dto.notifyEmailTo.trim() || null } : {}),
        updateUserId: user.id,
      },
    });

    await this.changeLogService?.logUpdate({
      tableName: 'system_backup_configs',
      recordId: '1',
      oldValues: before as unknown as Record<string, unknown>,
      newValues: updated as unknown as Record<string, unknown>,
      actor: user,
      description: `Updated System Backup configuration (enabled=${updated.enabled}, time=${updated.scheduleTimeUtc} UTC, retention=${updated.retentionDays}d, provider=${updated.activeProvider})`,
    });

    return updated;
  }

  async getOAuthAuthorizeUrl(provider: CloudProviderId, user: AuthenticatedUser) {
    const impl = this.getProvider(provider);
    if (!impl.isConfigured()) {
      throw new BadRequestException(
        `${provider === 'gdrive' ? 'Google Drive' : 'Microsoft OneDrive'} OAuth credentials are not configured in server environment variables.`,
      );
    }
    const state = signOAuthState(
      {
        provider,
        userId: user.id,
        nonce: crypto.randomBytes(16).toString('hex'),
        exp: Date.now() + 10 * 60 * 1000,
      },
      this.getStateSecret(),
    );
    return { authorizeUrl: impl.buildAuthUrl(state) };
  }

  async handleOAuthCallback(provider: CloudProviderId, code: string, state: string) {
    const payload = verifyOAuthState(state, this.getStateSecret());
    if (payload.provider !== provider) {
      throw new BadRequestException('OAuth provider mismatch.');
    }
    const impl = this.getProvider(provider);
    const tokenResult = await impl.exchangeCode(code);
    if (!tokenResult.refreshToken) {
      throw new BadRequestException(
        'Cloud provider did not return a refresh token. Please disconnect/revoke previous app consent and reconnect.',
      );
    }

    const tokenKey = this.getOAuthTokenKey();
    const encryptedRefreshToken = encryptSecretToken(tokenResult.refreshToken, tokenKey);
    const existing = await this.prisma.backupCloudConnection.findUnique({ where: { provider } });
    const folderName = existing?.folderName || 'BNF-CMS-Backups';
    const folder = await impl.ensureFolder(tokenResult.accessToken, folderName, existing?.folderId);

    const saved = await this.prisma.backupCloudConnection.upsert({
      where: { provider },
      create: {
        provider,
        status: 'connected',
        accountEmail: tokenResult.accountEmail || null,
        accountName: tokenResult.accountName || null,
        folderId: folder.folderId,
        folderName: folder.folderName,
        encryptedRefreshToken,
        tokenScope: tokenResult.scope || null,
        lastError: null,
        connectedAt: new Date(),
        lastVerifiedAt: new Date(),
        createUserId: payload.userId,
        updateUserId: payload.userId,
      },
      update: {
        status: 'connected',
        accountEmail: tokenResult.accountEmail || null,
        accountName: tokenResult.accountName || null,
        folderId: folder.folderId,
        folderName: folder.folderName,
        encryptedRefreshToken,
        tokenScope: tokenResult.scope || null,
        lastError: null,
        connectedAt: new Date(),
        lastVerifiedAt: new Date(),
        updateUserId: payload.userId,
      },
    });

    await this.changeLogService?.logAction({
      action: 'STATUS_CHANGE',
      tableName: 'backup_cloud_connections',
      recordId: String(saved.id),
      recordCode: provider,
      description: `Connected ${provider} backup storage (${saved.accountEmail || 'account verified'}, folder=${saved.folderName})`,
      newValues: {
        provider,
        status: 'connected',
        accountEmail: saved.accountEmail,
        folderName: saved.folderName,
      },
    });

    return this.sanitizeConnection(saved);
  }

  async updateCloudFolder(provider: CloudProviderId, folderName: string, user: AuthenticatedUser) {
    const conn = await this.prisma.backupCloudConnection.findUnique({ where: { provider } });
    if (!conn || conn.status !== 'connected' || !conn.encryptedRefreshToken) {
      throw new BadRequestException(`Provider ${provider} is not connected.`);
    }
    const impl = this.getProvider(provider);
    const refreshToken = decryptSecretToken(conn.encryptedRefreshToken, this.getOAuthTokenKey());
    const accessToken = await impl.refreshAccessToken(refreshToken);
    const folder = await impl.ensureFolder(accessToken, folderName, null);

    const updated = await this.prisma.backupCloudConnection.update({
      where: { provider },
      data: {
        folderId: folder.folderId,
        folderName: folder.folderName,
        lastVerifiedAt: new Date(),
        updateUserId: user.id,
      },
    });

    await this.changeLogService?.logUpdate({
      tableName: 'backup_cloud_connections',
      recordId: String(updated.id),
      recordCode: provider,
      actor: user,
      description: `Updated ${provider} backup folder to "${updated.folderName}"`,
      oldValues: { folderName: conn.folderName },
      newValues: { folderName: updated.folderName },
    });

    return this.sanitizeConnection(updated);
  }

  async disconnectProvider(provider: CloudProviderId, user: AuthenticatedUser) {
    const existing = await this.prisma.backupCloudConnection.findUnique({ where: { provider } });
    if (existing) {
      await this.prisma.backupCloudConnection.update({
        where: { provider },
        data: {
          status: 'disconnected',
          encryptedRefreshToken: null,
          lastError: null,
          updateUserId: user.id,
        },
      });
    }
    const config = await this.ensureConfig();
    if (config.activeProvider === provider) {
      await this.prisma.systemBackupConfig.update({
        where: { id: 1 },
        data: { activeProvider: 'none', updateUserId: user.id },
      });
    }
    await this.changeLogService?.logAction({
      action: 'STATUS_CHANGE',
      tableName: 'backup_cloud_connections',
      recordId: String(existing?.id || provider),
      recordCode: provider,
      actor: user,
      description: `Disconnected ${provider} cloud backup account and cleared stored refresh token`,
    });
    return { disconnected: true, provider };
  }

  async getHistory(query: BackupHistoryQueryDto) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
    const [total, rows] = await Promise.all([
      this.prisma.backupRun.count(),
      this.prisma.backupRun.findMany({
        orderBy: { startedAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        include: { createdBy: { select: { id: true, username: true, fullName: true } } },
      }),
    ]);
    return {
      items: rows.map((r) => this.serializeRun(r)),
      meta: { total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) },
    };
  }

  async getBackupLogs(id: number) {
    const run = await this.prisma.backupRun.findUnique({
      where: { id },
      select: { id: true, filename: true, status: true, errorMessage: true, logOutput: true, startedAt: true, completedAt: true },
    });
    if (!run) throw new NotFoundException('Backup run not found.');
    return run;
  }

  /**
   * Executes every minute in UTC; triggers daily backup once per UTC date
   * when configured scheduleTimeUtc matches current UTC HH:mm.
   */
  @Cron('* * * * *')
  async handleScheduledTick() {
    if (process.env.NODE_ENV === 'test' || this.isBackupRunning) return;
    try {
      const config = await this.ensureConfig();
      if (!config.enabled) return;

      const now = new Date();
      const hh = String(now.getUTCHours()).padStart(2, '0');
      const mm = String(now.getUTCMinutes()).padStart(2, '0');
      const dateKey = now.toISOString().slice(0, 10);
      if (`${hh}:${mm}` !== config.scheduleTimeUtc) return;
      if (this.lastScheduledDateKey === dateKey) return;

      this.lastScheduledDateKey = dateKey;
      await this.runBackup('scheduled');
    } catch (err) {
      this.logger.error(
        `Scheduled backup tick failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Periodic disk & database availability check every 6 hours (alerts deduplicated).
   */
  @Cron('0 */6 * * *')
  async handleInfrastructureWatchdog() {
    if (process.env.NODE_ENV === 'test') return;
    try {
      const status = await this.getMonitoringStatus();
      const threshold = Number(this.configService.get('DISK_ALERT_THRESHOLD_PERCENT') || 85);
      if (status.disk.usedPercent >= threshold) {
        await this.emailAlert.sendAlert({
          event: 'low_disk',
          subject: `Low Disk Space Alert (${status.disk.usedPercent}% used)`,
          bodyText: `Host disk usage reached ${status.disk.usedPercent}% (threshold ${threshold}%). Available: ${status.disk.freeGb} GB.`,
          dedupeKey: 'low_disk',
          dedupeWindowMs: 6 * 3600 * 1000,
        });
      }
      if (status.database.status !== 'connected') {
        await this.emailAlert.sendAlert({
          event: 'db_unavailable',
          subject: 'Database Unavailable Alert',
          bodyText: 'Periodic watchdog could not reach PostgreSQL.',
          dedupeKey: 'db_unavailable',
          dedupeWindowMs: 3600 * 1000,
        });
      }
    } catch (err) {
      this.logger.error(`Watchdog check failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async runBackup(triggerType: 'scheduled' | 'manual' | 'pre_restore', user?: AuthenticatedUser) {
    if (this.isBackupRunning) {
      throw new ConflictException('Another backup operation is already running.');
    }
    this.isBackupRunning = true;
    const startedAt = Date.now();
    const logs: string[] = [];
    const log = (msg: string) => {
      logs.push(`[${new Date().toISOString()}] ${msg}`);
    };

    const config = await this.ensureConfig();
    const filename = `CashManagement_${formatBackupTimestamp()}.dump.enc`;
    const localEncPath = path.join(this.backupDir, 'daily', filename);
    const tmpDumpPath = path.join(this.backupDir, 'tmp', `${crypto.randomUUID()}.dump.part`);
    const activeProvider: CloudProviderId | null =
      config.activeProvider === 'gdrive' || config.activeProvider === 'onedrive'
        ? config.activeProvider
        : null;

    const run = await this.prisma.backupRun.create({
      data: {
        filename,
        triggerType,
        provider: activeProvider || 'local',
        status: 'running',
        uploadStatus: activeProvider ? 'pending' : 'skipped',
        verificationStatus: 'pending',
        createdById: user?.id || null,
      },
    });

    try {
      log(`Starting ${triggerType} backup: ${filename}`);
      const encryptionKey = this.getBackupEncryptionKey();

      // Step 2: Verify PostgreSQL availability
      await this.prisma.$queryRaw`SELECT 1`;
      log('PostgreSQL connectivity verified.');

      // Step 3: Consistent custom-format compressed pg_dump
      const pg = parsePgUrl(this.getDumpDatabaseUrl());
      await this.runBinary(
        'pg_dump',
        [
          '-h', pg.host,
          '-p', pg.port,
          '-U', pg.user,
          '-d', pg.database,
          '--format=custom',
          '--compress=9',
          '--no-owner',
          '--no-acl',
          '--file', tmpDumpPath,
        ],
        { PGPASSWORD: pg.password, PGSSLMODE: pg.sslMode },
      );

      // Step 4: Verify dump archive structure before encrypting
      const toc = await this.runBinary('pg_restore', ['--list', tmpDumpPath], {}, true);
      const tocLines = toc.stdout.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith(';')).length;
      if (tocLines <= 0) {
        throw new Error('pg_dump produced an empty archive TOC.');
      }
      log(`Dump integrity verified (${tocLines} archive TOC entries).`);

      // Never overwrite an existing backup file
      if (fs.existsSync(localEncPath)) {
        throw new Error(`Backup filename collision prevented overwrite: ${filename}`);
      }

      // Step 5 & 6: Stream-encrypt with AES-256-GCM & generate SHA-256 checksum
      const { sizeBytes, sha256 } = await encryptFileAes256Gcm(tmpDumpPath, localEncPath, encryptionKey);
      fs.unlinkSync(tmpDumpPath);
      fs.writeFileSync(`${localEncPath}.sha256`, `${sha256}  ${filename}\n`, { mode: 0o600 });
      log(`Encrypted with AES-256-GCM (${sizeBytes} bytes, SHA-256: ${sha256.slice(0, 16)}...).`);

      let uploadStatus: 'uploaded' | 'skipped' | 'failed' = activeProvider ? 'failed' : 'skipped';
      let remoteFileId: string | null = null;
      let remoteFolder: string | null = null;
      let finalStatus: 'successful' | 'upload_pending' = 'successful';

      // Step 7 & 8: Upload to configured cloud provider & verify upload
      if (activeProvider) {
        const conn = await this.prisma.backupCloudConnection.findUnique({
          where: { provider: activeProvider },
        });
        if (!conn || conn.status !== 'connected' || !conn.encryptedRefreshToken) {
          log(`Cloud upload skipped/pending: ${activeProvider} is not connected.`);
          finalStatus = 'upload_pending';
        } else {
          try {
            const impl = this.getProvider(activeProvider);
            const refreshToken = decryptSecretToken(conn.encryptedRefreshToken, this.getOAuthTokenKey());
            const accessToken = await impl.refreshAccessToken(refreshToken);
            const folder = await impl.ensureFolder(accessToken, conn.folderName || 'BNF-CMS-Backups', conn.folderId);
            const uploaded = await impl.uploadEncryptedFile(
              accessToken,
              localEncPath,
              filename,
              folder.folderId,
              folder.folderName,
            );
            const verifiedRemote = await impl.verifyRemoteFile(accessToken, uploaded.remoteFileId);
            if (!verifiedRemote.exists || (verifiedRemote.sizeBytes !== undefined && verifiedRemote.sizeBytes !== sizeBytes)) {
              throw new Error('Remote cloud verification failed: missing file or size mismatch.');
            }
            remoteFileId = uploaded.remoteFileId;
            remoteFolder = uploaded.folderName;
            uploadStatus = 'uploaded';
            await this.prisma.backupCloudConnection.update({
              where: { provider: activeProvider },
              data: { lastVerifiedAt: new Date(), lastError: null, folderId: folder.folderId },
            });
            log(`Uploaded & verified on ${activeProvider} (folder=${folder.folderName}, fileId=${remoteFileId}).`);
          } catch (cloudErr) {
            const msg = cloudErr instanceof Error ? cloudErr.message : String(cloudErr);
            log(`Cloud upload failed: ${msg}`);
            finalStatus = 'upload_pending';
            uploadStatus = 'failed';
            await this.prisma.backupCloudConnection.update({
              where: { provider: activeProvider },
              data: {
                status: cloudErr instanceof CloudAuthExpiredError ? 'expired' : 'error',
                lastError: msg.slice(0, 500),
              },
            });
            await this.emailAlert.sendAlert({
              event: 'upload_failed',
              subject: `Backup Cloud Upload Failed (${activeProvider})`,
              bodyText: `Local encrypted backup ${filename} succeeded, but upload to ${activeProvider} failed: ${msg}`,
              recipientsOverride: config.notifyEmailTo,
            });
          }
        }
      }

      const durationMs = Date.now() - startedAt;
      const updated = await this.prisma.backupRun.update({
        where: { id: run.id },
        data: {
          localPath: localEncPath,
          remoteFileId,
          remoteFolder,
          status: finalStatus,
          uploadStatus,
          verificationStatus: 'verified',
          sizeBytes: BigInt(sizeBytes),
          sha256Checksum: sha256,
          tocLines,
          durationMs,
          completedAt: new Date(),
          verifiedAt: new Date(),
          logOutput: logs.join('\n'),
        },
        include: { createdBy: { select: { id: true, username: true, fullName: true } } },
      });

      // Step 10: Apply safe retention ONLY after a newer verified backup exists
      if (finalStatus === 'successful') {
        await this.applyRetentionPolicy(config.retentionDays, activeProvider, log);
        await this.prisma.backupRun.update({
          where: { id: run.id },
          data: { logOutput: logs.join('\n') },
        });
      }

      await this.changeLogService?.logCreate({
        tableName: 'backup_runs',
        recordId: String(updated.id),
        recordCode: filename,
        actor: user,
        description: `Backup ${filename} ${finalStatus} (${sizeBytes} bytes, upload=${uploadStatus})`,
        newValues: {
          filename,
          status: finalStatus,
          uploadStatus,
          provider: activeProvider || 'local',
          sizeBytes,
        },
      });

      // Step 11: Notification
      if (finalStatus === 'successful' && config.notifyOnSuccess) {
        await this.emailAlert.sendAlert({
          event: 'backup_success',
          subject: `Daily Backup Successful (${filename})`,
          bodyText: `Backup ${filename} completed and verified in ${(durationMs / 1000).toFixed(1)}s.\nDestination: ${activeProvider || 'local'}\nSize: ${(sizeBytes / 1024 / 1024).toFixed(2)} MB`,
          recipientsOverride: config.notifyEmailTo,
        });
      }

      return this.serializeRun(updated);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log(`FAILED: ${msg}`);
      if (fs.existsSync(tmpDumpPath)) fs.unlinkSync(tmpDumpPath);
      if (fs.existsSync(localEncPath)) fs.unlinkSync(localEncPath);
      if (fs.existsSync(`${localEncPath}.sha256`)) fs.unlinkSync(`${localEncPath}.sha256`);

      await this.prisma.backupRun.update({
        where: { id: run.id },
        data: {
          status: 'failed',
          verificationStatus: 'failed',
          errorMessage: msg.slice(0, 1000),
          durationMs: Date.now() - startedAt,
          completedAt: new Date(),
          logOutput: logs.join('\n'),
        },
      });

      if (config.notifyOnFailure) {
        await this.emailAlert.sendAlert({
          event: 'backup_failed',
          subject: `Backup FAILED (${filename})`,
          bodyText: `Backup ${filename} failed: ${msg}`,
          recipientsOverride: config.notifyEmailTo,
        });
      }
      throw err;
    } finally {
      this.isBackupRunning = false;
    }
  }

  /**
   * Safe retention: NEVER deletes the latest or only verified recovery backup.
   */
  private async applyRetentionPolicy(
    retentionDays: number,
    activeProvider: CloudProviderId | null,
    log: (m: string) => void,
  ) {
    const verifiedRuns = await this.prisma.backupRun.findMany({
      where: { status: 'successful', verificationStatus: 'verified', deletedAt: null },
      orderBy: { startedAt: 'desc' },
    });
    if (verifiedRuns.length <= 1) {
      log('Retention skipped: only 1 verified recovery backup exists (protected).');
      return;
    }

    const latestProtectedId = verifiedRuns[0].id;
    const cutoff = Date.now() - retentionDays * 24 * 3600 * 1000;
    const candidates = verifiedRuns.filter(
      (r) => r.id !== latestProtectedId && !r.isProtected && r.startedAt.getTime() < cutoff,
    );

    if (candidates.length === 0) return;

    let accessToken: string | null = null;
    if (activeProvider) {
      const conn = await this.prisma.backupCloudConnection.findUnique({ where: { provider: activeProvider } });
      if (conn && conn.status === 'connected' && conn.encryptedRefreshToken) {
        try {
          const impl = this.getProvider(activeProvider);
          const rt = decryptSecretToken(conn.encryptedRefreshToken, this.getOAuthTokenKey());
          accessToken = await impl.refreshAccessToken(rt);
        } catch {
          accessToken = null;
        }
      }
    }

    for (const c of candidates) {
      if (c.localPath && fs.existsSync(c.localPath)) {
        fs.unlinkSync(c.localPath);
      }
      if (c.localPath && fs.existsSync(`${c.localPath}.sha256`)) {
        fs.unlinkSync(`${c.localPath}.sha256`);
      }
      if (c.remoteFileId && accessToken && (c.provider === 'gdrive' || c.provider === 'onedrive')) {
        try {
          await this.getProvider(c.provider).deleteRemoteFile(accessToken, c.remoteFileId);
        } catch (err) {
          log(`Remote retention warning for ${c.filename}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      await this.prisma.backupRun.update({
        where: { id: c.id },
        data: { deletedAt: new Date(), localPath: null },
      });
      log(`Retention pruned expired backup: ${c.filename}`);
    }
  }

  private async ensureLocalEncryptedCopy(run: {
    filename: string;
    localPath: string | null;
    provider: string;
    remoteFileId: string | null;
  }): Promise<{ path: string; isTemp: boolean }> {
    if (run.localPath && fs.existsSync(run.localPath)) {
      return { path: run.localPath, isTemp: false };
    }
    if (run.remoteFileId && (run.provider === 'gdrive' || run.provider === 'onedrive')) {
      const conn = await this.prisma.backupCloudConnection.findUnique({
        where: { provider: run.provider },
      });
      if (!conn || !conn.encryptedRefreshToken) {
        throw new BadRequestException('Cloud copy exists, but provider account is not connected.');
      }
      const impl = this.getProvider(run.provider);
      const rt = decryptSecretToken(conn.encryptedRefreshToken, this.getOAuthTokenKey());
      const at = await impl.refreshAccessToken(rt);
      const tmpEnc = path.join(this.backupDir, 'tmp', `${crypto.randomUUID()}_${run.filename}`);
      await impl.downloadRemoteFile(at, run.remoteFileId, tmpEnc);
      return { path: tmpEnc, isTemp: true };
    }
    throw new NotFoundException('Backup file is not available locally or in connected cloud storage.');
  }

  async verifyBackup(id: number, user: AuthenticatedUser) {
    const run = await this.prisma.backupRun.findUnique({ where: { id } });
    if (!run) throw new NotFoundException('Backup run not found.');

    const copy = await this.ensureLocalEncryptedCopy(run);
    const tmpDec = path.join(this.backupDir, 'tmp', `${crypto.randomUUID()}.verify.dump`);
    try {
      const actualSha = await computeFileSha256(copy.path);
      if (run.sha256Checksum && actualSha !== run.sha256Checksum) {
        await this.prisma.backupRun.update({
          where: { id },
          data: { status: 'verification_failed', verificationStatus: 'failed', errorMessage: 'SHA-256 checksum mismatch!' },
        });
        throw new BadRequestException('SHA-256 checksum mismatch — backup file may be corrupted.');
      }

      await decryptFileAes256Gcm(copy.path, tmpDec, this.getBackupEncryptionKey());
      const toc = await this.runBinary('pg_restore', ['--list', tmpDec], {}, true);
      const tocLines = toc.stdout.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith(';')).length;
      if (tocLines <= 0) {
        throw new BadRequestException('Backup archive TOC is empty.');
      }

      const updated = await this.prisma.backupRun.update({
        where: { id },
        data: {
          verificationStatus: 'verified',
          verifiedAt: new Date(),
          tocLines,
          ...(run.status === 'verification_failed' ? { status: 'successful', errorMessage: null } : {}),
        },
        include: { createdBy: { select: { id: true, username: true, fullName: true } } },
      });

      await this.changeLogService?.logAction({
        action: 'STATUS_CHANGE',
        tableName: 'backup_runs',
        recordId: String(id),
        recordCode: run.filename,
        actor: user,
        description: `Verified encrypted backup ${run.filename} (SHA-256 + AES-256-GCM + ${tocLines} TOC entries)`,
      });

      return this.serializeRun(updated);
    } finally {
      if (fs.existsSync(tmpDec)) fs.unlinkSync(tmpDec);
      if (copy.isTemp && fs.existsSync(copy.path)) fs.unlinkSync(copy.path);
    }
  }

  async prepareDownload(id: number, user: AuthenticatedUser) {
    const run = await this.prisma.backupRun.findUnique({ where: { id } });
    if (!run) throw new NotFoundException('Backup run not found.');
    const copy = await this.ensureLocalEncryptedCopy(run);

    await this.changeLogService?.logAction({
      action: 'STATUS_CHANGE',
      tableName: 'backup_runs',
      recordId: String(id),
      recordCode: run.filename,
      actor: user,
      description: `Downloaded encrypted backup ${run.filename}`,
    });

    return { filename: run.filename, filePath: copy.path, isTemp: copy.isTemp };
  }

  async restoreBackup(id: number, dto: RestoreBackupDto, user: AuthenticatedUser) {
    const run = await this.prisma.backupRun.findUnique({ where: { id } });
    if (!run) throw new NotFoundException('Backup run not found.');

    const restoreUrl = this.configService.get<string>('RESTORE_DATABASE_URL')?.trim();
    if (!restoreUrl) {
      throw new BadRequestException(
        'RESTORE_DATABASE_URL is not configured. For safety, runtime cms_app has no DROP/CREATE privileges. Use the host script /opt/cash-management/scripts/restore-backup.sh or configure a dedicated restore role.',
      );
    }

    const pg = parsePgUrl(restoreUrl);
    const targetDb = dto.targetMode === 'test' ? `${pg.database}_restore_test` : pg.database;
    if (!/^[A-Za-z0-9_]+$/.test(targetDb)) {
      throw new BadRequestException('Invalid target database identifier.');
    }
    const expectedConfirm = `RESTORE ${targetDb}`;
    if (dto.confirmationText.trim() !== expectedConfirm) {
      throw new BadRequestException(`Explicit confirmation required. Type exactly: ${expectedConfirm}`);
    }

    // Create mandatory pre-restore safety backup before any production overwrite
    let preRestoreFilename: string | null = null;
    if (dto.targetMode === 'production') {
      const safety = await this.runBackup('pre_restore', user);
      preRestoreFilename = safety.filename;
    }

    const copy = await this.ensureLocalEncryptedCopy(run);
    const tmpDec = path.join(this.backupDir, 'tmp', `${crypto.randomUUID()}.restore.dump`);
    try {
      const actualSha = await computeFileSha256(copy.path);
      if (run.sha256Checksum && actualSha !== run.sha256Checksum) {
        throw new BadRequestException('SHA-256 checksum mismatch — restore aborted.');
      }
      await decryptFileAes256Gcm(copy.path, tmpDec, this.getBackupEncryptionKey());
      await this.runBinary('pg_restore', ['--list', tmpDec], {}, true);

      if (dto.targetMode === 'test') {
        const checkDb = await this.runBinary(
          'psql',
          ['-h', pg.host, '-p', pg.port, '-U', pg.user, '-d', 'postgres', '-Atc',
            `SELECT 1 FROM pg_database WHERE datname='${targetDb.replace(/'/g, "''")}'`],
          { PGPASSWORD: pg.password, PGSSLMODE: pg.sslMode },
          true,
        );
        if (checkDb.stdout.trim() !== '1') {
          await this.runBinary(
            'createdb',
            ['-h', pg.host, '-p', pg.port, '-U', pg.user, targetDb],
            { PGPASSWORD: pg.password, PGSSLMODE: pg.sslMode },
          );
        }
      }

      await this.runBinary(
        'pg_restore',
        [
          '-h', pg.host, '-p', pg.port, '-U', pg.user, '-d', targetDb,
          '--clean', '--if-exists', '--no-owner', '--no-acl', '--exit-on-error',
          tmpDec,
        ],
        { PGPASSWORD: pg.password, PGSSLMODE: pg.sslMode },
      );

      // Post-restore validation query
      const checkOut = await this.runBinary(
        'psql',
        ['-h', pg.host, '-p', pg.port, '-U', pg.user, '-d', targetDb, '-Atc',
          `SELECT count(*) FROM pg_tables WHERE schemaname='public';`],
        { PGPASSWORD: pg.password, PGSSLMODE: pg.sslMode },
        true,
      );
      const restoredTables = Number(checkOut.stdout.trim() || 0);

      await this.changeLogService?.logAction({
        action: 'STATUS_CHANGE',
        tableName: 'backup_runs',
        recordId: String(id),
        recordCode: run.filename,
        actor: user,
        description: `Restored ${run.filename} into ${dto.targetMode} database "${targetDb}" (${restoredTables} tables validated)`,
        newValues: { targetMode: dto.targetMode, targetDb, restoredTables, preRestoreFilename },
      });

      await this.emailAlert.sendAlert({
        event: 'restore_completed',
        subject: `Database Restore Completed (${targetDb})`,
        bodyText: `Administrator ${user.username} restored ${run.filename} into ${dto.targetMode} DB "${targetDb}". Validated ${restoredTables} tables.${preRestoreFilename ? `\nPre-restore safety backup: ${preRestoreFilename}` : ''}`,
      });

      return { restored: true, targetMode: dto.targetMode, targetDb, restoredTables, preRestoreFilename };
    } finally {
      if (fs.existsSync(tmpDec)) fs.unlinkSync(tmpDec);
      if (copy.isTemp && fs.existsSync(copy.path)) fs.unlinkSync(copy.path);
    }
  }

  private probeTlsExpiry(rawUrl: string | undefined): Promise<{ checked: boolean; expiresAt?: string; daysRemaining?: number; issuer?: string }> {
    return new Promise((resolve) => {
      if (!rawUrl || !rawUrl.startsWith('https://')) {
        return resolve({ checked: false });
      }
      try {
        const u = new URL(rawUrl);
        const socket = tls.connect(
          { host: u.hostname, port: Number(u.port || 443), servername: u.hostname, timeout: 5000 },
          () => {
            const cert = socket.getPeerCertificate();
            socket.end();
            if (!cert?.valid_to) return resolve({ checked: false });
            const exp = new Date(cert.valid_to);
            const daysRemaining = Math.floor((exp.getTime() - Date.now()) / (24 * 3600 * 1000));
            const rawIssuer = cert.issuer?.O ?? cert.issuer?.CN;
            resolve({
              checked: true,
              expiresAt: exp.toISOString(),
              daysRemaining,
              issuer: Array.isArray(rawIssuer) ? rawIssuer.join(', ') : rawIssuer || undefined,
            });
          },
        );
        socket.on('error', () => resolve({ checked: false }));
        socket.on('timeout', () => {
          socket.destroy();
          resolve({ checked: false });
        });
      } catch {
        resolve({ checked: false });
      }
    });
  }

  async getMonitoringStatus() {
    let dbStatus = 'connected';
    let dbLatencyMs = 0;
    let dbSizeBytes = 0;
    let activeConnections = 0;
    const t0 = Date.now();
    try {
      await this.prisma.$queryRaw`SELECT 1`;
      dbLatencyMs = Date.now() - t0;
      const stats = await this.prisma.$queryRaw<Array<{ sz: bigint; conns: bigint }>>`
        SELECT pg_database_size(current_database()) AS sz,
               (SELECT count(*) FROM pg_stat_activity WHERE datname = current_database()) AS conns
      `;
      dbSizeBytes = Number(stats[0]?.sz || 0);
      activeConnections = Number(stats[0]?.conns || 0);
    } catch {
      dbStatus = 'disconnected';
    }

    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = totalMem - freeMem;

    let diskTotalGb = 0;
    let diskFreeGb = 0;
    let diskUsedPercent = 0;
    try {
      const s = fs.statfsSync(this.backupDir);
      const total = Number(s.blocks) * Number(s.bsize);
      const avail = Number(s.bavail) * Number(s.bsize);
      diskTotalGb = Number((total / 1024 ** 3).toFixed(2));
      diskFreeGb = Number((avail / 1024 ** 3).toFixed(2));
      diskUsedPercent = total > 0 ? Number((((total - avail) / total) * 100).toFixed(1)) : 0;
    } catch {
      // ignore on unsupported fs
    }

    const [lastBackup, connections, tlsInfo] = await Promise.all([
      this.prisma.backupRun.findFirst({ orderBy: { startedAt: 'desc' } }),
      this.prisma.backupCloudConnection.findMany(),
      this.probeTlsExpiry(this.configService.get<string>('PUBLIC_API_BASE_URL')),
    ]);

    return {
      checkedAt: new Date().toISOString(),
      uptimeSeconds: Math.floor(process.uptime()),
      cpu: {
        cores: os.cpus().length,
        loadAvg1m: Number(os.loadavg()[0].toFixed(2)),
        loadAvg5m: Number(os.loadavg()[1].toFixed(2)),
        loadAvg15m: Number(os.loadavg()[2].toFixed(2)),
      },
      memory: {
        totalMb: Math.round(totalMem / 1024 ** 2),
        usedMb: Math.round(usedMem / 1024 ** 2),
        freeMb: Math.round(freeMem / 1024 ** 2),
        usedPercent: Number(((usedMem / totalMem) * 100).toFixed(1)),
      },
      disk: {
        totalGb: diskTotalGb,
        freeGb: diskFreeGb,
        usedPercent: diskUsedPercent,
        alertThresholdPercent: Number(this.configService.get('DISK_ALERT_THRESHOLD_PERCENT') || 85),
      },
      database: {
        status: dbStatus,
        latencyMs: dbLatencyMs,
        sizeMb: Number((dbSizeBytes / 1024 ** 2).toFixed(2)),
        activeConnections,
      },
      tls: tlsInfo,
      backup: {
        isRunning: this.isBackupRunning,
        lastRun: lastBackup ? this.serializeRun(lastBackup) : null,
        cloudProviders: connections.map((c) => ({
          provider: c.provider,
          status: c.status,
          accountEmail: c.accountEmail,
          lastError: c.lastError,
        })),
      },
      smtpConfigured: this.emailAlert.isConfigured(),
    };
  }

  async sendTestEmail(user: AuthenticatedUser) {
    const config = await this.ensureConfig();
    const res = await this.emailAlert.sendAlert({
      event: 'test_alert',
      subject: 'Test Alert Notification',
      bodyText: `Test notification triggered by administrator ${user.username}.`,
      recipientsOverride: config.notifyEmailTo,
    });
    return res;
  }
}
