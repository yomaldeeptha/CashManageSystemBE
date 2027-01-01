export type CloudProviderId = 'gdrive' | 'onedrive';

export interface CloudOAuthTokenResult {
  accessToken: string;
  refreshToken?: string;
  scope?: string;
  accountEmail?: string;
  accountName?: string;
}

export interface CloudUploadResult {
  remoteFileId: string;
  folderId: string;
  folderName: string;
  remoteSizeBytes: number;
  remoteChecksum?: string | null;
}

export interface CloudVerifyResult {
  exists: boolean;
  sizeBytes?: number;
  checksum?: string | null;
}

export class CloudAuthExpiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CloudAuthExpiredError';
  }
}

export interface CloudStorageProvider {
  readonly provider: CloudProviderId;
  isConfigured(): boolean;
  buildAuthUrl(state: string): string;
  exchangeCode(code: string): Promise<CloudOAuthTokenResult>;
  refreshAccessToken(refreshToken: string): Promise<string>;
  ensureFolder(accessToken: string, folderName: string, existingFolderId?: string | null): Promise<{ folderId: string; folderName: string }>;
  uploadEncryptedFile(
    accessToken: string,
    localPath: string,
    filename: string,
    folderId: string,
    folderName: string,
  ): Promise<CloudUploadResult>;
  verifyRemoteFile(accessToken: string, remoteFileId: string): Promise<CloudVerifyResult>;
  downloadRemoteFile(accessToken: string, remoteFileId: string, dstPath: string): Promise<void>;
  deleteRemoteFile(accessToken: string, remoteFileId: string): Promise<void>;
}
