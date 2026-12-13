import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadServerConfig } from './server-config.mjs';

const base = { GIGACHAT_DATA_DIR: '/tmp/gigachat-config-test' };

test('по умолчанию включает гостевой чат, headless и запуск без песочницы', () => {
  const config = loadServerConfig({ ...base });
  assert.equal(config.guest, true);
  assert.equal(config.headless, true);
  assert.equal(config.sandbox, false);
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.port, 8765);
});

test('GIGACHAT_GUEST принимает auto, 0 и 1', () => {
  assert.equal(loadServerConfig({ ...base, GIGACHAT_GUEST: 'auto' }).guest, true);
  assert.equal(loadServerConfig({ ...base, GIGACHAT_GUEST: '1' }).guest, true);
  assert.equal(loadServerConfig({ ...base, GIGACHAT_GUEST: 'true' }).guest, true);
  assert.equal(loadServerConfig({ ...base, GIGACHAT_GUEST: '0' }).guest, false);
  assert.equal(loadServerConfig({ ...base, GIGACHAT_GUEST: 'false' }).guest, false);
  assert.throws(() => loadServerConfig({ ...base, GIGACHAT_GUEST: 'иногда' }), /GIGACHAT_GUEST/);
});

test('песочница Chromium включается только явно', () => {
  assert.equal(loadServerConfig({ ...base, GIGACHAT_CHROMIUM_SANDBOX: '1' }).sandbox, true);
  assert.equal(loadServerConfig({ ...base, GIGACHAT_CHROMIUM_SANDBOX: 'true' }).sandbox, true);
  assert.equal(loadServerConfig({ ...base, GIGACHAT_CHROMIUM_SANDBOX: 'off' }).sandbox, false);
  assert.throws(() => loadServerConfig({ ...base, GIGACHAT_CHROMIUM_SANDBOX: 'может быть' }), /GIGACHAT_CHROMIUM_SANDBOX/);
});

test('путь к системному Chromium должен быть абсолютным', () => {
  assert.equal(loadServerConfig({ ...base, GIGACHAT_CHROMIUM_PATH: '/usr/bin/chromium' }).chromiumPath, '/usr/bin/chromium');
  assert.equal(loadServerConfig({ ...base }).chromiumPath, undefined);
  assert.throws(() => loadServerConfig({ ...base, GIGACHAT_CHROMIUM_PATH: 'chromium' }), /абсолютный путь/);
});

test('GIGACHAT_CLARIFY управляет просьбой предлагать варианты', () => {
  assert.equal(loadServerConfig({ ...base }).clarify, 'auto');
  assert.equal(loadServerConfig({ ...base, GIGACHAT_CLARIFY: 'always' }).clarify, 'always');
  assert.equal(loadServerConfig({ ...base, GIGACHAT_CLARIFY: 'OFF' }).clarify, 'off');
  assert.throws(() => loadServerConfig({ ...base, GIGACHAT_CLARIFY: 'иногда' }), /GIGACHAT_CLARIFY/);
});

test('headless выключается при наличии дисплея', () => {
  assert.equal(loadServerConfig({ ...base, DISPLAY: ':0' }).headless, false);
  assert.equal(loadServerConfig({ ...base, DISPLAY: ':0', GIGACHAT_HEADLESS: '1' }).headless, true);
  assert.throws(() => loadServerConfig({ ...base, GIGACHAT_HEADLESS: 'иногда' }), /GIGACHAT_HEADLESS/);
});

test('тёплая страница, watchdog и канарейка настраиваются переменными', () => {
  const config = loadServerConfig({ ...base });
  assert.equal(config.warm, true);
  assert.equal(config.watchdogMs, 600_000);
  assert.equal(config.canarySeconds, 0);
  assert.equal(loadServerConfig({ ...base, GIGACHAT_WARM_PAGE: '0' }).warm, false);
  assert.equal(loadServerConfig({ ...base, GIGACHAT_WATCHDOG_SECONDS: '0' }).watchdogMs, 0);
  assert.equal(loadServerConfig({ ...base, GIGACHAT_WATCHDOG_SECONDS: '90' }).watchdogMs, 90_000);
  assert.equal(loadServerConfig({ ...base, GIGACHAT_CANARY_SECONDS: '300' }).canarySeconds, 300);
  assert.throws(() => loadServerConfig({ ...base, GIGACHAT_WATCHDOG_SECONDS: '-1' }), /GIGACHAT_WATCHDOG_SECONDS/);
  assert.throws(() => loadServerConfig({ ...base, GIGACHAT_CANARY_SECONDS: 'часто' }), /GIGACHAT_CANARY_SECONDS/);
});
