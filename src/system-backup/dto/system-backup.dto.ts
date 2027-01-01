import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class UpdateBackupConfigDto {
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  @IsString()
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/, {
    message: 'scheduleTimeUtc must be in HH:mm 24-hour UTC format (e.g. 02:00).',
  })
  scheduleTimeUtc?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  displayTimezone?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  retentionDays?: number;

  @IsOptional()
  @IsIn(['none', 'gdrive', 'onedrive'])
  activeProvider?: 'none' | 'gdrive' | 'onedrive';

  @IsOptional()
  @IsBoolean()
  notifyOnSuccess?: boolean;

  @IsOptional()
  @IsBoolean()
  notifyOnFailure?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notifyEmailTo?: string;
}

export class UpdateCloudFolderDto {
  @IsString()
  @MaxLength(150)
  @Matches(/^[A-Za-z0-9 _\-().]+$/, {
    message: 'Folder name may only contain letters, numbers, spaces, hyphens, underscores, and parentheses.',
  })
  folderName!: string;
}

export class RestoreBackupDto {
  @IsIn(['test', 'production'])
  targetMode!: 'test' | 'production';

  @IsString()
  confirmationText!: string;
}

export class BackupHistoryQueryDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}
