import { appendFile, mkdir, rename, stat } from 'node:fs/promises';
import { join } from 'node:path';

// Один JSON-объект на строку: TUI читает файл с конца и склеивает события
// запроса по id. Полные тела запросов нужны для разбора, поэтому файл
// создаётся с правами 0600 и ротируется по размеру.
export function createTraceStore(state, { maxBytes = 32 * 1024 * 1024 } = {}) {
  const file = join(state, 'requests.jsonl');
  let queue = Promise.resolve();
  let warned = false;

  const append = record => {
    queue = queue.then(async () => {
      await mkdir(state, { recursive: true, mode: 0o700 });
      await appendFile(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
      const info = await stat(file).catch(() => null);
      if (info && info.size > maxBytes) await rename(file, `${file}.1`).catch(() => {});
    }).catch(error => {
      if (warned) return;
      warned = true;
      console.error(`Не удалось записать журнал запросов: ${error.message}`);
    });
    return queue;
  };

  return { file, append };
}

// data: URL и огромные base64-вложения в журнале бесполезны: в TUI они
// занимают мегабайты, а увидеть в них всё равно нечего.
export function traceValue(value, depth = 0) {
  if (depth > 20) return '[слишком глубоко]';
  if (typeof value === 'string') {
    if (/^data:[^,]*,/i.test(value)) {
      return `[data URL, ${value.length.toLocaleString('ru-RU')} символов]`;
    }
    return value;
  }
  if (Array.isArray(value)) return value.map(item => traceValue(item, depth + 1));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, traceValue(item, depth + 1)]));
  }
  return value;
}
