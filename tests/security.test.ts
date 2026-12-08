import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { initAuthCreds } from 'baileys';
import { describe, expect, it } from 'vitest';
import { loadConfig, writeStoredConfig } from '../src/config/config.js';
import { createLogger } from '../src/logger.js';
import { decrypt, deriveKey, encrypt, loadMasterSecret } from '../src/security/crypto.js';
import { clean, cleanLine, filterLinks, truncate } from '../src/security/sanitize.js';
import { clearSession, encryptedAuthState, hasSession } from '../src/whatsapp/auth-state.js';
import { downloadMedia } from '../src/whatsapp/baileys.js';
import { makeApp, tempDir } from './helpers.js';

describe('encryption', () => {
  it('round-trips and rejects tampering, wrong keys and moved records', () => {
    const secret = loadMasterSecret(tempDir());
    const key = deriveKey(secret, 'wa-auth');
    const blob = encrypt(Buffer.from('hello'), key, 'record-a');
    expect(decrypt(blob, key, 'record-a').toString()).toBe('hello');
    expect(() => decrypt(blob, key, 'record-b')).toThrow();
    expect(() => decrypt(blob, deriveKey(secret, 'config'), 'record-a')).toThrow();
    const bad = Buffer.from(blob);
    bad[bad.length - 1]! ^= 1;
    expect(() => decrypt(bad, key, 'record-a')).toThrow();
  });

  it('stores WhatsApp credentials only in encrypted form and restores them', async () => {
    const app = makeApp();
    const first = encryptedAuthState(app.db, app.config.masterSecret);
    expect(hasSession(app.db, app.config.masterSecret)).toBe(false);
    first.state.creds.me = { id: '15551234567:3@s.whatsapp.net' };
    await first.saveCreds();
    await first.state.keys.set({ 'pre-key': { '1': initAuthCreds().noiseKey } });

    app.db.$client.pragma('wal_checkpoint(TRUNCATE)');
    const raw = readFileSync(app.config.databasePath).toString('latin1');
    expect(raw).not.toContain('15551234567');
    expect(raw).not.toContain('noiseKey');

    const second = encryptedAuthState(app.db, app.config.masterSecret);
    expect(second.state.creds.me?.id).toContain('15551234567');
    expect(Buffer.from(second.state.creds.noiseKey.private)).toEqual(Buffer.from(first.state.creds.noiseKey.private));
    expect((await second.state.keys.get('pre-key', ['1', '2']))['1']).toBeDefined();
    expect(() => encryptedAuthState(app.db, Buffer.alloc(32, 7))).toThrow(/cannot be decrypted/);
    clearSession(app.db);
    expect(hasSession(app.db, app.config.masterSecret)).toBe(false);
  });

  it('stores an API key encrypted; the environment overrides it', () => {
    const dir = tempDir();
    writeStoredConfig(loadConfig({ WA_DATA_DIR: dir }), { apiKey: 'sk-ant-test-abcdefgh12345678' });
    expect(readFileSync(join(dir, 'config.json'), 'utf8')).not.toContain('sk-ant');
    expect(statSync(join(dir, 'config.json')).mode & 0o077).toBe(0);
    expect(loadConfig({ WA_DATA_DIR: dir })).toMatchObject({ apiKey: 'sk-ant-test-abcdefgh12345678', apiKeySource: 'encrypted config' });
    expect(loadConfig({ WA_DATA_DIR: dir, ANTHROPIC_API_KEY: 'from-env' }).apiKey).toBe('from-env');
  });
});

describe('configuration', () => {
  it('applies defaults for empty values and reports invalid ones', () => {
    const dir = tempDir();
    expect(loadConfig({ WA_DATA_DIR: dir, ANTHROPIC_MODEL: '', MAX_CONTEXT_MESSAGES: '' })).toMatchObject({
      model: 'claude-opus-5-5',
      maxContextMessages: 200,
      defaultHistoryLimit: 100,
    });
    expect(() => loadConfig({ WA_DATA_DIR: dir, MAX_CONTEXT_MESSAGES: 'lots' })).toThrow(/MAX_CONTEXT_MESSAGES/);
    expect(() => loadConfig({ WA_DATA_DIR: dir, DATABASE_URL: 'postgres://x/y' })).toThrow(/local SQLite/);
  });
});

describe('hostile text', () => {
  it('removes terminal escape sequences and direction overrides', () => {
    expect(clean('a\x1b[31mred\x1b[0m b\x1b]52;c;ZXZpbA==\x07 c\x1b]8;;http://evil\x1b\\link\x1b]8;;\x1b\\')).toBe('ared b clink');
    expect(clean('x\u202Egnp.exe\rover')).toBe('xgnp.exe\nover');
    expect(cleanLine('two\nlines\tname')).toBe('two lines name');
    expect(truncate('ab😀cd', 4)).toBe('ab\u2026');
  });

  it('neutralises risky links', () => {
    expect(filterLinks('go https://example.com/ok now', true)).toBe('go https://example.com/ok now');
    for (const bad of ['http://xn--pple-43d.com', 'https://bank.com@evil.io/x', 'http://192.168.0.1/admin', 'javascript:alert(1)', 'file:///etc/passwd']) {
      expect(filterLinks(`x ${bad}`, true), bad).toMatch(/suspicious link removed/);
    }
    expect(filterLinks('data: see the sheet', true)).toBe('data: see the sheet');
  });

  it('refuses media descriptors that point off WhatsApp', async () => {
    await expect(downloadMedia({ kind: 'image', mediaKey: 'a2V5', directPath: '@evil.com/x' })).rejects.toThrow(/unexpected media location/);
  });
});

describe('logging', () => {
  it('redacts secrets and message bodies', () => {
    const path = join(tempDir(), 'app.log');
    const logger = createLogger(path, 'info');
    logger.info({ apiKey: 'sk-ant-api03-SECRETSECRET', event: { text: 'private words' } }, 'key sk-ant-api03-SECRETSECRET');
    const written = readFileSync(path, 'utf8');
    expect(written).not.toContain('SECRETSECRET');
    expect(written).not.toContain('private words');
  });

  it('keeps message bodies out of the audit trail', () => {
    const app = makeApp();
    app.audit.record({ actor: 'system', action: 'x', detail: { note: 'sk-ant-api03-SECRETSECRET' } });
    expect(JSON.stringify(app.audit.recent())).not.toContain('SECRETSECRET');
  });
});
