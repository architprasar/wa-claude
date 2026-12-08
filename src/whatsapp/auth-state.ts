import { BufferJSON, initAuthCreds, proto, type AuthenticationState } from 'baileys';
import { eq } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { waAuth } from '../db/schema.js';
import { UserError } from '../errors.js';
import { decrypt, deriveKey, encrypt } from '../security/crypto.js';

/** Baileys auth state where every record is AES-256-GCM encrypted in SQLite. */
export function encryptedAuthState(db: Db, masterSecret: Buffer): { state: AuthenticationState; saveCreds: () => Promise<void> } {
  const key = deriveKey(masterSecret, 'wa-auth');

  const read = (name: string): unknown => {
    const row = db.select().from(waAuth).where(eq(waAuth.key, name)).get();
    if (!row) return undefined;
    try {
      return JSON.parse(decrypt(row.value, key, name).toString('utf8'), BufferJSON.reviver);
    } catch {
      throw new UserError('WhatsApp credentials cannot be decrypted (was the master secret changed?). Run "wa disconnect --logout".');
    }
  };
  const write = (target: Pick<Db, 'insert'>, name: string, value: unknown): void => {
    const blob = encrypt(Buffer.from(JSON.stringify(value, BufferJSON.replacer)), key, name);
    target.insert(waAuth).values({ key: name, value: blob }).onConflictDoUpdate({ target: waAuth.key, set: { value: blob } }).run();
  };

  const creds = (read('creds') as AuthenticationState['creds'] | undefined) ?? initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const out: Record<string, unknown> = {};
          for (const id of ids) {
            let value = read(`${type}:${id}`);
            if (value && type === 'app-state-sync-key') value = proto.Message.AppStateSyncKeyData.fromObject(value);
            if (value) out[id] = value;
          }
          return out as never;
        },
        set: async (data) => {
          db.transaction((tx) => {
            for (const [type, entries] of Object.entries(data)) {
              for (const [id, value] of Object.entries(entries ?? {})) {
                const name = `${type}:${id}`;
                if (value) write(tx, name, value);
                else tx.delete(waAuth).where(eq(waAuth.key, name)).run();
              }
            }
          });
        },
      },
    },
    saveCreds: async () => write(db, 'creds', creds),
  };
}

export function hasSession(db: Db, masterSecret: Buffer): boolean {
  if (!db.select({ key: waAuth.key }).from(waAuth).where(eq(waAuth.key, 'creds')).get()) return false;
  const { creds } = encryptedAuthState(db, masterSecret).state;
  return !!creds.me?.id;
}

export function clearSession(db: Db): void {
  db.delete(waAuth).run();
}
