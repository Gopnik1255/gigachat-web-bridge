import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import { loadApiKey, loadExternalApiKey } from './server-config.mjs';

const DEFAULT_ID = 'default';

function digest(token) {
  return createHash('sha256').update(token).digest('hex');
}

function makeKey() {
  return `sk-gigachat-${randomBytes(32).toString('hex')}`;
}

export async function openApiKeys(directory, env = process.env) {
  const external = await loadExternalApiKey(env);
  const externalDigest = external && Buffer.from(digest(external), 'hex');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, 'api-keys.sqlite');
  const file = await open(path, 'a', 0o600);
  await file.close();
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS api_keys (
        id TEXT PRIMARY KEY NOT NULL CHECK (id = 'default' OR (length(id) = 32 AND id NOT GLOB '*[^0-9a-f]*')),
        name TEXT NOT NULL,
        digest TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        rotated_at TEXT,
        revoked_at TEXT
      );
    `);
    if (!external && !db.prepare('SELECT id FROM api_keys WHERE id = ?').get(DEFAULT_ID)) {
      const key = await loadApiKey(directory, {});
      db.prepare('INSERT INTO api_keys (id, name, digest, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING')
        .run(DEFAULT_ID, 'Исходный ключ', digest(key), new Date().toISOString());
    }

    const find = db.prepare('SELECT id FROM api_keys WHERE digest = ? AND revoked_at IS NULL');
    const insert = db.prepare('INSERT INTO api_keys (id, name, digest, created_at) VALUES (?, ?, ?, ?)');
    const list = db.prepare('SELECT id, name, created_at, rotated_at, revoked_at FROM api_keys ORDER BY created_at, id');
    const rotate = db.prepare('UPDATE api_keys SET digest = ?, rotated_at = ? WHERE id = ? AND revoked_at IS NULL');
    const revoke = db.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL');

    return {
      hasExternalKey: Boolean(external),

      authenticate(candidates) {
        for (const key of candidates) {
          if (!key || key.length > 512) continue;
          const hash = digest(key);
          if (externalDigest && timingSafeEqual(Buffer.from(hash, 'hex'), externalDigest)) return {};
          const match = find.get(hash);
          if (!match) continue;
          if (match.id !== DEFAULT_ID) return { namespace: match.id };
          if (!external) return {};
        }
      },

      create(label) {
        const name = label.trim() || 'Клиент';
        if (name.length > 80 || /[\p{Cc}\p{Cf}]/u.test(name)) {
          throw new Error('Имя ключа должно быть не длиннее 80 символов и без управляющих символов.');
        }
        const id = randomUUID().replaceAll('-', '');
        const key = makeKey();
        insert.run(id, name, digest(key), new Date().toISOString());
        return { id, key };
      },

      list() {
        return list.all().map(row => ({
          id: row.id,
          name: row.name,
          status: row.revoked_at ? 'revoked' : row.id === DEFAULT_ID && external ? 'inactive' : 'active',
          created_at: row.created_at,
          rotated_at: row.rotated_at,
          revoked_at: row.revoked_at,
        }));
      },

      rotate(id) {
        if (external && id === DEFAULT_ID) throw new Error('Исходный ключ не используется, пока задан ключ из окружения.');
        const key = makeKey();
        const result = rotate.run(digest(key), new Date().toISOString(), id);
        if (!result.changes) throw new Error('Ключ не найден или уже отозван.');
        return { id, key };
      },

      revoke(id) {
        if (!revoke.run(new Date().toISOString(), id).changes) throw new Error('Ключ не найден или уже отозван.');
      },

      close() {
        db.close();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
