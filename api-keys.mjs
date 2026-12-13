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

function utcDay(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function secondsUntilUtcMidnight(now = new Date()) {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(1, Math.ceil((next - now.getTime()) / 1_000));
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
        revoked_at TEXT,
        requests INTEGER NOT NULL DEFAULT 0,
        daily_limit INTEGER NOT NULL DEFAULT 0,
        expires_at TEXT,
        last_used_at TEXT
      );
    `);
    // Совместимость с базами, созданными до появления квот.
    for (const column of [
      'requests INTEGER NOT NULL DEFAULT 0',
      'daily_limit INTEGER NOT NULL DEFAULT 0',
      'expires_at TEXT',
      'last_used_at TEXT',
    ]) {
      try { db.exec(`ALTER TABLE api_keys ADD COLUMN ${column}`); } catch {}
    }
    if (!external && !db.prepare('SELECT id FROM api_keys WHERE id = ?').get(DEFAULT_ID)) {
      const key = await loadApiKey(directory, {});
      db.prepare('INSERT INTO api_keys (id, name, digest, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING')
        .run(DEFAULT_ID, 'Исходный ключ', digest(key), new Date().toISOString());
    }

    const find = db.prepare('SELECT id, requests, daily_limit, expires_at, last_used_at FROM api_keys WHERE digest = ? AND revoked_at IS NULL');
    const insert = db.prepare('INSERT INTO api_keys (id, name, digest, created_at, daily_limit, expires_at) VALUES (?, ?, ?, ?, ?, ?)');
    const usageRow = db.prepare('SELECT requests, last_used_at FROM api_keys WHERE id = ?');
    const usageUpdate = db.prepare('UPDATE api_keys SET requests = ?, last_used_at = ? WHERE id = ?');
    const list = db.prepare('SELECT id, name, created_at, rotated_at, revoked_at, requests, daily_limit, expires_at, last_used_at FROM api_keys ORDER BY created_at, id');
    const rotate = db.prepare('UPDATE api_keys SET digest = ?, rotated_at = ? WHERE id = ? AND revoked_at IS NULL');
    const revoke = db.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL');

    const todayUsage = row => {
      if (!row.last_used_at) return 0;
      return utcDay(new Date(row.last_used_at)) === utcDay() ? row.requests ?? 0 : 0;
    };

    return {
      hasExternalKey: Boolean(external),

      authenticate(candidates) {
        for (const key of candidates) {
          if (!key || key.length > 512) continue;
          const hash = digest(key);
          if (externalDigest && timingSafeEqual(Buffer.from(hash, 'hex'), externalDigest)) return { id: null };
          const match = find.get(hash);
          if (!match) continue;
          if (match.id === DEFAULT_ID && external) continue;
          const now = new Date();
          if (match.expires_at && new Date(match.expires_at) <= now) return { id: match.id, expired: true };
          const used = todayUsage(match);
          if (match.daily_limit > 0 && used >= match.daily_limit) {
            return { id: match.id, limited: true, retryAfter: secondsUntilUtcMidnight(now) };
          }
          if (match.id !== DEFAULT_ID) return { namespace: match.id, id: match.id };
          if (!external) return { id: match.id };
        }
      },

      recordUsage(id) {
        if (!id) return;
        const row = usageRow.get(id);
        const used = todayUsage(row ?? {});
        usageUpdate.run(used + 1, new Date().toISOString(), id);
      },

      create(label, { dailyLimit = 0, expiresInDays, expiresAt } = {}) {
        const name = label.trim() || 'Клиент';
        if (name.length > 80 || /[\p{Cc}\p{Cf}]/u.test(name)) {
          throw new Error('Имя ключа должно быть не длиннее 80 символов и без управляющих символов.');
        }
        if (!Number.isSafeInteger(dailyLimit) || dailyLimit < 0) {
          throw new Error('Лимит: ожидается целое число не меньше 0 (0 — без ограничения).');
        }
        let expiry = null;
        if (expiresAt) {
          const date = new Date(expiresAt);
          if (Number.isNaN(date.getTime())) throw new Error('Срок действия: ожидается дата вида 2026-12-31.');
          expiry = date.toISOString();
        } else if (expiresInDays !== undefined) {
          if (!Number.isSafeInteger(expiresInDays) || expiresInDays <= 0) {
            throw new Error('Срок действия: ожидается целое число дней больше 0.');
          }
          expiry = new Date(Date.now() + expiresInDays * 86_400_000).toISOString();
        }
        const id = randomUUID().replaceAll('-', '');
        const key = makeKey();
        insert.run(id, name, digest(key), new Date().toISOString(), dailyLimit, expiry);
        return { id, key, dailyLimit, expiresAt: expiry };
      },

      list() {
        return list.all().map(row => {
          const expired = Boolean(row.expires_at && new Date(row.expires_at) <= new Date());
          const used = todayUsage(row);
          return {
            id: row.id,
            name: row.name,
            status: row.revoked_at ? 'revoked'
              : row.id === DEFAULT_ID && external ? 'inactive'
                : expired ? 'expired'
                  : row.daily_limit > 0 && used >= row.daily_limit ? 'limited' : 'active',
            dailyLimit: row.daily_limit ?? 0,
            requestsToday: used,
            expiresAt: row.expires_at ?? null,
            lastUsedAt: row.last_used_at ?? null,
            created_at: row.created_at,
            rotated_at: row.rotated_at,
            revoked_at: row.revoked_at,
          };
        });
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
