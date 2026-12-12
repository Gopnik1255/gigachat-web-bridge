import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { createBridge, looksLikeThinking } from './bridge.mjs';

const png = Buffer.from('fake-png-bytes');
const pdf = Buffer.from('%PDF-1.4 fake');

function dataUrl(mime, buffer) {
  return `data:${mime};base64,${buffer.toString('base64')}`;
}

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

async function request(t, messages, captured, model = 'gigachat') {
  const ask = async (prompt, signal, chat, onSent, attachments, mode) => {
    captured.push({ prompt, attachments, mode });
    return 'Готово.';
  };
  const bridge = createBridge('fixture-key', ask, undefined, {});
  const url = await listen(t, bridge);
  const response = await fetch(`${url}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: 'Bearer fixture-key', 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages }),
    signal: AbortSignal.timeout(3_000),
  });
  return { status: response.status, body: await response.json() };
}

test('изображение из image_url уходит в веб-чат как вложение', async t => {
  const captured = [];
  const result = await request(t, [{
    role: 'user',
    content: [
      { type: 'text', text: 'Опиши картинку.' },
      { type: 'image_url', image_url: { url: dataUrl('image/png', png) } },
    ],
  }], captured);
  assert.equal(result.status, 200);
  assert.equal(captured.length, 1);
  assert.match(captured[0].prompt, /Опиши картинку/);
  assert.equal(captured[0].attachments.length, 1);
  const [image] = captured[0].attachments;
  assert.equal(image.kind, 'image');
  assert.equal(image.name, 'image.png');
  assert.equal(image.mime, 'image/png');
  assert.deepEqual(image.data, png);
});

test('сообщение только с изображением не считается пустым', async t => {
  const captured = [];
  const result = await request(t, [{
    role: 'user',
    content: [{ type: 'image_url', image_url: { url: dataUrl('image/png', png) } }],
  }], captured);
  assert.equal(result.status, 200);
  assert.equal(captured.length, 1);
  assert.match(captured[0].prompt, /Посмотри вложение/);
  assert.equal(captured[0].attachments.length, 1);
});

test('PDF из file_data сохраняет имя файла', async t => {
  const captured = [];
  const result = await request(t, [{
    role: 'user',
    content: [
      { type: 'text', text: 'Прочитай документ.' },
      { type: 'file', file: { filename: 'отчёт.pdf', file_data: dataUrl('application/pdf', pdf) } },
    ],
  }], captured);
  assert.equal(result.status, 200);
  const [file] = captured[0].attachments;
  assert.equal(file.kind, 'file');
  assert.equal(file.name, 'отчёт.pdf');
  assert.equal(file.mime, 'application/pdf');
  assert.deepEqual(file.data, pdf);
});

test('вложения из старых сообщений не отправляются повторно', async t => {
  const captured = [];
  const result = await request(t, [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Старая картинка.' },
        { type: 'image_url', image_url: { url: dataUrl('image/png', png) } },
      ],
    },
    { role: 'assistant', content: 'Вижу.' },
    { role: 'user', content: 'А теперь просто текст.' },
  ], captured);
  assert.equal(result.status, 200);
  assert.deepEqual(captured[0].attachments, []);
});

test('неподдерживаемая часть сообщения даёт понятную ошибку', async t => {
  const captured = [];
  const result = await request(t, [{
    role: 'user',
    content: [{ type: 'input_audio', input_audio: { data: 'AAAA', format: 'wav' } }],
  }], captured);
  assert.equal(result.status, 400);
  assert.match(result.body.error.message, /текст, изображения/);
  assert.equal(captured.length, 0);
});

test('file_id без file_data отклоняется', async t => {
  const captured = [];
  const result = await request(t, [{
    role: 'user',
    content: [{ type: 'file', file: { filename: 'a.pdf', file_id: 'file-123' } }],
  }], captured);
  assert.equal(result.status, 400);
  assert.match(result.body.error.message, /file_data/);
  assert.equal(captured.length, 0);
});

test('модели-режимы передают нужный режим ответа', async t => {
  const slow = [];
  const slowResult = await request(t, [{ role: 'user', content: 'Подумай.' }], slow, 'gigachat');
  assert.equal(slowResult.status, 200);
  assert.equal(slow[0].mode, 'reasoning');

  const fast = [];
  const fastResult = await request(t, [{ role: 'user', content: 'Быстро.' }], fast, 'gigachat-fast');
  assert.equal(fastResult.status, 200);
  assert.equal(fast[0].mode, 'giga');
  assert.equal(fastResult.body.model, 'gigachat-fast');
});

test('статусы «думает» распознаются, обычный ответ — нет', () => {
  assert.equal(looksLikeThinking('Думаю над ответом'), true);
  assert.equal(looksLikeThinking('Вникаю в суть'), true);
  assert.equal(looksLikeThinking('Ищу информацию в интернете'), true);
  assert.equal(looksLikeThinking('Готовый ответ без статусов'), false);
  assert.equal(looksLikeThinking(''), false);
});
