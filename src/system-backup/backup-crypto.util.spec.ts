import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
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

describe('backup-crypto.util', () => {
  const key = crypto.randomBytes(32);
  const wrongKey = crypto.randomBytes(32);
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cms-bkp-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parses valid 32-byte base64 and 64-hex keys and rejects invalid lengths', () => {
    expect(parseEncryptionKey(key.toString('base64'), 'K')).toEqual(key);
    expect(parseEncryptionKey(key.toString('hex'), 'K')).toEqual(key);
    expect(() => parseEncryptionKey('', 'K')).toThrow();
    expect(() => parseEncryptionKey('too-short', 'K')).toThrow();
  });

  it('encrypts, checksums, and decrypts a binary file cleanly with AES-256-GCM', async () => {
    const src = path.join(tmpDir, 'sample.dump');
    const enc = path.join(tmpDir, 'sample.dump.enc');
    const dec = path.join(tmpDir, 'sample.restored.dump');
    const original = crypto.randomBytes(256 * 1024 + 37);
    fs.writeFileSync(src, original);

    const { sizeBytes, sha256 } = await encryptFileAes256Gcm(src, enc, key);
    expect(sizeBytes).toBe(fs.statSync(enc).size);
    expect(sizeBytes).toBeGreaterThan(original.length);
    expect(await computeFileSha256(enc)).toBe(sha256);

    await decryptFileAes256Gcm(enc, dec, key);
    expect(fs.readFileSync(dec)).toEqual(original);
  });

  it('rejects decryption with the wrong key and leaves no plaintext output file', async () => {
    const src = path.join(tmpDir, 'secret.dump');
    const enc = path.join(tmpDir, 'secret.dump.enc');
    const dec = path.join(tmpDir, 'secret.out');
    fs.writeFileSync(src, Buffer.from('top-secret-financial-ledger'));

    await encryptFileAes256Gcm(src, enc, key);
    await expect(decryptFileAes256Gcm(enc, dec, wrongKey)).rejects.toThrow();
    expect(fs.existsSync(dec)).toBe(false);
  });

  it('detects tampered ciphertext bytes immediately via GCM auth tag', async () => {
    const src = path.join(tmpDir, 'ledger.dump');
    const enc = path.join(tmpDir, 'ledger.dump.enc');
    const dec = path.join(tmpDir, 'ledger.out');
    fs.writeFileSync(src, Buffer.from('journal-entry-1000.00'));

    await encryptFileAes256Gcm(src, enc, key);
    const buf = fs.readFileSync(enc);
    buf[30] ^= 0xff; // Flip one bit in ciphertext
    fs.writeFileSync(enc, buf);

    await expect(decryptFileAes256Gcm(enc, dec, key)).rejects.toThrow();
    expect(fs.existsSync(dec)).toBe(false);
  });

  it('encrypts and decrypts OAuth refresh tokens at rest and detects tampering', () => {
    const token = '1//0gFakeRefreshTokenForUnitTestingOnly';
    const enc = encryptSecretToken(token, key);
    expect(enc.startsWith('v1:')).toBe(true);
    expect(enc).not.toContain(token);
    expect(decryptSecretToken(enc, key)).toBe(token);
    expect(() => decryptSecretToken(enc, wrongKey)).toThrow();
  });

  it('signs, verifies, and rejects tampered or expired OAuth state tokens', () => {
    const secret = 'hmac-secret-test-key';
    const valid = signOAuthState(
      { provider: 'gdrive', userId: 7, nonce: 'abc', exp: Date.now() + 60_000 },
      secret,
    );
    expect(verifyOAuthState(valid, secret).userId).toBe(7);

    const expired = signOAuthState(
      { provider: 'onedrive', userId: 7, nonce: 'abc', exp: Date.now() - 1000 },
      secret,
    );
    expect(() => verifyOAuthState(expired, secret)).toThrow(/expired/i);

    const tampered = `${valid.slice(0, -1)}${valid.endsWith('A') ? 'B' : 'A'}`;
    expect(() => verifyOAuthState(tampered, secret)).toThrow(/signature/i);
  });
});
