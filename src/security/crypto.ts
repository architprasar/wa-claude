import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const VERSION = 1;
const IV_LEN = 12;
const TAG_LEN = 16;

/** Returns the master secret, generating `master.key` (mode 0600) on first use. */
export function loadMasterSecret(dataDir: string, override?: string): Buffer {
  if (override) return Buffer.from(override, 'utf8');
  const path = join(dataDir, 'master.key');
  if (!existsSync(path)) {
    try {
      writeFileSync(path, randomBytes(32).toString('base64'), { mode: 0o600, flag: 'wx' });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
  chmodSync(path, 0o600);
  const secret = Buffer.from(readFileSync(path, 'utf8').trim(), 'base64');
  if (secret.length < 32) throw new Error(`Master key file is truncated: ${path}`);
  return secret;
}

export function deriveKey(master: Buffer, purpose: 'config' | 'wa-auth' | 'media'): Buffer {
  return Buffer.from(hkdfSync('sha256', master, 'wa-claude', purpose, 32));
}

/** AES-256-GCM. `aad` binds a ciphertext to the record it belongs to. */
export function encrypt(plain: Buffer, key: Buffer, aad = ''): Buffer {
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad));
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([Buffer.from([VERSION]), iv, cipher.getAuthTag(), body]);
}

export function decrypt(blob: Buffer, key: Buffer, aad = ''): Buffer {
  if (blob[0] !== VERSION || blob.length < 1 + IV_LEN + TAG_LEN) throw new Error('Unrecognised ciphertext');
  const iv = blob.subarray(1, 1 + IV_LEN);
  const tag = blob.subarray(1 + IV_LEN, 1 + IV_LEN + TAG_LEN);
  const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_LEN });
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(blob.subarray(1 + IV_LEN + TAG_LEN)), decipher.final()]);
}

export const encryptString = (s: string, key: Buffer): string => encrypt(Buffer.from(s, 'utf8'), key).toString('base64');
export const decryptString = (s: string, key: Buffer): string => decrypt(Buffer.from(s, 'base64'), key).toString('utf8');
export const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');
