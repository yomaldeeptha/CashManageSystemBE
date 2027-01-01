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

const GRAPH_BASE = 'https://graph.microsoft.com/v1.0';
const ONEDRIVE_SCOPES = 'offline_access User.Read Files.ReadWrite';
// Graph upload session chunk size must be a multiple of 320 KiB (3.2 MiB here)
const UPLOAD_CHUNK_SIZE = 320 * 1024 * 10;

@Injectable()
export class OneDriveProvider implements CloudStorageProvider {
  readonly provider = 'onedrive' as const;

  constructor(private readonly configService: ConfigService) {}

  private get clientId(): string {
    return (this.configService.get<string>('MICROSOFT_OAUTH_CLIENT_ID') || '').trim();
  }

  private get clientSecret(): string {
    return (this.configService.get<string>('MICROSOFT_OAUTH_CLIENT_SECRET') || '').trim();
  }

  private get tenantId(): string {
    return (this.configService.get<string>('MICROSOFT_OAUTH_TENANT_ID') || 'common').trim();
  }

  private get redirectUri(): string {
    const explicit = (this.configService.get<string>('MICROSOFT_OAUTH_REDIRECT_URI') || '').trim();
    if (explicit) return explicit;
    const base = (this.configService.get<string>('PUBLIC_API_BASE_URL') || '').replace(/\/+$/, '');
    return base ? `${base}/system-backup/oauth/onedrive/callback` : '';
  }

  private get authBase(): string {
    return `https://login.microsoftonline.com/${encodeURIComponent(this.tenantId)}/oauth2/v2.0`;
  }

  isConfigured(): boolean {
    return Boolean(this.clientId && this.clientSecret && this.redirectUri);
  }

  buildAuthUrl(state: string): string {
    if (!this.isConfigured()) {
      throw new Error('Microsoft OneDrive OAuth credentials are not configured on the server.');
    }
    const params = new URLSearchParams({
      client_id: this.clientId,
      redirect_uri: this.redirectUri,
      response_type: 'code',
      response_mode: 'query',
      scope: ONEDRIVE_SCOPES,
      prompt: 'consent',
      state,
    });
    return `${this.authBase}/authorize?${params.toString()}`;
  }

  async exchangeCode(code: string): Promise<CloudOAuthTokenResult> {
    const body = new URLSearchParams({
      client_id: this.clientId,
      client_secret: this.clientSecret,
      redirect_uri: this.redirectUri,
      grant_type: 'authorization_code',
      code,
      scope: ONEDRIVE_SCOPES,
    });
    const res = await fetch(`${this.authBase}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || !data.access_token) {
      throw new Error(`Microsoft OAuth token exchange failed: ${String(data.error_description || data.error || res.status)}`);
    }

    const accessToken = String(data.access_token);
    let accountEmail: string | undefined;
    let accountName: string | undefined;
    try {
      const meRes = await fetch(`${GRAPH_BASE}/me?$select=displayName,mail,userPrincipalName`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (meRes.ok) {
        const me = (await meRes.json()) as Record<string, unknown>;
        accountEmail =
          (typeof me.mail === 'string' && me.mail) ||
          (typeof me.userPrincipalName === 'string' && me.userPrincipalName) ||
          undefined;
        accountName = typeof me.displayName === 'string' ? me.displayName : undefined;
      }
    } catch {
      // Non-fatal profile fetch
    }

    return {
      accessToken,
      refreshToken: typeof data.refresh_token === 'string' ? data.refresh_token : undefined,
      scope: typeof data.scope === 'string' ? data.scope : ONEDRIVE_SCOPES,
      accountEmail,
      accountName,
    };
  }

  async refreshAccessToken(refreshToken: string): Promise<string> {
    const body = new URLSearchParams({
      client_id: this.clientId,
      client_secret: this.clientSecret,
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      scope: ONEDRIVE_SCOPES,
    });
    const res = await fetch(`${this.authBase}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || !data.access_token) {
      const errCode = String(data.error || '');
      if (errCode === 'invalid_grant' || res.status === 401 || res.status === 403) {
        throw new CloudAuthExpiredError('OneDrive authorization has expired or been revoked. Please reconnect.');
      }
      throw new Error(`OneDrive token refresh failed: ${String(data.error_description || errCode || res.status)}`);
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
      const check = await fetch(`${GRAPH_BASE}/me/drive/items/${encodeURIComponent(existingFolderId)}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (check.ok) {
        const meta = (await check.json()) as Record<string, unknown>;
        if (meta.id && meta.folder) {
          return { folderId: String(meta.id), folderName: String(meta.name || cleanName) };
        }
      }
    }

    const byPath = await fetch(`${GRAPH_BASE}/me/drive/root:/${encodeURIComponent(cleanName)}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (byPath.ok) {
      const meta = (await byPath.json()) as Record<string, unknown>;
      if (meta.id) {
        return { folderId: String(meta.id), folderName: String(meta.name || cleanName) };
      }
    }

    const createRes = await fetch(`${GRAPH_BASE}/me/drive/root/children`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: cleanName,
        folder: {},
        '@microsoft.graph.conflictBehavior': 'rename',
      }),
    });
    const created = (await createRes.json().catch(() => ({}))) as Record<string, unknown>;
    if (!createRes.ok || !created.id) {
      throw new Error(`Failed to create OneDrive backup folder (${createRes.status}).`);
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
    if (stat.size <= 4 * 1024 * 1024) {
      const content = fs.readFileSync(localPath);
      const res = await fetch(
        `${GRAPH_BASE}/me/drive/items/${encodeURIComponent(folderId)}:/${encodeURIComponent(filename)}:/content`,
        {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/octet-stream',
          },
          body: content,
        },
      );
      const item = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (res.status === 401) throw new CloudAuthExpiredError('OneDrive authorization expired.');
      if (!res.ok || !item.id) {
        throw new Error(`OneDrive upload failed (${res.status}).`);
      }
      const hashes = (item.file as { hashes?: { sha256Hash?: string } } | undefined)?.hashes;
      return {
        remoteFileId: String(item.id),
        folderId,
        folderName,
        remoteSizeBytes: Number(item.size ?? stat.size),
        remoteChecksum: hashes?.sha256Hash ? hashes.sha256Hash.toLowerCase() : null,
      };
    }

    // Resumable chunked upload session for files > 4 MiB
    const sessionRes = await fetch(
      `${GRAPH_BASE}/me/drive/items/${encodeURIComponent(folderId)}:/${encodeURIComponent(filename)}:/createUploadSession`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          item: {
            '@microsoft.graph.conflictBehavior': 'fail',
            name: filename,
          },
        }),
      },
    );
    const sessionData = (await sessionRes.json().catch(() => ({}))) as Record<string, unknown>;
    const uploadUrl = typeof sessionData.uploadUrl === 'string' ? sessionData.uploadUrl : '';
    if (!sessionRes.ok || !uploadUrl) {
      if (sessionRes.status === 401) throw new CloudAuthExpiredError('OneDrive authorization expired.');
      throw new Error(`Failed to create OneDrive upload session (${sessionRes.status}).`);
    }

    const fd = fs.openSync(localPath, 'r');
    let finalItem: Record<string, unknown> = {};
    try {
      let offset = 0;
      const buffer = Buffer.allocUnsafe(UPLOAD_CHUNK_SIZE);
      while (offset < stat.size) {
        const bytesToRead = Math.min(UPLOAD_CHUNK_SIZE, stat.size - offset);
        const bytesRead = fs.readSync(fd, buffer, 0, bytesToRead, offset);
        const chunk = buffer.subarray(0, bytesRead);
        const endByte = offset + bytesRead - 1;
        const putRes = await fetch(uploadUrl, {
          method: 'PUT',
          headers: {
            'Content-Length': String(bytesRead),
            'Content-Range': `bytes ${offset}-${endByte}/${stat.size}`,
          },
          body: chunk,
        });
        const bodyJson = (await putRes.json().catch(() => ({}))) as Record<string, unknown>;
        if (!putRes.ok && putRes.status !== 202) {
          throw new Error(`OneDrive chunk upload failed at byte ${offset} (${putRes.status}).`);
        }
        if (bodyJson.id) {
          finalItem = bodyJson;
        }
        offset += bytesRead;
      }
    } finally {
      fs.closeSync(fd);
    }

    if (!finalItem.id) {
      throw new Error('OneDrive upload session completed without returning file ID.');
    }
    const hashes = (finalItem.file as { hashes?: { sha256Hash?: string } } | undefined)?.hashes;
    return {
      remoteFileId: String(finalItem.id),
      folderId,
      folderName,
      remoteSizeBytes: Number(finalItem.size ?? stat.size),
      remoteChecksum: hashes?.sha256Hash ? hashes.sha256Hash.toLowerCase() : null,
    };
  }

  async verifyRemoteFile(accessToken: string, remoteFileId: string): Promise<CloudVerifyResult> {
    const res = await fetch(
      `${GRAPH_BASE}/me/drive/items/${encodeURIComponent(remoteFileId)}?$select=id,size,file`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
    );
    if (res.status === 404) return { exists: false };
    if (res.status === 401) throw new CloudAuthExpiredError('OneDrive authorization expired.');
    if (!res.ok) throw new Error(`OneDrive verification failed (${res.status}).`);
    const meta = (await res.json()) as Record<string, unknown>;
    const hashes = (meta.file as { hashes?: { sha256Hash?: string } } | undefined)?.hashes;
    return {
      exists: true,
      sizeBytes: meta.size !== undefined ? Number(meta.size) : undefined,
      checksum: hashes?.sha256Hash ? hashes.sha256Hash.toLowerCase() : null,
    };
  }

  async downloadRemoteFile(accessToken: string, remoteFileId: string, dstPath: string): Promise<void> {
    const res = await fetch(
      `${GRAPH_BASE}/me/drive/items/${encodeURIComponent(remoteFileId)}/content`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
    );
    if (res.status === 401) throw new CloudAuthExpiredError('OneDrive authorization expired.');
    if (!res.ok || !res.body) {
      throw new Error(`Failed to download backup from OneDrive (${res.status}).`);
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
    const res = await fetch(`${GRAPH_BASE}/me/drive/items/${encodeURIComponent(remoteFileId)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (res.status === 404) return;
    if (res.status === 401) throw new CloudAuthExpiredError('OneDrive authorization expired.');
    if (!res.ok) throw new Error(`Failed to delete expired OneDrive backup (${res.status}).`);
  }
}
