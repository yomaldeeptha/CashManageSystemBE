-- Migration: System Backup Config, Cloud OAuth Connections (Encrypted Refresh Tokens) & Backup Run History

CREATE TABLE IF NOT EXISTS "system_backup_configs" (
  "id"                  INTEGER      NOT NULL DEFAULT 1,
  "enabled"             BOOLEAN      NOT NULL DEFAULT true,
  "scheduleTimeUtc"     VARCHAR(5)   NOT NULL DEFAULT '02:00',
  "displayTimezone"     VARCHAR(64)  NOT NULL DEFAULT 'Indian/Maldives',
  "retentionDays"       INTEGER      NOT NULL DEFAULT 30,
  "activeProvider"      VARCHAR(20)  NOT NULL DEFAULT 'none',
  "encryptionAlgorithm" VARCHAR(32)  NOT NULL DEFAULT 'AES-256-GCM',
  "notifyOnSuccess"     BOOLEAN      NOT NULL DEFAULT false,
  "notifyOnFailure"     BOOLEAN      NOT NULL DEFAULT true,
  "notifyEmailTo"       VARCHAR(500),
  "createUserId"        INTEGER,
  "updateUserId"        INTEGER,
  "createdAt"           TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"           TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "system_backup_configs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "system_backup_configs_singleton_chk" CHECK ("id" = 1),
  CONSTRAINT "system_backup_configs_retention_chk" CHECK ("retentionDays" >= 1 AND "retentionDays" <= 365),
  CONSTRAINT "system_backup_configs_provider_chk" CHECK ("activeProvider" IN ('none', 'gdrive', 'onedrive'))
);

CREATE TABLE IF NOT EXISTS "backup_cloud_connections" (
  "id"                    SERIAL       NOT NULL,
  "provider"              VARCHAR(20)  NOT NULL,
  "status"                VARCHAR(30)  NOT NULL DEFAULT 'disconnected',
  "accountEmail"          VARCHAR(255),
  "accountName"           VARCHAR(255),
  "folderId"              VARCHAR(255),
  "folderName"            VARCHAR(255),
  "encryptedRefreshToken" TEXT,
  "tokenScope"            TEXT,
  "lastError"             TEXT,
  "connectedAt"           TIMESTAMP(3),
  "lastVerifiedAt"        TIMESTAMP(3),
  "createUserId"          INTEGER,
  "updateUserId"          INTEGER,
  "createdAt"             TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"             TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "backup_cloud_connections_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "backup_cloud_connections_provider_chk" CHECK ("provider" IN ('gdrive', 'onedrive'))
);

CREATE UNIQUE INDEX IF NOT EXISTS "backup_cloud_connections_provider_key"
  ON "backup_cloud_connections"("provider");
CREATE INDEX IF NOT EXISTS "backup_cloud_connections_status_idx"
  ON "backup_cloud_connections"("status");

CREATE TABLE IF NOT EXISTS "backup_runs" (
  "id"                 SERIAL       NOT NULL,
  "filename"           VARCHAR(200) NOT NULL,
  "localPath"          VARCHAR(500),
  "triggerType"        VARCHAR(20)  NOT NULL DEFAULT 'scheduled',
  "provider"           VARCHAR(20)  NOT NULL DEFAULT 'local',
  "remoteFileId"       VARCHAR(255),
  "remoteFolder"       VARCHAR(255),
  "status"             VARCHAR(30)  NOT NULL DEFAULT 'running',
  "uploadStatus"       VARCHAR(30)  NOT NULL DEFAULT 'pending',
  "verificationStatus" VARCHAR(30)  NOT NULL DEFAULT 'pending',
  "sizeBytes"          BIGINT,
  "sha256Checksum"     VARCHAR(64),
  "tocLines"           INTEGER,
  "durationMs"         INTEGER,
  "errorMessage"       TEXT,
  "logOutput"          TEXT,
  "startedAt"          TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "completedAt"        TIMESTAMP(3),
  "verifiedAt"         TIMESTAMP(3),
  "deletedAt"          TIMESTAMP(3),
  "isProtected"        BOOLEAN      NOT NULL DEFAULT false,
  "createdById"        INTEGER,
  "createdAt"          TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"          TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "backup_runs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "backup_runs_createdById_fkey" FOREIGN KEY ("createdById")
    REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "backup_runs_filename_key"
  ON "backup_runs"("filename");
CREATE INDEX IF NOT EXISTS "backup_runs_status_startedAt_idx"
  ON "backup_runs"("status", "startedAt");
CREATE INDEX IF NOT EXISTS "backup_runs_provider_idx"
  ON "backup_runs"("provider");
CREATE INDEX IF NOT EXISTS "backup_runs_createdAt_idx"
  ON "backup_runs"("createdAt");

-- Seed default singleton backup configuration row (idempotent)
INSERT INTO "system_backup_configs" ("id", "enabled", "scheduleTimeUtc", "displayTimezone", "retentionDays", "activeProvider")
VALUES (1, true, '02:00', 'Indian/Maldives', 30, 'none')
ON CONFLICT ("id") DO NOTHING;
