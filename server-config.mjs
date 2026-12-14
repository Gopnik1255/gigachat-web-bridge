import { randomBytes, randomUUID } from 'node:crypto';
import { link, readFile, rm, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

function integer(env, name, fallback, min, max) {
  const value = env[name];
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < min || number > max) {
    throw new Error(`${name}: ожидается целое число от ${min} до ${max}.`);
  }
  return number;
}

export function dataDirectory(env = process.env) {
  const dataHome = env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
  return resolve(env.GIGACHAT_DATA_DIR || join(dataHome, 'gigachat-web-bridge'));
}

function flag(env, name, fallback) {
  const value = env[name]?.toLowerCase();
  if (value === undefined) return fallback;
  if (['1', 'true', 'yes', 'on'].includes(value)) return true;
  if (['0', 'false', 'no', 'off'].includes(value)) return false;
  throw new Error(`${name}: ожидается 1/0 или true/false.`);
}

export function loadServerConfig(env = process.env) {
  const host = env.GIGACHAT_HOST ?? '127.0.0.1';
  if (!isIP(host) && !/^[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(host)) {
    throw new Error('GIGACHAT_HOST: укажи IP-адрес или имя хоста.');
  }
  const display = Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
  const headless = flag(env, 'GIGACHAT_HEADLESS', !display);
  const guestMode = env.GIGACHAT_GUEST?.toLowerCase();
  if (guestMode !== undefined && !['auto', '1', '0', 'true', 'false', 'yes', 'no', 'on', 'off'].includes(guestMode)) {
    throw new Error('GIGACHAT_GUEST: ожидается auto, 1/0 или true/false.');
  }
  const chromiumPath = env.GIGACHAT_CHROMIUM_PATH;
  if (chromiumPath !== undefined && !chromiumPath.startsWith('/')) {
    throw new Error('GIGACHAT_CHROMIUM_PATH: нужен абсолютный путь к исполняемому файлу Chromium.');
  }
  const clarify = env.GIGACHAT_CLARIFY?.toLowerCase() ?? 'auto';
  if (!['always', 'auto', 'off'].includes(clarify)) {
    throw new Error('GIGACHAT_CLARIFY: ожидается always, auto или off.');
  }
  return {
    host,
    port: integer(env, 'GIGACHAT_PORT', 8765, 1, 65_535),
    state: dataDirectory(env),
    display,
    headless,
    guest: guestMode === undefined || guestMode === 'auto' ? true : flag(env, 'GIGACHAT_GUEST', true),
    sandbox: flag(env, 'GIGACHAT_CHROMIUM_SANDBOX', false),
    chromiumPath: chromiumPath || undefined,
    clarify,
    trace: flag(env, 'GIGACHAT_TRACE', true),
    warm: flag(env, 'GIGACHAT_WARM_PAGE', true),
    watchdogMs: integer(env, 'GIGACHAT_WATCHDOG_SECONDS', 600, 0, 86_400) * 1_000,
    canarySeconds: integer(env, 'GIGACHAT_CANARY_SECONDS', 0, 0, 86_400),
    maxPending: integer(env, 'GIGACHAT_MAX_PENDING', 16, 1, 128),
    maxConcurrent: integer(env, 'GIGACHAT_MAX_CONCURRENT', 4, 1, 32),
    timeoutMs: integer(env, 'GIGACHAT_TIMEOUT_MS', 300_000, 1_000, 3_600_000),
  };
}

function validateApiKey(token) {
  const key = token.trim();
  if (key.length < 32 || key.length > 512 || !/^[a-zA-Z0-9._~+/\-]+=*$/.test(key)) {
    throw new Error('Ключ API должен содержать от 32 до 512 символов в формате Bearer; можно сгенерировать его через openssl rand -hex 32.');
  }
  return key;
}

export async function loadExternalApiKey(env = process.env) {
  const keyFile = env.GIGACHAT_API_KEY_FILE;
  let token = env.GIGACHAT_API_KEY;
  if (token !== undefined && keyFile) {
    throw new Error('Задай либо GIGACHAT_API_KEY, либо GIGACHAT_API_KEY_FILE.');
  }
  if (keyFile) token = await readFile(keyFile, 'utf8');
  return token === undefined ? undefined : validateApiKey(token);
}

export async function loadApiKey(state, env = process.env) {
  const external = await loadExternalApiKey(env);
  if (external) return external;
  const path = join(state, 'bridge.key');
  try {
    return validateApiKey(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600, flag: 'wx' });
    await link(temporary, path);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  } finally {
    await rm(temporary, { force: true });
  }
  return validateApiKey(await readFile(path, 'utf8'));
}
