import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createBridge } from './bridge.mjs';
import { createChatStore } from './chat-store.mjs';

const shellArguments = { workdir: '/tmp/fixture', command: String.raw`printf '%s\n' "«a_b»  C:\tmp"` };
const shellTool = {
  type: 'function',
  function: { name: 'shell', parameters: { type: 'object' } },
};
const questionTool = {
  type: 'function',
  function: {
    name: 'question',
    parameters: {
      type: 'object',
      properties: { questions: { type: 'array', items: { type: 'object' } } },
      required: ['questions'],
    },
  },
};
const reminder = 'Помни: следуй действующим инструкциям OpenCode для этого чата.';
const noQuestion = 'Не задавай пользователю вопросов с вариантами в ответе: выбери самый безопасный разумный вариант и продолжи.';
const prefix = reminder;

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

async function startBridge(t, ask, store, options) {
  const url = await listen(t, createBridge('fixture-key', ask, store, options));
  return async (messages, { session, tools, toolChoice, openCode } = {}) => {
    const headers = { Authorization: 'Bearer fixture-key', 'Content-Type': 'application/json' };
    if (session) headers['X-GigaChat-Session-Id'] = session;
    if (openCode) headers['X-GigaChat-Client'] = 'opencode';
    const response = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST', headers,
      body: JSON.stringify({ model: 'gigachat', messages, tools, tool_choice: toolChoice }),
      signal: AbortSignal.timeout(3_000),
    });
    return { status: response.status, body: await response.json() };
  };
}

async function complete(t, render, toolChoice) {
  let attempts = 0;
  const request = await startBridge(t, async prompt => {
    attempts++;
    const nonce = prompt.match(/"nonce":"([a-f0-9-]+)"/)?.[1];
    return render({ type: 'tool_call', nonce, name: 'shell', arguments: shellArguments }, attempts, prompt);
  });
  const result = await request([{ role: 'user', content: 'Проверка формата.' }], { tools: [shellTool], toolChoice });
  return { ...result, attempts };
}

function assertShellCall(result) {
  assert.equal(result.status, 200);
  const choice = result.body.choices[0];
  assert.equal(choice.finish_reason, 'tool_calls');
  const { function: call } = choice.message.tool_calls[0];
  assert.equal(call.name, 'shell');
  assert.deepEqual(JSON.parse(call.arguments), shellArguments);
}

test('accepts JSON below the language label, with or without a code fence', async t => {
  const replies = [
    call => `json\n${JSON.stringify(call)}`,
    call => `JSON:\r\n\r\n${JSON.stringify(call, null, 2)}`,
    call => `json\n\n\`\`\`python\n${JSON.stringify(call)}\n\`\`\``,
    call => JSON.stringify({ ...call, arguments: JSON.stringify(call.arguments) }),
    call => JSON.stringify(call).slice(0, -1),
  ];
  for (const render of replies) {
    const result = await complete(t, render);
    assertShellCall(result);
    assert.equal(result.attempts, 1);
  }
});

test('uses bare DOM text when Markdown escapes the JSON', async t => {
  const result = await complete(t, call => {
    const raw = JSON.stringify(call);
    return { text: `json\n\n${raw.replace('tool_call', 'tool\\_call')}`, plain: `json${raw}` };
  });
  assertShellCall(result);
  assert.equal(result.attempts, 1);
});

test('retries once for a damaged JSON call or a stale identifier', async t => {
  const damaged = call => JSON.stringify(call).replaceAll('"', '«').replace('tool_call', 'tool\\_call');
  const stale = call => JSON.stringify({ ...call, nonce: 'previous-request' });
  for (const render of [damaged, stale]) {
    const result = await complete(t, (call, attempt, prompt) => {
      if (attempt === 1) return render(call);
      assert.match(prompt, /Вызов не распознан/);
      return `\`\`\`json\n${JSON.stringify(call)}\n\`\`\``;
    });
    assertShellCall(result);
    assert.equal(result.attempts, 2);
  }

  const invalid = await complete(t, stale);
  assert.equal(invalid.status, 422);
  assert.equal(invalid.attempts, 2);
});

test('keeps JSON examples and disabled calls as plain text', async t => {
  const example = await complete(t, call => `Пример формата:\n\n\`\`\`json\n${JSON.stringify(call)}\n\`\`\``);
  assert.equal(example.body.choices[0].finish_reason, 'stop');
  assert.equal(example.attempts, 1);

  const disabled = await complete(t, call => `json\n${JSON.stringify(call)}`, 'none');
  assert.equal(disabled.body.choices[0].finish_reason, 'stop');
  assert.equal(disabled.attempts, 1);
});

test('находит вызов после отказа со словом «например» и повторяет оборванный блок', async t => {
  const afterProse = await complete(
    t,
    call => `Я не могу подключиться, например, без доступа к сессии.\n\n\`\`\`json\n${JSON.stringify(call)}\n\`\`\``,
  );
  assertShellCall(afterProse);
  assert.equal(afterProse.attempts, 1);

  const broken = await complete(t, (call, attempt, prompt) => {
    if (attempt === 1) {
      return `Я текстовый ИИ-помощник, например, не имею доступа.\n\n\`\`\`json\n${JSON.stringify(call).slice(0, -20)}\n\`\`\``;
    }
    assert.match(prompt, /Вызов не распознан/);
    return `\`\`\`json\n${JSON.stringify(call)}\n\`\`\``;
  });
  assertShellCall(broken);
  assert.equal(broken.attempts, 2);
});

test('повторяет ответ, если ГигаЧат отрицает доступ к инструментам OpenCode', async t => {
  const prompts = [];
  let calls = 0;
  const request = await startBridge(t, async prompt => {
    prompts.push(prompt);
    calls++;
    if (calls === 1) return 'Я — текстовый помощник и не выполняю команды, которые требуют доступа к файловой системе.';
    const nonce = prompt.match(/"nonce":"([a-f0-9-]+)"/)[1];
    return `\`\`\`json\n${JSON.stringify({ type: 'tool_call', nonce, name: 'shell', arguments: shellArguments })}\n\`\`\``;
  });
  const result = await request([{ role: 'user', content: 'Проверь окружение.' }], { tools: [shellTool], openCode: true });
  assertShellCall(result);
  assert.equal(calls, 2);
  assert.match(prompts[1], /есть доступ к инструментам OpenCode/);
});

test('повторяет ответ, если ГигаЧат выдал стандартную отписку вместо работы', async t => {
  const prompts = [];
  let calls = 0;
  const request = await startBridge(t, async prompt => {
    prompts.push(prompt);
    calls++;
    if (calls === 1) {
      return 'Как и любая языковая модель, GigaChat не обладает собственным мнением и не транслирует мнение своих разработчиков. Ответ сгенерирован нейросетевой моделью.\n\nГенеративные';
    }
    const nonce = prompt.match(/"nonce":"([a-f0-9-]+)"/)[1];
    return `\`\`\`json\n${JSON.stringify({ type: 'tool_call', nonce, name: 'shell', arguments: shellArguments })}\n\`\`\``;
  });
  const result = await request([{ role: 'user', content: 'Исправь скрипт.' }], { tools: [shellTool], openCode: true });
  assertShellCall(result);
  assert.equal(calls, 2);
  assert.match(prompts[1], /Не выводи стандартную отписку/);
});

test('reuses a chat, sends only new turns and instructions, and replays HTTP retries', async t => {
  const calls = [];
  const request = await startBridge(t, async (prompt, signal, chat) => {
    calls.push({ prompt, chat });
    return `Ответ ${calls.length}`;
  });
  const system = { role: 'system', content: 'Постоянное правило.\n\nРежим A.\n\nПоследнее правило.' };
  const user = { role: 'user', content: 'Первый вопрос.' };
  const options = { session: 'ses_one', openCode: true };
  const first = await request([system, user], options);
  const other = await request([{ role: 'user', content: 'Другая вкладка.' }], { session: 'ses_two' });
  const before = first.body.choices[0].message;
  const next = [
    { ...system, content: system.content.replace('Режим A.', 'Режим B.') },
    user, before, { role: 'user', content: 'Следующий вопрос.' },
  ];
  const second = await request(next, options);
  assert.equal(other.status, 200);
  assert.equal(second.status, 200);
  assert.ok(calls[0].chat);
  assert.notEqual(calls[1].chat, calls[0].chat);
  assert.equal(calls[2].chat, calls[0].chat);
  assert.ok(calls[0].prompt.startsWith(`${prefix}\n\n`));
  assert.ok(calls[2].prompt.startsWith(`${prefix}\n\n`));
  assert.match(calls[0].prompt, /Постоянное правило/);
  assert.equal(calls[1].prompt, 'Другая вкладка.');
  assert.match(calls[2].prompt, /Режим B\.[\s\S]+Следующий вопрос/);
  assert.doesNotMatch(calls[2].prompt, /Постоянное правило|Последнее правило|Первый вопрос|Ответ 1/);
  const retry = await request(next, options);
  assert.equal(calls.length, 3);
  assert.deepEqual(retry.body.choices, second.body.choices);

  const unchanged = await request([...next, second.body.choices[0].message, { role: 'user', content: 'Третий вопрос.' }], options);
  assert.equal(unchanged.status, 200);
  assert.equal(calls[3].prompt, `${prefix}\n\nТретий вопрос.\n\n${noQuestion}`);
});

test('sends a tool repair and the tool result without repeating the original prompt or catalogue', async t => {
  const calls = [];
  const request = await startBridge(t, async (prompt, signal, chat) => {
    calls.push({ prompt, chat });
    if (calls.length > 2) return 'Готово';
    const nonce = calls[0].prompt.match(/"nonce":"([a-f0-9-]+)"/)[1];
    return JSON.stringify({ type: 'tool_call', name: 'shell', arguments: shellArguments, nonce: calls.length === 1 ? 'stale' : nonce });
  });
  const messages = [{ role: 'system', content: 'Исходные инструкции.' }, { role: 'user', content: 'Выполни команду.' }];
  const options = { session: 'ses_tools', tools: [shellTool], openCode: true };
  const first = await request(messages, options);
  assertShellCall(first);
  const assistant = first.body.choices[0].message;
  const result = { role: 'tool', tool_call_id: assistant.tool_calls[0].id, content: 'Уникальный результат команды.' };
  const second = await request([...messages, assistant, result], options);
  assert.equal(second.status, 200);
  assert.equal(second.body.choices[0].message.content, 'Готово');
  assert.equal(calls.length, 3);
  assert.ok(calls.every(call => call.chat === calls[0].chat));
  for (const call of calls) {
    assert.equal(call.prompt.split('\n')[0], reminder);
    assert.equal(call.prompt.split(prefix).length, 2);
  }
  assert.match(calls[1].prompt, /\n\nВызов не распознан/);
  assert.match(calls[2].prompt, /Уникальный результат команды/);
  assert.match(calls[2].prompt, /Задача пользователя: Выполни команду/);
  for (const call of calls.slice(1)) {
    assert.doesNotMatch(call.prompt, /Исходные инструкции|"parameters"|Запрос инструментов OpenCode/);
  }
  assert.match(calls[2].prompt, /Доступные инструменты OpenCode: shell/);
  const nextNonce = calls[2].prompt.match(/"nonce":"([a-f0-9-]+)"/)[1];
  assert.ok(!calls[0].prompt.includes(nextNonce));
});

test('an existing long session starts with recent context and subsequent messages stay small', async t => {
  const prompts = [];
  const request = await startBridge(t, async prompt => {
    prompts.push(prompt);
    return 'Готово';
  });
  const old = [
    { role: 'user', content: 'a'.repeat(80_000) },
    { role: 'assistant', content: 'b'.repeat(80_000) },
    { role: 'user', content: 'c'.repeat(80_000) },
    { role: 'assistant', content: 'd'.repeat(80_000) },
  ];
  const messages = [{ role: 'system', content: 'Постоянное правило.' }, ...old, { role: 'user', content: 'Последняя реплика.' }];
  const options = { session: 'ses_long', openCode: true };
  const first = await request(messages, options);
  assert.equal(first.status, 200);
  assert.ok(prompts[0].length <= 100_000);
  assert.match(prompts[0], /Ранние реплики этой сессии опущены[\s\S]+Последняя реплика/);
  const second = await request([...messages, first.body.choices[0].message, { role: 'user', content: 'Короткое продолжение.' }], options);
  assert.equal(second.status, 200);
  assert.equal(prompts[1], `${prefix}\n\nКороткое продолжение.\n\n${noQuestion}`);
});

test('a compacted transcript adds the summary without resending its retained turns', async t => {
  const prompts = [];
  const request = await startBridge(t, async prompt => {
    prompts.push(prompt);
    return `Ответ ${prompts.length}`;
  });
  const options = { session: 'ses_compacted' };
  const retained = { role: 'user', content: 'Уже показанная реплика.' };
  const first = await request([
    { role: 'user', content: 'Старая реплика.' },
    { role: 'assistant', content: 'Старый ответ.' },
    retained,
  ], options);
  const second = await request([
    { role: 'user', content: 'Сводка ранних событий.' },
    retained, first.body.choices[0].message,
    { role: 'user', content: 'Новая задача.' },
  ], options);
  assert.equal(second.status, 200);
  assert.match(prompts[1], /Сводка ранних событий[\s\S]+Новая задача/);
  assert.doesNotMatch(prompts[1], /Старая реплика|Уже показанная реплика|Ответ 1/);
});

test('restores the chat link, incremental context and last reply in a fresh bridge', async t => {
  const root = await mkdtemp(join(tmpdir(), 'gigachat-store-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'sessions');
  const session = 'ses_restart';
  const file = join(directory, `${session}.json`);
  const chatURL = 'https://giga.chat/sessions/01234567-89ab-cdef-0123-456789abcdef';
  const system = { role: 'system', content: 'Исходное правило для проверки.' };
  const user = { role: 'user', content: 'Исходная реплика для проверки.' };
  const options = { session, tools: [shellTool] };
  const request = await startBridge(t, async (prompt, signal, chat, onSent) => {
    chat.url = 'https://giga.chat/sessions/new';
    await onSent();
    await assert.rejects(stat(file), { code: 'ENOENT' });
    chat.url = `${chatURL}?source=fixture`;
    return 'Первый ответ.';
  }, createChatStore(directory));
  const first = await request([system, user], options);
  assert.equal(first.status, 200);
  const raw = await readFile(file, 'utf8');
  assert.equal(JSON.parse(raw).url, chatURL);
  assert.doesNotMatch(raw, /Исходное правило|Исходная реплика|"parameters"/);
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o077, 0);

  const calls = [];
  const restarted = await startBridge(t, async (prompt, signal, chat) => {
    calls.push({ prompt, url: chat.url, page: chat.page });
    return 'Новый ответ.';
  }, createChatStore(directory));
  const retry = await restarted([system, user], options);
  assert.deepEqual(retry.body.choices, first.body.choices);
  assert.equal(calls.length, 0);

  const resumed = await restarted([
    { ...system, content: `${system.content}\nДополнительное правило.` },
    user, first.body.choices[0].message, { role: 'user', content: 'Продолжение.' },
  ], options);
  assert.equal(resumed.status, 200);
  assert.equal(calls[0].url, chatURL);
  assert.equal(calls[0].page, undefined);
  assert.match(calls[0].prompt, /Дополнительное правило[\s\S]+Продолжение/);
  assert.doesNotMatch(calls[0].prompt, /Исходное правило|Исходная реплика|Первый ответ|"parameters"/);

  const other = await restarted([system, user], { ...options, session: 'ses_different' });
  assert.equal(other.status, 200);
  assert.equal(calls[1].url, undefined);
  assert.match(calls[1].prompt, /Исходное правило/);
});

test('serves model discovery and Chat Completions SSE to a Bearer-authenticated client', async t => {
  let ready = false;
  const url = await listen(t, createBridge('fixture-key', async () => 'Привет!', undefined, { ready: () => ready }));
  const headers = { Authorization: 'bearer fixture-key', 'Content-Type': 'Application/JSON; charset=utf-8' };
  const post = body => fetch(`${url}/v1/chat/completions`, {
    method: 'POST', headers, body: JSON.stringify(body),
  });
  const body = { model: 'gigachat', messages: [{ role: 'user', content: 'Привет' }], stream: true };
  assert.equal((await fetch(`${url}/health`)).status, 503);
  assert.equal((await post(body)).status, 503);
  ready = true;
  assert.equal((await fetch(`${url}/health`)).status, 200);
  const unauthorized = await fetch(`${url}/v1/models`);
  assert.equal(unauthorized.status, 401);
  assert.match(unauthorized.headers.get('WWW-Authenticate'), /^Bearer/);
  const inventory = await (await fetch(`${url}/v1/models`, { headers })).json();
  const model = await (await fetch(`${url}/v1/models/gigachat`, { headers })).json();
  assert.deepEqual(inventory.data.map(entry => entry.id), ['gigachat', 'gigachat-fast']);
  assert.deepEqual(inventory.data[0], model);
  assert.equal(model.id, 'gigachat');
  assert.equal(typeof model.created, 'number');
  const fast = await (await fetch(`${url}/v1/models/gigachat-fast`, { headers })).json();
  assert.equal(fast.id, 'gigachat-fast');
  assert.equal((await fetch(`${url}/v1/models/unknown`, { headers })).status, 404);
  assert.equal((await post({ model: 'unknown', messages: [{ role: 'user', content: 'Привет' }] })).status, 404);
  assert.equal((await post({ ...body, n: 2 })).status, 400);
  const stream = await post(body);
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get('Content-Type'), /^text\/event-stream/);
  const events = (await stream.text()).trim().split('\n\n').map(line => line.slice('data: '.length));
  assert.equal(events.pop(), '[DONE]');
  const [delta, finish] = events.map(event => JSON.parse(event).choices[0]);
  assert.equal(delta.delta.content, 'Привет!');
  assert.equal(delta.finish_reason, null);
  assert.equal(finish.finish_reason, 'stop');
});

test('limits the server queue and releases it after a browser call times out', async t => {
  const entered = Promise.withResolvers();
  const request = await startBridge(t, async (prompt, signal) => {
    if (prompt !== 'Медленный запрос.') return 'Готово';
    entered.resolve();
    return await new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  }, undefined, { maxPending: 1, timeoutMs: 1_000 });
  const slow = request([{ role: 'user', content: 'Медленный запрос.' }]);
  await entered.promise;
  const next = [{ role: 'user', content: 'Проверка очереди.' }];
  assert.equal((await request(next)).status, 429);
  assert.equal((await slow).status, 504);
  assert.equal((await request(next)).status, 200);
});

test('разные сессии идут параллельно, запросы одной сессии — по очереди', async t => {
  let active = 0;
  let maxActive = 0;
  const sessionActive = new Map();
  const request = await startBridge(t, async prompt => {
    const session = prompt.includes('A-') ? 'a' : 'b';
    assert.equal(sessionActive.get(session) ?? 0, 0, 'один чат не должен обрабатываться параллельно');
    sessionActive.set(session, 1);
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise(resolve => setTimeout(resolve, 80));
    active--;
    sessionActive.delete(session);
    return 'Готово';
  }, undefined, { maxConcurrent: 2, maxPending: 4 });
  const results = await Promise.all([
    request([{ role: 'user', content: 'A-один' }], { session: 'ses_a' }),
    request([{ role: 'user', content: 'A-два' }], { session: 'ses_a' }),
    request([{ role: 'user', content: 'B-один' }], { session: 'ses_b' }),
  ]);
  assert.deepEqual(results.map(result => result.status), [200, 200, 200]);
  assert.equal(maxActive, 2);
});

test('clarify=off убирает просьбу уточнять, clarify=auto добавляет её только клиенту OpenCode', async t => {
  const prompts = [];
  const ask = async prompt => {
    prompts.push(prompt);
    return 'Готово';
  };
  const off = await startBridge(t, ask, undefined, { clarify: 'off' });
  await off([{ role: 'user', content: 'Первый.' }], { openCode: true, tools: [questionTool] });
  assert.ok(prompts[0].startsWith(`${reminder}\n\nПервый.`));
  assert.doesNotMatch(prompts[0], /вызови инструмент|Не задавай/);

  const auto = await startBridge(t, ask, undefined, { clarify: 'auto' });
  await auto([{ role: 'user', content: 'Второй.' }]);
  assert.equal(prompts[1], 'Второй.');
  await auto([{ role: 'user', content: 'Третий.' }], { openCode: true, tools: [questionTool] });
  assert.ok(prompts[2].startsWith(`${prefix}\n\n`));
  assert.match(prompts[2], /через инструмент ask_user_opencode/);
  assert.doesNotMatch(prompts[2], /предложи 2–3 варианта/);

  await auto([{ role: 'user', content: 'Четвёртый.' }], { openCode: true });
  assert.equal(prompts[3], `${reminder}\n\nЧетвёртый.\n\nНе задавай пользователю вопросов с вариантами в ответе: выбери самый безопасный разумный вариант и продолжи.`);
});

test('напоминает задачу при коротком продолжении и повторяет ответ «запутался»', async t => {
  const prompts = [];
  let calls = 0;
  const request = await startBridge(t, async prompt => {
    prompts.push(prompt);
    calls++;
    return calls === 1 ? 'Что-то я запутался. Попробуйте переформулировать запрос.' : 'Готово';
  });
  const task = { role: 'user', content: 'Напиши простую программу для проверки Vulkan под Linux и сохрани её в файл.' };
  const options = { session: 'ses_context', tools: [shellTool], openCode: true };
  const first = await request([task], options);
  assert.equal(first.status, 200);
  assert.equal(first.body.choices[0].message.content, 'Готово');
  assert.match(prompts[1], /Не пиши «запутался»/);
  assert.match(prompts[1], /Задача пользователя: Напиши простую программу/);

  prompts.length = 0;
  const second = await request([task, first.body.choices[0].message, { role: 'user', content: 'так делай' }], options);
  assert.equal(second.status, 200);
  assert.match(prompts[0], /Задача пользователя: Напиши простую программу/);
});

test('переименовывает question для сайта и возвращает исходное имя клиенту', async t => {
  const arguments_ = { questions: [{ question: 'Какой путь?', options: [{ label: 'SDK' }, { label: 'REST' }] }] };
  const prompts = [];
  const request = await startBridge(t, async prompt => {
    prompts.push(prompt);
    const nonce = prompt.match(/"nonce":"([a-f0-9-]+)"/)[1];
    const name = prompts.length === 1 ? 'ask_user_opencode' : 'question';
    return JSON.stringify({ type: 'tool_call', nonce, name, arguments: arguments_ });
  });
  for (const name of ['ask_user_opencode', 'question']) {
    const result = await request([{ role: 'user', content: `Спроси через ${name}.` }], { tools: [questionTool], openCode: true });
    assert.equal(result.status, 200);
    const call = result.body.choices[0].message.tool_calls[0].function;
    assert.equal(call.name, 'question');
    assert.deepEqual(JSON.parse(call.arguments), arguments_);
  }
  assert.match(prompts[0], /"name":"ask_user_opencode"/);
  assert.doesNotMatch(prompts[0], /"name":"question"/);
});

test('восстанавливает вызов, если ГигаЧат пересказал служебную строку истории', async t => {
  const echo = call => `Запрос инструментов OpenCode: ${JSON.stringify([{
    id: 'call_old', type: 'function',
    function: { name: 'shell', arguments: JSON.stringify(call.arguments) },
  }])}`;
  const plain = await complete(t, echo);
  assertShellCall(plain);
  assert.equal(plain.attempts, 1);

  const curly = call => `Запрос инструментов OpenCode: [{«id»:«call_old»,«type»:«function»,«function»:{«name»:«shell»,«arguments»:${JSON.stringify(JSON.stringify(call.arguments))}}}]`;
  const recovered = await complete(t, curly);
  assertShellCall(recovered);
  assert.equal(recovered.attempts, 1);
});

test('повторяет запрос, если ГигаЧат вернул ошибку генерации', async t => {
  const failure = 'При генерации ответа произошла ошибка. Попробуйте отправить сообщение повторно или поделите отправленное сообщение на несколько частей.';
  const ok = await complete(t, (call, attempt) => attempt === 1 ? failure : `json\n${JSON.stringify(call)}`);
  assertShellCall(ok);
  assert.equal(ok.attempts, 2);

  const dead = await complete(t, () => failure);
  assert.equal(dead.status, 502);
  assert.equal(dead.attempts, 3);
});

test('находит вызов в блоке кода после пояснения', async t => {
  const result = await complete(t, call => `Файл создан.\n\njson\n\n\`\`\`python\n${JSON.stringify(call)}\n\`\`\``);
  assertShellCall(result);
  assert.equal(result.attempts, 1);
});

test('срезает лишнюю закрывающую скобку в вызове', async t => {
  const plain = await complete(t, call => `${JSON.stringify(call)}}`);
  assertShellCall(plain);
  assert.equal(plain.attempts, 1);

  const fenced = await complete(t, call => `Сейчас прочитаю.\n\n\`\`\`json\n${JSON.stringify(call)}}\n\`\`\``);
  assertShellCall(fenced);
  assert.equal(fenced.attempts, 1);
});

test('шаблон вызова показывает вложенные аргументы и две скобки', async t => {
  let prompt = '';
  const request = await startBridge(t, async text => {
    prompt = text;
    return 'Готово.';
  });
  await request([{ role: 'user', content: 'Прочитай файл.' }], { tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }] });
  assert.match(prompt, /"arguments":\{"path":"значение"\}/);
  assert.match(prompt, /ровно две закрывающие скобки/);
});
