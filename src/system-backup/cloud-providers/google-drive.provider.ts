import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as fs from 'fs';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import {
  CloudAuthExpiredError,
  CloudOAuthTokenResult,
  CloudStorageProvider,
  CloudUploadResult,
  CloudVerifyResult,
} from './cloud-provider.types';

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_DRIVE_API = 'https://www.googleapis.com/drive/v3';
const GOOGLE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3';
const GOOGLE_USERINFO_URL = 'https://www.googleapis.com/oauth2/v3/userinfo';
// Least-privilege scope: access only files & folders created by this application
const GOOGLE_SCOPES = 'https://www.googleapis.com/auth/drive.file openid email profile';

@Injectable()
export class GoogleDriveProvider implements CloudStorageProvider {
  readonly provider = 'gdrive' as const;

  constructor(private readonly configService: ConfigService) {}

  private get clientId(): string {
    return (this.configService.get<string>('GOOGLE_OAUTH_CLIENT_ID') || '').trim();
  }

  private get clientSecret(): string {
    return (this.configService.get<string>('GOOGLE_OAUTH_CLIENT_SECRET') || '').trim();
  }

  private get redirectUri(): string {
    const explicit = (this.configService.get<string>('GOOGLE_OAUTH_REDIRECT_URI') || '').trim();
    if (explicit) return explicit;
    const base = (this.configService.get<string>('PUBLIC_API_BASE_URL') || '').replace(/\/+$/, '');
    return base ? `${base}/system-backup/oauth/gdrive/callback` : '';
  }

  isConfigured(): boolean {
    return Boolean(this.clientId && this.clientSecret && this.redirectUri);
  }

  buildAuthUrl(state: string): string {
    if (!this.isConfigured()) {
      throw new Error('Google Drive OAuth credentials are not configured on the server.');
    }
    const params = new URLSearchParams({
      client_id: this.clientId,
      redirect_uri: this.redirectUri,
      response_type: 'code',
      scope: GOOGLE_SCOPES,
      access_type: 'offline',
      prompt: 'consent',
      state,
    });
    return `${GOOGLE_AUTH_URL}?${params.toString()}`;
  }

  async exchangeCode(code: string): Promise<CloudOAuthTokenResult> {
    const body = new URLSearchParams({
      code,
      client_id: this.clientId,
      client_secret: this.clientSecret,
      redirect_uri: this.redirectUri,
      grant_type: 'authorization_code',
    });
    const res = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || !data.access_token) {
      throw new Error(`Google OAuth token exchange failed: ${String(data.error_description || data.error || res.status)}`);
    }

    const accessToken = String(data.access_token);
    let accountEmail: string | undefined;
    let accountName: string | undefined;
    try {
      const uiRes = await fetch(GOOGLE_USERINFO_URL, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (uiRes.ok) {
        const ui = (await uiRes.json()) as Record<string, unknown>;
        accountEmail = typeof ui.email === 'string' ? ui.email : undefined;
        accountName = typeof ui.name === 'string' ? ui.name : undefined;
      }
    } catch {
      // Non-fatal metadata fetch
    }

    return {
      accessToken,
      refreshToken: typeof data.refresh_token === 'string' ? data.refresh_token : undefined,
      scope: typeof data.scope === 'string' ? data.scope : GOOGLE_SCOPES,
      accountEmail,
      accountName,
    };
  }

  async refreshAccessToken(refreshToken: string): Promise<string> {
    const body = new URLSearchParams({
      refresh_token: refreshToken,
      client_id: this.clientId,
      client_secret: this.clientSecret,
      grant_type: 'refresh_token',
    });
    const res = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || !data.access_token) {
      const errCode = String(data.error || '');
      if (errCode === 'invalid_grant' || res.status === 401 || res.status === 403) {
        throw new CloudAuthExpiredError('Google Drive authorization has expired or been revoked. Please reconnect.');
      }
      throw new Error(`Google Drive token refresh failed: ${String(data.error_description || errCode || res.status)}`);
    }
    return String(data.access_token);
  }

  async ensureFolder(
    accessToken: string,
    folderName: string,
    existingFolderId?: string | null,
  ): Promise<{ folderId: string; folderName: string }> {
    const cleanName = folderName.trim() || 'BNF-CMS-Backups';
    if (existingFolderId) {
      const check = await fetch(
        `${GOOGLE_DRIVE_API}/files/${encodeURIComponent(existingFolderId)}?fields=id,name,trashed,mimeType`,
        { headers: { Authorization: `Bearer ${accessToken}` } },
      );
      if (check.ok) {
        const meta = (await check.json()) as Record<string, unknown>;
        if (!meta.trashed && meta.mimeType === 'application/vnd.google-apps.folder') {
          return { folderId: String(meta.id), folderName: String(meta.name || cleanName) };
        }
      }
    }

    const escaped = cleanName.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const q = encodeURIComponent(
      `mimeType = 'application/vnd.google-apps.folder' and name = '${escaped}' and trashed = false`,
    );
    const searchRes = await fetch(`${GOOGLE_DRIVE_API}/files?q=${q}&fields=files(id,name)&pageSize=5`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (searchRes.ok) {
      const found = (await searchRes.json()) as { files?: Array<{ id: string; name: string }> };
      if (found.files && found.files.length > 0) {
        return { folderId: found.files[0].id, folderName: found.files[0].name };
      }
    }

    const createRes = await fetch(`${GOOGLE_DRIVE_API}/files?fields=id,name`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: cleanName,
        mimeType: 'application/vnd.google-apps.folder',
      }),
    });
    const created = (await createRes.json().catch(() => ({}))) as Record<string, unknown>;
    if (!createRes.ok || !created.id) {
      throw new Error(`Failed to create Google Drive backup folder: ${createRes.status}`);
    }
    return { folderId: String(created.id), folderName: String(created.name || cleanName) };
  }

  async uploadEncryptedFile(
    accessToken: string,
    localPath: string,
    filename: string,
    folderId: string,
    folderName: string,
  ): Promise<CloudUploadResult> {
    const stat = fs.statSync(localPath);
    const initRes = await fetch(`${GOOGLE_UPLOAD_API}/files?uploadType=resumable&fields=id,name,size,sha256Checksum`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': 'application/octet-stream',
        'X-Upload-Content-Length': String(stat.size),
      },
      body: JSON.stringify({
        name: filename,
        parents: [folderId],
        description: 'BNF Connect CMS encrypted PostgreSQL backup (AES-256-GCM)',
      }),
    });
    const sessionUrl = initRes.headers.get('location');
    if (!initRes.ok || !sessionUrl) {
      if (initRes.status === 401) {
        throw new CloudAuthExpiredError('Google Drive session unauthorized.');
      }
      throw new Error(`Failed to initiate Google Drive resumable upload (${initRes.status}).`);
    }

    const nodeStream = fs.createReadStream(localPath);
    const uploadRes = await fetch(sessionUrl, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(stat.size),
      },
      body: nodeStream as unknown as BodyInit,
      duplex: 'half',
    } as RequestInit);
    const uploaded = (await uploadRes.json().catch(() => ({}))) as Record<string, unknown>;
    if (!uploadRes.ok || !uploaded.id) {
      throw new Error(`Google Drive upload failed (${uploadRes.status}).`);
    }

    return {
      remoteFileId: String(uploaded.id),
      folderId,
      folderName,
      remoteSizeBytes: Number(uploaded.size ?? stat.size),
      remoteChecksum: typeof uploaded.sha256Checksum === 'string' ? uploaded.sha256Checksum : null,
    };
  }

  async verifyRemoteFile(accessToken: string, remoteFileId: string): Promise<CloudVerifyResult> {
    const res = await fetch(
      `${GOOGLE_DRIVE_API}/files/${encodeURIComponent(remoteFileId)}?fields=id,size,trashed,sha256Checksum`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
    );
    if (res.status === 404) {
      return { exists: false };
    }
    if (res.status === 401) {
      throw new CloudAuthExpiredError('Google Drive authorization expired.');
    }
    if (!res.ok) {
      throw new Error(`Google Drive verification failed (${res.status}).`);
    }
    const meta = (await res.json()) as Record<string, unknown>;
    if (meta.trashed) return { exists: false };
    return {
      exists: true,
      sizeBytes: meta.size !== undefined ? Number(meta.size) : undefined,
      checksum: typeof meta.sha256Checksum === 'string' ? meta.sha256Checksum : null,
    };
  }

  async downloadRemoteFile(accessToken: string, remoteFileId: string, dstPath: string): Promise<void> {
    const res = await fetch(`${GOOGLE_DRIVE_API}/files/${encodeURIComponent(remoteFileId)}?alt=media`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (res.status === 401) {
      throw new CloudAuthExpiredError('Google Drive authorization expired.');
    }
    if (!res.ok || !res.body) {
      throw new Error(`Failed to download backup from Google Drive (${res.status}).`);
    }
    const tempPath = `${dstPath}.part`;
    try {
      await pipeline(Readable.fromWeb(res.body as never), fs.createWriteStream(tempPath, { mode: 0o600 }));
      fs.renameSync(tempPath, dstPath);
    } catch (err) {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
      throw err;
    }
  }

  async deleteRemoteFile(accessToken: string, remoteFileId: string): Promise<void> {
    const res = await fetch(`${GOOGLE_DRIVE_API}/files/${encodeURIComponent(remoteFileId)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (res.status === 404) return;
    if (res.status === 401) {
      throw new CloudAuthExpiredError('Google Drive authorization expired.');
    }
    if (!res.ok) {
      throw new Error(`Failed to delete expired Google Drive backup (${res.status}).`);
    }
  }
}
