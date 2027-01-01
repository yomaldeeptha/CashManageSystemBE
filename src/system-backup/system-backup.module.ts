import { Module } from '@nestjs/common';
import { GoogleDriveProvider } from './cloud-providers/google-drive.provider';
import { OneDriveProvider } from './cloud-providers/onedrive.provider';
import { EmailAlertService } from './email-alert.service';
import { SystemBackupController } from './system-backup.controller';
import { SystemBackupService } from './system-backup.service';

@Module({
  controllers: [SystemBackupController],
  providers: [
    GoogleDriveProvider,
    OneDriveProvider,
    EmailAlertService,
    SystemBackupService,
  ],
  exports: [SystemBackupService, EmailAlertService],
})
export class SystemBackupModule {}
