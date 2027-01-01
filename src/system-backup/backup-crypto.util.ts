import * as crypto from 'crypto';
import * as fs from 'fs';
import { pipeline } from 'stream/promises';

export const BACKUP_MAGIC = Buffer.from('BNFCMSBK1', 'ascii'); // 9 bytes
export const BACKUP_FORMAT_VERSION = 0x01; // 1 byte
export const IV_LENGTH = 12; // 96-bit GCM nonce
export const AUTH_TAG_LENGTH = 16; // 128-bit GCM auth tag
export const HEADER_LENGTH = BACKUP_MAGIC.length + 1 + IV_LENGTH; // 22 bytes

export function parseEncryptionKey(raw: string | undefined, label: string): Buffer {
  if (!raw || !raw.trim()) {
    throw new Error(`${label} is not configured.`);
  }
  const trimmed = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  const decoded = Buffer.from(trimmed, 'base64');
  if (decoded.length !== 32) {
    throw new Error(`${label} must decode to exactly 32 bytes (256-bit base64 or 64 hex chars).`);
  }
  return decoded;
}

export async function computeFileSha256(filePath: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  const stream = fs.createReadStream(filePath);
  for await (const chunk of stream) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

/**
 * Streaming AES-256-GCM file encryption.
 * Binary format: [9B magic "BNFCMSBK1"][1B version=0x01][12B IV][ciphertext...][16B GCM tag]
 * Constant low memory footprint suitable for 2 vCPU / 8 GB VPS.
 */
export async function encryptFileAes256Gcm(
  srcPath: string,
  dstPath: string,
  key: Buffer,
): Promise<{ sizeBytes: number; sha256: string }> {
  if (key.length !== 32) {
    throw new Error('AES-256-GCM encryption key must be 32 bytes.');
  }
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const tempPath = `${dstPath}.part`;

  const hash = crypto.createHash('sha256');
  const out = fs.createWriteStream(tempPath, { mode: 0o600 });

  const header = Buffer.concat([BACKUP_MAGIC, Buffer.from([BACKUP_FORMAT_VERSION]), iv]);
  hash.update(header);
  out.write(header);

  try {
    const src = fs.createReadStream(srcPath);
    for await (const chunk of src) {
      const enc = cipher.update(chunk as Buffer);
      if (enc.length > 0) {
        hash.update(enc);
        if (!out.write(enc)) {
          await new Promise<void>((resolve) => out.once('drain', resolve));
        }
      }
    }
    const finalChunk = cipher.final();
    if (finalChunk.length > 0) {
      hash.update(finalChunk);
      out.write(finalChunk);
    }
    const authTag = cipher.getAuthTag();
    hash.update(authTag);
    out.write(authTag);

    await new Promise<void>((resolve, reject) => {
      out.end((err?: Error | null) => (err ? reject(err) : resolve()));
    });

    fs.renameSync(tempPath, dstPath);
    const stat = fs.statSync(dstPath);
    return { sizeBytes: stat.size, sha256: hash.digest('hex') };
  } catch (err) {
    out.destroy();
    if (fs.existsSync(tempPath)) {
      fs.unlinkSync(tempPath);
    }
    throw err;
  }
}

/**
 * Streaming AES-256-GCM file decryption with strict header and auth-tag verification.
 * Removes dstPath immediately if integrity or authentication fails.
 */
export async function decryptFileAes256Gcm(
  srcPath: string,
  dstPath: string,
  key: Buffer,
): Promise<void> {
  if (key.length !== 32) {
    throw new Error('AES-256-GCM decryption key must be 32 bytes.');
  }
  const stat = fs.statSync(srcPath);
  if (stat.size < HEADER_LENGTH + AUTH_TAG_LENGTH) {
    throw new Error('Encrypted backup file is truncated or invalid.');
  }

  const fd = fs.openSync(srcPath, 'r');
  let header: Buffer;
  let authTag: Buffer;
  try {
    header = Buffer.alloc(HEADER_LENGTH);
    fs.readSync(fd, header, 0, HEADER_LENGTH, 0);
    authTag = Buffer.alloc(AUTH_TAG_LENGTH);
    fs.readSync(fd, authTag, 0, AUTH_TAG_LENGTH, stat.size - AUTH_TAG_LENGTH);
  } finally {
    fs.closeSync(fd);
  }

  const magic = header.subarray(0, BACKUP_MAGIC.length);
  const version = header[BACKUP_MAGIC.length];
  if (!magic.equals(BACKUP_MAGIC) || version !== BACKUP_FORMAT_VERSION) {
    throw new Error('Invalid encrypted backup format header or unsupported version.');
  }
  const iv = header.subarray(BACKUP_MAGIC.length + 1, HEADER_LENGTH);

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);

  const tempPath = `${dstPath}.part`;
  const cipherEnd = stat.size - AUTH_TAG_LENGTH - 1;
  try {
    if (cipherEnd < HEADER_LENGTH) {
      // Empty plaintext payload edge case
      const finalChunk = decipher.final();
      fs.writeFileSync(tempPath, finalChunk, { mode: 0o600 });
    } else {
      const readStream = fs.createReadStream(srcPath, {
        start: HEADER_LENGTH,
        end: cipherEnd,
      });
      const writeStream = fs.createWriteStream(tempPath, { mode: 0o600 });
      await pipeline(readStream, decipher, writeStream);
    }
    fs.renameSync(tempPath, dstPath);
  } catch (err) {
    if (fs.existsSync(tempPath)) {
      fs.unlinkSync(tempPath);
    }
    if (fs.existsSync(dstPath)) {
      fs.unlinkSync(dstPath);
    }
    throw new Error(
      `Backup decryption or authentication failed (wrong key or tampered file): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Encrypts short secret strings (e.g., OAuth refresh tokens) at rest in PostgreSQL.
 * Format: v1:<iv_base64>:<tag_base64>:<ciphertext_base64>
 */
export function encryptSecretToken(plainText: string, key: Buffer): string {
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${ct.toString('base64')}`;
}

export function decryptSecretToken(encoded: string, key: Buffer): string {
  const parts = encoded.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Unsupported encrypted token format.');
  }
  const iv = Buffer.from(parts[1], 'base64');
  const tag = Buffer.from(parts[2], 'base64');
  const ct = Buffer.from(parts[3], 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

export interface OAuthStatePayload {
  provider: 'gdrive' | 'onedrive';
  userId: number;
  nonce: string;
  exp: number;
}

export function signOAuthState(payload: OAuthStatePayload, secret: string): string {
  const data = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  return `${data}.${sig}`;
}

export function verifyOAuthState(state: string, secret: string): OAuthStatePayload {
  const dot = state.indexOf('.');
  if (dot <= 0) {
    throw new Error('Malformed OAuth state parameter.');
  }
  const data = state.slice(0, dot);
  const sig = state.slice(dot + 1);
  const expected = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    throw new Error('Invalid OAuth state signature.');
  }
  const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8')) as OAuthStatePayload;
  if (!parsed || typeof parsed.exp !== 'number' || Date.now() > parsed.exp) {
    throw new Error('OAuth state has expired. Please try connecting again.');
  }
  if (parsed.provider !== 'gdrive' && parsed.provider !== 'onedrive') {
    throw new Error('Invalid OAuth provider in state.');
  }
  return parsed;
}
