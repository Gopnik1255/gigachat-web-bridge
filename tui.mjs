import { open, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { dataDirectory } from './server-config.mjs';

const args = process.argv.slice(2);
const fileArg = args.findIndex(arg => arg === '--file');
const file = fileArg >= 0 && args[fileArg + 1]
  ? args[fileArg + 1]
  : process.env.GIGACHAT_TRACE_FILE || join(dataDirectory(), 'requests.jsonl');
const once = args.includes('--once');
const color = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const esc = code => `\x1b[${code}m`;
const paint = (code, text) => color ? `${esc(code)}${text}${esc(0)}` : text;
const bold = text => paint('1', text);
const dim = text => paint('2', text);
const inverse = text => paint('7', text);
const cyan = text => paint('36', text);
const green = text => paint('32', text);
const red = text => paint('31', text);
const yellow = text => paint('33', text);

const requests = new Map();
const sessions = new Map();
let loaded = false;
let lastSize = 0;
let pending = Buffer.alloc(0);
let selectedSession = null;
let requestIndex = 0;
let focus = 'sessions';
let fullscreen = false;
let detailScroll = 0;
let health = 'неизвестно';
let healthAt = 0;

const STALE_RUNNING_MS = 6 * 60_000;
let lastStale = -1;

function fit(text, width) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (width <= 0) return '';
  if (value.length <= width) return value.padEnd(width);
  return `${value.slice(0, Math.max(0, width - 1))}…`.padEnd(width);
}

function wrap(text, width) {
  const lines = [];
  for (const raw of String(text ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    if (!raw) {
      lines.push('');
      continue;
    }
    let line = raw;
    while (line.length > width) {
      let cut = line.lastIndexOf(' ', width);
      if (cut < Math.floor(width / 3)) cut = width;
      lines.push(line.slice(0, cut).trimEnd());
      line = line.slice(cut).trimStart();
    }
    lines.push(line);
  }
  return lines;
}

function clock(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '--:--:--';
  return date.toLocaleTimeString('ru-RU', { hour12: false });
}

function status(req) {
  if (req.status === 'error') return { icon: '✗', text: `ошибка${req.finish?.httpStatus ? ` ${req.finish.httpStatus}` : ''}`, color: red };
  if (req.status === 'aborted') return { icon: '⊘', text: 'прервано', color: dim };
  if (req.status === 'ok') return { icon: '✓', text: `ok ${req.durationMs ?? 0} мс`, color: green };
  if (Date.now() - req.at > STALE_RUNNING_MS) return { icon: '?', text: 'нет итога', color: dim };
  return { icon: '●', text: 'выполняется', color: yellow };
}

function staleCount() {
  return [...requests.values()].filter(req => req.status === 'running' && Date.now() - req.at > STALE_RUNNING_MS).length;
}

function statusText(req) {
  const state = status(req);
  return `${state.icon} ${state.text}`;
}

function userPreview(req) {
  const messages = Array.isArray(req.request?.messages) ? req.request.messages : [];
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message?.role !== 'user') continue;
    let text = message.content;
    if (Array.isArray(text)) text = text.filter(part => part?.type === 'text').map(part => part.text).join(' ');
    const value = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (value) return value;
  }
  return '(без текста)';
}

function apply(record) {
  if (!record || typeof record !== 'object' || typeof record.id !== 'string') return;
  const at = Date.parse(record.at) || Date.now();
  let req = requests.get(record.id);
  if (record.type === 'request') {
    req = {
      id: record.id,
      session: record.session ?? null,
      client: record.client ?? '',
      model: record.model ?? '',
      at,
      request: record.request,
      status: 'running',
      prompts: [],
      replies: [],
    };
    requests.set(record.id, req);
    const key = req.session ?? '(без сессии)';
    let session = sessions.get(key);
    if (!session) {
      session = { key, ids: [], lastAt: 0 };
      sessions.set(key, session);
    }
    if (!session.ids.includes(req.id)) session.ids.push(req.id);
    session.lastAt = Math.max(session.lastAt, at);
    if (selectedSession === null) selectedSession = key;
    return;
  }
  if (!req) return;
  if (record.type === 'prompt') {
    req.prompts.push(record);
  } else if (record.type === 'reply') {
    req.replies.push(record);
  } else if (record.type === 'finish') {
    req.status = ['error', 'aborted'].includes(record.status) ? record.status : 'ok';
    req.finish = record;
    req.durationMs = record.durationMs;
  }
  const session = sessions.get(req.session ?? '(без сессии)');
  if (session) session.lastAt = Math.max(session.lastAt, Date.now());
}

function clear() {
  requests.clear();
  sessions.clear();
  loaded = false;
  lastSize = 0;
  pending = Buffer.alloc(0);
  detailScroll = 0;
}

function consume(buffer) {
  const text = buffer.toString('utf8');
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      apply(JSON.parse(line));
    } catch {
      // недописанная или повреждённая строка не должна ронять панель
    }
  }
}

async function loadAll() {
  clear();
  const text = await readFile(file, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  lastSize = Buffer.byteLength(text);
  loaded = true;
  const tail = text.endsWith('\n') ? '' : text.slice(text.lastIndexOf('\n') + 1);
  consume(Buffer.from(text.slice(0, text.length - tail.length)));
  pending = Buffer.from(tail);
  if (!sessions.has(selectedSession)) selectedSession = [...sessions.keys()][0] ?? null;
}

async function refresh() {
  const info = await stat(file).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!info) {
    if (loaded) await loadAll();
    return false;
  }
  if (!loaded || info.size < lastSize) {
    await loadAll();
    return true;
  }
  if (info.size === lastSize) return false;
  const handle = await open(file, 'r');
  try {
    const chunk = Buffer.alloc(info.size - lastSize);
    await handle.read(chunk, 0, chunk.length, lastSize);
    lastSize = info.size;
    const combined = Buffer.concat([pending, chunk]);
    const cut = combined.lastIndexOf(0x0a);
    if (cut < 0) {
      pending = combined;
      return false;
    }
    pending = combined.subarray(cut + 1);
    consume(combined.subarray(0, cut));
    return true;
  } finally {
    await handle.close();
  }
}

function sortedSessions() {
  return [...sessions.values()].sort((a, b) => b.lastAt - a.lastAt);
}

function sessionRequests(key = selectedSession) {
  const session = sessions.get(key);
  if (!session) return [];
  return session.ids
    .map(id => requests.get(id))
    .filter(Boolean)
    .sort((a, b) => b.at - a.at);
}

function currentRequest() {
  return sessionRequests()[requestIndex];
}

function parseArguments(value) {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function replyToolCall(reply) {
  const value = typeof reply === 'string' ? { text: reply } : reply;
  const candidates = [];
  for (const text of [value?.text, value?.plain]) {
    if (typeof text !== 'string') continue;
    for (const block of text.matchAll(/```[\w.+#-]*\s*\r?\n([\s\S]*?)```/g)) candidates.push(block[1]);
    candidates.push(text);
  }
  for (const candidate of candidates) {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start < 0 || end <= start) continue;
    try {
      const call = JSON.parse(candidate.slice(start, end + 1));
      if (call?.type === 'tool_call' && typeof call.name === 'string') {
        return { name: call.name, arguments: parseArguments(call.arguments) };
      }
    } catch {
      // это был не вызов инструмента, покажем ответ как текст
    }
  }
}

function formatValue(value, indent = '') {
  if (value === undefined) return [];
  if (value === null) return [`${indent}null`];
  if (typeof value === 'string') {
    if (!value) return [`${indent}(пусто)`];
    return value.replace(/\r\n?/g, '\n').split('\n').map(line => `${indent}${line}`);
  }
  if (typeof value !== 'object') return [`${indent}${String(value)}`];
  if (Array.isArray(value)) {
    if (!value.length) return [`${indent}(пусто)`];
    const lines = [];
    for (const item of value) {
      const nested = formatValue(item, `${indent}  `);
      lines.push(`${indent}- ${nested[0]?.trimStart() ?? ''}`);
      lines.push(...nested.slice(1));
    }
    return lines;
  }
  const lines = [];
  for (const [key, item] of Object.entries(value)) {
    const nested = formatValue(item, `${indent}  `);
    if (item && typeof item === 'object') {
      lines.push(`${indent}${key}:`);
      lines.push(...nested);
    } else {
      lines.push(`${indent}${key}: ${nested[0]?.trimStart() ?? ''}`);
      lines.push(...nested.slice(1));
    }
  }
  return lines;
}

function formatPoll(poll) {
  const lines = [`Вопрос: ${poll.question ?? '—'}`];
  for (const option of poll.options ?? []) lines.push(`- ${option?.label ?? option}`);
  return lines.join('\n');
}

function formatReply(reply) {
  const value = typeof reply === 'string' ? { text: reply } : reply;
  const call = replyToolCall(value);
  if (call) {
    return [`Вызов инструмента: ${call.name}`, ...formatValue(call.arguments, '  ')].join('\n');
  }
  if (value?.poll) return formatPoll(value.poll);
  const text = value?.text || value?.plain || '';
  return text || '(пустой ответ)';
}

function formatFinish(finish) {
  const status = finish.status === 'ok' ? 'ok'
    : finish.status === 'error' ? 'ошибка'
      : finish.status === 'aborted' ? 'прервано'
        : finish.status ?? '—';
  const parts = [status];
  if (finish.httpStatus) parts.push(`HTTP ${finish.httpStatus}`);
  if (finish.durationMs !== undefined) {
    parts.push(finish.durationMs < 1_000 ? `${finish.durationMs} мс` : `${(finish.durationMs / 1_000).toFixed(1)} с`);
  }
  if (finish.mode) parts.push(finish.mode === 'giga' ? 'быстрый режим' : 'продуманный режим');
  const lines = [parts.join(' · ')];
  if (finish.usage) {
    const usage = finish.usage;
    lines.push(`Токены: запрос ${usage.prompt_tokens ?? '?'} · ответ ${usage.completion_tokens ?? '?'} · всего ${usage.total_tokens ?? '?'}`);
  }
  if (finish.error) lines.push(`Ошибка: ${finish.error}`);
  return lines.join('\n');
}

function detailText(req, width) {
  if (!req) return ['Выбери запрос слева.'];
  const lines = [];
  const add = (label, value) => {
    if (value === undefined || value === null || value === '') return;
    lines.push(bold(label));
    lines.push(...wrap(value, width));
    lines.push('');
  };
  const kind = name => name && name !== 'main'
    ? name === 'correction' ? ' · исправление'
      : name === 'confusion' ? ' · после «запутался»'
        : ` · ${name}`
    : '';
  lines.push(`Сессия: ${req.session ?? '(без сессии)'}`);
  lines.push(`Время: ${clock(req.at)}   Модель: ${req.model || '-'}   Клиент: ${req.client || '-'}`);
  lines.push(`Статус: ${statusText(req)}`);
  const messages = Array.isArray(req.request?.messages) ? req.request.messages.length : 0;
  const tools = Array.isArray(req.request?.tools) ? req.request.tools.length : 0;
  const size = req.request ? JSON.stringify(req.request).length : 0;
  lines.push(`Запрос: ${messages} сообщ. · инструментов ${tools} · ${size.toLocaleString('ru-RU')} символов`);
  lines.push('');
  for (const prompt of req.prompts) {
    add(`ПРОМПТ В ГИГАЧАТ${kind(prompt.kind)}`, prompt.prompt);
  }
  for (const reply of req.replies) {
    add(`ОТВЕТ ГИГАЧАТА${kind(reply.kind)}`, formatReply(reply.reply));
  }
  if (req.finish) {
    add('РЕЗУЛЬТАТ', formatFinish(req.finish));
  } else {
    add('РЕЗУЛЬТАТ', 'Запрос ещё выполняется…');
  }
  add('ЗАПРОС OPENCODE · СЫРОЙ JSON', JSON.stringify(req.request, null, 2));
  return lines;
}

function leftLines(height, width) {
  const lines = [bold(fit('Сессии', width))];
  const list = sortedSessions();
  if (!list.length) {
    lines.push(dim(fit('Пока нет запросов', width)));
    return lines;
  }
  const keys = list.map(session => session.key);
  if (!keys.includes(selectedSession)) selectedSession = keys[0];
  for (const session of list) {
    const state = status(sessionRequests(session.key)[0] ?? {});
    const count = session.ids.length;
    const text = `${state.icon} ${session.key}  ${count}`;
    const line = fit(text, width);
    lines.push(session.key === selectedSession && focus === 'sessions' ? inverse(line) : line);
  }
  return lines.slice(0, height);
}

function requestLines(height, width) {
  const session = selectedSession ?? '(без сессии)';
  const list = sessionRequests();
  const lines = [bold(fit(`Запросы · ${session}`, width))];
  if (!list.length) {
    lines.push(dim(fit('Нет запросов', width)));
    return lines;
  }
  if (requestIndex >= list.length) requestIndex = Math.max(0, list.length - 1);
  for (const [index, req] of list.entries()) {
    const state = status(req);
    const preview = userPreview(req);
    const text = `${clock(req.at)} ${state.icon} ${req.model || '-'} ${req.durationMs ? `${req.durationMs}мс` : ''} ${preview}`;
    const line = fit(text, width);
    const chosen = index === requestIndex;
    lines.push(chosen ? inverse(line) : line);
  }
  return lines.slice(0, height);
}

function renderDetail(width, height) {
  const req = currentRequest();
  const lines = detailText(req, width);
  const maxScroll = Math.max(0, lines.length - height);
  if (detailScroll > maxScroll) detailScroll = maxScroll;
  if (detailScroll < 0) detailScroll = 0;
  const visible = lines.slice(detailScroll, detailScroll + height);
  const scroll = lines.length > height
    ? dim(` ${detailScroll + 1}-${Math.min(lines.length, detailScroll + height)} из ${lines.length}`)
    : '';
  return { visible, scroll, total: lines.length };
}

function render() {
  if (once) return;
  const width = Math.max(40, process.stdout.columns || 120);
  const height = Math.max(12, process.stdout.rows || 34);
  const out = [];

  const healthText = health === 'ok' ? green('ok') : health === 'starting' ? yellow('starting') : red(health);
  const header = ` ГигаЧат-мост · сессий ${sessions.size} · запросов ${requests.size} · мост ${healthText}`;
  out.push(bold(fit(header, width)));
  out.push(dim('─'.repeat(width)));

  if (fullscreen) {
    const detail = renderDetail(width, Math.max(1, height - 3));
    out.push(...detail.visible.map(line => (line.length > width ? line.slice(0, width) : line.padEnd(width))));
    const hints = ` ↑↓ прокрутка · PgUp/PgDn страница${detail.scroll ? ` · ${detail.scroll}` : ''} · f/Esc выйти · r обновить · q выход`;
    out.push(dim(fit(hints, width)));
    process.stdout.write(`\x1b[H${out.join('\n')}\x1b[J`);
    return;
  }

  const bodyHeight = height - 2;
  const leftWidth = Math.min(42, Math.max(24, Math.floor(width * 0.30)));
  const rightWidth = width - leftWidth - 1;
  const requestHeight = Math.max(4, Math.min(12, Math.floor(bodyHeight * 0.38)));
  const detailHeight = bodyHeight - requestHeight - 1;

  const left = leftLines(bodyHeight, leftWidth);
  const requestsPane = requestLines(requestHeight, rightWidth);
  const detail = renderDetail(rightWidth, detailHeight);

  for (let row = 0; row < bodyHeight; row++) {
    let right;
    if (row < requestHeight) {
      right = requestsPane[row] ?? ' '.repeat(rightWidth);
    } else if (row === requestHeight) {
      right = dim('─'.repeat(rightWidth));
    } else {
      right = detail.visible[row - requestHeight - 1] ?? ' '.repeat(rightWidth);
    }
    const leftCell = left[row] ?? ' '.repeat(leftWidth);
    out.push(`${leftCell}│${right}`);
  }

  const hints = ` Tab панель · ↑↓ выбор · PgUp/PgDn · f полный экран${detail.scroll ? ` · ${detail.scroll}` : ''} · r обновить · q выход`;
  out.push(dim(fit(hints, width)));

  process.stdout.write(`\x1b[H${out.join('\n')}\x1b[J`);
}

function move(delta) {
  if (fullscreen || focus === 'detail') {
    detailScroll += delta;
    return;
  }
  if (focus === 'sessions') {
    const list = sortedSessions();
    if (!list.length) return;
    let index = list.findIndex(session => session.key === selectedSession);
    if (index < 0) index = 0;
    index = Math.max(0, Math.min(list.length - 1, index + delta));
    selectedSession = list[index].key;
    requestIndex = 0;
    detailScroll = 0;
    return;
  }
  const list = sessionRequests();
  if (!list.length) return;
  requestIndex = Math.max(0, Math.min(list.length - 1, requestIndex + delta));
  detailScroll = 0;
}

function page(delta) {
  move(delta * (focus === 'detail' || fullscreen ? 12 : 5));
}

function home() {
  if (fullscreen || focus === 'detail') detailScroll = 0;
  else if (focus === 'requests') { requestIndex = 0; detailScroll = 0; }
  else {
    const list = sortedSessions();
    if (list.length) selectedSession = list[0].key;
    requestIndex = 0;
    detailScroll = 0;
  }
}

function end() {
  if (fullscreen || focus === 'detail') detailScroll = Number.MAX_SAFE_INTEGER;
  else if (focus === 'requests') { requestIndex = Math.max(0, sessionRequests().length - 1); detailScroll = 0; }
  else {
    const list = sortedSessions();
    if (list.length) selectedSession = list.at(-1).key;
    requestIndex = 0;
    detailScroll = 0;
  }
}

function nextFocus(back = false) {
  const order = ['sessions', 'requests', 'detail'];
  const index = order.indexOf(focus);
  focus = order[(index + (back ? order.length - 1 : 1)) % order.length];
}

function quit() {
  process.stdout.write('\x1b[?25h\x1b[?1049l');
  process.exit(0);
}

function key(data) {
  if (data === '\x03' || data === 'q') return quit();
  if (data === '\t') return nextFocus();
  if (data === '\x1b[Z') return nextFocus(true);
  if (data === '\x1b[A' || data === 'k') return move(-1);
  if (data === '\x1b[B' || data === 'j') return move(1);
  if (data === '\x1b[5~') return page(-1);
  if (data === '\x1b[6~') return page(1);
  if (data === '\x1b[H') return home();
  if (data === '\x1b[F') return end();
  if (data === 'g') return home();
  if (data === 'G') return end();
  if (data === '\r') {
    if (focus !== 'detail') focus = 'detail';
    return;
  }
  if (data === 'f') {
    fullscreen = !fullscreen;
    focus = fullscreen ? 'detail' : 'sessions';
    detailScroll = 0;
    return;
  }
  if (data === '\x1b') {
    fullscreen = false;
    focus = 'sessions';
    detailScroll = 0;
    return;
  }
  if (data === 'r') {
    void refresh().then(render);
  }
}

async function checkHealth() {
  const url = process.env.GIGACHAT_HEALTH_URL || 'http://127.0.0.1:8765/health';
  const before = health;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(1_500) });
    const body = await response.json();
    health = body.status ?? (response.ok ? 'ok' : 'offline');
  } catch {
    health = 'offline';
  }
  healthAt = Date.now();
  return health !== before;
}

async function main() {
  await loadAll();
  if (once) {
    await checkHealth();
    const width = Math.max(80, process.stdout.columns || 120);
    const height = Math.max(16, process.stdout.rows || 34);
    const leftWidth = Math.min(42, Math.max(24, Math.floor(width * 0.30)));
    const rightWidth = width - leftWidth - 1;
    const left = leftLines(height - 4, leftWidth);
    const requestsPane = requestLines(Math.max(6, Math.floor((height - 4) * 0.38)), rightWidth);
    const detail = renderDetail(rightWidth, height - 4 - requestsPane.length);
    console.log(`ГигаЧат-мост · сессий ${sessions.size} · запросов ${requests.size} · мост ${health}`);
    console.log(`Файл: ${file}`);
    console.log('─'.repeat(width));
    for (let row = 0; row < left.length; row++) console.log(`${left[row]}│${requestsPane[row] ?? ''}`);
    console.log('─'.repeat(width));
    for (const line of detail.visible) console.log(line);
    return;
  }

  process.stdout.write('\x1b[?1049h\x1b[?25l\x1b[2J');
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', data => {
    key(data);
    render();
  });
  process.on('SIGINT', quit);
  process.on('SIGTERM', quit);
  process.stdout.on('resize', render);

  await checkHealth();
  render();
  setInterval(async () => {
    const changed = await refresh().catch(() => false);
    const healthChanged = Date.now() - healthAt > 5_000 ? await checkHealth() : false;
    const stale = staleCount();
    if (changed || healthChanged || stale !== lastStale) {
      lastStale = stale;
      render();
    }
  }, 500);
}

main().catch(error => {
  process.stdout.write('\x1b[?25h\x1b[?1049l');
  console.error(error.message);
  process.exit(1);
});
