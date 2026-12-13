import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { openApiKeys } from './api-keys.mjs';
import { createBridge } from './bridge.mjs';
import { createChatStore } from './chat-store.mjs';

const run = promisify(execFile);
const cliPath = fileURLToPath(new URL('./keys.mjs', import.meta.url));

function issuedKey(stdout) {
  const [, id, key] = /^ID: ([a-f0-9]{32})\nКлюч: (sk-gigachat-[a-f0-9]{64})$/m.exec(stdout);
  return { id, key };
}

test('console keys apply to the running API, isolate chats, and stay revoked after reopening the database', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gigachat-api-keys-'));
  const legacy = 'a'.repeat(64);
  const keyFile = join(directory, 'bridge.key');
  await writeFile(keyFile, `${legacy}\n`, { mode: 0o600 });
  const keys = await openApiKeys(directory, {});
  let prompts = 0;
  const server = createBridge(keys.authenticate, async (prompt, signal, chat) => {
    prompts++;
    chat.url = `https://giga.chat/sessions/01234567-89ab-cdef-0123-456789abcde${prompts}`;
    return `Ответ ${prompts}`;
  }, createChatStore(join(directory, 'sessions')), { maxOpenChats: 1 });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    keys.close();
    await rm(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}/v1`;
  const env = { ...process.env, GIGACHAT_DATA_DIR: directory };
  delete env.GIGACHAT_API_KEY;
  delete env.GIGACHAT_API_KEY_FILE;
  const cli = async (...args) => (await run(process.execPath, [cliPath, ...args], { env, timeout: 8_000 })).stdout;
  const status = async key => (await fetch(`${url}/models`, { headers: { Authorization: `Bearer ${key}` } })).status;
  const complete = async key => {
    const response = await fetch(`${url}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'X-GigaChat-Session-Id': 'ses_shared', 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gigachat', messages: [{ role: 'user', content: 'Тест' }] }),
    });
    assert.equal(response.status, 200);
    return (await response.json()).choices[0].message.content;
  };

  assert.equal(await status(legacy), 200);
  const issued = await Promise.all([cli('create', 'Первый клиент'), cli('create', 'Второй клиент')]);
  const [first, second] = issued.map(issuedKey);
  assert.notEqual(first.id, second.id);
  assert.equal(await complete(first.key), 'Ответ 1');
  assert.equal(await complete(second.key), 'Ответ 2');

  const rotated = issuedKey(await cli('rotate', first.id));
  assert.equal(rotated.id, first.id);
  assert.equal(await status(first.key), 401);
  assert.equal(await complete(rotated.key), 'Ответ 1');
  assert.equal(prompts, 2);
  await cli('revoke', first.id);
  assert.equal(await status(rotated.key), 401);
  assert.equal(await status(second.key), 200);

  await cli('revoke', 'default');
  assert.equal(await status(legacy), 401);
  assert.equal((await readFile(keyFile, 'utf8')).trim(), legacy);
  const reopened = await openApiKeys(directory, {});
  try {
    assert.equal(reopened.authenticate([legacy, rotated.key]), undefined);
    assert.deepEqual(reopened.authenticate([second.key]), { namespace: second.id, id: second.id });
  } finally {
    reopened.close();
  }
  const table = await cli('list');
  assert.match(table, /Первый клиент.*revoked/);
  assert.match(table, /Второй клиент.*active/);
  const database = join(directory, 'api-keys.sqlite');
  const contents = await readFile(database);
  for (const secret of [legacy, first.key, second.key, rotated.key]) {
    assert.ok(!table.includes(secret) && !contents.includes(secret));
  }
  if (process.platform !== 'win32') assert.equal((await stat(database)).mode & 0o077, 0);
});

test('an externally configured secret still replaces the default and coexists with console keys', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gigachat-api-key-override-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const original = await openApiKeys(directory, {});
  const legacy = (await readFile(join(directory, 'bridge.key'), 'utf8')).trim();
  const managed = original.create('Тест');
  original.close();
  const file = join(directory, 'external.key');
  const external = 'b'.repeat(64);
  await writeFile(file, `${external}\n`, { mode: 0o600 });
  const keys = await openApiKeys(directory, { GIGACHAT_API_KEY_FILE: file });
  try {
    assert.equal(keys.authenticate([legacy]), undefined);
    assert.deepEqual(keys.authenticate([external]), { id: null });
    assert.deepEqual(keys.authenticate([managed.key]), { namespace: managed.id, id: managed.id });
    assert.equal(keys.list().find(row => row.id === 'default').status, 'inactive');
  } finally {
    keys.close();
  }
});

test('daily quotas and expiry time gate keys and usage is counted', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gigachat-api-quota-'));
  const keys = await openApiKeys(directory, {});
  const limited = keys.create('Лимит', { dailyLimit: 1 });
  const expired = keys.create('Просрочен', { expiresAt: new Date(Date.now() - 60_000).toISOString() });
  const server = createBridge(keys.authenticate, async () => 'Ответ', undefined, {
    recordUsage: id => keys.recordUsage(id),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    keys.close();
    await rm(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}/v1/chat/completions`;
  const complete = key => fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gigachat', messages: [{ role: 'user', content: 'Тест' }] }),
  });

  const first = await complete(limited.key);
  assert.equal(first.status, 200);
  assert.ok((await first.json()).usage.total_tokens > 0);
  const second = await complete(limited.key);
  assert.equal(second.status, 429);
  assert.ok(Number(second.headers.get('retry-after')) > 0);
  assert.equal(keys.list().find(row => row.id === limited.id).status, 'limited');

  const denied = await complete(expired.key);
  assert.equal(denied.status, 403);
  assert.equal(keys.list().find(row => row.id === expired.id).status, 'expired');
});
