import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const HOME_URL = new URL('https://giga.chat/');

export function savedChatURL(value) {
  const url = typeof value === 'string' && URL.parse(value);
  if (!url || url.origin !== HOME_URL.origin || url.username || url.password) return;
  if (!/^\/sessions\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\/?$/i.test(url.pathname)) return;
  return new URL(url.pathname.replace(/\/$/, ''), HOME_URL).href;
}

function isHash(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function validSnapshot(snapshot) {
  return Array.isArray(snapshot?.instructions) && snapshot.instructions.every(block =>
    isHash(block?.hash) && Number.isSafeInteger(block.length) && block.length >= 0
    && Array.isArray(block.paragraphs) && block.paragraphs.every(isHash))
    && Array.isArray(snapshot.turns) && snapshot.turns.every(isHash)
    && (snapshot.tools === undefined || Array.isArray(snapshot.tools) && snapshot.tools.every(tool =>
      Array.isArray(tool) && typeof tool[0] === 'string' && isHash(tool[1])));
}

function validLastReply(last) {
  if (!isHash(last?.requestKey)) return false;
  const { answer, toolCall } = last.result ?? {};
  return toolCall === undefined ? typeof answer === 'string'
    : toolCall?.type === 'function' && typeof toolCall.id === 'string'
      && typeof toolCall.function?.name === 'string' && typeof toolCall.function.arguments === 'string';
}

export function createChatStore(directory) {
  const filename = (sessionID, namespace) => join(directory, namespace ?? '', `${sessionID}.json`);
  return {
    async load(sessionID, namespace) {
      let record;
      try {
        record = JSON.parse(await readFile(filename(sessionID, namespace), 'utf8'));
      } catch (error) {
        if (error.code === 'ENOENT') return;
        if (!(error instanceof SyntaxError)) throw error;
      }
      const url = savedChatURL(record?.url);
      if (!url || record.version !== 1 || record.sessionID !== sessionID || !validSnapshot(record.snapshot)) {
        console.warn('Пропускаю повреждённую привязку чата ГигаЧата.');
        return;
      }
      return { url, snapshot: record.snapshot, last: validLastReply(record.last) ? record.last : undefined };
    },

    async save(sessionID, chat, namespace) {
      const url = savedChatURL(chat.url);
      if (!url || !chat.snapshot) return;
      const path = filename(sessionID, namespace);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const temporary = `${path}.${randomUUID()}.tmp`;
      const record = { version: 1, sessionID, url, snapshot: chat.snapshot, last: chat.last };
      try {
        await writeFile(temporary, JSON.stringify(record) + '\n', { mode: 0o600, flag: 'wx' });
        await rename(temporary, path);
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => {});
        throw error;
      }
    },

    async remove(sessionID, namespace) {
      await rm(filename(sessionID, namespace), { force: true });
    },
  };
}
