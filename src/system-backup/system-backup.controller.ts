import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import * as fs from 'fs';
import { Response } from 'express';
import { Public, Roles } from '../common/decorators/auth.decorators';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { AuthenticatedUser } from '../common/interfaces/authenticated-user.interface';
import { CloudProviderId } from './cloud-providers/cloud-provider.types';
import {
  BackupHistoryQueryDto,
  RestoreBackupDto,
  UpdateBackupConfigDto,
  UpdateCloudFolderDto,
} from './dto/system-backup.dto';
import { SystemBackupService } from './system-backup.service';

@ApiTags('System Backup & Monitoring')
@Controller('system-backup')
export class SystemBackupController {
  constructor(
    private readonly backupService: SystemBackupService,
    private readonly configService: ConfigService,
  ) {}

  private parseProvider(raw: string): CloudProviderId {
    if (raw === 'gdrive' || raw === 'onedrive') return raw;
    throw new BadRequestException('Provider must be "gdrive" or "onedrive".');
  }

  private getFrontendRedirectBase(): string {
    const raw = (this.configService.get<string>('FRONTEND_URL') || 'http://localhost:3010').split(',')[0].trim();
    return raw.replace(/\/+$/, '');
  }

  @ApiBearerAuth('JWT-auth')
  @Roles('ADM')
  @Get('overview')
  @ApiOperation({ summary: 'Get System Backup configuration, cloud connection statuses, and latest run' })
  getOverview() {
    return this.backupService.getOverview();
  }

  @ApiBearerAuth('JWT-auth')
  @Roles('ADM')
  @Patch('config')
  @ApiOperation({ summary: 'Update System Backup schedule, retention, provider, and alert settings' })
  updateConfig(@Body() dto: UpdateBackupConfigDto, @CurrentUser() user: AuthenticatedUser) {
    return this.backupService.updateConfig(dto, user);
  }

  @ApiBearerAuth('JWT-auth')
  @Roles('ADM')
  @Get('oauth/:provider/authorize')
  @ApiOperation({ summary: 'Generate backend-signed OAuth 2.0 authorization URL for Google Drive or OneDrive' })
  authorizeProvider(@Param('provider') provider: string, @CurrentUser() user: AuthenticatedUser) {
    return this.backupService.getOAuthAuthorizeUrl(this.parseProvider(provider), user);
  }

  @Public()
  @Get('oauth/:provider/callback')
  @ApiOperation({ summary: 'OAuth 2.0 callback for Google Drive or Microsoft OneDrive' })
  async oauthCallback(
    @Param('provider') provider: string,
    @Query('code') code: string | undefined,
    @Query('state') state: string | undefined,
    @Query('error') oauthError: string | undefined,
    @Res() res: Response,
  ) {
    const base = this.getFrontendRedirectBase();
    try {
      if (oauthError) {
        return res.redirect(`${base}/?backupOAuth=error&provider=${encodeURIComponent(provider)}&reason=${encodeURIComponent(oauthError)}`);
      }
      if (!code || !state) {
        throw new BadRequestException('Missing OAuth code or state parameter.');
      }
      await this.backupService.handleOAuthCallback(this.parseProvider(provider), code, state);
      return res.redirect(`${base}/?backupOAuth=success&provider=${encodeURIComponent(provider)}`);
    } catch (err) {
      const reason = err instanceof Error ? err.message.slice(0, 120) : 'oauth_failed';
      return res.redirect(`${base}/?backupOAuth=error&provider=${encodeURIComponent(provider)}&reason=${encodeURIComponent(reason)}`);
    }
  }

  @ApiBearerAuth('JWT-auth')
  @Roles('ADM')
  @Patch('providers/:provider/folder')
  @ApiOperation({ summary: 'Set or create configurable backup folder on connected cloud provider' })
  updateFolder(
    @Param('provider') provider: string,
    @Body() dto: UpdateCloudFolderDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.backupService.updateCloudFolder(this.parseProvider(provider), dto.folderName, user);
  }

  @ApiBearerAuth('JWT-auth')
  @Roles('ADM')
  @Delete('providers/:provider')
  @ApiOperation({ summary: 'Disconnect cloud storage provider and purge stored encrypted refresh token' })
  disconnectProvider(@Param('provider') provider: string, @CurrentUser() user: AuthenticatedUser) {
    return this.backupService.disconnectProvider(this.parseProvider(provider), user);
  }

  @ApiBearerAuth('JWT-auth')
  @Roles('ADM')
  @Get('history')
  @ApiOperation({ summary: 'Paginated backup execution history' })
  getHistory(@Query() query: BackupHistoryQueryDto) {
    return this.backupService.getHistory(query);
  }

  @ApiBearerAuth('JWT-auth')
  @Roles('ADM')
  @Post('run')
  @ApiOperation({ summary: 'Trigger an immediate manual encrypted PostgreSQL backup' })
  runBackupNow(@CurrentUser() user: AuthenticatedUser) {
    return this.backupService.runBackup('manual', user);
  }

  @ApiBearerAuth('JWT-auth')
  @Roles('ADM')
  @Post('history/:id/verify')
  @ApiOperation({ summary: 'Verify SHA-256 checksum, AES-256-GCM auth tag, and pg_restore archive integrity' })
  verifyBackup(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: AuthenticatedUser) {
    return this.backupService.verifyBackup(id, user);
  }

  @ApiBearerAuth('JWT-auth')
  @Roles('ADM')
  @Get('history/:id/logs')
  @ApiOperation({ summary: 'Retrieve sanitized execution logs for a backup run' })
  getBackupLogs(@Param('id', ParseIntPipe) id: number) {
    return this.backupService.getBackupLogs(id);
  }

  @ApiBearerAuth('JWT-auth')
  @Roles('ADM')
  @Get('history/:id/download')
  @ApiOperation({ summary: 'Download encrypted .dump.enc backup artifact' })
  async downloadBackup(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: AuthenticatedUser,
    @Res() res: Response,
  ) {
    const prep = await this.backupService.prepareDownload(id, user);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${prep.filename.replace(/"/g, '')}"`);
    const stream = fs.createReadStream(prep.filePath);
    stream.on('close', () => {
      if (prep.isTemp && fs.existsSync(prep.filePath)) {
        fs.unlinkSync(prep.filePath);
      }
    });
    stream.pipe(res);
  }

  @ApiBearerAuth('JWT-auth')
  @Roles('ADM')
  @Post('history/:id/restore')
  @ApiOperation({ summary: 'Restore encrypted backup to test DB or production DB (requires explicit confirmation)' })
  restoreBackup(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: RestoreBackupDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.backupService.restoreBackup(id, dto, user);
  }

  @ApiBearerAuth('JWT-auth')
  @Roles('ADM')
  @Get('monitoring')
  @ApiOperation({ summary: 'Get live VPS CPU/RAM/disk, PostgreSQL health, TLS expiry, and backup status' })
  getMonitoring() {
    return this.backupService.getMonitoringStatus();
  }

  @ApiBearerAuth('JWT-auth')
  @Roles('ADM')
  @Post('alerts/test')
  @ApiOperation({ summary: 'Send a test SMTP alert email to configured recipients' })
  sendTestAlert(@CurrentUser() user: AuthenticatedUser) {
    return this.backupService.sendTestEmail(user);
  }
}
